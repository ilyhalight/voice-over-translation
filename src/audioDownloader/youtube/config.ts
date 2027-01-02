import type {
  WebAbrWindow,
  YouTubeConfig,
} from "#audioDownloader/youtube/player.ts";
import { createTimeoutSignal } from "#utils/abort.ts";
import debug from "#utils/debug.ts";
import { toErrorMessage } from "#utils/errors.ts";

export function getConfigValue(config: YouTubeConfig, key: string): unknown {
  return config.get?.(key) ?? config.data_?.[key];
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

type FetchedClientConfig = {
  apiKey?: string;
  clientVersion?: string;
  visitorData?: string;
  playerUrl?: string;
  signatureTimestamp?: number;
  dataSyncId?: string;
  experimentFlags?: string[];
};

export async function fetchTvConfig(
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
