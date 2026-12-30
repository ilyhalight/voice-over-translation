import type { RequestLang } from "@vot.js/shared/types/data";
import { afterEach, expect, test, vi } from "vitest";
import { VOTVideoManager } from "../src/core/videoManager";
import type { Status } from "../src/types/components/votButton";
import { handleTranslationButtonCommand } from "../src/ui/translationCommands";
import type { VideoHandler } from "../src/VideoHandler";
import { initExtraEvents } from "../src/videoHandler/modules/events";
import { translateFunc as translatePlayback } from "../src/videoHandler/modules/translationPlayback";

afterEach(() => vi.unstubAllGlobals());

const audio = { itag: 249, mimeType: "audio/webm" };
const russianDefault = {
  ...audio,
  audioTrack: { id: "ru.3", audioIsDefault: true },
  contentLength: "2",
};
const englishOriginal = {
  ...audio,
  audioTrack: { id: "en.4" },
  xtags: "ChEKBWFjb250EghvcmlnaW5hbAoKCgRsYW5nEgJlbg",
  contentLength: "9",
};
const german = { ...audio, audioTrack: { id: "de.10" }, contentLength: "1" };

async function setup(
  videoId: string,
  {
    host = "youtube",
    playerId = videoId,
    isLive = false,
    active = "ru.3",
    formats = [russianDefault, englishOriginal, german],
  } = {},
) {
  const response = {
    videoDetails: { videoId: playerId, title: "clip", isLive },
    streamingData: { adaptiveFormats: formats },
  };
  const track = (id: string) => ({
    getLanguageInfo: () => ({ id, getId: () => id }),
  });
  const player = Object.assign(new EventTarget(), {
    active,
    getPlayerResponse: () => response,
    getVideoData: () => ({ video_id: playerId }),
    getAudioTrack: () => track(player.active),
    getAvailableAudioTracks: () => formats.map((f) => track(f.audioTrack.id)),
  });
  const location = new URL(
    `https://example.test/video/${videoId}?v=${videoId}`,
  );
  const document = Object.assign(new EventTarget(), {
    title: "clip",
    querySelector: (selector: string) =>
      selector === "#movie_player" ? player : null,
  });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, location });
  vi.stubGlobal("MutationObserver", class {});

  const translateFunc = vi.fn();
  const state = { active: false, loading: false, status: "none" as Status };
  const transformBtn = vi.fn();
  const command = () =>
    handleTranslationButtonCommand({
      videoHandler: handler,
      currentStatus: state.status,
      currentLoading: state.loading,
      transformBtn,
    });
  const autoTranslate = vi.fn(command);
  const stopTranslation = vi.fn(async () => {
    state.active = state.loading = false;
    state.status = "none";
    handler.actionsAbortController.abort();
    handler.actionsAbortController = new AbortController();
  });
  const handler = {
    site: { host, needExtraData: host === "youtube", url: location.origin },
    translateFromLang: "auto",
    translateToLang: "ru",
    data: { autoTranslate: true, dontTranslateLanguages: ["ru"] },
    abortController: new AbortController(),
    actionsAbortController: new AbortController(),
    stopTranslation,
    video: new EventTarget(),
    container: new EventTarget(),
    getEventContainer: () => null,
    refreshOverlayMount: vi.fn(),
    rebindOverlayVisibilityTargets: vi.fn(),
    hasActiveSource: () => state.active,
    uiManager: {
      handleTranslationBtnClick: autoTranslate,
      votOverlayView: {
        overlayViewControls: {
          getIsLoading: () => state.loading,
          getStatus: () => state.status,
          setIsLoading: (loading: boolean) => {
            state.loading = loading;
          },
          setDetectedLanguage: vi.fn(),
          setResponseLanguage: vi.fn(),
        },
      },
    },
    translateFunc,
  } as unknown as VideoHandler;
  const manager = new VOTVideoManager(handler);
  handler.videoManager = manager;
  handler.videoValidator = manager.videoValidator.bind(manager);
  handler.setSelectMenuValues = manager.setSelectMenuValues.bind(manager);
  const data = await manager.getVideoData();
  handler.videoData = data;
  // the lifecycle copies auto-detection into translateFromLang before the click
  handler.setSelectMenuValues(data.detectedLanguage, data.responseLanguage);
  const select = (language: RequestLang) => {
    data.detectedLanguage = handler.translateFromLang = language;
    manager.rememberUserLanguageSelection(videoId, language);
  };
  const request = async () => {
    await command();
    expect(translateFunc).toHaveBeenCalled();
    return translateFunc.mock.lastCall?.[2];
  };
  return {
    data,
    handler,
    manager,
    player,
    select,
    request,
    autoTranslate,
    state,
    command,
    translateFunc,
    stopTranslation,
    transformBtn,
  };
}

function usePlayback(handler: VideoHandler) {
  const translateVideoImpl = vi.fn(
    async (_video: VideoHandler["videoData"], _source: RequestLang) => ({
      url: "translation",
      usedLivelyVoice: false,
    }),
  );
  const cacheManager = { getTranslation: vi.fn(), setTranslation: vi.fn() };
  const getTranslationCacheKey = vi.fn((id, from, to) => `${id}:${from}:${to}`);
  const updateTranslation = vi.fn(async (url: string) => {
    handler.downloadTranslation = { videoId: handler.videoData.videoId, url };
  });
  Object.assign(handler, {
    waitForPendingStopTranslate: vi.fn(),
    getVideoVolume: () => 1,
    isActionStale: () => false,
    getPreferredSubtitlesLanguage: () => undefined,
    translationHandler: { translateVideoImpl },
    getTranslationCacheKey,
    cacheManager,
    updateTranslation,
    transformBtn: vi.fn(),
    translateFunc: translatePlayback.bind(handler),
  });
  return {
    translateVideoImpl,
    cacheManager,
    getTranslationCacheKey,
    updateTranslation,
  };
}

test("the command requests the original, not the active personalized default", async () => {
  const { data, handler, request, autoTranslate } = await setup("kX3nB4PpJko");
  expect.soft(data.detectedLanguage).toBe("en");
  initExtraEvents.call(handler);
  expect(await request()).toBe("en");
  expect(autoTranslate).not.toHaveBeenCalled();
});

test("late original metadata supersedes the already resolved source and updates the cache", async () => {
  const formats = [russianDefault, german];
  const { data, manager, player, request } = await setup("late", { formats });
  expect(data.detectedLanguage).toBe("ru");
  formats.push(englishOriginal);
  expect(await request()).toBe("en");
  expect(data.detectedLanguage).toBe("en");
  formats.length = 0;
  player.active = "und";
  expect((await manager.getVideoData()).detectedLanguage).toBe("en");
});

test("auto-translation validates the late original before excluding the dubbed language", async () => {
  const formats = [russianDefault, german];
  const { manager, data } = await setup("validate", { formats });
  formats.push(englishOriginal);
  await expect(manager.videoValidator()).resolves.toBe(true);
  expect(data.detectedLanguage).toBe("en");

  const dubbedOnly = await setup("validate-dubbed", {
    formats: [russianDefault],
  });
  await expect(dubbedOnly.manager.videoValidator()).rejects.toMatchObject({
    unlocalizedMessage: "VOTDisableFromYourLang",
  });
});

test("track changes cannot replace a VOT choice, and returning to auto restores the original", async () => {
  const { handler, player, select, request, autoTranslate } =
    await setup("manual");
  initExtraEvents.call(handler);
  select("ru");
  player.active = "de.10";
  player.dispatchEvent(new Event("onStateChange"));
  expect(await request()).toBe("ru");
  expect(autoTranslate).not.toHaveBeenCalled();
  select("auto");
  expect(await request()).toBe("en");
});

test("metadata can arrive without a track switch, ordinary playback events do not rescan formats", async () => {
  const formats = [russianDefault, german];
  const { data, handler, player, autoTranslate, stopTranslation } = await setup(
    "metadata",
    {
      formats,
    },
  );
  const { translateVideoImpl } = usePlayback(handler);
  initExtraEvents.call(handler);
  const readResponse = vi.spyOn(player, "getPlayerResponse");
  player.dispatchEvent(new Event("onStateChange"));
  expect(readResponse).not.toHaveBeenCalled();
  formats.push(englishOriginal);
  const readTrack = vi.spyOn(player, "getAudioTrack");
  player.dispatchEvent(new Event("onApiChange"));
  expect(readTrack).toHaveBeenCalledTimes(2);
  expect(readResponse).toHaveBeenCalledTimes(1);
  expect(data.detectedLanguage).toBe("en");
  player.dispatchEvent(new Event("onApiChange"));
  player.active = "de.10";
  player.dispatchEvent(new Event("onStateChange"));
  expect(handler.translateFromLang).toBe("en");
  expect(autoTranslate).toHaveBeenCalledTimes(1);
  await autoTranslate.mock.results[0].value;
  expect(translateVideoImpl).toHaveBeenCalledTimes(1);
  expect(translateVideoImpl.mock.calls[0][1]).toBe("en");
  expect(stopTranslation).not.toHaveBeenCalled();
});

test("the default beats cheaper audio only when the original and active track are unknown", async () => {
  const { data, request } = await setup("default", {
    active: "und",
    formats: [german, russianDefault],
  });
  expect(data.detectedLanguage).toBe("ru");
  expect(await request()).toBe("ru");
});

test("without an original, sync follows the active track and triggers auto-translation once", async () => {
  const { handler, player, request, autoTranslate } = await setup("active", {
    formats: [russianDefault, german],
  });
  initExtraEvents.call(handler);
  player.active = "de.10";
  player.dispatchEvent(new Event("onApiChange"));
  player.dispatchEvent(new Event("onStateChange"));
  await autoTranslate.mock.results[0].value;
  expect(await request()).toBe("de");
  expect(autoTranslate).toHaveBeenCalledTimes(1);
});

test("stale SPA audio cannot supply the source via the helper, events or fallback", async () => {
  const { data, handler, request } = await setup("new", { playerId: "old" });
  expect.soft(data.detectedLanguage).toBe("auto");
  initExtraEvents.call(handler);
  expect(await request()).toBe("auto");
});

test("an unsupported original does not replace a supported active track", async () => {
  const dutchOriginal = {
    ...englishOriginal,
    audioTrack: { id: "nl.4" },
    xtags: "acont=original:lang=nl",
  };
  const { request } = await setup("unsupported", {
    active: "de.10",
    formats: [russianDefault, german, dutchOriginal],
  });
  expect(await request()).toBe("de");
});

test("YouTube streams and host-forced detection bypass audio selection", async () => {
  const stream = await setup("live", { isLive: true });
  initExtraEvents.call(stream.handler);
  expect(stream.data.detectedLanguage).toBe("auto");
  const forced = await setup("forced", { host: "rutube" });
  expect(await forced.request()).toBe("ru");
});

test("detection never calls setAudioTrack for auto or an explicit source language", async () => {
  const { handler, player, request, select } = await setup("no-switch");
  const setAudioTrack = vi.fn();
  Object.assign(player, { setAudioTrack });
  initExtraEvents.call(handler);
  expect(await request()).toBe("en");
  player.active = "de.10";
  player.dispatchEvent(new Event("onStateChange"));
  select("de");
  expect(await request()).toBe("de");
  expect(setAudioTrack).not.toHaveBeenCalled();
});
