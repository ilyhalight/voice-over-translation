import { availableLangs } from "@vot.js/shared/consts";
import { FormatXTags } from "googlevideo/protos";
import { base64ToU8 } from "googlevideo/utils";

export type YouTubeAudioFormat = {
  itag?: unknown;
  mimeType?: unknown;
  bitrate?: unknown;
  averageBitrate?: unknown;
  contentLength?: unknown;
  approxDurationMs?: unknown;
  language?: unknown;
  languageCode?: unknown;
  audioTrackId?: unknown;
  audioTrack?: {
    id?: unknown;
    language?: unknown;
    languageCode?: unknown;
    audioIsDefault?: unknown;
    audioIsOriginal?: unknown;
    isOriginal?: unknown;
  };
  url?: unknown;
  signatureCipher?: unknown;
  xtags?: unknown;
  isDrc?: unknown;
  isOriginal?: unknown;
  width?: unknown;
  height?: unknown;
  hasVideo?: unknown;
  hasAudio?: unknown;
  hasText?: unknown;
  qualityLabel?: unknown;
  isDrm?: unknown;
  hasDrm?: unknown;
  drm?: unknown;
  drmFamilies?: unknown;
  drmInfo?: unknown;
  licenseInfos?: unknown;
};

export type YouTubeAudioSelectionOptions = {
  requestedLanguage?: string;
  requestedTrackId?: string;
  trackContext?: readonly YouTubeAudioFormat[];
  activeTrack?: unknown;
  preferNonDrc?: boolean;
  durationMs?: number;
};

export type YouTubeAudioPreference = {
  source: "original" | "active" | "default";
  trackId?: string;
  language?: string;
};

export function getPlayerFormats<T>(
  response:
    | {
        streamingData?: {
          adaptiveFormats?: readonly T[];
          formats?: readonly T[];
        };
      }
    | null
    | undefined,
): T[] {
  const { adaptiveFormats, formats } = response?.streamingData ?? {};
  return [
    ...(Array.isArray(adaptiveFormats) ? adaptiveFormats : []),
    ...(Array.isArray(formats) ? formats : []),
  ];
}

const ITAG_BITRATES: Readonly<Record<number, number>> = {
  599: 31_000,
  600: 35_000,
  249: 50_000,
  250: 70_000,
  139: 48_000,
  140: 128_000,
  251: 160_000,
};

function positiveNumber(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function normalizeAudioLanguageTag(value: unknown): string {
  return text(value).replaceAll("_", "-");
}

export function normalizeYouTubeAudioLanguage(value: unknown): string {
  const normalized = normalizeAudioLanguageTag(value).replace(/\.\d+$/, "");
  if (["und", "zxx", "mul"].includes(normalized.split("-")[0])) return "";
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(normalized) ? normalized : "";
}

export function audioLanguageMatches(a: string, b: string): boolean {
  const track = normalizeAudioLanguageTag(a);
  const requested = normalizeAudioLanguageTag(b);
  if (!track || !requested || requested === "auto") return false;
  return track.split("-")[0] === requested.split("-")[0];
}

function hasMetadata(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return (
    value !== undefined && value !== null && value !== false && value !== ""
  );
}

export function isUsableYouTubeAudioFormat(
  format: YouTubeAudioFormat | null | undefined,
): format is YouTubeAudioFormat {
  if (!format || typeof format !== "object") return false;
  const itag = positiveNumber(format.itag);
  const mimeType = text(format.mimeType);
  return Boolean(
    itag &&
      Number.isSafeInteger(itag) &&
      /^audio\/[a-z0-9][a-z0-9.+-]*(?:\s*;|$)/.test(mimeType) &&
      !mimeType.includes("video/") &&
      !positiveNumber(format.width) &&
      !positiveNumber(format.height) &&
      format.hasVideo !== true &&
      format.hasAudio !== false &&
      format.hasText !== true &&
      !text(format.qualityLabel) &&
      ![
        format.isDrm,
        format.hasDrm,
        format.drm,
        format.drmFamilies,
        format.drmInfo,
        format.licenseInfos,
      ].some(hasMetadata),
  );
}

export function getYouTubeAudioBitrate(
  format: YouTubeAudioFormat,
): number | undefined {
  const measured =
    positiveNumber(format.averageBitrate) ?? positiveNumber(format.bitrate);
  if (measured) return measured;
  const size = positiveNumber(format.contentLength);
  const duration = positiveNumber(format.approxDurationMs);
  if (size && duration) {
    const derived = positiveNumber((size / duration) * 8_000);
    if (derived) return derived;
  }
  const itag = positiveNumber(format.itag);
  return itag ? ITAG_BITRATES[itag] : undefined;
}

export function getYouTubeAudioSize(
  format: YouTubeAudioFormat,
  durationMs?: number,
): number | undefined {
  const size = positiveNumber(format.contentLength);
  if (size) return size;
  const duration =
    positiveNumber(format.approxDurationMs) ?? positiveNumber(durationMs);
  const bitrate = getYouTubeAudioBitrate(format);
  return duration && bitrate
    ? positiveNumber((bitrate / 8_000) * duration)
    : undefined;
}

function decodeXtags(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  try {
    const raw = decodeURIComponent(value);
    if (/^[\w-]+=[^=]/.test(raw)) return raw;
    return FormatXTags.decode(base64ToU8(raw))
      .xtags.map(({ key, value }) => `${key}=${value}`)
      .join(":");
  } catch {
    return value;
  }
}

function urlXtags(url: unknown, signatureCipher: unknown): string {
  try {
    if (url == null && typeof signatureCipher === "string")
      url = new URLSearchParams(signatureCipher).get("url");
    if (typeof url === "string")
      return new URL(url).searchParams.get("xtags") ?? "";
  } catch {}
  return "";
}

function xtags(format: YouTubeAudioFormat): string {
  const url =
    typeof format.url === "string" && format.url.trim()
      ? format.url
      : undefined;
  const tags = [
    decodeXtags(format.xtags),
    decodeXtags(urlXtags(url, format.signatureCipher)),
  ];
  return [...new Set(tags.filter(Boolean))].join(":");
}

function trackIds(format: YouTubeAudioFormat): string[] {
  return [text(format.audioTrackId), text(format.audioTrack?.id)].filter(
    Boolean,
  );
}

export function getYouTubeRuntimeAudioTrack(value: unknown) {
  type Info = { id?: string; getId?: () => string };
  const track = value as
    | {
        getLanguageInfo?: () => Info;
        wM?: Info;
        id?: string;
      }
    | undefined;
  let info: Info | undefined;
  let id: string | undefined;
  try {
    info = track?.getLanguageInfo?.() ?? track?.wM;
    id = info?.getId?.();
  } catch {}
  try {
    id ||= info?.id || track?.id;
    const language = normalizeYouTubeAudioLanguage(id);
    if (language && typeof id === "string") {
      return {
        language,
        trackId: /\.\d+$/.test(id.trim()) ? id.trim() : undefined,
      };
    }
  } catch {}
}

function isAudioMetadata(format: YouTubeAudioFormat): boolean {
  return Boolean(
    format &&
      !format.hasVideo &&
      (!format.mimeType || text(format.mimeType).startsWith("audio/")),
  );
}

export function getYouTubeAudioRole(
  format: YouTubeAudioFormat,
  tags = xtags(format),
) {
  const roles = [...tags.matchAll(/(?:^|:)acont=([^:]+)/gi)].map((match) =>
    text(match[1]),
  );
  if (roles.some((role) => role !== "original")) return "other";
  // googlevideo's top-level isOriginal is inferred even when no role is present
  if (
    roles.length ||
    format.audioTrack?.audioIsOriginal === true ||
    format.audioTrack?.isOriginal === true
  )
    return "original";
  if (
    format.audioTrack?.audioIsOriginal === false ||
    format.audioTrack?.isOriginal === false
  )
    return "other";
}

function uniquePreference(
  formats: readonly YouTubeAudioFormat[],
  source: "original" | "default",
): YouTubeAudioPreference | undefined {
  if (!formats.length) return;
  let trackId: string | undefined;
  let language: string | undefined;
  for (const format of formats) {
    for (const id of [format.audioTrackId, format.audioTrack?.id]) {
      if (typeof id !== "string" || !id.trim()) continue;
      if (trackId && text(trackId) !== text(id)) return;
      trackId = id.trim();
    }
    for (const tag of getYouTubeAudioLanguages(format)) {
      if (language && !audioLanguageMatches(tag, language)) return;
      if (language?.includes("-") && tag.includes("-") && language !== tag)
        return;
      if (!language || tag.includes("-")) language = tag;
    }
  }
  if (source === "default" && !language) return;
  return { source, trackId, language };
}

export function resolveYouTubeAudioPreference(
  formats: readonly YouTubeAudioFormat[],
  activeTrack?: unknown,
  requested = "",
): YouTubeAudioPreference | undefined {
  let audio = formats.filter(isAudioMetadata);
  let active = getYouTubeRuntimeAudioTrack(activeTrack);
  if (requested) {
    audio = audio.filter((format) => {
      const rank = trackRank(format, "", requested);
      return rank === 1 || rank === 2;
    });
    if (!active?.trackId || !audioLanguageMatches(active.language, requested))
      active = undefined;
    // a specific locale beats an original in a different region
    if (requested.includes("-")) {
      const exact = audio.filter((format) =>
        getYouTubeAudioLanguages(format).includes(requested),
      );
      if (exact.length || active?.language === requested) {
        audio = exact;
        if (active?.language !== requested) active = undefined;
      }
    }
  }
  const original = uniquePreference(
    audio.filter((format) => getYouTubeAudioRole(format) === "original"),
    "original",
  );
  if (original) return original;
  if (active) return { source: "active", ...active };
  return uniquePreference(
    audio.filter((format) => format.audioTrack?.audioIsDefault === true),
    "default",
  );
}

export function preferredYouTubeAudioFormats<T extends YouTubeAudioFormat>(
  candidates: readonly T[],
  preference?: YouTubeAudioPreference,
): T[] {
  if (preference && preference.source !== "default") {
    const id = text(preference.trackId);
    const language = preference.language ?? "";
    const matches = candidates.filter((format) => {
      const rank = trackRank(format, id, language);
      if (rank === undefined) return false;
      if (preference.source === "original") {
        const role = getYouTubeAudioRole(format);
        return role === "original" || (!role && rank === 0);
      }
      return rank <= 1;
    });
    const exact = matches.filter((format) => trackIds(format).includes(id));
    return exact.length ? exact : matches;
  }
  const defaults = candidates.filter(
    (format) =>
      format.audioTrack?.audioIsDefault === true ||
      (preference?.trackId &&
        trackIds(format).includes(text(preference.trackId))),
  );
  return defaults.length ? defaults : [...candidates];
}

function directLanguages(format: YouTubeAudioFormat) {
  return [
    format.languageCode,
    format.language,
    format.audioTrack?.languageCode,
    format.audioTrack?.language,
  ];
}

// UI detection uses the first supported hint, not all the evidence used for downloads
export function getYoutubeAudioFormatLanguage(
  format: YouTubeAudioFormat | null | undefined,
  isValid?: (tag: string) => boolean,
): string {
  if (!format) return "";
  const trackId = format.audioTrack?.id ?? format.audioTrackId;
  const candidates = directLanguages(format);
  if (typeof trackId === "string") candidates.push(trackId.split(".")[0]);
  for (const value of candidates) {
    const tag = normalizeAudioLanguageTag(value);
    if (tag && (!isValid || isValid(tag))) return tag;
  }
  const tag = normalizeAudioLanguageTag(
    /(?:^|:)lang=([^:]+)/i.exec(
      urlXtags(format.url, format.signatureCipher),
    )?.[1],
  );
  return tag && (!isValid || isValid(tag)) ? tag : "";
}

export function getYouTubeAudioLanguages(
  format: YouTubeAudioFormat,
  tags = xtags(format),
): string[] {
  const fromTags = [...tags.matchAll(/(?:^|:)lang=([^:]+)/gi)];
  return [
    ...directLanguages(format),
    ...trackIds(format).map((id) => id.split(".")[0]),
    ...fromTags.map((match) => match[1]),
  ]
    .map(normalizeYouTubeAudioLanguage)
    .filter(Boolean);
}

export function isDrcAudioFormat(format: YouTubeAudioFormat): boolean {
  return format.isDrc === true || /(?:^|:)drc=1(?:$|:)/i.test(xtags(format));
}

export function sameYouTubeAudioTrack(
  original: YouTubeAudioFormat,
  refreshed: YouTubeAudioFormat,
): boolean {
  const identity = (format: YouTubeAudioFormat) => {
    const ids = [...new Set(trackIds(format))].sort();
    const tags = xtags(format);
    const languages = [
      ...new Set(getYouTubeAudioLanguages(format, tags)),
    ].sort();
    const tagSet = ids.length
      ? []
      : [
          ...new Set(
            tags
              .split(":")
              .map((tag) => {
                const [key, ...values] = tag.split("=");
                if (!values.length) return tag;
                const value = values.join("=");
                return `${text(key)}=${text(key) === "lang" ? normalizeAudioLanguageTag(value) : text(value)}`;
              })
              .filter(Boolean),
          ),
        ].sort();
    return JSON.stringify([ids, languages, tagSet]);
  };
  return identity(original) === identity(refreshed);
}

function trackRank(
  format: YouTubeAudioFormat,
  requestedTrackId: string,
  requestedLanguage: string,
): number | undefined {
  const ids = trackIds(format);
  const tags = getYouTubeAudioLanguages(format);
  // A language match must never turn a different concrete track into a match.
  if (requestedTrackId && ids.some((id) => id !== requestedTrackId)) return;
  if (
    requestedLanguage &&
    tags.some((tag) => !audioLanguageMatches(tag, requestedLanguage))
  )
    return;
  if (requestedTrackId && ids.includes(requestedTrackId)) return 0;
  if (requestedLanguage && tags.includes(requestedLanguage)) return 1;
  if (requestedLanguage && tags.length) return 2;
  return 3;
}

export function getYouTubeAudioConstraints(
  formats: readonly YouTubeAudioFormat[],
  requestedLanguage: string,
  {
    requestedTrackId,
    runtimeLanguages = [],
  }: { requestedTrackId?: string; runtimeLanguages?: readonly string[] } = {},
) {
  const ids = new Set<string>();
  const variants = new Set<string>();
  const contents = new Set<string>();
  // unlike formats, each runtime entry represents a track, even without a tag
  let requiresConfirmation = runtimeLanguages.length > 1;
  const addLanguage = (tag: string) => {
    if (!tag) return;
    if (requestedLanguage && !audioLanguageMatches(tag, requestedLanguage))
      requiresConfirmation = true;
    // en and en-US can describe a single track
    if (tag.includes("-")) variants.add(tag);
  };
  for (const tag of runtimeLanguages) addLanguage(tag);
  for (const format of formats) {
    if (!isAudioMetadata(format)) continue;
    const tags = xtags(format);
    for (const tag of getYouTubeAudioLanguages(format, tags)) addLanguage(tag);
    for (const id of trackIds(format)) {
      if (requestedTrackId && id !== requestedTrackId)
        requiresConfirmation = true;
      ids.add(id);
    }
    for (const match of tags.matchAll(/(?:^|:)acont=([^:]+)/gi)) {
      contents.add(text(match[1]));
    }
    if (getYouTubeAudioRole(format, tags) === "original")
      contents.add("original");
  }
  return {
    requiresConfirmation:
      requiresConfirmation ||
      ids.size > 1 ||
      variants.size > 1 ||
      contents.size > 1,
    exactVariantAvailable: variants.has(requestedLanguage),
  };
}

// picks the smallest format by size, then bitrate as a tie break
export function selectCheapestAudioFormat<T extends YouTubeAudioFormat>(
  candidates: readonly T[],
  sizes: readonly (number | undefined)[],
): T | undefined {
  // Without a shared duration, bytes and bits/s cannot be compared directly.
  const useSizes = sizes.every((size) => size !== undefined);
  let selected: T | undefined;
  let bestCost = Number.POSITIVE_INFINITY;
  let bestSecondaryCost = Number.POSITIVE_INFINITY;
  candidates.forEach((format, index) => {
    const bitrate = getYouTubeAudioBitrate(format) ?? Number.POSITIVE_INFINITY;
    const size = sizes[index] ?? Number.POSITIVE_INFINITY;
    const cost = useSizes ? size : bitrate;
    const secondaryCost = useSizes ? bitrate : size;
    if (
      !selected ||
      cost < bestCost ||
      (cost === bestCost && secondaryCost < bestSecondaryCost)
    ) {
      selected = format;
      bestCost = cost;
      bestSecondaryCost = secondaryCost;
    }
  });
  return selected;
}

// sizes need a duration, so fall back to the one formats share
export function selectSmallestAudioFormat<T extends YouTubeAudioFormat>(
  candidates: readonly T[],
  durationMs?: number,
): T | undefined {
  const duration =
    positiveNumber(durationMs) ??
    candidates
      .map((format) => positiveNumber(format.approxDurationMs))
      .find(Boolean);
  const sizes = candidates.map((format) =>
    getYouTubeAudioSize(format, duration),
  );
  return selectCheapestAudioFormat(candidates, sizes);
}

export function selectYouTubeAudioFormat<T extends YouTubeAudioFormat>(
  formats: readonly T[],
  options: YouTubeAudioSelectionOptions = {},
): T | undefined {
  const requestedTrackId = text(options.requestedTrackId);
  const trackLanguage = normalizeYouTubeAudioLanguage(
    requestedTrackId.split(".")[0],
  );
  const requestedLanguage =
    normalizeYouTubeAudioLanguage(options.requestedLanguage) || trackLanguage;
  if (
    trackLanguage &&
    requestedLanguage &&
    !audioLanguageMatches(trackLanguage, requestedLanguage)
  )
    return;
  let candidates = formats.filter((format) =>
    isUsableYouTubeAudioFormat(format),
  );
  const context = [...formats, ...(options.trackContext ?? [])];
  const preference = resolveYouTubeAudioPreference(
    context,
    options.activeTrack,
    requestedLanguage,
  );
  if (!requestedTrackId && !requestedLanguage) {
    candidates = preferredYouTubeAudioFormats(candidates, preference);
  } else {
    if (
      preference &&
      preference.source !== "default" &&
      (!requestedTrackId || requestedTrackId === text(preference.trackId))
    ) {
      const preferred = preferredYouTubeAudioFormats(candidates, preference);
      // a lone untagged representation still gets the confirmation check below
      candidates = preferred.length
        ? preferred
        : candidates.filter(
            (format) =>
              !getYouTubeAudioLanguages(format).length &&
              !trackIds(format).length &&
              !getYouTubeAudioRole(format),
          );
    }
    const preferredLanguage = trackLanguage.includes("-")
      ? trackLanguage
      : requestedLanguage;
    let bestRank = Number.POSITIVE_INFINITY;
    const matches: T[] = [];
    for (const format of candidates) {
      const rank = trackRank(format, requestedTrackId, preferredLanguage);
      if (rank === undefined || rank > bestRank) continue;
      if (rank < bestRank) matches.length = 0;
      bestRank = rank;
      matches.push(format);
    }
    if (!matches.length) return;
    candidates =
      !requestedTrackId && preference?.source === "default"
        ? preferredYouTubeAudioFormats(matches, preference)
        : matches;

    // a client or conversion can omit tracks that still rule out a fallback
    if (bestRank === 3 || (bestRank === 2 && preferredLanguage.includes("-"))) {
      const constraints = getYouTubeAudioConstraints(
        context,
        preferredLanguage,
        { requestedTrackId },
      );
      if (
        bestRank === 3
          ? constraints.requiresConfirmation
          : constraints.exactVariantAvailable
      )
        return;
    }
  }
  if (options.preferNonDrc !== false) {
    const nonDrc = candidates.filter((format) => !isDrcAudioFormat(format));
    if (nonDrc.length) candidates = nonDrc;
  }
  return selectSmallestAudioFormat(candidates, options.durationMs);
}

export function hasRequestedAudioLanguage(
  formats: readonly YouTubeAudioFormat[],
  requestedLanguage?: string,
  activeTrack?: unknown,
): boolean {
  const requested = normalizeYouTubeAudioLanguage(requestedLanguage);
  if (!requested) return false;
  const active = getYouTubeRuntimeAudioTrack(activeTrack);
  return Boolean(
    (active && audioLanguageMatches(active.language, requested)) ||
      formats.some(
        (format) =>
          isAudioMetadata(format) &&
          getYouTubeAudioLanguages(format).some((tag) =>
            audioLanguageMatches(tag, requested),
          ),
      ),
  );
}

const SUPPORTED_DOWNLOAD_LANGUAGES = new Set<string>(
  availableLangs.filter((language) => language !== "auto"),
);

export function isSupportedDownloadLanguage(language?: string): boolean {
  return SUPPORTED_DOWNLOAD_LANGUAGES.has(
    normalizeYouTubeAudioLanguage(language).split("-")[0],
  );
}

/**
 * Whether every track the formats name uses a language VOT cannot translate
 * from. Untagged audio never counts: it may be a supported language.
 */
export function hasOnlyUnsupportedAudioLanguages(
  formats: readonly YouTubeAudioFormat[],
): boolean {
  const languages = formats.flatMap((format) =>
    getYouTubeAudioLanguages(format),
  );
  return languages.length > 0 && !languages.some(isSupportedDownloadLanguage);
}

export type YouTubeAudioTrackEvidence = {
  activeTrack?: unknown;
  // one entry per runtime track, including tracks missing from the formats
  runtimeLanguages?: readonly string[];
};

function languageBase(language: string): string {
  return language.split("-")[0];
}

/**
 * The video's track languages in download order: the original, the active
 * track, the defaults, then every other track the clients or the runtime list
 * name. `preferred` tells whether the player itself names the first one.
 * Returns nothing when the inventory cannot name every track, so nothing is
 * guessed for unknown or contradictory audio.
 */
function getYouTubeAudioLanguageOrder(
  formats: readonly YouTubeAudioFormat[],
  { activeTrack, runtimeLanguages = [] }: YouTubeAudioTrackEvidence,
): { languages: string[]; preferred: boolean } | undefined {
  const originals = new Set<string>();
  const defaults: string[] = [];
  const available: string[] = [];
  for (const format of formats) {
    if (!isAudioMetadata(format)) continue;
    const tags = xtags(format);
    const languages = getYouTubeAudioLanguages(format, tags);
    // an untagged track may still be the requested language
    if (!languages.length) return;
    const bases = new Set(languages.map(languageBase));
    // a track labelled as two languages describes no track we can pick
    if (bases.size > 1) return;
    const [base] = bases;
    available.push(base);
    if (getYouTubeAudioRole(format, tags) === "original") originals.add(base);
    if (format.audioTrack?.audioIsDefault === true) defaults.push(base);
  }
  const active = getYouTubeRuntimeAudioTrack(activeTrack);
  const chosen = [
    ...(originals.size === 1 ? originals : []),
    ...(active ? [languageBase(active.language)] : []),
    ...defaults,
  ];
  return {
    languages: [
      ...chosen,
      ...available,
      ...runtimeLanguages.map((language) =>
        languageBase(normalizeYouTubeAudioLanguage(language)),
      ),
    ].filter(Boolean),
    preferred: chosen.length > 0,
  };
}

/**
 * Language to download for the requested source language. A requested language
 * that any client, the player or the runtime list reports stays authoritative.
 * Otherwise a supported track is downloaded, in the order above, and only a
 * video without one falls back to any other track. Auto follows the same order
 * and keeps an empty language (the native choice) while that choice is
 * supported, so an unsupported track never outranks a supported one.
 */
export function resolveYouTubeDownloadLanguage(
  formats: readonly YouTubeAudioFormat[],
  requestedLanguage?: string,
  evidence: YouTubeAudioTrackEvidence = {},
): string {
  const requested = normalizeYouTubeAudioLanguage(requestedLanguage);
  // a track reported by any evidence is present, even if this client omits it
  if (
    requested &&
    (hasRequestedAudioLanguage(formats, requested, evidence.activeTrack) ||
      evidence.runtimeLanguages?.some((language) =>
        audioLanguageMatches(language, requested),
      ))
  )
    return requested;
  const order = getYouTubeAudioLanguageOrder(formats, evidence);
  if (!order) return requested;
  const { languages } = order;
  const supported = languages.find(isSupportedDownloadLanguage);
  if (!requested) {
    // the native choice is safe while the player names a supported track or
    // while nothing in the inventory is unsupported
    const safe = order.preferred
      ? isSupportedDownloadLanguage(languages[0])
      : languages.every(isSupportedDownloadLanguage);
    return safe ? "" : (supported ?? "");
  }
  return supported ?? languages[0] ?? requested;
}
