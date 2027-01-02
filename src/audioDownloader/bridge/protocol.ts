import {
  type AudioBridgeStrategy,
  isAudioBridgeStrategy,
} from "#audioDownloader/core/strategy.ts";
import type {
  getYouTubeAudioConstraints,
  YouTubeAudioPreference,
} from "#audioDownloader/youtube/selection.ts";

export const MSE_BRIDGE_MESSAGE_TYPE = "get-audio-chunks-by-mse-in-main-world";
export const MSE_BRIDGE_READY_MESSAGE_TYPE = "vot-mse-proxy-ready";
export const MSE_BRIDGE_MESSAGE_TIMEOUT_MS = 5 * 60_000;
export const STREAM_TIMEOUT_MS = 30 * 60_000;
// long SABR/WebABR runs ping the bridge so it can extend its own timeout
export const MSE_BRIDGE_HEARTBEAT_MS = 30_000;

export type MseBridgeDirection = "request" | "response" | "iframe-response";

export type MseBridgeRequestPayload = {
  pureVideoId: string;
  audioDownloadType: AudioBridgeStrategy;
  sourceLanguage?: string;
};

export type MseBridgeMessage = {
  messageId: string;
  messageType: string;
  messageDirection: MseBridgeDirection;
  payload?: unknown;
  error?: string;
  isAborted?: boolean;
  isStreamFinished?: boolean;
  isProgress?: boolean;
  audioConstraints?: ReturnType<typeof getYouTubeAudioConstraints>;
  audioPreference?: YouTubeAudioPreference;
  // language the watch page resolved for the download; the embed may see less
  audioLanguage?: string;
};

function readPayload(
  message: MseBridgeMessage,
): Record<string, unknown> | undefined {
  const { payload } = message;
  return payload && typeof payload === "object"
    ? (payload as Record<string, unknown>)
    : undefined;
}

export function getMseBridgeVideoId(
  message: MseBridgeMessage,
): string | undefined {
  const videoId = readPayload(message)?.pureVideoId;
  return typeof videoId === "string" ? videoId : undefined;
}

export function getMseBridgeDownloadType(
  message: MseBridgeMessage,
): AudioBridgeStrategy | undefined {
  const audioDownloadType = readPayload(message)?.audioDownloadType;
  return isAudioBridgeStrategy(audioDownloadType)
    ? audioDownloadType
    : undefined;
}

export function getMseBridgeSourceLanguage(
  message: MseBridgeMessage,
): string | undefined {
  const sourceLanguage = readPayload(message)?.sourceLanguage;
  return typeof sourceLanguage === "string" && sourceLanguage
    ? sourceLanguage
    : undefined;
}
