import { config } from "@vot.js/shared";
import { concatenateChunks } from "googlevideo/utils";
import {
  getMseBridgeSourceLanguage,
  MSE_BRIDGE_HEARTBEAT_MS,
  type MseBridgeMessage,
} from "#audioDownloader/bridge/protocol.ts";
import type { AudioChunk } from "#audioDownloader/core/chunks.ts";
import {
  type CapturedEvent,
  installMediaSourceProxy,
  type MseWindow,
  readAudioTrack,
  readTrackList,
  STORE_KEY,
  waitFor,
  type YouTubePlayer,
} from "#audioDownloader/strategies/mse/capture.ts";
import {
  audioLanguageMatches,
  getYouTubeAudioConstraints,
  normalizeYouTubeAudioLanguage,
  resolveYouTubeAudioPreference,
  type YouTubeAudioPreference,
} from "#audioDownloader/youtube/selection.ts";
import { getCurrentAudioTrackContext } from "#audioDownloader/youtube/tracks.ts";
import debug from "#utils/debug.ts";
import { isAbortError, toErrorMessage } from "#utils/errors.ts";

function matchesPreference(
  track: ReturnType<typeof readAudioTrack>,
  preference: YouTubeAudioPreference,
  requested: string,
  videoId: string,
): boolean {
  if (requested) {
    // untagged appends still have to pass the multi-track checks
    if (!track.language && !track.role) return true;
    if (
      requested.includes("-") &&
      track.language === requested &&
      preference.language !== requested
    )
      return true;
  }
  if (track.videoId !== videoId) return false;
  if (preference.source === "original" && track.role === "other") return false;
  if (preference.trackId)
    return track.trackId?.toLowerCase() === preference.trackId.toLowerCase();
  if (preference.source === "original" && track.role !== "original")
    return false;
  return !preference.language || track.language === preference.language;
}

export function readAudioConstraints(
  targetWindow: MseWindow,
  videoId: string,
  requested: string,
  formats = getCurrentAudioTrackContext(targetWindow, videoId),
) {
  const tracks = readTrackList(
    targetWindow.document.querySelector?.<YouTubePlayer>("#movie_player"),
  );
  return getYouTubeAudioConstraints(formats, requested, {
    runtimeLanguages: tracks.videoId === videoId ? tracks.available : [],
  });
}

async function getPlayer(
  targetWindow: Window,
  signal: AbortSignal,
): Promise<YouTubePlayer> {
  return await waitFor(
    () => {
      const player =
        targetWindow.document.querySelector<YouTubePlayer>("#movie_player");
      return player &&
        typeof player.playVideo === "function" &&
        typeof player.mute === "function" &&
        typeof player.seekTo === "function"
        ? player
        : null;
    },
    30_000,
    "MSE player wait",
    signal,
  );
}

export function createAudioChunkStream(
  targetWindow: MseWindow,
  videoId: string,
  signal: AbortSignal,
  message: MseBridgeMessage,
  onProgress?: () => void,
): ReadableStream<AudioChunk> {
  let cleanup = () => {};
  let finished = false;
  const cancellation = new AbortController();
  // keep the caller signal around, `signal` is swapped for the internal one
  const callerSignal = signal;
  // AbortSignal.any is unavailable in Firefox 106.
  const forwardAbort = () => cancellation.abort(callerSignal.reason);
  if (callerSignal.aborted) forwardAbort();
  else callerSignal.addEventListener("abort", forwardAbort, { once: true });
  signal = cancellation.signal;

  return new ReadableStream({
    async start(controller) {
      let stopMse = () => {};
      const fail = (error: unknown) => {
        if (finished) return;
        finished = true;
        cleanup();
        controller.error(error);
      };
      const onAbort = () => fail(signal.reason);
      cleanup = () => {
        stopMse();
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const onMseError = (error: unknown) => {
        if (finished) return;
        stopMse();
        fail(signal.aborted ? signal.reason : error);
      };
      try {
        signal.throwIfAborted();
        debug.log("Audio downloader. MSE iframe stream started", { videoId });
        const player = await getPlayer(targetWindow, signal);
        signal.throwIfAborted();
        // the watch page owns the whole inventory; the embed may see one client
        const requested = normalizeYouTubeAudioLanguage(
          message.audioLanguage ?? getMseBridgeSourceLanguage(message),
        );
        const watchPage = message.audioConstraints;
        const constraints = requested
          ? readAudioConstraints(targetWindow, videoId, requested)
          : undefined;
        let requiresConfirmation =
          constraints?.requiresConfirmation || watchPage?.requiresConfirmation;
        let exactVariantAvailable =
          constraints?.exactVariantAvailable ||
          watchPage?.exactVariantAvailable;
        debug.log("Audio downloader. MSE player found", { videoId });
        try {
          player.loadVideoById?.(videoId);
        } catch {
          // Fall back to the video already cued by the embed URL.
        }
        player.mute();
        player.playVideo();

        const getPlayerState = () => {
          try {
            return player.getPlayerState?.() ?? null;
          } catch {
            return null;
          }
        };
        const listVideos = () => [
          ...targetWindow.document.querySelectorAll("video"),
        ];
        let readyVideo: HTMLVideoElement;
        let playReject: string | null = null;
        try {
          readyVideo = await waitFor(
            () => {
              // YT states: -1 unstarted, 0 ended, 1 playing, 2 paused,
              // 3 buffering, 5 cued. Re-press play while cued or paused:
              // the initial playVideo() is easily dropped before the player
              // is ready or blocked without user activation.
              const videos = listVideos();
              const state = getPlayerState();
              if (
                videos.length > 0 &&
                (state === 5 || state === 2 || state === -1)
              ) {
                try {
                  if (state === -1) player.loadVideoById?.(videoId);
                  player.playVideo();
                } catch {
                  // Play retries are best-effort only.
                }
                // Probe the element directly: a rejected play() (e.g.
                // NotAllowedError) proves autoplay blocking by the browser.
                const element = videos[0];
                try {
                  element.muted = true;
                  element.play().catch((playError: unknown) => {
                    playReject ??=
                      playError instanceof Error
                        ? playError.name
                        : toErrorMessage(playError);
                  });
                } catch (playError) {
                  playReject ??=
                    playError instanceof Error
                      ? playError.name
                      : toErrorMessage(playError);
                }
              }
              return (
                videos.find((video) => video.readyState >= 3) ??
                (state === 1 && videos.length > 0 ? videos[0] : null)
              );
            },
            15_000,
            "MSE media wait",
            signal,
          );
        } catch (error) {
          signal.throwIfAborted();
          if (isAbortError(error)) throw error;
          const videos = listVideos();
          const video = videos[0];
          // The proxy is installed at handler init, so captures collected
          // before/during the wait are visible here even though pick()
          // runs later.
          const earlyStore = targetWindow[STORE_KEY];
          const earlyNewest = earlyStore?.captures.at(-1);
          throw new Error(
            `Audio downloader. MSE media wait timed out (videos: ${videos.length}, ` +
              `readyState: ${video?.readyState ?? "none"}, ` +
              `playerState: ${getPlayerState() ?? "unknown"}, paused: ${video?.paused ?? "unknown"}, ` +
              `networkState: ${video?.networkState ?? "none"}, buffered: ${video?.buffered.length ?? "none"}, ` +
              `hasSrc: ${Boolean(video?.currentSrc)}, mediaError: ${video?.error?.code ?? "none"}, ` +
              `playReject: ${playReject ?? "none"}, ` +
              `captures: ${earlyStore?.captures.length ?? "none"}, ` +
              `newestMS: ${earlyNewest?.mediaSource.readyState ?? "none"})`,
            { cause: error },
          );
        }
        signal.throwIfAborted();
        debug.log("Audio downloader. MSE media ready", {
          videoId,
          readyState: readyVideo.readyState,
          playerState: getPlayerState(),
          playReject,
        });
        try {
          readyVideo.playbackRate = 2;
        } catch {
          // Playback rate boost is best-effort only.
        }

        const store = installMediaSourceProxy(targetWindow);
        let capture = await store.pick(signal);
        signal.throwIfAborted();
        let unconfirmedAppend = false;
        let fallbackAppend = false;
        let preference = message.audioPreference;
        const observed = new Map<string, ReturnType<typeof readAudioTrack>>();
        const checkTrack = (captured?: ReturnType<typeof readAudioTrack>) => {
          // rescan player formats before releasing bytes, not on every append
          const formats = captured
            ? []
            : getCurrentAudioTrackContext(targetWindow, videoId);
          if (captured) {
            const { videoId, trackId, language, role } = captured;
            observed.set(
              JSON.stringify([videoId, trackId, language, role]),
              captured,
            );
          } else {
            // iframe autoplay isn't a user choice, but late original metadata still counts
            const local = resolveYouTubeAudioPreference(
              formats,
              undefined,
              requested,
            );
            if (
              local?.source === "original" &&
              (preference?.source !== "original" || !preference.trackId)
            )
              preference = local;
            preference ??= local;
          }
          if (preference && (!requested || preference.source !== "default")) {
            for (const track of observed.values()) {
              if (!matchesPreference(track, preference, requested, videoId))
                throw new Error(
                  "Audio downloader. MSE preferred audio track could not be verified",
                );
            }
          }
          if (!requested) return;
          const track = captured ?? readAudioTrack(targetWindow);
          const fallback = Boolean(
            track.language && track.language !== requested,
          );
          if (captured) {
            unconfirmedAppend ||= !track.language || !track.videoId;
            fallbackAppend ||= fallback;
          }
          const latest = getYouTubeAudioConstraints(formats, requested, {
            runtimeLanguages: track.available,
          });
          requiresConfirmation ||= latest.requiresConfirmation;
          exactVariantAvailable ||=
            latest.exactVariantAvailable ||
            (requested.includes("-") && track.language === requested);
          if (
            (track.videoId && track.videoId !== videoId) ||
            (track.language &&
              !audioLanguageMatches(track.language, requested)) ||
            (exactVariantAvailable && (fallback || fallbackAppend)) ||
            (requiresConfirmation && unconfirmedAppend)
          ) {
            throw new Error(
              "Audio downloader. MSE audio track could not be verified",
            );
          }
        };
        checkTrack();
        debug.log("Audio downloader. MSE capture picked", {
          videoId,
          captures: store.captures.length,
          readyState: capture.mediaSource.readyState,
        });
        let removeCaptureListener = () => {};
        let pending: Uint8Array[] = [];
        let pendingSize = 0;
        let totalSize = 0;
        let seekTimeout: ReturnType<typeof setTimeout> | undefined;
        let lastProgressAt = 0;

        const enqueuePendingChunk = (isLastChunk: boolean) => {
          checkTrack();
          const size = pendingSize;
          controller.enqueue({
            buffer: concatenateChunks(pending),
            isLastChunk,
          });
          debug.log("Audio downloader. MSE chunk enqueued", {
            videoId,
            size,
            isLastChunk,
            totalSize,
          });
          pending = [];
          pendingSize = 0;
        };
        const close = () => {
          if (finished) return;
          if (totalSize === 0) {
            debug.error("Audio downloader. MSE empty stream", { videoId });
            onMseError(new Error("Audio downloader. Empty MSE stream"));
          } else {
            debug.log("Audio downloader. MSE stream finished", {
              videoId,
              totalSize,
            });
            enqueuePendingChunk(true);
            finished = true;
            controller.close();
            cleanup();
          }
        };
        let firstAppendLogged = false;
        const onCapturedEvent = (event: CapturedEvent) => {
          if (finished) return;
          try {
            if (event.type === "end") {
              debug.log("Audio downloader. MSE end of stream", {
                videoId,
                totalSize,
                pendingSize,
              });
              close();
              return;
            }
            if (event.type === "close") {
              debug.error("Audio downloader. MSE source closed", {
                videoId,
                totalSize,
              });
              onMseError(new Error("Audio downloader. MSE source closed"));
              return;
            }

            checkTrack(event.track);
            if (!firstAppendLogged) {
              firstAppendLogged = true;
              debug.log("Audio downloader. MSE first audio append", {
                videoId,
                size: event.buffer.byteLength,
              });
            }
            pending.push(event.buffer);
            pendingSize += event.buffer.byteLength;
            totalSize += event.buffer.byteLength;
            if (pendingSize >= config.minChunkSize) {
              enqueuePendingChunk(false);
            } else if (
              pendingSize >= config.minChunkSize / 2 &&
              performance.now() - lastProgressAt >= MSE_BRIDGE_HEARTBEAT_MS
            ) {
              // Half a chunk is buffered but no full chunk yet: ping the
              // main world so it extends the message timeout. Chunk sizes
              // stay strictly bound to config.minChunkSize.
              lastProgressAt = performance.now();
              debug.log("Audio downloader. MSE progress ping", {
                videoId,
                pendingSize,
                totalSize,
              });
              onProgress?.();
            }

            if (finished) return;
            const { buffered } = event.sourceBuffer;
            const bufferedEnd =
              buffered.length > 0
                ? Math.floor(buffered.end(buffered.length - 1))
                : 0;
            clearTimeout(seekTimeout);
            if (bufferedEnd > 0) {
              seekTimeout = setTimeout(() => {
                try {
                  player.seekTo(bufferedEnd, true);
                } catch (error) {
                  onMseError(error);
                }
              }, 1000);
            }
          } catch (error) {
            onMseError(error);
          }
        };
        let stopCapture = () => {};
        stopMse = () => {
          clearTimeout(seekTimeout);
          stopCapture();
          removeCaptureListener();
        };
        stopCapture = capture.listen(onCapturedEvent);
        // listen() replays queued events before returning its unsubscribe.
        if (finished) {
          stopCapture();
          return;
        }
        removeCaptureListener = store.onCapture((nextCapture) => {
          if (finished) return;
          try {
            stopCapture();
            capture = nextCapture;
            stopCapture = capture.listen(onCapturedEvent);
            if (finished) stopCapture();
          } catch (error) {
            onMseError(error);
          }
        });
        if (finished) removeCaptureListener();
      } catch (error) {
        debug.error("Audio downloader. MSE iframe stream failed", {
          videoId,
          error: toErrorMessage(error),
        });
        onMseError(error);
      }
    },
    cancel(reason) {
      finished = true;
      cancellation.abort(reason);
      cleanup();
    },
  });
}
