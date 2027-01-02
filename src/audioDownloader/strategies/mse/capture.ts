import { toLocalUint8Array } from "#audioDownloader/core/chunks.ts";
import type {
  WebEmbeddedPlayerResponse,
  YouTubePagePlayer,
} from "#audioDownloader/youtube/player.ts";
import {
  getYouTubeAudioRole,
  getYouTubeRuntimeAudioTrack,
} from "#audioDownloader/youtube/selection.ts";
import { isAbortError } from "#utils/errors.ts";

export const STORE_KEY = "__VOT_MSE_CAPTURE_STORE__";

/** the embed player plus the playback controls MSE drives */
export type YouTubePlayer = YouTubePagePlayer<WebEmbeddedPlayerResponse> & {
  loadVideoById?: (videoId: string) => void;
  playVideo: () => void;
  mute: () => void;
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
  getPlayerState?: () => number;
};

export type MseWindow = Window & {
  ytInitialPlayerResponse?: WebEmbeddedPlayerResponse;
  ManagedMediaSource?: typeof MediaSource;
  [STORE_KEY]?: MseCaptureStore;
};

function readPlayerValue<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    // optional player methods can throw while the embed is loading
    return undefined;
  }
}

export function readTrackList(player?: YouTubePlayer | null) {
  const videoId =
    readPlayerValue(() => player?.getVideoData?.()?.video_id) ||
    readPlayerValue(() => player?.getPlayerResponse?.()?.videoDetails?.videoId);
  const tracks =
    readPlayerValue(() => player?.getAvailableAudioTracks?.()) ??
    readPlayerValue(() => player?.getAudioTrackList?.());
  return {
    videoId,
    available: Array.isArray(tracks)
      ? tracks.map(
          (track) => getYouTubeRuntimeAudioTrack(track)?.language ?? "",
        )
      : [],
  };
}

export function readAudioTrack(targetWindow: MseWindow) {
  const player =
    targetWindow.document.querySelector<YouTubePlayer>("#movie_player");
  const current = readPlayerValue(() => player?.getAudioTrack?.());
  const xtags = readPlayerValue(() => current?.getXtags?.() || current?.xtags);
  return {
    ...readTrackList(player),
    ...getYouTubeRuntimeAudioTrack(current),
    role: xtags ? getYouTubeAudioRole({ xtags }) : undefined,
  };
}

export type CapturedEvent =
  | {
      type: "append";
      buffer: Uint8Array;
      sourceBuffer: SourceBuffer;
      track: ReturnType<typeof readAudioTrack>;
    }
  | { type: "end" }
  | { type: "close" };

export function waitFor<T>(
  getValue: () => T | null,
  timeoutMs: number,
  label: string,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearInterval(interval);
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    const check = (): boolean => {
      try {
        const value = getValue();
        if (!value) return false;
        cleanup();
        resolve(value);
      } catch (error) {
        cleanup();
        reject(error);
      }
      return true;
    };
    const interval = setInterval(check, 100);
    // Hidden tabs throttle the 100 ms interval to >=1 s (or 1/min under
    // intensive throttling), so the timeout can fire before a single poll ran.
    const timeout = setTimeout(() => {
      if (check()) return;
      cleanup();
      reject(new Error(`Audio downloader. ${label} timed out`));
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else check();
  });
}

export class CapturedMediaSource {
  readonly mediaSource: MediaSource;
  readonly createdAt = performance.now();
  private readonly queuedEvents: CapturedEvent[] = [];
  private readonly listeners = new Set<(event: CapturedEvent) => void>();

  constructor(
    mediaSource: MediaSource,
    private readonly targetWindow: MseWindow,
  ) {
    this.mediaSource = mediaSource;
    const addSourceBuffer = mediaSource.addSourceBuffer;
    mediaSource.addSourceBuffer = new Proxy(addSourceBuffer, {
      apply: (target, thisArg, args: [string]) => {
        const sourceBuffer = Reflect.apply(target, thisArg, args);
        if (args[0].includes("audio/webm")) this.capture(sourceBuffer);
        return sourceBuffer;
      },
    });

    const endOfStream = mediaSource.endOfStream;
    mediaSource.endOfStream = new Proxy(endOfStream, {
      apply: (target, thisArg, args) => {
        const result = Reflect.apply(target, thisArg, args);
        this.emit({ type: "end" });
        return result;
      },
    });
    mediaSource.addEventListener("sourceclose", () =>
      this.emit({ type: "close" }),
    );
  }

  get isReady(): boolean {
    return this.mediaSource.readyState === "open";
  }

  listen(listener: (event: CapturedEvent) => void): () => void {
    this.listeners.add(listener);
    try {
      for (const event of this.queuedEvents.splice(0)) listener(event);
    } catch (error) {
      this.listeners.delete(listener);
      throw error;
    }
    return () => this.listeners.delete(listener);
  }

  private capture(sourceBuffer: SourceBuffer): void {
    const appendBuffer = sourceBuffer.appendBuffer;
    sourceBuffer.appendBuffer = new Proxy(appendBuffer, {
      apply: (target, thisArg, args: [BufferSource]) => {
        const input = args[0];
        const copy = toLocalUint8Array(input);
        // listen() can replay this append seconds later, after a track switch
        const track = readAudioTrack(this.targetWindow);
        const result = Reflect.apply(target, thisArg, args);
        this.emit({ type: "append", buffer: copy, sourceBuffer, track });
        return result;
      },
    });
  }

  private emit(event: CapturedEvent): void {
    if (this.listeners.size === 0) this.queuedEvents.push(event);
    for (const listener of this.listeners) listener(event);
  }
}

export class MseCaptureStore {
  readonly captures: CapturedMediaSource[] = [];
  private readonly listeners = new Set<
    (capture: CapturedMediaSource) => void
  >();

  add(mediaSource: MediaSource, targetWindow: MseWindow): void {
    const capture = new CapturedMediaSource(mediaSource, targetWindow);
    this.captures.push(capture);
    for (const listener of this.listeners) listener(capture);
  }

  async pick(signal: AbortSignal): Promise<CapturedMediaSource> {
    try {
      return await waitFor(
        () => {
          const capture = this.captures.at(-1);
          return capture?.isReady &&
            performance.now() - capture.createdAt >= 4_000
            ? capture
            : null;
        },
        10_000,
        "MSE capture wait",
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (isAbortError(error)) throw error;
      const newest = this.captures.at(-1);
      throw new Error(
        `Audio downloader. MSE capture wait timed out (captures: ${this.captures.length}, ` +
          `newestReady: ${newest?.isReady ?? "none"})`,
        { cause: error },
      );
    }
  }

  onCapture(listener: (capture: CapturedMediaSource) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export function installMediaSourceProxy(
  targetWindow: MseWindow,
): MseCaptureStore {
  if (targetWindow[STORE_KEY]) return targetWindow[STORE_KEY];

  const store = new MseCaptureStore();
  const key = targetWindow.ManagedMediaSource
    ? "ManagedMediaSource"
    : "MediaSource";
  const MediaSourceConstructor = targetWindow[key];
  if (!MediaSourceConstructor) throw new Error("MediaSource is not available");

  // Subclassing survives Firefox quirks with Proxy-constructed DOM
  // classes; instanceof checks and the prototype chain stay intact.
  class ProxiedMediaSource extends MediaSourceConstructor {
    constructor() {
      super();
      // The union base type confuses structural typing; the runtime
      // instance is a genuine MediaSource.
      store.add(this as unknown as MediaSource, targetWindow);
    }
  }
  targetWindow[key] = ProxiedMediaSource;
  targetWindow[STORE_KEY] = store;
  return store;
}
