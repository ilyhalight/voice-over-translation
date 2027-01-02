import type { SabrFormat } from "googlevideo/shared-types";
import { buildSabrFormat } from "googlevideo/utils";
import { getTopPageWindow } from "#audioDownloader/youtube/page.ts";
import type {
  WebAbrWindow,
  WebEmbeddedFormat,
  YouTubePagePlayer,
} from "#audioDownloader/youtube/player.ts";
import {
  audioLanguageMatches,
  getPlayerFormats,
  getYouTubeAudioConstraints,
  getYouTubeAudioLanguages,
  getYouTubeAudioRole,
  getYouTubeRuntimeAudioTrack,
  hasRequestedAudioLanguage,
  isDrcAudioFormat,
  normalizeAudioLanguageTag as normalizeAudioLanguage,
  resolveYouTubeAudioPreference,
  resolveYouTubeDownloadLanguage,
  selectYouTubeAudioFormat,
} from "#audioDownloader/youtube/selection.ts";
import { getActiveYouTubeAudioTrack } from "#audioDownloader/youtube/tracks.ts";
import { createAbortableDelay } from "#utils/abort.ts";
import { AudioTrackSelectionError } from "#utils/errors.ts";

export function toSabrFormat(
  format: WebEmbeddedFormat,
): (SabrFormat & Pick<WebEmbeddedFormat, "audioTrack">) | undefined {
  if (
    format.audioTrackId &&
    format.audioTrack?.id &&
    format.audioTrackId.toLowerCase() !== format.audioTrack.id.toLowerCase()
  )
    return;
  const itag = Number(format.itag);
  const bitrate = Number(format.bitrate ?? format.averageBitrate);
  const approxDurationMs = Number(format.approxDurationMs);
  const lastModified = String(format.lastModified ?? "");
  if (
    !Number.isSafeInteger(itag) ||
    itag <= 0 ||
    !Number.isFinite(bitrate) ||
    bitrate <= 0 ||
    !Number.isFinite(approxDurationMs) ||
    approxDurationMs <= 0 ||
    !lastModified
  )
    return;
  const languages = getYouTubeAudioLanguages(format);
  const language = languages.find((tag) => tag.includes("-")) ?? languages[0];
  if (languages.some((tag) => !audioLanguageMatches(tag, language))) return;
  const converted = buildSabrFormat({
    ...format,
    itag,
    bitrate,
    lastModified,
    approxDurationMs: String(approxDurationMs),
    contentLength:
      format.contentLength === undefined
        ? undefined
        : String(format.contentLength),
    averageBitrate: Number(format.averageBitrate) || undefined,
    audioTrack: {
      ...format.audioTrack,
      id: format.audioTrackId ?? format.audioTrack?.id,
    },
  });
  converted.hasAudio = Boolean(format.mimeType?.includes("audio/"));
  converted.language = language;
  converted.isDrc ||= isDrcAudioFormat(format);
  // buildSabrFormat drops the default flag and any role carried only in the URL
  const role = getYouTubeAudioRole(format);
  return format.audioTrack?.audioIsDefault || role
    ? {
        ...converted,
        audioTrack: {
          audioIsDefault: format.audioTrack?.audioIsDefault,
          audioIsOriginal: role ? role === "original" : undefined,
        },
      }
    : converted;
}

export function selectSabrAudioFormat(
  formats: SabrFormat[],
  selectedTrackId?: string,
  requestedLanguage?: string,
  trackContext?: readonly WebEmbeddedFormat[],
  activeTrack?: unknown,
): SabrFormat | undefined {
  return selectYouTubeAudioFormat(formats, {
    requestedTrackId: selectedTrackId,
    requestedLanguage,
    trackContext,
    activeTrack,
  });
}

function getCurrentPlayer(targetWindow: WebAbrWindow, videoId?: string) {
  try {
    const pageWindow = getTopPageWindow(targetWindow);
    // private player keys are probed by name below
    const player = pageWindow.document.querySelector("#movie_player") as
      | (YouTubePagePlayer & Record<string, unknown>)
      | null;
    const currentId =
      player?.getVideoData?.()?.video_id ||
      player?.getPlayerResponse?.()?.videoDetails?.videoId;
    if (!videoId || !currentId || currentId === videoId) return player;
  } catch {}
}

type YouTubeSabrTrackDiscovery = {
  trackId: string;
  raw?: object;
  source: string;
};

type SabrTrackContext = {
  videoId: string;
  formats: readonly WebEmbeddedFormat[];
};

function collectYouTubeSabrTrackDiscoveries(
  targetWindow: WebAbrWindow,
  context?: SabrTrackContext,
): YouTubeSabrTrackDiscovery[] {
  const pageWindow = getTopPageWindow(targetWindow);
  const roots: Array<{ value: unknown; source: string }> = [];
  const addRoot = (value: unknown, source: string) => {
    const videoId = (value as { videoDetails?: { videoId?: string } })
      ?.videoDetails?.videoId;
    if (context && videoId && videoId !== context.videoId) return;
    if (value != null) roots.push({ value, source });
  };

  if (context) addRoot(context.formats, "currentFormats");
  try {
    addRoot(pageWindow.ytInitialPlayerResponse, "ytInitialPlayerResponse");
  } catch {
    // Ignore sandbox visibility failures.
  }

  try {
    const player = getCurrentPlayer(targetWindow, context?.videoId);
    if (player) {
      for (const getter of [
        "getPlayerResponse",
        "getAudioTrack",
        "getAudioTrackList",
        "getAvailableAudioTracks",
      ] as const) {
        try {
          const fn = player[getter];
          if (typeof fn === "function") {
            addRoot(fn.call(player), `player.${getter}()`);
          }
        } catch {
          // Private player APIs vary by WEB/MWEB build.
        }
      }

      // This is important for multi-audio YouTube videos. On current WEB/MWEB
      // builds the concrete ids (ar.10, de-DE.10, en-US.4, ...) can be absent
      // from /player adaptiveFormats and the public-ish audio getters, while
      // still being exposed through getOption/internal player state.
      if (typeof player.getOption === "function") {
        for (const [namespace, key] of [
          ["audio", "tracklist"],
          ["audio", "track"],
        ] as const) {
          try {
            addRoot(
              player.getOption(namespace, key),
              `player.getOption(${namespace},${key})`,
            );
          } catch {
            // Keep scanning other runtime state.
          }
        }
      }

      for (const key of [
        "playerData",
        "playerResponse",
        "audioTracks",
        "tracklist",
        "config",
      ] as const) {
        try {
          addRoot(player[key], `player.${key}`);
        } catch {
          // Some private properties can throw through page wrappers.
        }
      }
    }
  } catch {
    // Ignore inaccessible page DOM.
  }

  const trackIdPattern = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?\.\d{1,3}$/;
  const found = new Map<string, YouTubeSabrTrackDiscovery>();
  const seen = new WeakSet<object>();
  let visited = 0;

  const walk = (
    value: unknown,
    depth: number,
    path: string,
    source: string,
  ) => {
    if (value == null || depth > 9 || visited > 30000) return;

    if (typeof value === "string") {
      if (trackIdPattern.test(value) && /audio/i.test(`${source}:${path}`)) {
        found.set(`${value}|${source}|${path}`, {
          trackId: value,
          source: `${source}:${path}`,
        });
      }
      return;
    }

    if (typeof value !== "object") return;
    if (seen.has(value as object)) return;
    seen.add(value as object);
    visited += 1;

    const record = value as Record<string, unknown>;
    for (const key of ["trackId", "audioTrackId", "id"] as const) {
      const id = record[key];
      if (
        typeof id === "string" &&
        trackIdPattern.test(id) &&
        (/audio/i.test(`${source}:${path}`) || key === "audioTrackId")
      ) {
        found.set(`${id}|${source}|${path}`, {
          trackId: id,
          raw: value as object,
          source: `${source}:${path}`,
        });
      }
    }

    const nestedAudioTrack = record.audioTrack;
    if (nestedAudioTrack && typeof nestedAudioTrack === "object") {
      const nestedId = (nestedAudioTrack as Record<string, unknown>).id;
      if (typeof nestedId === "string" && trackIdPattern.test(nestedId)) {
        found.set(`${nestedId}|${source}|${path}.audioTrack`, {
          trackId: nestedId,
          raw: nestedAudioTrack as object,
          source: `${source}:${path}.audioTrack`,
        });
      }
    }

    let entries: [string, unknown][];
    try {
      entries = Array.isArray(value)
        ? value.slice(0, 400).map((child, index) => [String(index), child])
        : Object.entries(record).slice(0, 400);
    } catch {
      return;
    }

    for (const [key, child] of entries) {
      if (typeof child === "function") continue;
      walk(child, depth + 1, path ? `${path}.${key}` : key, source);
    }
  };

  for (const root of roots) walk(root.value, 0, "", root.source);
  return [...found.values()];
}

function collectYouTubeSabrTrackIds(
  targetWindow: WebAbrWindow,
  context?: SabrTrackContext,
): string[] {
  try {
    const player = getCurrentPlayer(targetWindow, context?.videoId);
    const tracks = player?.getAvailableAudioTracks?.();
    if (Array.isArray(tracks)) {
      const runtimeIds = tracks
        .map((track) => getYouTubeRuntimeAudioTrack(track)?.trackId)
        .filter(Boolean);
      if (runtimeIds.length) return [...new Set(runtimeIds)].sort();
    }
  } catch {}
  return [
    ...new Set(
      collectYouTubeSabrTrackDiscoveries(targetWindow, context).map(
        (entry) => entry.trackId,
      ),
    ),
  ].sort();
}

export function sabrTrackLanguage(trackId: string): string {
  return normalizeAudioLanguage(trackId.replace(/\.\d+$/, ""));
}

function resolveSabrAudioTrackId(
  targetWindow: WebAbrWindow,
  requestedLanguage?: string,
  context?: SabrTrackContext,
): {
  trackId?: string;
  availableTrackIds: string[];
  language: string;
} {
  const requested = normalizeAudioLanguage(requestedLanguage);
  const formats = context?.formats ?? [];
  const currentIds = new Set(
    formats.flatMap((format) =>
      [format.audioTrackId, format.audioTrack?.id].filter(
        (id) => typeof id === "string" && /\.\d+$/.test(id),
      ),
    ),
  );
  const availableTrackIds = [
    ...new Set([
      ...currentIds,
      ...collectYouTubeSabrTrackIds(targetWindow, context),
    ]),
  ].sort();
  const activeTrack =
    context && getActiveYouTubeAudioTrack(targetWindow, context.videoId);
  // a supported track of the video is downloaded for any missing language
  const language = resolveYouTubeDownloadLanguage(formats, requested, {
    activeTrack,
    runtimeLanguages: availableTrackIds.map(sabrTrackLanguage),
  });

  if (!language || !availableTrackIds.length) {
    return { availableTrackIds, language };
  }

  const preference = resolveYouTubeAudioPreference(
    formats,
    activeTrack,
    language,
  );
  const compatible = availableTrackIds.filter((id) =>
    audioLanguageMatches(sabrTrackLanguage(id), language),
  );
  // runtime lists can lag behind a navigation or expose only some of the IDs
  const current = compatible.filter((id) => currentIds.has(id));
  const matches = current.length ? current : compatible;
  const exact = matches.filter((id) => sabrTrackLanguage(id) === language);
  const preferredId = matches.find(
    (id) => id.toLowerCase() === preference?.trackId?.toLowerCase(),
  );
  // leave ID-less originals and exact locales to the format selector
  if (
    language.includes("-") &&
    !exact.length &&
    getYouTubeAudioConstraints(formats, language).exactVariantAvailable
  )
    return { availableTrackIds, language };
  if (
    preference &&
    preference.source !== "default" &&
    (!language.includes("-") ||
      !exact.length ||
      preference.language === language)
  )
    return { trackId: preferredId, availableTrackIds, language };

  const trackId =
    (exact.includes(preferredId) ? preferredId : exact[0]) ??
    (matches.length === 1 ? matches[0] : undefined);
  if (trackId) {
    return {
      trackId,
      availableTrackIds,
      language,
    };
  }

  if (matches.length > 1) {
    throw new AudioTrackSelectionError(
      `Audio downloader. SABR audio language ${requestedLanguage} is ambiguous ` +
        `(matches: ${matches.join(", ")})`,
    );
  }

  return { availableTrackIds, language };
}

export async function waitForSabrAudioTrackId(
  targetWindow: WebAbrWindow,
  signal: AbortSignal,
  requestedLanguage?: string,
  timeoutMs = 2000,
  context?: SabrTrackContext,
): Promise<ReturnType<typeof resolveSabrAudioTrackId>> {
  const requested = normalizeAudioLanguage(requestedLanguage);
  if (!context) {
    try {
      const initial = getTopPageWindow(targetWindow).ytInitialPlayerResponse;
      const videoId = initial?.videoDetails?.videoId;
      if (videoId) context = { videoId, formats: getPlayerFormats(initial) };
    } catch {}
  }
  if (!requested || requested === "auto") {
    // auto still uses native discovery, but not a previous video's tracks
    return resolveSabrAudioTrackId(
      targetWindow,
      requestedLanguage,
      context && { videoId: context.videoId, formats: [] },
    );
  }

  const startedAt = Date.now();
  let lastAvailable: string[] = [];
  let downloadLanguage = requested;
  const formats = context?.formats ?? [];

  while (Date.now() - startedAt < timeoutMs) {
    signal.throwIfAborted();
    const resolved = resolveSabrAudioTrackId(
      targetWindow,
      requestedLanguage,
      context,
    );
    lastAvailable = resolved.availableTrackIds;
    // the resolved language is already the download language
    downloadLanguage = resolved.language || requested;
    if (
      resolved.trackId ||
      hasRequestedAudioLanguage(formats, downloadLanguage)
    )
      return resolved;
    await createAbortableDelay(250, signal);
  }

  // a single untagged stream usually has no runtime ID
  if (lastAvailable.length === 0) {
    return { availableTrackIds: [], language: downloadLanguage };
  }

  throw new AudioTrackSelectionError(
    `Audio downloader. SABR audio track lookup timed out after ${timeoutMs}ms ` +
      `(available: ${lastAvailable.join(", ")})`,
  );
}
