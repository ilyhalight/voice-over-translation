import {
  MSE_BRIDGE_MESSAGE_TIMEOUT_MS,
  MSE_BRIDGE_MESSAGE_TYPE,
  type MseBridgeMessage,
  type MseBridgeRequestPayload,
  STREAM_TIMEOUT_MS,
} from "#audioDownloader/bridge/protocol.ts";
import type { AudioChunk } from "#audioDownloader/core/chunks.ts";
import type { AudioBridgeStrategy } from "#audioDownloader/core/strategy.ts";
import type { GetAudioFromAPIOptions } from "#types/audioDownloader.ts";
import debug from "#utils/debug.ts";
import { makeAbortError } from "#utils/errors.ts";

function parseAudioBridgeChunk(payload: unknown): AudioChunk {
  if (!payload || typeof payload !== "object" || !("buffer" in payload)) {
    throw new Error("Audio downloader. Invalid audio bridge chunk");
  }

  const { buffer, isLastChunk } = payload as {
    buffer: unknown;
    isLastChunk?: unknown;
  };
  let bytes: Uint8Array | null = null;
  if (buffer instanceof Uint8Array) {
    bytes = buffer;
  } else if (buffer instanceof ArrayBuffer) {
    bytes = new Uint8Array(buffer);
  } else if (ArrayBuffer.isView(buffer)) {
    bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }

  if (!bytes || typeof isLastChunk !== "boolean") {
    throw new Error("Audio downloader. Invalid audio bridge chunk");
  }

  return { buffer: bytes, isLastChunk };
}

async function* getAudioBridgeChunks(
  videoId: string,
  signal: AbortSignal,
  audioDownloadType: AudioBridgeStrategy,
  sourceLanguage?: string,
): AsyncGenerator<AudioChunk> {
  if (signal.aborted) throw makeAbortError(signal.reason);

  const messageId = `stream-message-id-${performance.now()}-${Math.random()}`;
  const chunks: AudioChunk[] = [];
  let wake: (() => void) | undefined;
  let streamFinished = false;
  let failure: Error | undefined;
  let receivedChunks = 0;
  let messageTimeout: ReturnType<typeof setTimeout>;

  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const finish = (error?: Error) => {
    if (error) {
      if (failure) return;
      failure = error;
      debug.error("Audio downloader. Audio bridge failed", {
        videoId,
        sourceLanguage,
        messageId,
        audioDownloadType,
        receivedChunks,
        error: error.message,
      });
    } else {
      streamFinished = true;
      clearTimeout(messageTimeout);
      debug.log("Audio downloader. Audio bridge stream finished", {
        videoId,
        sourceLanguage,
        messageId,
        audioDownloadType,
        receivedChunks,
      });
    }
    notify();
  };
  const resetMessageTimeout = () => {
    clearTimeout(messageTimeout);
    messageTimeout = setTimeout(
      () => finish(new Error("Audio bridge message timed out")),
      MSE_BRIDGE_MESSAGE_TIMEOUT_MS,
    );
  };
  const throwIfFailed = () => {
    if (!failure) return;
    if (!globalThis.location.href.includes(videoId)) {
      throw makeAbortError("URL changed during audio download");
    }
    throw failure;
  };
  const postAbort = () =>
    globalThis.postMessage(
      {
        messageId,
        messageType: MSE_BRIDGE_MESSAGE_TYPE,
        messageDirection: "request",
        isStreamFinished: true,
        isAborted: true,
      },
      "*",
    );
  const onMessage = (event: MessageEvent) => {
    const message = event.data as MseBridgeMessage | undefined;
    // Firefox/Safari userscript realms can expose the same page Window through
    // a different WindowProxy/wrapper, so event.source identity is not reliable.
    // Authenticate bridge responses by same-origin delivery plus the per-request
    // random messageId and protocol fields instead.
    const expectedOrigin = globalThis.location.origin;
    if (
      !message ||
      event.origin !== expectedOrigin ||
      message.messageId !== messageId ||
      message.messageType !== MSE_BRIDGE_MESSAGE_TYPE ||
      message.messageDirection !== "response"
    ) {
      return;
    }

    resetMessageTimeout();
    if (message.isAborted) {
      finish(makeAbortError(message.error));
      return;
    }
    if (message.error) {
      finish(
        new Error(
          typeof message.error === "string"
            ? message.error
            : "Audio bridge failed",
        ),
      );
      return;
    }
    if (message.isStreamFinished) {
      finish();
      return;
    }
    if (message.isProgress) {
      debug.log("Audio downloader. Audio bridge progress", {
        videoId,
        messageId,
        audioDownloadType,
      });
      return;
    }

    try {
      const chunk = parseAudioBridgeChunk(message.payload);
      chunks.push(chunk);
      receivedChunks++;
      debug.log("Audio downloader. Audio bridge chunk received", {
        videoId,
        messageId,
        audioDownloadType,
        index: receivedChunks - 1,
        size: chunk.buffer.byteLength,
        isLastChunk: chunk.isLastChunk,
      });
      notify();
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const onAbort = () => finish(makeAbortError(signal.reason));
  const streamTimeout = setTimeout(
    () => finish(new Error("Audio bridge stream timed out")),
    STREAM_TIMEOUT_MS,
  );
  const navigationInterval = setInterval(() => {
    if (!globalThis.location.href.includes(videoId)) {
      finish(makeAbortError("URL changed during audio download"));
    }
  }, 100);

  globalThis.addEventListener("message", onMessage);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  resetMessageTimeout();

  debug.log("Audio downloader. Audio bridge request started", {
    videoId,
    sourceLanguage,
    messageId,
    audioDownloadType,
  });

  try {
    if (!streamFinished && !failure) {
      globalThis.postMessage(
        {
          messageId,
          messageType: MSE_BRIDGE_MESSAGE_TYPE,
          messageDirection: "request",
          payload: {
            pureVideoId: videoId,
            audioDownloadType,
            sourceLanguage,
          } satisfies MseBridgeRequestPayload,
        },
        "*",
      );
    }

    while (!streamFinished || chunks.length > 0) {
      throwIfFailed();
      const chunk = chunks.shift();
      if (chunk) {
        yield chunk;
      } else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
    throwIfFailed();
  } finally {
    clearTimeout(messageTimeout);
    clearTimeout(streamTimeout);
    clearInterval(navigationInterval);
    globalThis.removeEventListener("message", onMessage);
    signal.removeEventListener("abort", onAbort);
    if (!streamFinished || failure) postAbort();
  }
}

export async function getAudioFromBridge(
  { videoId, signal, sourceLanguage }: GetAudioFromAPIOptions,
  audioDownloadType: AudioBridgeStrategy,
) {
  return {
    fileId: `random-${audioDownloadType}-${crypto.randomUUID()}`,
    mediaPartsLength: null,
    getMediaBuffers: () =>
      getAudioBridgeChunks(videoId, signal, audioDownloadType, sourceLanguage),
  };
}
