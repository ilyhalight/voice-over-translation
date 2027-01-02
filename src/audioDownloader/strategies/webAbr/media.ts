import { config } from "@vot.js/shared";
import { concatenateChunks } from "googlevideo/utils";
import { isAbortError, toErrorMessage } from "#utils/errors.ts";
import {
  createAbortableDelay,
  createTimeoutSignal,
} from "../../../utils/abort";
import debug from "../../../utils/debug";
import {
  type AudioChunk,
  AudioChunkBatcher,
  toLocalUint8Array,
} from "../../core/chunks";

const MEDIA_RANGE_SIZES = [60_000, 80_000, 150_000, 330_000, 460_000];
const MEDIA_REQUEST_TIMEOUT_MS = 15_000;
const MEDIA_STREAM_READ_TIMEOUT_MS = 25_000;

export function buildMediaRanges(
  contentLength: number,
): { start: number; end: number }[] {
  if (!Number.isInteger(contentLength) || contentLength < 1) return [];
  const ranges: { start: number; end: number }[] = [];
  let start = 0;
  let sizeIndex = 0;
  while (start < contentLength) {
    const size = MEDIA_RANGE_SIZES[sizeIndex] ?? MEDIA_RANGE_SIZES.at(-1) ?? 1;
    const end = Math.min(contentLength - 1, start + size - 1);
    ranges.push({ start, end });
    start = end + 1;
    if (sizeIndex < MEDIA_RANGE_SIZES.length - 1) sizeIndex++;
  }
  return ranges;
}

// a timeout must not look like a caller cancel, the downloader treats
// AbortError as an abort and skips the remaining strategies
async function withMediaTimeout<T>(
  label: string,
  signal: AbortSignal,
  run: (timeoutSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = createTimeoutSignal(MEDIA_REQUEST_TIMEOUT_MS, signal);
  try {
    return await run(timeout.signal);
  } catch (error) {
    if (signal.aborted || !isAbortError(error)) throw error;
    throw new Error(
      `Audio downloader. web ABR ${label} timed out after ${MEDIA_REQUEST_TIMEOUT_MS}ms`,
      { cause: error },
    );
  } finally {
    timeout.cleanup();
  }
}

async function readStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const timeout = createTimeoutSignal(MEDIA_STREAM_READ_TIMEOUT_MS, signal);
  let detach = () => {};
  const stalled = new Promise<never>((_, reject) => {
    const onAbort = () => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      reject(
        new Error(
          `Audio downloader. web ABR stream stalled for ${MEDIA_STREAM_READ_TIMEOUT_MS}ms`,
        ),
      );
    };
    if (timeout.signal.aborted) onAbort();
    else {
      timeout.signal.addEventListener("abort", onAbort, { once: true });
      detach = () => timeout.signal.removeEventListener("abort", onAbort);
    }
  });
  try {
    return await Promise.race([reader.read(), stalled]);
  } finally {
    detach();
    timeout.cleanup();
  }
}

// a big range on a slow link keeps progressing for minutes, so only the
// header wait is bounded, each body read gets its own inactivity timeout
async function* readMediaChunks(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (!body) throw new Error("Audio downloader. Media body is unavailable");
  const reader = body.getReader();
  let finished = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await readStreamChunk(reader, signal);
      if (done) {
        finished = true;
        return;
      }
      if (!value?.byteLength) continue;
      // a body from another realm can arrive as a foreign typed array
      yield value instanceof Uint8Array ? value : toLocalUint8Array(value);
    }
  } finally {
    // a stalled read stays pending and an early exit leaves bytes unread,
    // cancel in both cases so the body is closed
    if (!finished) {
      try {
        await reader.cancel();
      } catch {}
    }
    try {
      reader.releaseLock();
    } catch {}
  }
}

export async function probeContentLength(
  targetWindow: Window,
  streamUrl: string,
  signal: AbortSignal,
): Promise<number> {
  const url = new URL(streamUrl);
  url.searchParams.set("range", "0-0");
  url.searchParams.delete("ump");
  const response = await withMediaTimeout(
    "media probe",
    signal,
    (timeoutSignal) => targetWindow.fetch(url, { signal: timeoutSignal }),
  );
  if (!response.ok) {
    throw new Error(
      `Audio downloader. web ABR media probe failed (${response.status})`,
    );
  }
  const total = Number(
    /\/(\d+)\s*$/.exec(response.headers.get("content-range") ?? "")?.[1],
  );
  if (Number.isNaN(total) || total <= 0) {
    throw new Error("Audio downloader. web ABR content length unknown");
  }
  return total;
}

type MediaRange = { start: number; end: number };
type MediaUrlState = {
  value: string;
  refreshPromise: Promise<string> | null;
  version: number;
};
type RequestNumberRef = { value: number };
const WEB_ABR_TRANSPORTS = [
  "parallel_4",
  "4mb",
  "parallel_8",
  "8mb",
  "parallel_2",
  "2mb",
  "stream",
  "original",
] as const;

type WebAbrTransport = (typeof WEB_ABR_TRANSPORTS)[number];

function makeFixedRanges(
  contentLength: number,
  chunkSize: number,
): MediaRange[] {
  const ranges: MediaRange[] = [];
  for (let start = 0; start < contentLength; start += chunkSize) {
    ranges.push({
      start,
      end: Math.min(contentLength - 1, start + chunkSize - 1),
    });
  }
  return ranges;
}

const WEB_ABR_RANGE_MAX_ATTEMPTS = 10;
const WEB_ABR_RANGE_REFRESH_EVERY_FAILURES = 2;
const WEB_ABR_RANGE_RETRY_BASE_DELAY_MS = 250;
const WEB_ABR_RANGE_RETRY_MAX_DELAY_MS = 1500;

// Permanent media HTTP statuses cannot be recovered by retrying the same signed
// URL or by cycling the transport matrix, so the outer client/strategy fallback
// must take over. 408/425/429/5xx and network errors stay retryable.
const WEB_ABR_FATAL_MEDIA_STATUSES = new Set([401, 403, 404, 410]);

class MediaHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "MediaHttpError";
  }
}

function isFatalMediaError(error: unknown): boolean {
  return (
    error instanceof MediaHttpError &&
    WEB_ABR_FATAL_MEDIA_STATUSES.has(error.status)
  );
}

async function refreshMediaUrl(
  urlState: MediaUrlState,
  refreshUrl: () => Promise<string>,
  reason: unknown = null,
): Promise<string> {
  if (!urlState.refreshPromise) {
    const previousUrl = urlState.value;
    const previousVersion = urlState.version ?? 0;
    urlState.refreshPromise = Promise.resolve()
      .then(() => refreshUrl())
      .then((nextUrl) => {
        if (typeof nextUrl !== "string" || !nextUrl) {
          throw new Error("Audio downloader. Failed to refresh media URL");
        }
        urlState.value = nextUrl;
        urlState.version = previousVersion + 1;
        debug.log("Audio downloader. web ABR media URL refresh applied", {
          reason,
          version: urlState.version,
          urlChanged: nextUrl !== previousUrl,
        });
        return nextUrl;
      })
      .finally(() => {
        urlState.refreshPromise = null;
      });
  }
  return await urlState.refreshPromise;
}

async function fetchMediaRange(
  targetWindow: Window,
  urlState: MediaUrlState,
  start: number,
  end: number,
  signal: AbortSignal,
  refreshUrl: () => Promise<string>,
  requestNumberRef: RequestNumberRef,
): Promise<Uint8Array> {
  let lastError: unknown;
  let refreshedFatal = false;
  for (let attempt = 0; attempt < WEB_ABR_RANGE_MAX_ATTEMPTS; attempt++) {
    signal.throwIfAborted();
    // If another failed range is already refreshing the signed media URL,
    // wait for that refresh before starting this retry. This keeps every retry
    // on the newest URL without restarting ranges that already succeeded.
    const pendingRefresh = urlState.refreshPromise;
    if (attempt > 0 && pendingRefresh) {
      try {
        await pendingRefresh;
      } catch {
        // that refresh failed, this attempt still retries with the current url
      }
    }
    try {
      const urlVersion = urlState.version ?? 0;
      const url = new URL(urlState.value);
      url.searchParams.set("range", `${start}-${end}`);
      url.searchParams.set("rn", String(++requestNumberRef.value));
      url.searchParams.delete("ump");
      const response = await withMediaTimeout(
        "media request",
        signal,
        (timeoutSignal) =>
          targetWindow.fetch(url, {
            signal: timeoutSignal,
            cache: "no-store",
          }),
      );
      if (!response.ok)
        throw new MediaHttpError(
          response.status,
          `Audio downloader. Media request failed (${response.status}, range ${start}-${end})`,
        );
      // the 15s budget stops at the headers, otherwise a range that is still
      // arriving gets killed and restarted on slow connections
      const parts: Uint8Array[] = [];
      for await (const part of readMediaChunks(response.body, signal)) {
        parts.push(part);
      }
      const bytes = concatenateChunks(parts);
      signal.throwIfAborted();
      if (bytes.byteLength === end - start + 1) {
        if (attempt > 0) {
          debug.log("Audio downloader. web ABR range recovered", {
            range: `${start}-${end}`,
            attempt: attempt + 1,
            maxAttempts: WEB_ABR_RANGE_MAX_ATTEMPTS,
            urlVersion,
          });
        }
        return bytes;
      }
      const redirect = /^\s*(https:\/\/\S+)\s*$/.exec(
        new TextDecoder("ascii").decode(bytes),
      )?.[1];
      if (redirect) {
        const next = new URL(redirect);
        if (!/(?:^|\.)googlevideo\.com$/.test(next.hostname))
          throw new Error("Audio downloader. Invalid media redirect");
        urlState.value = next.toString();
        if (attempt + 1 < WEB_ABR_RANGE_MAX_ATTEMPTS) continue;
      }
      throw new Error(
        `Audio downloader. Incomplete web ABR chunk (${bytes.byteLength}/${end - start + 1}, range ${start}-${end})`,
      );
    } catch (error) {
      signal.throwIfAborted();
      lastError = error;
      const failedAttempt = attempt + 1;
      const fatal = isFatalMediaError(error);
      const hasMoreAttempts = failedAttempt < WEB_ABR_RANGE_MAX_ATTEMPTS;
      // A permanent status still gets one URL refresh (expired signatures look
      // like 403), but a second fatal failure or a failed refresh ends this
      // range so the transport matrix can abort.
      const shouldRefreshUrl =
        hasMoreAttempts &&
        (fatal || failedAttempt % WEB_ABR_RANGE_REFRESH_EVERY_FAILURES === 0);

      debug.log("Audio downloader. web ABR range request failed", {
        range: `${start}-${end}`,
        attempt: failedAttempt,
        maxAttempts: WEB_ABR_RANGE_MAX_ATTEMPTS,
        fatal,
        refreshUrl: shouldRefreshUrl,
        error: toErrorMessage(error),
      });

      if (!hasMoreAttempts) break;
      if (fatal && refreshedFatal) break;

      await createAbortableDelay(
        Math.min(
          WEB_ABR_RANGE_RETRY_BASE_DELAY_MS * failedAttempt,
          WEB_ABR_RANGE_RETRY_MAX_DELAY_MS,
        ),
        signal,
      );

      if (shouldRefreshUrl) {
        try {
          await refreshMediaUrl(urlState, refreshUrl, {
            range: `${start}-${end}`,
            failedAttempt,
          });
          if (fatal) refreshedFatal = true;
          debug.log(
            "Audio downloader. web ABR media URL refreshed for range retry",
            {
              range: `${start}-${end}`,
              nextAttempt: failedAttempt + 1,
              urlVersion: urlState.version ?? 0,
            },
          );
        } catch (refreshError) {
          signal.throwIfAborted();
          debug.log("Audio downloader. web ABR media URL refresh failed", {
            range: `${start}-${end}`,
            nextAttempt: failedAttempt + 1,
            error:
              refreshError instanceof Error
                ? refreshError.message
                : String(refreshError),
          });
          // Keep the fatal HTTP error as lastError so the transport matrix
          // aborts instead of retrying a permanent failure.
          if (fatal) break;
          lastError = refreshError;
        }
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Audio downloader. Media range failed");
}

// one grouping path for stream reads and already ordered range bytes; the
// batcher keeps one chunk pending so only the real tail is marked as last
async function* batchAudioChunks(
  parts: AsyncIterable<Uint8Array>,
): AsyncGenerator<AudioChunk> {
  const batcher = new AudioChunkBatcher(config.minChunkSize);
  for await (const part of parts) {
    const ready = batcher.push(part);
    if (ready) yield { buffer: ready, isLastChunk: false };
  }

  const tail = batcher.flushTail();
  if (tail) yield { buffer: tail, isLastChunk: false };

  const finalChunk = batcher.readyChunk;
  if (!finalChunk?.byteLength) {
    throw new Error("Audio downloader. Stream ended without audio data");
  }
  yield { buffer: finalChunk, isLastChunk: true };
}

async function* fetchRangePartsSequential(
  targetWindow: Window,
  streamUrl: string,
  signal: AbortSignal,
  refreshUrl: () => Promise<string>,
  ranges: MediaRange[],
): AsyncGenerator<Uint8Array> {
  const urlState: MediaUrlState = {
    value: streamUrl,
    refreshPromise: null,
    version: 0,
  };
  const requestNumberRef: RequestNumberRef = { value: 0 };
  for (const { start, end } of ranges) {
    yield await fetchMediaRange(
      targetWindow,
      urlState,
      start,
      end,
      signal,
      refreshUrl,
      requestNumberRef,
    );
  }
}

async function* fetchRangePartsParallel(
  targetWindow: Window,
  streamUrl: string,
  contentLength: number,
  signal: AbortSignal,
  refreshUrl: () => Promise<string>,
  concurrency: number,
): AsyncGenerator<Uint8Array> {
  const ranges = makeFixedRanges(contentLength, 4 * 1024 * 1024);
  const urlState: MediaUrlState = {
    value: streamUrl,
    refreshPromise: null,
    version: 0,
  };
  const requestNumberRef: RequestNumberRef = { value: 0 };

  for (let index = 0; index < ranges.length; index += concurrency) {
    signal.throwIfAborted();
    const batch = ranges.slice(index, index + concurrency);
    const buffers = await Promise.all(
      batch.map(({ start, end }) =>
        fetchMediaRange(
          targetWindow,
          urlState,
          start,
          end,
          signal,
          refreshUrl,
          requestNumberRef,
        ),
      ),
    );
    for (const buffer of buffers) yield buffer;
  }
}

async function* fetchStreamParts(
  targetWindow: Window,
  streamUrl: string,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const url = new URL(streamUrl);
  url.searchParams.delete("range");
  url.searchParams.delete("rn");
  url.searchParams.delete("ump");
  const response = await withMediaTimeout(
    "stream request",
    signal,
    (timeoutSignal) => targetWindow.fetch(url, { signal: timeoutSignal }),
  );
  if (!response.ok)
    throw new Error(
      `Audio downloader. Stream request failed (${response.status})`,
    );
  yield* readMediaChunks(response.body, signal);
}

function transportMediaParts(
  targetWindow: Window,
  transport: WebAbrTransport,
  streamUrl: string,
  contentLength: number,
  signal: AbortSignal,
  refreshUrl: () => Promise<string>,
): AsyncGenerator<Uint8Array> {
  switch (transport) {
    case "parallel_4":
      return fetchRangePartsParallel(
        targetWindow,
        streamUrl,
        contentLength,
        signal,
        refreshUrl,
        4,
      );
    case "parallel_2":
      return fetchRangePartsParallel(
        targetWindow,
        streamUrl,
        contentLength,
        signal,
        refreshUrl,
        2,
      );
    case "parallel_8":
      return fetchRangePartsParallel(
        targetWindow,
        streamUrl,
        contentLength,
        signal,
        refreshUrl,
        8,
      );
    case "stream":
      return fetchStreamParts(targetWindow, streamUrl, signal);
    case "8mb":
      return fetchRangePartsSequential(
        targetWindow,
        streamUrl,
        signal,
        refreshUrl,
        makeFixedRanges(contentLength, 8 * 1024 * 1024),
      );
    case "4mb":
      return fetchRangePartsSequential(
        targetWindow,
        streamUrl,
        signal,
        refreshUrl,
        makeFixedRanges(contentLength, 4 * 1024 * 1024),
      );
    case "2mb":
      return fetchRangePartsSequential(
        targetWindow,
        streamUrl,
        signal,
        refreshUrl,
        makeFixedRanges(contentLength, 2 * 1024 * 1024),
      );
    case "original":
      return fetchRangePartsSequential(
        targetWindow,
        streamUrl,
        signal,
        refreshUrl,
        buildMediaRanges(contentLength),
      );
    default:
      throw new Error(
        `Audio downloader. Unknown web ABR transport: ${transport}`,
      );
  }
}

export async function* downloadMediaRanges(
  targetWindow: Window,
  streamUrl: string,
  contentLength: number,
  signal: AbortSignal,
  refreshUrl: () => Promise<string>,
): AsyncGenerator<AudioChunk> {
  if (!Number.isSafeInteger(contentLength) || contentLength < 1)
    throw new Error("Audio downloader. Invalid media content length");

  // Start with parallel_4 and move forward through the fallback list.
  const transports = [...WEB_ABR_TRANSPORTS];
  debug.log("Audio downloader. web ABR transport order", {
    transports,
    bufferBeforeEmit: true,
  });

  let lastError: unknown;
  for (const transport of transports) {
    signal.throwIfAborted();
    const startedAt = performance.now();
    try {
      debug.log("Audio downloader. web ABR transport started", {
        transport,
        contentLength,
        bufferBeforeEmit: true,
      });

      // Do not expose any audio to the outer uploader until the selected
      // transport has downloaded the complete source audio successfully.
      // This makes fallback safe even if a transport fails near the end.
      const bufferedChunks: AudioChunk[] = [];
      let downloadedBytes = 0;
      for await (const chunk of batchAudioChunks(
        transportMediaParts(
          targetWindow,
          transport,
          streamUrl,
          contentLength,
          signal,
          refreshUrl,
        ),
      )) {
        if (!chunk?.buffer?.byteLength) {
          throw new Error(
            "Audio downloader. Web ABR transport produced an empty chunk",
          );
        }
        bufferedChunks.push(chunk);
        downloadedBytes += chunk.buffer.byteLength;
      }

      if (downloadedBytes !== contentLength) {
        throw new Error(
          `Audio downloader. Incomplete web ABR download (${downloadedBytes}/${contentLength} bytes)`,
        );
      }
      if (bufferedChunks.length < 1) {
        throw new Error(
          "Audio downloader. Web ABR transport returned no audio chunks",
        );
      }

      // Normalize finalization after the full download is verified.
      for (let index = 0; index < bufferedChunks.length; index++) {
        bufferedChunks[index] = {
          ...bufferedChunks[index],
          isLastChunk: index === bufferedChunks.length - 1,
        };
      }

      debug.log("Audio downloader. web ABR transport fully buffered", {
        transport,
        chunks: bufferedChunks.length,
        downloadedBytes,
        elapsedMs: Math.round(performance.now() - startedAt),
      });

      // Only now make the chunks visible to AudioDownloader/Yandex upload.
      for (const chunk of bufferedChunks) yield chunk;

      debug.log("Audio downloader. web ABR transport finished", {
        transport,
        elapsedMs: Math.round(performance.now() - startedAt),
        bufferBeforeEmit: true,
      });
      return;
    } catch (error) {
      signal.throwIfAborted();
      lastError = error;
      debug.log("Audio downloader. web ABR transport failed", {
        transport,
        emitted: false,
        bufferBeforeEmit: true,
        elapsedMs: Math.round(performance.now() - startedAt),
        error: toErrorMessage(error),
      });
      if (isFatalMediaError(error)) {
        debug.log("Audio downloader. web ABR transport matrix aborted", {
          transport,
          error: toErrorMessage(error),
        });
        throw error;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Audio downloader. All web ABR transports failed");
}
