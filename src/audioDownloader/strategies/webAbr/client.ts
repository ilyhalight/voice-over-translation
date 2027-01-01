import { toErrorMessage } from "#utils/errors.ts";
import { createTimeoutSignal } from "../../../utils/abort";
import debug from "../../../utils/debug";
import type { AudioChunk } from "../../core/chunks";
import {
  audioLanguageMatches,
  getYoutubeAudioFormatLanguage as getAudioFormatLanguage,
  getPlayerFormats,
  getYouTubeRuntimeAudioTrack,
  hasOnlyUnsupportedAudioLanguages,
  hasRequestedAudioLanguage,
  isDrcAudioFormat,
  isSupportedDownloadLanguage,
  normalizeAudioLanguageTag as normalizeAudioLanguage,
  normalizeYouTubeAudioLanguage,
  preferredYouTubeAudioFormats,
  resolveYouTubeAudioPreference,
  resolveYouTubeDownloadLanguage,
  sameYouTubeAudioTrack,
  selectSmallestAudioFormat,
  selectYouTubeAudioFormat,
} from "../../selection/youtube";
import { toPrimitiveString } from "../../shared/utils";
import type { YouTubePagePlayer } from "../../youtube/player";
import {
  mintPagePoToken,
  selectGvsPoTokenBinding,
} from "../../youtube/poToken";
import { preprocessYouTubePlayer } from "../../youtube/vendor/ytPlayerSolver.js";
import { downloadMediaRanges, probeContentLength } from "./media";

export type YouTubeConfig = {
  data_?: Record<string, unknown>;
  get?: (key: string) => unknown;
};

export type WebAbrWindow = Window & {
  ytcfg?: YouTubeConfig;
  _yt_player?: Record<string, unknown>;
  ytInitialPlayerResponse?: WebEmbeddedPlayerResponse;
};

type PageUrlInstance = {
  set?: (key: string, value: string) => void;
  get?: (key: string) => string | null;
  [key: string]: unknown;
};

type PageUrlClass = new (...args: unknown[]) => PageUrlInstance;

export type WebEmbeddedFormat = {
  itag?: number;
  url?: string;
  mimeType?: string;
  bitrate?: number;
  averageBitrate?: number | string;
  contentLength?: string | number;
  lastModified?: string;
  signatureCipher?: string;
  audioQuality?: string;
  language?: string;
  languageCode?: string;
  audioTrackId?: string;
  audioSampleRate?: string;
  audioChannels?: number;
  displayName?: string;
  xtags?: string;
  approxDurationMs?: string | number;
  quality?: string;
  qualityLabel?: string;
  width?: number;
  height?: number;
  audioTrack?: {
    id?: string;
    languageCode?: string;
    language?: string;
    displayName?: string;
    audioIsDefault?: boolean;
    audioIsOriginal?: boolean;
    isOriginal?: boolean;
  };
};

export type WebEmbeddedPlayerResponse = {
  responseContext?: {
    mainAppWebResponseContext?: { datasyncId?: string };
  };
  videoDetails?: { videoId?: string };
  playabilityStatus?: {
    status?: string;
    reason?: string;
    messages?: string[];
  };
  streamingData?: {
    adaptiveFormats?: WebEmbeddedFormat[];
    formats?: WebEmbeddedFormat[];
    serverAbrStreamingUrl?: string;
  };
  playerConfig?: {
    mediaCommonConfig?: {
      mediaUstreamerRequestConfig?: {
        videoPlaybackUstreamerConfig?: string;
      };
    };
  };
};

type FetchedClientConfig = {
  apiKey?: string;
  clientVersion?: string;
  visitorData?: string;
  playerUrl?: string;
  signatureTimestamp?: number;
  dataSyncId?: string;
  experimentFlags?: string[];
};

async function fetchTvConfig(
  targetWindow: Window,
  signal: AbortSignal,
  videoId: string,
): Promise<FetchedClientConfig | undefined> {
  try {
    const response = await targetWindow.fetch("https://www.youtube.com/tv", {
      credentials: "omit",
      signal,
    });
    if (!response.ok) {
      throw new Error(
        `Audio downloader. tv config request failed (${response.status})`,
      );
    }
    const html = await response.text();
    const pick = (patterns: RegExp[]): string | undefined => {
      for (const pattern of patterns) {
        const match = pattern.exec(html);
        if (match?.[1]) return match[1];
      }
    };
    const playerPath = pick([/"PLAYER_JS_URL":"([^"]+)"/, /"jsUrl":"([^"]+)"/]);
    const sts = Number(pick([/"STS":(\d+)/, /"signatureTimestamp":(\d+)/]));
    const experimentFlags: string[] = [];
    for (const match of html.matchAll(
      /"serializedExperimentFlags"\s*:\s*("(?:\\.|[^"\\])*")/g,
    )) {
      try {
        experimentFlags.push(JSON.parse(match[1] ?? '""') as string);
      } catch {
        // Malformed optional flags must not discard the rest of the config.
      }
    }
    return {
      apiKey: pick([/"INNERTUBE_API_KEY":"([^"]+)"/]),
      clientVersion: pick([/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/]),
      visitorData: pick([/"VISITOR_DATA":"([^"]+)"/]),
      dataSyncId: pick([/"DATASYNC_ID":"([^"]+)"/]),
      experimentFlags,
      playerUrl: playerPath
        ? new URL(playerPath, "https://www.youtube.com").toString()
        : undefined,
      signatureTimestamp: Number.isFinite(sts) && sts > 0 ? sts : undefined,
    };
  } catch (error) {
    signal.throwIfAborted();
    debug.log("Audio downloader. client config unavailable", {
      videoId,
      client: "tv",
      error: toErrorMessage(error),
    });
  }
}

export function getConfigValue(config: YouTubeConfig, key: string): unknown {
  return config.get?.(key) ?? config.data_?.[key];
}

function cloneInnertubeContext(
  config: YouTubeConfig,
  unavailableMessage: string,
): {
  context: {
    client?: Record<string, unknown>;
    thirdParty?: Record<string, unknown>;
  };
  client: Record<string, unknown>;
} {
  const rawContext = getConfigValue(config, "INNERTUBE_CONTEXT");
  if (!rawContext || typeof rawContext !== "object") {
    throw new Error(unavailableMessage);
  }
  const context = JSON.parse(JSON.stringify(rawContext)) as {
    client?: Record<string, unknown>;
    thirdParty?: Record<string, unknown>;
  };
  context.client ??= {};
  return { context, client: context.client };
}

function buildContentPlaybackContext(
  signatureTimestamp: unknown,
): Record<string, unknown> {
  const context: Record<string, unknown> = {
    html5Preference: "HTML5_PREF_WANTS",
  };
  const timestamp = Number(signatureTimestamp);
  if (Number.isFinite(timestamp) && timestamp > 0) {
    context.signatureTimestamp = timestamp;
  }
  return context;
}

function findJsonStringEnd(source: string, start: number): number {
  let escaped = false;
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index];
    if (escaped) escaped = false;
    else if (char === "\\") escaped = true;
    else if (char === '"') return index + 1;
  }
  return -1;
}

export function findJsonValueEnd(source: string, start: number): number {
  const first = source[start];
  if (first === '"') return findJsonStringEnd(source, start);
  if (first !== "{" && first !== "[") return -1;
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === '"') {
      const end = findJsonStringEnd(source, index);
      if (end < 0) return -1;
      index = end - 1;
    } else if (char === "{" || char === "[") depth++;
    else if ((char === "}" || char === "]") && --depth === 0) return index + 1;
  }
  return -1;
}

// The page keeps its config in the ytcfg global, which a sandboxed userscript
// realm cannot read. Both calling forms carry plain JSON, so the same inline
// script that builds ytcfg can be replayed from its source text instead.
function parseYtcfgData(source: string): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  const pattern = /ytcfg\s*\.\s*set\s*\(/g;
  const skipSpaces = (index: number) => {
    while (index < source.length && /\s/.test(source[index] ?? "")) index++;
    return index;
  };
  for (let cursor = 0; cursor <= source.length; ) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(source);
    if (!match) break;
    cursor = match.index + match[0].length;
    const start = skipSpaces(cursor);
    const end = findJsonValueEnd(source, start);
    if (end < 0) continue;
    try {
      const argument = JSON.parse(source.slice(start, end)) as unknown;
      if (argument && typeof argument === "object") {
        if (Array.isArray(argument)) continue;
        Object.assign(data, argument);
        cursor = end;
        continue;
      }
      if (typeof argument !== "string") continue;
      // ytcfg.set("KEY", value) assigns a single entry.
      const separator = skipSpaces(end);
      if (source[separator] !== ",") continue;
      const valueStart = skipSpaces(separator + 1);
      const jsonEnd = findJsonValueEnd(source, valueStart);
      const valueEnd = jsonEnd < 0 ? source.indexOf(")", valueStart) : jsonEnd;
      if (valueEnd < 0) continue;
      data[argument] = JSON.parse(source.slice(valueStart, valueEnd).trim());
      cursor = valueEnd;
    } catch {
      // Calls with non-JSON arguments are page code we cannot replay.
    }
  }
  return data;
}

function readYtcfgFromDocument(targetWindow: Window): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  let scripts: HTMLScriptElement[] = [];
  try {
    scripts = [
      ...targetWindow.document.querySelectorAll<HTMLScriptElement>(
        "script:not([src])",
      ),
    ];
  } catch {
    return data;
  }
  for (const script of scripts) {
    const source = script.textContent;
    if (!source?.includes("ytcfg")) continue;
    Object.assign(data, parseYtcfgData(source));
  }
  return data;
}

export async function resolveYtcfg(
  targetWindow: WebAbrWindow,
  signal: AbortSignal,
): Promise<YouTubeConfig> {
  const pageConfig = targetWindow.ytcfg;
  if (
    pageConfig &&
    typeof getConfigValue(pageConfig, "INNERTUBE_API_KEY") === "string"
  ) {
    return pageConfig;
  }
  // A sandboxed userscript realm (Tampermonkey with any @grant) sees its own
  // globals, so recover the config from the page markup instead.
  let data = readYtcfgFromDocument(targetWindow);
  let source = "document";
  if (typeof data.INNERTUBE_API_KEY !== "string") {
    try {
      const requestTimeout = createTimeoutSignal(15_000, signal);
      try {
        const response = await targetWindow.fetch(targetWindow.location.href, {
          credentials: "include",
          signal: requestTimeout.signal,
        });
        if (response.ok) {
          data = parseYtcfgData(await response.text());
          source = "page";
        }
      } finally {
        requestTimeout.cleanup();
      }
    } catch (error) {
      signal.throwIfAborted();
      debug.log("Audio downloader. web ABR config request failed", {
        error: toErrorMessage(error),
      });
    }
  }
  if (typeof data.INNERTUBE_API_KEY !== "string") {
    throw new TypeError("Audio downloader. web ABR config is unavailable");
  }
  debug.log("Audio downloader. web ABR config recovered", {
    source,
    hasContext: Boolean(data.INNERTUBE_CONTEXT),
    loggedIn: data.LOGGED_IN === true,
  });
  return { data_: data };
}

export function buildWebEmbeddedPlayerRequest(
  config: YouTubeConfig,
  videoId: string,
  extractedSignatureTimestamp?: number,
): Record<string, unknown> {
  const { context, client } = cloneInnertubeContext(
    config,
    "Audio downloader. web_embedded context is unavailable",
  );
  client.clientName = "WEB_EMBEDDED_PLAYER";
  client.clientVersion =
    getConfigValue(config, "INNERTUBE_CLIENT_VERSION") ?? client.clientVersion;
  client.originalUrl = `https://www.youtube.com/embed/${videoId}?html5=1`;
  context.thirdParty ??= {};
  context.thirdParty.embedUrl = "https://www.reddit.com/";

  const contentPlaybackContext = buildContentPlaybackContext(
    extractedSignatureTimestamp ?? getConfigValue(config, "STS"),
  );
  const playerContexts = getConfigValue(config, "WEB_PLAYER_CONTEXT_CONFIGS") as
    | {
        WEB_PLAYER_CONTEXT_CONFIG_ID_EMBEDDED_PLAYER?: {
          encryptedHostFlags?: unknown;
        };
      }
    | undefined;
  const encryptedHostFlags =
    playerContexts?.WEB_PLAYER_CONTEXT_CONFIG_ID_EMBEDDED_PLAYER
      ?.encryptedHostFlags;
  if (typeof encryptedHostFlags === "string" && encryptedHostFlags) {
    contentPlaybackContext.encryptedHostFlags = encryptedHostFlags;
  }

  return {
    context,
    videoId,
    playbackContext: { contentPlaybackContext },
    contentCheckOk: true,
    racyCheckOk: true,
  };
}

export function selectWebEmbeddedAudioFormat(
  formats: WebEmbeddedFormat[],
  requestedLanguage?: string,
): WebEmbeddedFormat {
  const withUrl = formats.filter(
    ({ url, signatureCipher }) =>
      typeof url === "string" || typeof signatureCipher === "string",
  );
  const audioOnly = withUrl.filter(
    ({ mimeType }) =>
      mimeType?.includes("audio/") && !mimeType?.includes("video/"),
  );

  // If VOT explicitly selected a source language, prefer that YouTube audio
  // track. BCP-47 variants are matched by exact tag first, then base language.
  const normalizedRequestedLanguage = normalizeAudioLanguage(requestedLanguage);
  const exactLanguageCandidates =
    normalizedRequestedLanguage && normalizedRequestedLanguage !== "auto"
      ? audioOnly.filter(
          (format) =>
            getAudioFormatLanguage(format) === normalizedRequestedLanguage,
        )
      : [];
  let requestedLanguageCandidates = exactLanguageCandidates;
  if (
    requestedLanguageCandidates.length === 0 &&
    normalizedRequestedLanguage &&
    normalizedRequestedLanguage !== "auto"
  ) {
    requestedLanguageCandidates = audioOnly.filter((format) =>
      audioLanguageMatches(
        getAudioFormatLanguage(format),
        normalizedRequestedLanguage,
      ),
    );
  }

  const hasRequested = requestedLanguageCandidates.length > 0;
  const trackCandidates = preferredYouTubeAudioFormats(
    hasRequested ? requestedLanguageCandidates : audioOnly,
    resolveYouTubeAudioPreference(
      formats,
      undefined,
      hasRequested ? normalizedRequestedLanguage : "",
    ),
  );
  const nonDrcCandidates = trackCandidates.filter(
    (format) => !isDrcAudioFormat(format),
  );
  const selected = selectSmallestAudioFormat(
    nonDrcCandidates.length > 0 ? nonDrcCandidates : trackCandidates,
  );

  if (!selected) {
    throw new Error(
      "Audio downloader. web ABR returned no direct audio-only formats",
    );
  }

  return selected;
}

async function sha1(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function buildSidAuthorization(
  scheme: string,
  sid: string,
  origin: string,
  timestamp: string,
  userSessionId?: string,
): Promise<string> {
  const hash = await sha1(
    userSessionId
      ? `${userSessionId} ${timestamp} ${sid} ${origin}`
      : `${timestamp} ${sid} ${origin}`,
  );
  return `${scheme} ${timestamp}_${hash}${userSessionId ? "_u" : ""}`;
}

export async function getYouTubeAuthorization(
  targetWindow: Window,
  userSessionId?: string,
): Promise<string | undefined> {
  const cookies = new Map(
    targetWindow.document.cookie.split("; ").map((cookie) => {
      const separator = cookie.indexOf("=");
      return separator < 0
        ? [cookie, ""]
        : [cookie.slice(0, separator), cookie.slice(separator + 1)];
    }),
  );
  const timestamp = String(Math.round(Date.now() / 1000));
  const origin = "https://www.youtube.com";
  const authorizations = await Promise.all(
    [
      [
        "SAPISIDHASH",
        cookies.get("SAPISID") ?? cookies.get("__Secure-3PAPISID"),
      ],
      ["SAPISID1PHASH", cookies.get("__Secure-1PAPISID")],
      ["SAPISID3PHASH", cookies.get("__Secure-3PAPISID")],
    ].map(async ([scheme, sid]) =>
      sid
        ? buildSidAuthorization(
            scheme,
            sid,
            origin,
            timestamp,
            userSessionId || undefined,
          )
        : "",
    ),
  );
  return authorizations.filter(Boolean).join(" ") || undefined;
}

export type YouTubeSessionAuth = {
  authorization?: string;
  sessionIndex: unknown;
  delegatedSessionId: unknown;
};

export async function resolveYouTubeSessionAuth(
  targetWindow: Window,
  config: YouTubeConfig,
): Promise<YouTubeSessionAuth> {
  const dataSyncId = getConfigValue(config, "DATASYNC_ID");
  const [firstSyncId, secondSyncId] =
    typeof dataSyncId === "string" ? dataSyncId.split("||") : [];
  const delegatedSessionId =
    getConfigValue(config, "DELEGATED_SESSION_ID") ??
    (secondSyncId ? firstSyncId : undefined);
  const authorization = await getYouTubeAuthorization(
    targetWindow,
    toPrimitiveString(
      getConfigValue(config, "USER_SESSION_ID") ??
        (secondSyncId || firstSyncId),
    ) || undefined,
  );
  return {
    authorization,
    sessionIndex: getConfigValue(config, "SESSION_INDEX"),
    delegatedSessionId,
  };
}

export function getPageExperimentFlags(config: YouTubeConfig): string[] {
  const playerContexts = getConfigValue(config, "WEB_PLAYER_CONTEXT_CONFIGS");
  return Object.values(
    playerContexts && typeof playerContexts === "object" ? playerContexts : {},
  ).flatMap((entry: { serializedExperimentFlags?: unknown } | null) =>
    typeof entry?.serializedExperimentFlags === "string"
      ? [entry.serializedExperimentFlags]
      : [],
  );
}

export function getPlayerUrl(config: YouTubeConfig): string | undefined {
  const playerContexts = getConfigValue(config, "WEB_PLAYER_CONTEXT_CONFIGS") as
    | {
        WEB_PLAYER_CONTEXT_CONFIG_ID_EMBEDDED_PLAYER?: { jsUrl?: unknown };
      }
    | undefined;
  const value =
    getConfigValue(config, "PLAYER_JS_URL") ??
    getConfigValue(config, "JS_URL") ??
    playerContexts?.WEB_PLAYER_CONTEXT_CONFIG_ID_EMBEDDED_PLAYER?.jsUrl;
  return typeof value === "string"
    ? new URL(value, "https://www.youtube.com").toString()
    : undefined;
}

type TrustedTypePolicyFactory = {
  createPolicy: (
    name: string,
    rules: { createScript: (value: string) => string },
  ) => { createScript: (value: string) => unknown };
};

// A sandboxed or proxied global can lack trustedTypes while its Function is
// still Trusted Types-checked. The policy and the Function sink must live in
// the same realm, so probe same-origin ancestors for the policy factory.
function resolveTrustedRealm(realm: Window): Window {
  const candidates: Window[] = [realm];
  const add = (candidate: Window | null | undefined): void => {
    if (candidate && candidate !== realm) candidates.push(candidate);
  };
  try {
    add(realm.parent as Window | null);
  } catch {
    // Cross-origin access is denied.
  }
  try {
    add(realm.top as Window | null);
  } catch {
    // Cross-origin access is denied.
  }
  for (const candidate of candidates) {
    try {
      if (
        (candidate as unknown as { trustedTypes?: TrustedTypePolicyFactory })
          .trustedTypes?.createPolicy
      ) {
        return candidate;
      }
    } catch {
      // Cross-origin access is denied.
    }
  }
  return realm;
}

function runChallengeSolver(
  realm: Window,
  preparedPlayer: string,
  signature?: string,
  n?: string,
): { signature?: string; n?: string } {
  const nativeRealm = resolveTrustedRealm(realm);
  const trustedTypes = (
    nativeRealm as unknown as { trustedTypes?: TrustedTypePolicyFactory }
  ).trustedTypes;
  const policy = trustedTypes?.createPolicy(
    `vot-youtube-solver-${crypto.randomUUID()}`,
    {
      createScript: (value) => value,
    },
  );
  // Chrome's Function constructor rejects TrustedScript arguments
  // (crbug.com/1087743), so evaluate through eval, which accepts
  // TrustedScript. The IIFE keeps the player locals out of the page too, and
  // handing its result back as the completion value keeps the solver working
  // when eval runs in another realm than the caller (a sandboxed userscript).
  const source = `(function(){\nconst _result={sig:null,n:null};\n${preparedPlayer}\nreturn _result;\n})()`;
  const script = policy?.createScript(source) ?? source;
  const result = (
    nativeRealm as unknown as { eval: (value: unknown) => unknown }
  ).eval(script) as {
    sig?: ((value: string) => string) | null;
    n?: ((value: string) => string) | null;
  } | null;
  if (!result) {
    throw new Error("Audio downloader. YouTube challenge solver returned none");
  }
  const solved = {
    signature: signature && result.sig ? result.sig(signature) : undefined,
    n: n && result.n ? result.n(n) : undefined,
  };
  if ((signature && !solved.signature) || (n && !solved.n)) {
    throw new Error("Audio downloader. YouTube challenge solve incomplete");
  }
  return solved;
}

const SIG_PATTERN = /^[A-Za-z0-9_-]{20,}={0,2}$/;
export const N_PATTERN = /^[A-Za-z0-9_-]{4,}$/;

// Only reachable functions can be reused. IIFE-local factories need the AST solver.
function listPageFunctions(pageWindow: WebAbrWindow): SigFactory[] {
  const found: SigFactory[] = [];
  const seen = new Set<unknown>();
  let visited = 0;
  const visit = (value: unknown, path: string, depth: number): void => {
    if (!value || seen.has(value) || depth > 3 || visited++ >= 5000) return;
    seen.add(value);
    if (typeof value === "function") {
      found.push({ fn: value as SigFactory["fn"], path });
    } else if (typeof value === "object") {
      try {
        for (const [key, descriptor] of Object.entries(
          Object.getOwnPropertyDescriptors(value),
        )) {
          if ("value" in descriptor) {
            visit(descriptor.value, `${path}.${key}`, depth + 1);
          }
        }
      } catch {
        // Inaccessible objects are not candidates.
      }
    }
  };
  try {
    const descriptors = Object.getOwnPropertyDescriptors(pageWindow);
    visit(descriptors._yt_player?.value, "_yt_player", 0);
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (typeof descriptor.value === "function")
        visit(descriptor.value, key, 0);
    }
  } catch {
    // Cross-origin access is denied.
  }
  return found;
}

// Media URL builders may set alr too; require the decipher factory's URL wiring.
const SIG_FACTORY_NEW_PATTERN =
  /([A-Za-z_$][\w$]*)\s*=\s*new\s+[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\s*\(\s*\1\s*,\s*(?:!\s*0|true)\s*\)\s*;\s*\1\.set\(\s*["']alr["']\s*,\s*["']yes["']\s*\)/;
const EJS_MOCK_URL = "https://youtube.com/watch?v=yt-dlp-wins";

type SigFactory = {
  fn: (url: string, sp: string, s: string) => PageUrlInstance;
  path: string;
};

function isSigFactory({ fn }: SigFactory): boolean {
  try {
    return SIG_FACTORY_NEW_PATTERN.test(Function.prototype.toString.call(fn));
  } catch {
    return false;
  }
}

function pageUrlMethods(proto: object | null) {
  if (!proto) return;
  const descriptors = new Map<string, PropertyDescriptor>();
  for (let current = proto; current; current = Object.getPrototypeOf(current)) {
    for (const [key, descriptor] of Object.entries(
      Object.getOwnPropertyDescriptors(current),
    )) {
      if (!descriptors.has(key)) descriptors.set(key, descriptor);
    }
  }
  const get = descriptors.get("get")?.value;
  const set = descriptors.get("set")?.value;
  if (
    typeof get !== "function" ||
    typeof set !== "function" ||
    typeof descriptors.get("clone")?.value !== "function"
  ) {
    return;
  }
  const transforms = [...descriptors].flatMap(([key, descriptor]) => {
    if (["constructor", "set", "get", "clone"].includes(key)) return [];
    const method = descriptor.value;
    if (typeof method !== "function") return [];
    const source = Function.prototype.toString.call(method);
    return /\.set\(\s*["']n["']\s*,/.test(source) ||
      (/for\s*\([^)]*\bof\b[^)]*\.params\b/.test(source) &&
        /\.params\.set\(/.test(source))
      ? [method as (this: PageUrlInstance) => void]
      : [];
  });
  return { get, set, transforms };
}

type PageSolution = { signature?: string; n?: string };
type PageChallenge = PageSolution & { url: string; sp?: string };

export function validPageValue(
  value: unknown,
  input: string | undefined,
  pattern: RegExp,
): string | undefined {
  if (!input || typeof value !== "string") return;
  let decoded = value;
  for (let index = 0; index < 3 && decoded.includes("%"); index++) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return;
    }
  }
  return decoded !== input && pattern.test(decoded) ? decoded : undefined;
}

export function collectPageSolutions(
  pageWindow: WebAbrWindow,
  challenge: PageChallenge,
): PageSolution[] {
  const realms = new Set<WebAbrWindow>([pageWindow]);
  for (const relation of ["parent", "top"] as const) {
    try {
      const other = pageWindow[relation] as WebAbrWindow | null;
      if (other) realms.add(other);
    } catch {
      // Cross-origin access is denied.
    }
  }
  const solutions: PageSolution[] = [];
  const seen = new Set<SigFactory["fn"]>();
  const collect = (
    instance: PageUrlInstance,
    methods: NonNullable<ReturnType<typeof pageUrlMethods>>,
    transform: ((this: PageUrlInstance) => void) | undefined,
    factory: boolean,
  ): void => {
    const solution: PageSolution = {};
    const readSignature = () => {
      if (!challenge.signature) return;
      const keys = factory ? ["s"] : ["s", challenge.sp];
      for (const key of keys) {
        if (!key) continue;
        const value = validPageValue(
          methods.get.call(instance, key),
          challenge.signature,
          SIG_PATTERN,
        );
        if (value) return value;
      }
    };
    if (challenge.signature) {
      try {
        solution.signature = readSignature();
      } catch {
        // A bad signature must not discard an independently valid n.
      }
    }
    if (challenge.n && transform) {
      try {
        if (factory) methods.set.call(instance, "n", challenge.n);
        solution.n = validPageValue(
          methods.get.call(instance, "n"),
          challenge.n,
          N_PATTERN,
        );
        if (!solution.n) {
          transform.call(instance);
          solution.n = validPageValue(
            methods.get.call(instance, "n"),
            challenge.n,
            N_PATTERN,
          );
          if (!solution.signature) solution.signature = readSignature();
        }
      } catch {
        // Keep the signature even if the n transform fails.
      }
    }
    if (solution.signature || solution.n) solutions.push(solution);
  };
  for (const realm of realms) {
    for (const entry of listPageFunctions(realm)) {
      const { fn, path } = entry;
      if (seen.has(fn)) continue;
      seen.add(fn);
      try {
        if (isSigFactory(entry)) {
          const make = () =>
            fn(
              EJS_MOCK_URL,
              "s",
              encodeURIComponent(challenge.signature ?? ""),
            );
          const instance = make();
          if (!instance || typeof instance !== "object") continue;
          const methods = pageUrlMethods(Object.getPrototypeOf(instance));
          if (!methods) continue;
          collect(instance, methods, methods.transforms[0], true);
          if (challenge.n) {
            for (const transform of methods.transforms.slice(1)) {
              collect(make(), methods, transform, true);
            }
          }
        } else if (challenge.n && path.startsWith("_yt_player.")) {
          const proto = Object.getOwnPropertyDescriptor(fn, "prototype")?.value;
          const methods = pageUrlMethods(proto);
          if (!methods?.transforms.length) continue;
          // Vet the interface and n fingerprint before constructing anything.
          const UrlCtor = fn as unknown as PageUrlClass;
          for (const transform of methods.transforms) {
            try {
              collect(
                new UrlCtor(challenge.url, true),
                methods,
                transform,
                false,
              );
            } catch {
              // One failed construction does not invalidate other candidates.
            }
          }
        }
      } catch {
        // Inaccessible or incompatible page functions are not solutions.
      }
    }
  }
  const consensus: PageSolution = {};
  for (const field of ["signature", "n"] as const) {
    const values = new Set(
      solutions.map((solution) => solution[field]).filter(Boolean),
    );
    if (values.size === 1) consensus[field] = values.values().next().value;
  }
  const merged = new Map<string, PageSolution>();
  for (const solution of solutions) {
    const candidate = {
      signature: solution.signature ?? consensus.signature,
      n: solution.n ?? consensus.n,
    };
    merged.set(JSON.stringify(candidate), candidate);
  }
  return [...merged.values()];
}

export function solveYouTubeChallenges(
  targetWindow: Window,
  playerCode: string,
  signature?: string,
  n?: string,
): { signature?: string; n?: string } {
  const preparedPlayer = preprocessYouTubePlayer(playerCode);
  const errors: string[] = [];
  try {
    // The embed page CSP allows unsafe-eval; its globals are all defined,
    // so the solver setup is a no-op there and Function scope keeps the
    // player code from leaking into the page.
    return runChallengeSolver(targetWindow, preparedPlayer, signature, n);
  } catch (error) {
    errors.push(toErrorMessage(error));
  }
  const sandbox = targetWindow.document.createElement("iframe");
  sandbox.style.display = "none";
  sandbox.setAttribute("aria-hidden", "true");
  sandbox.setAttribute("sandbox", "allow-scripts allow-same-origin");
  (targetWindow.document.body ?? targetWindow.document.documentElement).append(
    sandbox,
  );
  try {
    const realm = sandbox.contentWindow;
    if (!realm) throw new Error("Challenge solver sandbox is unavailable");
    return runChallengeSolver(realm, preparedPlayer, signature, n);
  } catch (error) {
    errors.push(toErrorMessage(error));
  } finally {
    sandbox.remove();
  }
  throw new Error(
    `Audio downloader. YouTube challenge solve failed (${errors.join(" | ")})`,
  );
}

function buildSolvedUrl(
  rawUrl: string,
  sp: string | undefined,
  solved: { signature?: string; n?: string },
): string {
  const url = new URL(rawUrl);
  if (solved.signature)
    url.searchParams.set(sp ?? "signature", solved.signature);
  if (solved.n) url.searchParams.set("n", solved.n);
  return url.toString();
}

async function* resolveWebEmbeddedFormatUrl(
  targetWindow: WebAbrWindow,
  format: WebEmbeddedFormat,
  playerCode: () => Promise<string | undefined>,
  signal: AbortSignal,
): AsyncGenerator<string> {
  signal.throwIfAborted();
  const cipher = format.signatureCipher
    ? new URLSearchParams(format.signatureCipher)
    : undefined;
  const rawUrl = format.url ?? cipher?.get("url");
  if (!rawUrl) {
    throw new Error("Audio downloader. web ABR format URL is unavailable");
  }
  const url = new URL(rawUrl);
  const signature = cipher?.get("s") ?? undefined;
  const n = url.searchParams.get("n") ?? undefined;
  if (!signature && !n) {
    yield url.toString();
    signal.throwIfAborted();
    return;
  }
  const challenge = {
    url: rawUrl,
    sp: cipher?.get("sp") ?? undefined,
    signature,
    n,
  };
  const candidates = collectPageSolutions(targetWindow, challenge);
  signal.throwIfAborted();
  const complete = (solution: PageSolution) =>
    (!signature || !!solution.signature) && (!n || !!solution.n);
  candidates.sort((a, b) => Number(complete(b)) - Number(complete(a)));
  let source: Promise<string | undefined> | undefined;
  const astSolutions = new Map<string, PageSolution>();
  const solve = async (
    signature?: string,
    n?: string,
  ): Promise<PageSolution> => {
    signal.throwIfAborted();
    const key = JSON.stringify([signature, n]);
    const cached = astSolutions.get(key);
    if (cached) return cached;
    source ??= playerCode();
    const code = await source;
    signal.throwIfAborted();
    if (!code) {
      throw new Error("Audio downloader. YouTube player code is unavailable");
    }
    const raw = solveYouTubeChallenges(targetWindow, code, signature, n);
    signal.throwIfAborted();
    const solved = {
      signature: validPageValue(raw.signature, signature, SIG_PATTERN),
      n: validPageValue(raw.n, n, N_PATTERN),
    };
    if ((signature && !solved.signature) || (n && !solved.n)) {
      throw new Error("Audio downloader. YouTube challenge solve invalid");
    }
    astSolutions.set(key, solved);
    return solved;
  };
  const yielded = new Set<string>();
  const errors: string[] = [];
  for (const candidate of candidates) {
    signal.throwIfAborted();
    let solved = candidate;
    try {
      if (!complete(candidate)) {
        const missing = await solve(
          candidate.signature ? undefined : signature,
          candidate.n ? undefined : n,
        );
        solved = {
          signature: candidate.signature ?? missing.signature,
          n: candidate.n ?? missing.n,
        };
      }
    } catch (error) {
      signal.throwIfAborted();
      errors.push(toErrorMessage(error));
      continue;
    }
    signal.throwIfAborted();
    const candidateUrl = buildSolvedUrl(rawUrl, challenge.sp, solved);
    if (!yielded.has(candidateUrl)) {
      yielded.add(candidateUrl);
      yield candidateUrl;
    }
  }
  // Resume only after the consumer has tried downloading the page candidates.
  signal.throwIfAborted();
  let solved: PageSolution;
  try {
    solved = await solve(signature, n);
  } catch (error) {
    signal.throwIfAborted();
    errors.push(toErrorMessage(error));
    throw new Error(
      `Audio downloader. challenge solve failed (${errors.join(" | ")})`,
    );
  }
  signal.throwIfAborted();
  const fallbackUrl = buildSolvedUrl(rawUrl, challenge.sp, solved);
  if (!yielded.has(fallbackUrl)) yield fallbackUrl;
  signal.throwIfAborted();
}

export function buildTvDowngradedPlayerRequest(
  videoId: string,
  options: {
    visitorData?: unknown;
    signatureTimestamp?: number;
    clientVersion?: unknown;
  } = {},
): Record<string, unknown> {
  const contentPlaybackContext = buildContentPlaybackContext(
    options.signatureTimestamp,
  );
  return {
    context: {
      client: {
        clientName: "TVHTML5",
        clientVersion:
          typeof options.clientVersion === "string" && options.clientVersion
            ? options.clientVersion
            : "5.20260707",
        hl: "en",
        gl: "US",
        timeZone: "UTC",
        utcOffsetMinutes: 0,
        userAgent: "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version",
        ...(typeof options.visitorData === "string"
          ? { visitorData: options.visitorData }
          : {}),
      },
    },
    videoId,
    playbackContext: { contentPlaybackContext },
    contentCheckOk: true,
    racyCheckOk: true,
  };
}

export function buildWebPlayerRequest(
  config: YouTubeConfig,
  videoId: string,
  extractedSignatureTimestamp?: number,
): Record<string, unknown> {
  const { context, client } = cloneInnertubeContext(
    config,
    "Audio downloader. web client context is unavailable",
  );
  client.clientName = "WEB";
  client.clientVersion =
    getConfigValue(config, "INNERTUBE_CLIENT_VERSION") ?? client.clientVersion;
  client.originalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  delete context.thirdParty;

  const contentPlaybackContext = buildContentPlaybackContext(
    extractedSignatureTimestamp ?? getConfigValue(config, "STS"),
  );

  return {
    context,
    videoId,
    playbackContext: { contentPlaybackContext },
    contentCheckOk: true,
    racyCheckOk: true,
  };
}

type MobilePlayerClient = "ios" | "android" | "mweb";

const MOBILE_PLAYER_CLIENTS = {
  ios: { name: "IOS", version: "21.26.4" },
  android: { name: "ANDROID", version: "21.26.364" },
  mweb: { name: "MWEB", version: "2.20260708.05.00" },
} as const;

export function buildMobilePlayerRequest(
  config: YouTubeConfig,
  videoId: string,
  name: MobilePlayerClient,
  signatureTimestamp?: number,
): Record<string, unknown> {
  const profile = MOBILE_PLAYER_CLIENTS[name];
  const pageClient = (
    getConfigValue(config, "INNERTUBE_CONTEXT") as
      | { client?: Record<string, unknown> }
      | undefined
  )?.client;
  const client: Record<string, unknown> = {
    clientName: profile.name,
    clientVersion:
      pageClient?.clientName === profile.name && pageClient.clientVersion
        ? pageClient.clientVersion
        : profile.version,
    hl: pageClient?.hl ?? "en",
    gl: pageClient?.gl ?? "US",
    ...(name === "ios"
      ? {
          deviceMake: "Apple",
          deviceModel: "iPhone16,2",
          osName: "iPhone",
          osVersion: "18.3.2.22D82",
        }
      : name === "android"
        ? { osName: "Android", osVersion: "11", androidSdkVersion: 30 }
        : { clientFormFactor: "SMALL_FORM_FACTOR", platform: "MOBILE" }),
  };
  return {
    context: { client },
    videoId,
    playbackContext: {
      contentPlaybackContext: buildContentPlaybackContext(signatureTimestamp),
    },
    contentCheckOk: true,
    racyCheckOk: true,
  };
}

export function buildWebCreatorPlayerRequest(
  videoId: string,
  options: {
    visitorData?: unknown;
    signatureTimestamp?: number;
    clientVersion?: unknown;
  } = {},
): Record<string, unknown> {
  const contentPlaybackContext = buildContentPlaybackContext(
    options.signatureTimestamp,
  );
  return {
    context: {
      client: {
        clientName: "WEB_CREATOR",
        clientVersion:
          typeof options.clientVersion === "string" && options.clientVersion
            ? options.clientVersion
            : "1.20260708.06.00",
        hl: "en",
        gl: "US",
        timeZone: "UTC",
        utcOffsetMinutes: 0,
        ...(typeof options.visitorData === "string"
          ? { visitorData: options.visitorData }
          : {}),
      },
    },
    videoId,
    playbackContext: { contentPlaybackContext },
    contentCheckOk: true,
    racyCheckOk: true,
  };
}

export async function postInnertubePlayer(
  targetWindow: Window,
  signal: AbortSignal,
  apiKey: string,
  body: Record<string, unknown>,
  clientName: string,
  clientVersion: string,
  extra: {
    authorization?: string;
    sessionIndex?: unknown;
    delegatedSessionId?: unknown;
  },
): Promise<WebEmbeddedPlayerResponse> {
  const visitorData = (body.context as { client?: { visitorData?: unknown } })
    ?.client?.visitorData;
  const authenticated = Boolean(extra.authorization);
  signal.throwIfAborted();
  const requestTimeout = createTimeoutSignal(15_000, signal);
  try {
    const response = await targetWindow.fetch(
      `https://www.youtube.com/youtubei/v1/player?prettyPrint=false&key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        credentials: authenticated ? "include" : "omit",
        signal: requestTimeout.signal,
        headers: {
          "content-type": "application/json",
          "x-youtube-client-name": clientName,
          "x-youtube-client-version": clientVersion,
          ...(typeof visitorData === "string"
            ? { "x-goog-visitor-id": visitorData }
            : {}),
          ...(authenticated
            ? {
                authorization: extra.authorization,
                "x-origin": "https://www.youtube.com",
                "x-youtube-bootstrap-logged-in": "true",
                ...(typeof extra.sessionIndex === "number" ||
                typeof extra.sessionIndex === "string"
                  ? { "x-goog-authuser": String(extra.sessionIndex) }
                  : {}),
                ...(typeof extra.delegatedSessionId === "string" &&
                extra.delegatedSessionId
                  ? { "x-goog-pageid": extra.delegatedSessionId }
                  : {}),
              }
            : {}),
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Audio downloader. player request failed (${response.status})`,
      );
    }
    const player = (await response.json()) as WebEmbeddedPlayerResponse;
    const id = player.videoDetails?.videoId;
    if (id && body.videoId && id !== body.videoId)
      throw new Error("Audio downloader. Player returned a different video");
    return player;
  } finally {
    requestTimeout.cleanup();
  }
}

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

export async function* getWebAbrAudioChunks(
  targetWindow: WebAbrWindow,
  videoId: string,
  signal: AbortSignal,
  sourceLanguage?: string,
): AsyncGenerator<AudioChunk> {
  signal.throwIfAborted();
  const config = await resolveYtcfg(targetWindow, signal);
  const apiKey = getConfigValue(config, "INNERTUBE_API_KEY");
  if (typeof apiKey !== "string") {
    throw new TypeError("Audio downloader. web ABR config is unavailable");
  }

  const playerCodes = new Map<string, Promise<string>>();
  const fetchPlayerCode = (
    url = getPlayerUrl(config),
    parentSignal = signal,
  ) => {
    if (!url) return Promise.resolve(undefined);
    let code = playerCodes.get(url);
    if (!code) {
      const timeout = createTimeoutSignal(15_000, parentSignal);
      code = targetWindow
        .fetch(url, { signal: timeout.signal })
        .then(async (response) => {
          if (!response.ok) {
            throw new Error(
              `Audio downloader. YouTube player request failed (${response.status})`,
            );
          }
          return await response.text();
        })
        .catch((error) => {
          playerCodes.delete(url);
          throw error;
        })
        .finally(timeout.cleanup);
      playerCodes.set(url, code);
    }
    return code;
  };
  let sts = Number(getConfigValue(config, "STS"));
  if (Number.isNaN(sts) || sts <= 0) {
    try {
      sts = Number(
        (await fetchPlayerCode())?.match(
          /(?:signatureTimestamp|sts)\s*:\s*(\d{5})/,
        )?.[1],
      );
    } catch (error) {
      signal.throwIfAborted();
      debug.log("Audio downloader. optional signature timestamp unavailable", {
        videoId,
        error: toErrorMessage(error),
      });
    }
  }
  const context = getConfigValue(config, "INNERTUBE_CONTEXT") as
    | { client?: Record<string, unknown> }
    | undefined;
  const clientVersion = toPrimitiveString(
    getConfigValue(config, "INNERTUBE_CLIENT_VERSION") ??
      context?.client?.clientVersion,
  );
  const visitorData =
    context?.client?.visitorData ?? getConfigValue(config, "VISITOR_DATA");
  const dataSyncId = getConfigValue(config, "DATASYNC_ID");
  // Prefer guest playback, but keep the current YouTube session as a fallback
  // for videos that YouTube itself exposes only to the signed-in account.
  const authenticatedAuth = await resolveYouTubeSessionAuth(
    targetWindow,
    config,
  );
  const { authorization, sessionIndex, delegatedSessionId } = authenticatedAuth;
  const loggedIn = getConfigValue(config, "LOGGED_IN") === true;
  const pageExperimentFlags = getPageExperimentFlags(config);
  debug.log("Audio downloader. player auth state", {
    videoId,
    host: targetWindow.location.hostname,
    anonymousFirst: true,
    hasAuthorization: Boolean(authorization),
    sessionIndex: sessionIndex ?? "none",
    hasDelegatedSession: Boolean(delegatedSessionId),
    loggedIn,
  });
  let lastError: unknown;
  let emitted = false;
  let loginRequiredSeen = false;
  let mediaError: unknown;
  // the language a client actually tried to download
  let attemptedLanguage: string | undefined;
  const currentPlayer = targetWindow.ytInitialPlayerResponse;
  const pageFormats = getCurrentAudioTrackContext(targetWindow, videoId);
  const trackContext = [...pageFormats];
  const activeTrack = getActiveYouTubeAudioTrack(targetWindow, videoId);
  const runtimeLanguages = getAvailableYouTubeAudioTrackLanguages(
    targetWindow,
    videoId,
  );
  const requestedLanguage = normalizeYouTubeAudioLanguage(sourceLanguage);
  const evidence = { activeTrack, runtimeLanguages };
  // Only the watch page can name a substitute before a client responds: its
  // inventory, the active track and the runtime list are the whole video.
  const pageLanguage = resolveYouTubeDownloadLanguage(
    pageFormats,
    requestedLanguage,
    evidence,
  );
  // a client response may still report the requested track the watch page
  // omitted, so substitution stops as soon as any of them sees it
  const downloadLanguage = () =>
    pageLanguage === requestedLanguage ||
    hasRequestedAudioLanguage(trackContext, requestedLanguage, activeTrack)
      ? requestedLanguage
      : // a later client can name a supported track the page left out
        resolveYouTubeDownloadLanguage(
          trackContext,
          requestedLanguage,
          evidence,
        );
  // a client that can only offer a substitute waits until every client had the
  // chance to provide the requested language
  const deferred: {
    formats: WebEmbeddedFormat[];
    controller: AbortController;
    start: (
      language: string,
      stopAcquisition: () => void,
    ) => AsyncGenerator<AudioChunk>;
  }[] = [];
  // a client follows the downloader's abort only while it is in use
  const followSignal = (controller: AbortController) => {
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    return () => signal.removeEventListener("abort", abort);
  };
  // bound client acquisition, not the duration of an acquired track
  const boundAcquisition = (controller: AbortController) => {
    const timer = setTimeout(
      () =>
        controller.abort(
          new Error("Audio downloader. Client acquisition timed out"),
        ),
      45_000,
    );
    return () => clearTimeout(timer);
  };
  const hasCurrentPlayer =
    currentPlayer?.videoDetails?.videoId === videoId &&
    Boolean(
      currentPlayer.streamingData?.adaptiveFormats?.length ||
        currentPlayer.streamingData?.formats?.length,
    );
  for (const name of [
    ...(hasCurrentPlayer ? ["current"] : []),
    "web",
    "ios",
    "android",
    "mweb",
    "web_embedded",
    "tv_downgraded",
    "web_creator",
  ]) {
    signal.throwIfAborted();
    debug.log("Audio downloader. trying player client", {
      videoId,
      client: name,
    });
    const candidateController = new AbortController();
    const detach = followSignal(candidateController);
    const stopAcquisition = boundAcquisition(candidateController);
    const candidateSignal = candidateController.signal;
    const isMobileClient = name in MOBILE_PLAYER_CLIENTS;
    try {
      const fetchedConfig =
        name === "tv_downgraded"
          ? await fetchTvConfig(targetWindow, candidateSignal, videoId)
          : undefined;
      const options = {
        visitorData: fetchedConfig?.visitorData ?? visitorData,
        signatureTimestamp: fetchedConfig?.signatureTimestamp ?? sts,
        clientVersion: fetchedConfig?.clientVersion,
      };
      // Studio cannot be fetched from the embed realm without CORS permission.
      let candidateBody: Record<string, unknown>;
      switch (name) {
        case "web_embedded":
          candidateBody = buildWebEmbeddedPlayerRequest(config, videoId, sts);
          break;
        case "tv_downgraded":
          candidateBody = buildTvDowngradedPlayerRequest(videoId, options);
          break;
        case "current":
        case "web":
          candidateBody = buildWebPlayerRequest(config, videoId, sts);
          break;
        case "ios":
        case "android":
        case "mweb":
          candidateBody = buildMobilePlayerRequest(config, videoId, name, sts);
          break;
        default:
          candidateBody = buildWebCreatorPlayerRequest(videoId, options);
      }
      const candidateContext = candidateBody.context as {
        client: Record<string, unknown>;
      };
      if (typeof options.visitorData === "string") {
        candidateContext.client.visitorData = options.visitorData;
      }
      const postPlayer = (authenticated: boolean) =>
        postInnertubePlayer(
          targetWindow,
          candidateSignal,
          fetchedConfig?.apiKey ?? apiKey,
          candidateBody,
          {
            web_embedded: "56",
            tv_downgraded: "7",
            web: "1",
            current: "1",
            web_creator: "62",
            ios: "5",
            android: "3",
            mweb: "2",
          }[name] ?? "62",
          toPrimitiveString(
            candidateContext.client.clientVersion,
            clientVersion,
          ),
          authenticated ? authenticatedAuth : {},
        );
      let usedCurrentPlayer = false;
      const requestPlayer = async (authenticated = false) => {
        const response =
          name === "current" && currentPlayer && !usedCurrentPlayer
            ? currentPlayer
            : await postPlayer(authenticated);
        usedCurrentPlayer = true;
        const status = response.playabilityStatus?.status ?? "";
        if (status === "LOGIN_REQUIRED") {
          loginRequiredSeen = true;
        }
        if (
          !authenticated &&
          authorization &&
          !isMobileClient &&
          /LOGIN_REQUIRED|AGE_CHECK_REQUIRED|CONTENT_CHECK_REQUIRED/.test(
            status,
          )
        ) {
          debug.log("Audio downloader. retrying player with YouTube session", {
            videoId,
            client: name,
            status,
          });
          return { response: await postPlayer(true), authenticated: true };
        }
        return { response, authenticated };
      };
      const getCode = () =>
        fetchPlayerCode(fetchedConfig?.playerUrl, candidateSignal);
      const initialPlayer = await requestPlayer();
      const playerResponse = initialPlayer.response;
      const requestAuthenticated = initialPlayer.authenticated;
      const formats = getPlayerFormats(playerResponse);
      if (playerResponse !== currentPlayer) trackContext.push(...formats);
      if (!formats.length) {
        const status = playerResponse.playabilityStatus;
        throw new Error(
          `Audio downloader. ${name} ${status?.status ?? "failed"}: ${
            status?.reason ?? status?.messages?.join(" ") ?? "no streaming data"
          }`,
        );
      }
      // AudioChunk has no container metadata or demux stage: never label muxed/video bytes as audio.
      const directFormats = formats.filter((entry) =>
        Boolean(entry.url?.trim() || entry.signatureCipher?.trim()),
      );
      // a generator, so a client kept for a substitute still downloads from the
      // formats it already returned
      const start = async function* (
        language: string,
        stopAcquisition: () => void,
      ): AsyncGenerator<AudioChunk> {
        let mediaFailure: unknown;
        const format = selectYouTubeAudioFormat(directFormats, {
          requestedLanguage: language,
          trackContext,
          activeTrack,
        });
        if (!format) {
          throw new Error(
            "Audio downloader. web ABR returned no direct audio-only formats",
          );
        }
        attemptedLanguage = language;
        const fetchedFlags = fetchedConfig?.experimentFlags;
        const poTokenBinding = selectGvsPoTokenBinding(videoId, {
          loggedIn: requestAuthenticated,
          dataSyncId:
            playerResponse.responseContext?.mainAppWebResponseContext
              ?.datasyncId ||
            dataSyncId ||
            fetchedConfig?.dataSyncId,
          visitorData: candidateContext.client.visitorData ?? visitorData,
          experimentFlags: fetchedFlags?.length
            ? fetchedFlags
            : pageExperimentFlags,
        });
        let poToken: Promise<string | undefined> | undefined;
        const authorizeUrl = async (streamUrl: string) => {
          const url = new URL(streamUrl);
          if (
            name !== "ios" &&
            name !== "android" &&
            !url.searchParams.has("pot") &&
            poTokenBinding
          ) {
            poToken ??= mintPagePoToken(
              targetWindow,
              poTokenBinding.value,
              candidateSignal,
            );
            const token = await poToken;
            if (token) url.searchParams.set("pot", token);
          }
          return url.toString();
        };
        for await (const solvedUrl of resolveWebEmbeddedFormatUrl(
          targetWindow,
          format,
          getCode,
          candidateSignal,
        )) {
          try {
            const streamUrl = await authorizeUrl(solvedUrl);
            const contentLength =
              Number(format.contentLength) ||
              (await probeContentLength(
                targetWindow,
                streamUrl,
                candidateSignal,
              ));
            const refreshUrl = async () => {
              const refreshedPlayer = await requestPlayer(requestAuthenticated);
              const refreshedFormats = getPlayerFormats(
                refreshedPlayer.response,
              );
              trackContext.push(...refreshedFormats);
              const refreshed = selectYouTubeAudioFormat(
                refreshedFormats.filter(
                  (entry) =>
                    entry.itag === format.itag &&
                    entry.mimeType === format.mimeType &&
                    Number(entry.contentLength) === contentLength &&
                    entry.lastModified === format.lastModified &&
                    Boolean(
                      entry.url?.trim() || entry.signatureCipher?.trim(),
                    ) &&
                    sameYouTubeAudioTrack(format, entry),
                ),
                {
                  requestedLanguage: language,
                  trackContext,
                  activeTrack,
                },
              );
              if (!refreshed)
                throw new Error(
                  "Audio downloader. Refreshed audio format changed",
                );
              const urls = resolveWebEmbeddedFormatUrl(
                targetWindow,
                refreshed,
                getCode,
                candidateSignal,
              );
              try {
                const next = await urls.next();
                if (!next.done) return await authorizeUrl(next.value);
              } finally {
                await urls.return(undefined);
              }
              throw new Error(
                "Audio downloader. Refreshed audio URL unavailable",
              );
            };
            // Bound client acquisition, not the duration of a successfully acquired track.
            candidateSignal.throwIfAborted();
            stopAcquisition();
            for await (const chunk of downloadMediaRanges(
              targetWindow,
              streamUrl,
              contentLength,
              candidateSignal,
              refreshUrl,
            )) {
              emitted = true;
              yield chunk;
            }
            return;
          } catch (error) {
            signal.throwIfAborted();
            if (emitted) throw error;
            mediaFailure = error;
            mediaError = error;
            // Nothing escaped this candidate: try another solve or client from byte zero.
          }
        }
        // no solve produced audio, so this client failed as a whole
        throw (
          mediaFailure ??
          new Error("Audio downloader. web ABR returned no playable audio URL")
        );
      };
      if (!hasRequestedAudioLanguage(directFormats, requestedLanguage)) {
        const substitute = resolveYouTubeDownloadLanguage(
          trackContext,
          requestedLanguage,
          evidence,
        );
        // a supported track the page already named is downloaded at once; a
        // substitute, or an unsupported track auto would only play as a last
        // resort, waits for a client that knows a better one
        if (
          (substitute !== requestedLanguage &&
            hasRequestedAudioLanguage(directFormats, substitute) &&
            (pageLanguage === requestedLanguage ||
              !isSupportedDownloadLanguage(substitute))) ||
          (!requestedLanguage &&
            !substitute &&
            hasOnlyUnsupportedAudioLanguages(directFormats))
        ) {
          deferred.push({
            formats: directFormats,
            controller: candidateController,
            start,
          });
          continue;
        }
      }
      yield* start(downloadLanguage(), stopAcquisition);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof Error &&
        error.message === "YOUTUBE_SIGN_IN_SUGGESTED"
      ) {
        loginRequiredSeen = true;
      }
      if (emitted) throw error;
      debug.log("Audio downloader. player client format failed", {
        videoId,
        client: name,
        error: toErrorMessage(error),
      });
      lastError = error;
    } finally {
      stopAcquisition();
      detach();
    }
  }
  // no client provided the requested language, so the track the combined
  // inventory confirms is downloaded from a client that returned it
  const substitute = attemptedLanguage
    ? requestedLanguage
    : resolveYouTubeDownloadLanguage(trackContext, requestedLanguage, evidence);
  const candidates =
    substitute === requestedLanguage && requestedLanguage ? [] : deferred;
  // auto kept an unsupported track, which is only the native choice to play
  const language = substitute === requestedLanguage ? "" : substitute;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    // only the formats a client returned can prove it offers that track
    if (language && !hasRequestedAudioLanguage(candidate.formats, language))
      continue;
    // that track is the download target from now on
    attemptedLanguage = language;
    const detach = followSignal(candidate.controller);
    const stopAcquisition = boundAcquisition(candidate.controller);
    try {
      yield* candidate.start(language, stopAcquisition);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (emitted) throw error;
      lastError = error;
    } finally {
      stopAcquisition();
      detach();
    }
  }
  const cause = mediaError ?? lastError;
  let fallbackError =
    cause instanceof Error
      ? cause
      : new Error("Audio downloader. no playable audio formats");
  if (loginRequiredSeen && !authorization) {
    fallbackError = new Error("YOUTUBE_SIGN_IN_SUGGESTED", { cause });
  } else if (/LOGIN_REQUIRED|UNPLAYABLE/.test(fallbackError.message)) {
    fallbackError = new Error(
      `${fallbackError.message}. ${authorization ? "Anonymous playback and the available signed-in YouTube session were both unable" : "Anonymous playback was unable"} to provide a playable audio stream`,
      { cause: fallbackError },
    );
  }
  throw fallbackError;
}
