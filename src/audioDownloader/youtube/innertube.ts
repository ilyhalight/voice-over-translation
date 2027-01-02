import { getConfigValue } from "#audioDownloader/youtube/config.ts";
import type {
  WebEmbeddedPlayerResponse,
  YouTubeConfig,
} from "#audioDownloader/youtube/player.ts";
import { createTimeoutSignal } from "#utils/abort.ts";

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

export const MOBILE_PLAYER_CLIENTS = {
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
