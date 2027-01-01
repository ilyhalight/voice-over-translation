import type { RequestLang, ResponseLang } from "@vot.js/shared/types/data";

import type { CacheTranslationSuccess } from "#modules/cache/types.ts";
import type { VideoData } from "#types/videoHandler.ts";
import { isSupportGMXhr } from "#utils/gm.ts";

export type ActionContext = {
  gen: number;
  videoId: string;
};

export type TranslationAudioResult = {
  url: string;
  usedLivelyVoice: boolean;
};

type TranslationRequester = {
  translateVideoImpl(
    videoData: VideoData,
    requestLang: RequestLang,
    responseLang: ResponseLang,
    translationHelp: VideoData["translationHelp"],
    shouldSendFailedAudio: boolean,
    signal: AbortSignal,
    options?: { onTranslationWaiting?: () => void },
  ): Promise<TranslationAudioResult | null>;
};

export function normalizeTranslationHelp(
  translationHelp: VideoData["translationHelp"] | undefined,
): VideoData["translationHelp"] {
  return translationHelp ?? null;
}

export async function requestTranslationAudio(
  requester: TranslationRequester,
  options: {
    videoData: VideoData;
    requestLang: RequestLang;
    responseLang: ResponseLang;
    translationHelp: VideoData["translationHelp"] | undefined;
    signal: AbortSignal;
    onTranslationWaiting?: () => void;
  },
): Promise<TranslationAudioResult | null> {
  let waitingNotified = false;
  const onTranslationWaiting = options.onTranslationWaiting
    ? () => {
        if (waitingNotified) return;
        waitingNotified = true;
        options.onTranslationWaiting?.();
      }
    : undefined;

  const response = await requester.translateVideoImpl(
    options.videoData,
    options.requestLang,
    options.responseLang,
    normalizeTranslationHelp(options.translationHelp),
    !isSupportGMXhr,
    options.signal,
    { onTranslationWaiting },
  );

  if (!response?.url) {
    return null;
  }

  return {
    url: response.url,
    usedLivelyVoice: Boolean(response.usedLivelyVoice),
  };
}

function buildTranslationCacheValue(options: {
  videoId: string;
  requestLang: string;
  responseLang: string;
  fallbackUrl: string;
  downloadTranslationUrl?: string | null;
  usedLivelyVoice: boolean;
}): CacheTranslationSuccess {
  return {
    videoId: options.videoId,
    from: options.requestLang,
    to: options.responseLang,
    url: options.downloadTranslationUrl ?? options.fallbackUrl,
    useLivelyVoice: options.usedLivelyVoice,
  };
}

/**
 * Executes an async action with staleness guards before and after.
 * Returns true if the action completed without becoming stale.
 *
 * Centralizes the "check stale -> act -> re-check stale" pattern that was
 * previously duplicated across updateTranslationIfFresh and
 * requestAndApplyTranslation.
 */
export async function withStaleGuard(
  actionContext: ActionContext | undefined,
  isActionStale: (ctx?: ActionContext) => boolean,
  action: () => Promise<void>,
): Promise<boolean> {
  if (isActionStale(actionContext)) return false;
  await action();
  return !isActionStale(actionContext);
}

export async function updateTranslationIfFresh(options: {
  url: string;
  actionContext?: ActionContext;
  usedLivelyVoice?: boolean;
  isActionStale(actionContext?: ActionContext): boolean;
  updateTranslation(
    url: string,
    actionContext?: ActionContext,
    usedLivelyVoice?: boolean,
  ): Promise<void>;
}): Promise<boolean> {
  return withStaleGuard(options.actionContext, options.isActionStale, () =>
    options.updateTranslation(
      options.url,
      options.actionContext,
      options.usedLivelyVoice,
    ),
  );
}

export function setTranslationCacheValue(options: {
  cacheKey: string;
  setTranslation(key: string, value: CacheTranslationSuccess): void;
  videoId: string;
  requestLang: string;
  responseLang: string;
  fallbackUrl: string;
  downloadTranslationUrl?: string | null;
  usedLivelyVoice: boolean;
}): void {
  options.setTranslation(
    options.cacheKey,
    buildTranslationCacheValue({
      videoId: options.videoId,
      requestLang: options.requestLang,
      responseLang: options.responseLang,
      fallbackUrl: options.fallbackUrl,
      downloadTranslationUrl: options.downloadTranslationUrl,
      usedLivelyVoice: options.usedLivelyVoice,
    }),
  );
}
