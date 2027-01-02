import { VOTJSError } from "@vot.js/core/client";
import { VideoTranslationStatus } from "@vot.js/core/types/providers/yandex";

import { safeNestedGet } from "#utils/errors.ts";
import VOTLocalizedError from "../../VOTLocalizedError";

export function getTranslationServerErrorMessage(
  value: unknown,
): string | undefined {
  const msg = safeNestedGet(value, ["data", "message"]);
  return typeof msg === "string" && msg.length > 0 ? msg : undefined;
}

export function isTranslationAuthError(error: unknown): boolean {
  return (
    safeNestedGet(error, ["data", "status"]) ===
    VideoTranslationStatus.SESSION_REQUIRED
  );
}

export function notifyTranslationFailureIfNeeded(options: {
  aborted: boolean;
  translateApiErrorsEnabled: boolean;
  hadAsyncWait: boolean;
  videoId?: string;
  error: unknown;
  notify(params: { videoId?: string; message?: unknown }): void;
}): boolean {
  if (options.aborted) {
    return false;
  }

  if (!options.translateApiErrorsEnabled || !options.hadAsyncWait) {
    return options.hadAsyncWait;
  }

  options.notify({
    videoId: options.videoId,
    message: options.error,
  });
  return false;
}

export function mapVotClientErrorForUi(
  error: unknown,
  hasAccountToken = false,
): unknown {
  if (isTranslationAuthError(error)) {
    return new VOTLocalizedError(
      hasAccountToken ? "VOTYandexTokenExpired" : "VOTAccountRequired",
    );
  }

  if (!(error instanceof VOTJSError)) return error;

  switch (error.message) {
    case "Yandex couldn't translate video":
      return getTranslationServerErrorMessage(error)
        ? error
        : new VOTLocalizedError("requestTranslationFailed");
    case "Failed to request video translation":
      return new VOTLocalizedError("requestTranslationFailed");
    case "Audio link wasn't received from Yandex response":
      return new VOTLocalizedError("audioNotReceived");
    default:
      return error;
  }
}
