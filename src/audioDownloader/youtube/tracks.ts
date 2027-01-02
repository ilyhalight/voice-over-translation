import type {
  WebAbrWindow,
  WebEmbeddedFormat,
  WebEmbeddedPlayerResponse,
  YouTubePagePlayer,
} from "#audioDownloader/youtube/player.ts";
import {
  getPlayerFormats,
  getYouTubeRuntimeAudioTrack,
} from "#audioDownloader/youtube/selection.ts";

export function getCurrentAudioTrackContext(
  targetWindow: WebAbrWindow,
  videoId: string,
): WebEmbeddedFormat[] {
  const formats: WebEmbeddedFormat[] = [];
  let initial: WebEmbeddedPlayerResponse | undefined;
  try {
    initial = targetWindow.ytInitialPlayerResponse;
    if (initial?.videoDetails?.videoId === videoId) {
      formats.push(...getPlayerFormats(initial));
    }
  } catch {}
  try {
    const player =
      targetWindow.document.querySelector<
        YouTubePagePlayer<WebEmbeddedPlayerResponse>
      >("#movie_player");
    const live = player?.getPlayerResponse?.();
    if (live && live !== initial && live.videoDetails?.videoId === videoId) {
      formats.push(...getPlayerFormats(live));
    }
  } catch {
    // the native player isn't visible in every realm
  }
  return formats;
}

function getCurrentPagePlayer(
  targetWindow: WebAbrWindow,
  videoId: string,
): YouTubePagePlayer<WebEmbeddedPlayerResponse> | undefined {
  const player =
    targetWindow.document.querySelector<
      YouTubePagePlayer<WebEmbeddedPlayerResponse>
    >("#movie_player");
  const currentId =
    player?.getVideoData?.()?.video_id ||
    player?.getPlayerResponse?.()?.videoDetails?.videoId;
  return currentId === videoId ? player : undefined;
}

export function getActiveYouTubeAudioTrack(
  targetWindow: WebAbrWindow,
  videoId: string,
): unknown {
  try {
    return getCurrentPagePlayer(targetWindow, videoId)?.getAudioTrack?.();
  } catch {
    // don't use a previous video's track while the player is loading
  }
}

// one entry per track the player knows about, including tracks without a
// format the clients return
export function getAvailableYouTubeAudioTrackLanguages(
  targetWindow: WebAbrWindow,
  videoId: string,
): string[] {
  try {
    const tracks = getCurrentPagePlayer(
      targetWindow,
      videoId,
    )?.getAvailableAudioTracks?.();
    if (!Array.isArray(tracks)) return [];
    return [
      ...new Set(
        tracks
          .map((track) => getYouTubeRuntimeAudioTrack(track)?.language)
          .filter((language) => Boolean(language)),
      ),
    ];
  } catch {
    return [];
  }
}
