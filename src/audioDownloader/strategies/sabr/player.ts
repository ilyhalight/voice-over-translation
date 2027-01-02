import {
  N_PATTERN,
  solveYouTubeChallenges,
  validPageValue,
} from "#audioDownloader/youtube/challenges.ts";
import {
  findJsonValueEnd,
  getPlayerUrl,
} from "#audioDownloader/youtube/config.ts";
import { getTopPageWindow } from "#audioDownloader/youtube/page.ts";
import type {
  WebAbrWindow,
  WebEmbeddedPlayerResponse,
  YouTubeConfig,
  YouTubePagePlayer,
} from "#audioDownloader/youtube/player.ts";
import { createTimeoutSignal } from "#utils/abort.ts";
import { isAbortError } from "#utils/errors.ts";

function readInitialPlayerResponseFromDocument(
  targetWindow: WebAbrWindow,
): WebEmbeddedPlayerResponse | undefined {
  let scripts: HTMLScriptElement[] = [];
  try {
    const pageWindow = getTopPageWindow(targetWindow);
    scripts = [
      ...pageWindow.document.querySelectorAll<HTMLScriptElement>(
        "script:not([src])",
      ),
    ];
  } catch {
    return undefined;
  }

  const markers = [
    "ytInitialPlayerResponse =",
    "ytInitialPlayerResponse=",
    'window["ytInitialPlayerResponse"] =',
    "window['ytInitialPlayerResponse'] =",
  ];

  for (const script of scripts) {
    const source = script.textContent ?? "";
    if (!source.includes("ytInitialPlayerResponse")) continue;

    for (const marker of markers) {
      const response = readPlayerResponseMarker(source, marker);
      if (response) return response;
    }
  }

  return undefined;
}

function readPlayerResponseMarker(
  source: string,
  marker: string,
): WebEmbeddedPlayerResponse | undefined {
  let cursor = 0;
  while (cursor < source.length) {
    const markerIndex = source.indexOf(marker, cursor);
    if (markerIndex < 0) break;
    const afterMarker = markerIndex + marker.length;
    const rest = source.slice(afterMarker);
    const start = afterMarker + rest.length - rest.trimStart().length;
    if (source[start] !== "{") {
      cursor = start + 1;
      continue;
    }
    const end = findJsonValueEnd(source, start);
    if (end < 0) break;
    try {
      const value = JSON.parse(
        source.slice(start, end),
      ) as WebEmbeddedPlayerResponse;
      if (value && typeof value === "object") return value;
    } catch {
      // Stale or non-JSON occurrences must not hide later valid responses.
    }
    cursor = end;
  }
  return undefined;
}

function hasNativeStreamingData(value: WebEmbeddedPlayerResponse): boolean {
  return Boolean(
    value.streamingData?.serverAbrStreamingUrl &&
      value.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig
        ?.videoPlaybackUstreamerConfig &&
      value.streamingData?.adaptiveFormats?.length,
  );
}

export function getNativePlayerResponse(
  targetWindow: WebAbrWindow,
  videoId: string,
): WebEmbeddedPlayerResponse | undefined {
  const candidates: WebEmbeddedPlayerResponse[] = [];
  try {
    const pageWindow = getTopPageWindow(targetWindow);
    const moviePlayer =
      pageWindow.document.querySelector<
        YouTubePagePlayer<WebEmbeddedPlayerResponse>
      >("#movie_player");
    if (moviePlayer && typeof moviePlayer.getPlayerResponse === "function") {
      const response = moviePlayer.getPlayerResponse();
      if (response && typeof response === "object") {
        candidates.push(response);
      }
    }
  } catch {}

  try {
    if (targetWindow.ytInitialPlayerResponse) {
      candidates.push(targetWindow.ytInitialPlayerResponse);
    }
  } catch {}

  const documentResponse = readInitialPlayerResponseFromDocument(targetWindow);
  if (documentResponse) candidates.push(documentResponse);

  for (const value of candidates) {
    const responseVideoId = value.videoDetails?.videoId;
    if (responseVideoId && responseVideoId !== videoId) continue;
    if (hasNativeStreamingData(value)) {
      return value;
    }
  }
}

export async function resolveSabrStreamingUrl(
  targetWindow: WebAbrWindow,
  rawUrl: string,
  config: YouTubeConfig,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const url = new URL(rawUrl);
  const n = url.searchParams.get("n") ?? undefined;
  if (!n) return url.toString();

  const playerUrl = getPlayerUrl(config);
  if (!playerUrl) {
    throw new Error(
      "Audio downloader. YouTube player URL is unavailable for SABR n solve",
    );
  }
  const requestTimeout = createTimeoutSignal(15_000, signal);
  let code: string;
  try {
    const response = await targetWindow.fetch(playerUrl, {
      signal: requestTimeout.signal,
    });
    if (!response.ok) {
      throw new Error(
        `Audio downloader. YouTube player request failed (${response.status})`,
      );
    }
    code = await response.text();
  } catch (error) {
    if (signal.aborted || !isAbortError(error)) throw error;
    // a stalled player fetch must retry, not look like a caller cancel
    throw new Error("Audio downloader. YouTube player request timed out", {
      cause: error,
    });
  } finally {
    requestTimeout.cleanup();
  }
  signal.throwIfAborted();
  const raw = solveYouTubeChallenges(targetWindow, code, undefined, n);
  const solvedN = validPageValue(raw.n, n, N_PATTERN);
  if (!solvedN) {
    throw new Error("Audio downloader. SABR n challenge solve invalid");
  }
  url.searchParams.set("n", solvedN);
  return url.toString();
}
