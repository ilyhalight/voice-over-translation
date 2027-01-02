import { AudioDownloadType } from "@vot.js/core/types/providers/yandex";
import {
  getMseBridgeDownloadType,
  getMseBridgeSourceLanguage,
  getMseBridgeVideoId,
  MSE_BRIDGE_HEARTBEAT_MS,
  MSE_BRIDGE_MESSAGE_TYPE,
  MSE_BRIDGE_READY_MESSAGE_TYPE,
  type MseBridgeDirection,
  type MseBridgeMessage,
} from "#audioDownloader/bridge/protocol.ts";
import {
  type AudioChunk,
  toLocalUint8Array,
} from "#audioDownloader/core/chunks.ts";
import {
  type AudioBridgeStrategy,
  SABR_STRATEGY,
} from "#audioDownloader/core/strategy.ts";
import {
  installMediaSourceProxy,
  type MseWindow,
  readTrackList,
  type YouTubePlayer,
} from "#audioDownloader/strategies/mse/capture.ts";
import {
  createAudioChunkStream,
  readAudioConstraints,
} from "#audioDownloader/strategies/mse/stream.ts";
import { getSabrAudioChunks } from "#audioDownloader/strategies/sabr/adapter.ts";
import { getWebAbrAudioChunks } from "#audioDownloader/strategies/webAbr/adapter.ts";
import {
  normalizeYouTubeAudioLanguage,
  resolveYouTubeAudioPreference,
  resolveYouTubeDownloadLanguage,
} from "#audioDownloader/youtube/selection.ts";
import {
  getActiveYouTubeAudioTrack,
  getCurrentAudioTrackContext,
} from "#audioDownloader/youtube/tracks.ts";
import debug from "#utils/debug.ts";
import { isAbortError, toErrorMessage } from "#utils/errors.ts";

const IFRAME_HASH = "ya_iframe";
const BOOT_KEY = "__VOT_MSE_PROXY_HANDLER__";

type HandlerWindow = MseWindow & { [BOOT_KEY]?: boolean };

const topSessions = new Map<
  string,
  {
    iframe: HTMLIFrameElement;
    cleanup: () => void;
    source: MessageEventSource;
    origin: string;
  }
>();

async function getEncryptedEmbedConfig(
  targetWindow: Window,
  videoId: string,
): Promise<string | undefined> {
  if (!/(?:^|\.)youtube\.com$/.test(targetWindow.location.hostname)) return;

  const bytes = new Uint8Array(2 + videoId.length);
  bytes[0] = 10;
  bytes[1] = videoId.length;
  for (let index = 0; index < videoId.length; index++) {
    bytes[index + 2] = videoId.charCodeAt(index);
  }

  try {
    const response = await targetWindow.fetch(
      "https://www.youtube.com/youtubei/v1/share/get_share_panel",
      {
        method: "POST",
        body: JSON.stringify({
          context: {
            client: {
              clientName: "WEB",
              clientVersion: "2.20251006.01.00",
            },
          },
          serializedSharedEntity: encodeURIComponent(
            targetWindow.btoa(String.fromCodePoint(...bytes)),
          ),
        }),
      },
    );
    const match = /"encryptedEmbedConfig"\s*:\s*("[^"]+")/.exec(
      await response.text(),
    );
    return match ? `{"enc":${match[1]}}` : undefined;
  } catch {}
}

function postResponse(
  target: MessageEventSource,
  targetOrigin: string,
  message: MseBridgeMessage,
): void {
  (target as Window).postMessage(message, targetOrigin || "*");
}

function createRequestAbortListener(
  event: MessageEvent<MseBridgeMessage>,
  source: MessageEventSource,
  controller: AbortController,
) {
  return (abortEvent: MessageEvent<MseBridgeMessage>) => {
    const data = abortEvent.data;
    if (
      abortEvent.source === source &&
      abortEvent.origin === event.origin &&
      data.messageId === event.data.messageId &&
      data.messageType === MSE_BRIDGE_MESSAGE_TYPE &&
      data.messageDirection === "request" &&
      data.isAborted
    ) {
      controller.abort(data.payload);
    }
  };
}

type BridgeStream = {
  signal: AbortSignal;
  postProgress: () => void;
  videoId: string;
  audioDownloadType: AudioBridgeStrategy;
};

type BridgeStreamOptions = {
  event: MessageEvent<MseBridgeMessage>;
  targetWindow: MseWindow;
  source: MessageEventSource;
  message: MseBridgeMessage;
  direction: MseBridgeDirection;
  // the iframe responder passes them unparsed, validation happens in the shared try
  videoId?: string;
  audioDownloadType?: AudioBridgeStrategy;
  // MSE fallback drives its own progress, so only SABR/WebABR start a heartbeat
  startProgress: (
    audioDownloadType: AudioBridgeStrategy,
  ) => "before" | "after" | "none";
  openChunks: (stream: BridgeStream) => AsyncIterable<AudioChunk>;
  prepareChunk?: (chunk: AudioChunk) => AudioChunk;
  formatError?: (error: unknown) => string;
};

// shared framing for both bridge responders: abort listener, progress heartbeat,
// chunk forwarding and the terminal success/error messages
async function streamBridgeChunks({
  event,
  targetWindow,
  source,
  message,
  direction,
  videoId,
  audioDownloadType,
  startProgress,
  openChunks,
  prepareChunk = (chunk) => chunk,
  formatError = toErrorMessage,
}: BridgeStreamOptions): Promise<void> {
  const controller = new AbortController();
  const abort = createRequestAbortListener(event, source, controller);
  targetWindow.addEventListener("message", abort);

  let settled = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const postProgress = () => {
    if (settled) return;
    postResponse(source, event.origin, {
      ...message,
      messageDirection: direction,
      payload: undefined,
      isProgress: true,
    });
  };
  const startHeartbeat = () => {
    postProgress();
    heartbeat = setInterval(postProgress, MSE_BRIDGE_HEARTBEAT_MS);
  };

  const logContext = {
    videoId,
    messageId: message.messageId,
    audioDownloadType,
    direction,
  };

  try {
    if (!videoId) throw new Error("Audio downloader. Missing video id");
    if (!audioDownloadType) {
      throw new Error("Audio downloader. Unsupported audio download type");
    }

    debug.log("Audio downloader. Stream started", logContext);
    const progress = startProgress(audioDownloadType);
    if (progress === "before") startHeartbeat();
    const chunks = openChunks({
      signal: controller.signal,
      postProgress,
      videoId,
      audioDownloadType,
    });
    if (progress === "after") startHeartbeat();

    for await (const chunk of chunks) {
      const prepared = prepareChunk(chunk);
      postResponse(source, event.origin, {
        ...message,
        messageDirection: direction,
        payload: prepared,
      });
      debug.log("Audio downloader. Chunk sent", {
        ...logContext,
        size: prepared.buffer.byteLength,
        isLastChunk: prepared.isLastChunk,
      });
    }

    settled = true;
    debug.log("Audio downloader. Stream finished", logContext);
    postResponse(source, event.origin, {
      ...message,
      messageDirection: direction,
      payload: undefined,
      isStreamFinished: true,
    });
  } catch (error) {
    settled = true;
    const errorMessage = formatError(error);
    debug.error("Audio downloader. Stream failed", {
      ...logContext,
      error: toErrorMessage(error),
    });
    postResponse(source, event.origin, {
      ...message,
      messageDirection: direction,
      payload: undefined,
      error: errorMessage,
      isAborted: controller.signal.aborted || isAbortError(error),
    });
  } finally {
    clearInterval(heartbeat);
    targetWindow.removeEventListener("message", abort);
  }
}

async function handleIframeRequest(
  event: MessageEvent<MseBridgeMessage>,
  targetWindow: MseWindow,
): Promise<void> {
  const message = event.data;
  const source = event.source;
  if (!source) return;

  await streamBridgeChunks({
    event,
    targetWindow,
    source,
    message,
    direction: "iframe-response",
    videoId: getMseBridgeVideoId(message),
    audioDownloadType: getMseBridgeDownloadType(message),
    startProgress: (audioDownloadType) =>
      audioDownloadType === SABR_STRATEGY ||
      audioDownloadType === AudioDownloadType.WEB_ABR
        ? "after"
        : "none",
    openChunks: ({ signal, postProgress, videoId, audioDownloadType }) => {
      if (audioDownloadType === SABR_STRATEGY) {
        return getSabrAudioChunks(
          targetWindow,
          videoId,
          signal,
          getMseBridgeSourceLanguage(message),
        );
      }
      if (audioDownloadType === AudioDownloadType.WEB_ABR) {
        return getWebAbrAudioChunks(
          targetWindow,
          videoId,
          signal,
          getMseBridgeSourceLanguage(message),
        );
      }
      return createAudioChunkStream(
        targetWindow,
        videoId,
        signal,
        message,
        postProgress,
      );
    },
  });
}

async function handleDirectRequest(
  event: MessageEvent<MseBridgeMessage>,
  targetWindow: MseWindow,
  source: MessageEventSource,
  videoId: string,
  audioDownloadType: AudioBridgeStrategy,
): Promise<void> {
  const message = event.data;
  await streamBridgeChunks({
    event,
    targetWindow,
    source,
    message,
    direction: "response",
    videoId,
    audioDownloadType,
    startProgress: () => "before",
    openChunks: ({ signal }) =>
      audioDownloadType === SABR_STRATEGY
        ? getSabrAudioChunks(
            targetWindow,
            videoId,
            signal,
            getMseBridgeSourceLanguage(message),
          )
        : getWebAbrAudioChunks(
            targetWindow,
            videoId,
            signal,
            getMseBridgeSourceLanguage(message),
          ),
    // Normalize the chunk into this realm before crossing the message boundary.
    // Firefox is stricter about structured-cloning objects and typed arrays
    // originating in another userscript/page compartment. Always copying also
    // makes Safari follow the same deterministic path instead of relying on
    // browser-specific cross-realm behaviour.
    prepareChunk: (chunk) => ({
      ...chunk,
      buffer: toLocalUint8Array(chunk.buffer),
    }),
    formatError: (error) =>
      error instanceof Error ? error.message : String(error),
  });
}
async function handleTopRequest(
  event: MessageEvent<MseBridgeMessage>,
  targetWindow: MseWindow,
): Promise<void> {
  const message = event.data;
  const source = event.source;
  if (!source) return;

  if (message.isAborted) {
    const session = topSessions.get(message.messageId);
    if (session?.source === source && session.origin === event.origin) {
      session.iframe.contentWindow?.postMessage(message, "*");
      session.cleanup();
    }
    return;
  }

  const videoId = getMseBridgeVideoId(message);
  const audioDownloadType = getMseBridgeDownloadType(message);
  if (!videoId || !audioDownloadType) {
    postResponse(source, event.origin, {
      ...message,
      messageDirection: "response",
      error: videoId
        ? "Audio downloader. Unsupported audio download type"
        : "Audio downloader. Missing video id",
    });
    return;
  }

  debug.log("Audio downloader. top request started", {
    videoId,
    messageId: message.messageId,
    audioDownloadType,
    host: targetWindow.location.hostname,
  });

  // Run WebABR/SABR directly in the real current YouTube page context.
  // The hidden /embed player is retained only for the legacy MSE fallback.
  if (
    audioDownloadType === SABR_STRATEGY ||
    audioDownloadType === AudioDownloadType.WEB_ABR
  ) {
    await handleDirectRequest(
      event,
      targetWindow,
      source,
      videoId,
      audioDownloadType,
    );
    return;
  }

  // MSE fallback keeps the original auxiliary /embed player path.
  const iframe = targetWindow.document.createElement("iframe");
  iframe.style.cssText =
    "position:fixed;right:0;bottom:0;width:2px;height:2px;border:0;" +
    "padding:0;margin:0;opacity:0;visibility:hidden;pointer-events:none;";
  iframe.tabIndex = -1;
  iframe.setAttribute("aria-hidden", "true");
  iframe.id = `vot-mse-proxy-${message.messageId}`;
  const url = new URL(`/embed/${videoId}`, "https://www.youtube.com");
  url.searchParams.set("html5", "1");
  url.searchParams.set("autoplay", "0");
  url.searchParams.set("mute", "1");
  url.hash = IFRAME_HASH;

  let active = true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onMessage = (_event: MessageEvent<MseBridgeMessage>) => {};
  const cleanup = () => {
    active = false;
    clearTimeout(timeout);
    targetWindow.removeEventListener("message", onMessage);
    if (topSessions.get(message.messageId)?.iframe === iframe) {
      topSessions.delete(message.messageId);
    }
    iframe.remove();
  };
  topSessions.set(message.messageId, {
    iframe,
    cleanup,
    source,
    origin: event.origin,
  });

  const embedConfig = await getEncryptedEmbedConfig(targetWindow, videoId);
  if (!active) return;
  if (embedConfig) url.searchParams.set("embed_config", embedConfig);

  let ready = false;
  onMessage = (responseEvent: MessageEvent<MseBridgeMessage>) => {
    const response = responseEvent.data;
    if (responseEvent.source !== iframe.contentWindow) return;
    if (response.messageType === MSE_BRIDGE_READY_MESSAGE_TYPE) {
      if (ready) return;
      ready = true;
      clearTimeout(timeout);
      debug.log("Audio downloader. iframe ready", {
        videoId,
        messageId: message.messageId,
      });
      // the embed can lack track metadata and can't read a cross-origin watch page
      const requested = normalizeYouTubeAudioLanguage(
        getMseBridgeSourceLanguage(message),
      );
      const formats = getCurrentAudioTrackContext(targetWindow, videoId);
      const activeTrack = getActiveYouTubeAudioTrack(targetWindow, videoId);
      const tracks = readTrackList(
        targetWindow.document.querySelector?.<YouTubePlayer>("#movie_player"),
      );
      // a supported track is downloaded even for a missing or automatic language
      const audioLanguage = resolveYouTubeDownloadLanguage(formats, requested, {
        activeTrack,
        runtimeLanguages: tracks.videoId === videoId ? tracks.available : [],
      });
      const request = {
        ...message,
        // the iframe verifies its appends against the language being downloaded
        audioConstraints: audioLanguage
          ? readAudioConstraints(targetWindow, videoId, audioLanguage, formats)
          : undefined,
        audioPreference: resolveYouTubeAudioPreference(
          formats,
          activeTrack,
          audioLanguage,
        ),
        audioLanguage: audioLanguage || undefined,
      };
      iframe.contentWindow?.postMessage(request, "*");
    } else if (
      response.messageId === message.messageId &&
      response.messageType === MSE_BRIDGE_MESSAGE_TYPE &&
      response.messageDirection === "iframe-response"
    ) {
      // The service iframe is cross-origin from non-www YouTube hosts, so the
      // bridge would reject its responses. Relay them with the top page origin.
      postResponse(source, event.origin, {
        ...response,
        messageDirection: "response",
      });
      if (response.error || response.isAborted || response.isStreamFinished) {
        queueMicrotask(cleanup);
      }
    }
  };
  timeout = setTimeout(() => {
    debug.error("Audio downloader. iframe loading timed out", {
      videoId,
      messageId: message.messageId,
      ready,
    });
    postResponse(source, event.origin, {
      ...message,
      messageDirection: "response",
      error: "Audio downloader. iframe loading timed out",
    });
    cleanup();
  }, 15_000);

  targetWindow.addEventListener("message", onMessage);
  iframe.src = url.toString();
  (
    targetWindow.document.body ?? targetWindow.document.documentElement
  ).appendChild(iframe);
}

export function initMseProxyHandler(): void {
  const pageWindow = globalThis as unknown as HandlerWindow;
  if (
    pageWindow[BOOT_KEY] ||
    !pageWindow.location ||
    pageWindow.navigator.userAgent.includes("YaBrowser/")
  ) {
    return;
  }
  pageWindow[BOOT_KEY] = true;

  const isServiceIframe =
    pageWindow.self !== pageWindow.top &&
    /(?:youtube(?:-nocookie)?\.com|youtubekids\.com)$/.test(
      pageWindow.location.hostname,
    ) &&
    pageWindow.location.hash.includes(IFRAME_HASH);
  if (isServiceIframe) installMediaSourceProxy(pageWindow);

  pageWindow.addEventListener(
    "message",
    (event: MessageEvent<MseBridgeMessage>) => {
      const message = event.data;
      if (
        message?.messageType !== MSE_BRIDGE_MESSAGE_TYPE ||
        message.messageDirection !== "request"
      ) {
        return;
      }
      if (!isServiceIframe && event.origin !== pageWindow.location.origin) {
        return;
      }
      if (isServiceIframe) {
        if (!message.isAborted) void handleIframeRequest(event, pageWindow);
      } else {
        void handleTopRequest(event, pageWindow);
      }
    },
  );

  if (isServiceIframe) {
    pageWindow.parent.postMessage(
      {
        messageType: MSE_BRIDGE_READY_MESSAGE_TYPE,
        messageDirection: "response",
      },
      "*",
    );
  }
}

initMseProxyHandler();
