import { config } from "@vot.js/shared";
import { afterEach, expect, test, vi } from "vitest";

(globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
const { initMseProxyHandler } = await import(
  "../src/audioDownloader/strategies/mse/handler"
);
const { WEB_ABR_STRATEGY, WEB_MSE_PROXY_STRATEGY } = await import(
  "../src/audioDownloader/core/strategy"
);
const { getAudioFromBridge } = await import(
  "../src/audioDownloader/bridge/client"
);

const videoId = "dQw4w9WgXcQ";
const watchOrigin = "https://m.youtube.com";
const english = { getLanguageInfo: () => ({ getId: () => "en-US.4" }) };
const german = { getLanguageInfo: () => ({ id: "de.10" }) };
const hans = { getLanguageInfo: () => ({ getId: () => "zh-Hans.3" }) };
const hant = { getLanguageInfo: () => ({ getId: () => "zh-Hant.8" }) };
const chinese = {
  getVideoData: () => ({ video_id: videoId }),
  getAvailableAudioTracks: () => [hans, hant],
  getAudioTrack: () => hans,
};

function trackResponse(id = videoId) {
  return {
    videoDetails: { videoId: id },
    streamingData: {
      adaptiveFormats: [{ mimeType: "audio/webm", audioTrackId: "zh-Hans.3" }],
      formats: [{ mimeType: "audio/webm", xtags: "lang=zh-Hant" }],
    },
  };
}

const multi = {
  getVideoData: () => ({ video_id: videoId }),
  getAvailableAudioTracks: () => [german, english],
};

class FakeMediaSource extends EventTarget {
  readyState = "open";
  addSourceBuffer() {
    return { appendBuffer() {}, buffered: { length: 0 } };
  }
  endOfStream() {
    this.readyState = "ended";
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function requestMessage(sourceLanguage: string) {
  return {
    messageId: "test",
    messageType: "get-audio-chunks-by-mse-in-main-world",
    messageDirection: "request",
    payload: {
      pureVideoId: videoId,
      audioDownloadType: WEB_MSE_PROXY_STRATEGY,
      sourceLanguage,
    },
  };
}

function installMessageBus() {
  vi.useFakeTimers();
  const bus = new EventTarget();
  vi.stubGlobal("__VOT_MSE_PROXY_HANDLER__", undefined);
  vi.stubGlobal("addEventListener", bus.addEventListener.bind(bus));
  vi.stubGlobal("removeEventListener", bus.removeEventListener.bind(bus));
  return (data: object, source: object, origin = watchOrigin) =>
    bus.dispatchEvent(
      Object.assign(new Event("message"), { origin, source, data }),
    );
}

test.each(["de.4", "en.4"])(
  "direct WebABR preserves language evidence across the page bridge (%s)",
  async (audioTrackId) => {
    const emit = installMessageBus();
    vi.stubGlobal("location", new URL(`${watchOrigin}/watch?v=${videoId}`));
    vi.stubGlobal("document", { cookie: "", querySelector: () => undefined });
    vi.stubGlobal("ytcfg", {
      data_: { INNERTUBE_API_KEY: "test", INNERTUBE_CONTEXT: { client: {} } },
    });
    vi.stubGlobal("fetch", async () =>
      Response.json({
        videoDetails: { videoId },
        streamingData: {
          adaptiveFormats: [
            { itag: 249, mimeType: "audio/webm", audioTrackId },
          ],
        },
      }),
    );
    vi.stubGlobal("postMessage", (data: object) =>
      emit(structuredClone(data), globalThis),
    );
    initMseProxyHandler();
    const bridge = await getAudioFromBridge(
      { videoId, signal: new AbortController().signal, sourceLanguage: "en" },
      WEB_ABR_STRATEGY,
    );
    // a URL-less track never becomes a download, and the failure stays generic
    await expect(bridge.getMediaBuffers().next()).rejects.toThrow(
      /audio downloader\./i,
    );
  },
);

function installIframe(player: object) {
  const emit = installMessageBus();
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal("__VOT_MSE_CAPTURE_STORE__", undefined);
  vi.stubGlobal(
    "location",
    new URL(`https://www.youtube.com/embed/${videoId}#ya_iframe`),
  );
  vi.stubGlobal("self", globalThis);
  vi.stubGlobal("top", parent);
  vi.stubGlobal("parent", parent);
  vi.stubGlobal("MediaSource", FakeMediaSource);
  vi.stubGlobal("document", {
    querySelector: () => player,
    querySelectorAll: () => [{ readyState: 4 }],
  });
  Object.assign(player, {
    mute() {},
    playVideo() {},
    seekTo() {},
  });
  initMseProxyHandler();
  expect(parent.postMessage).toHaveBeenCalledOnce();
  parent.postMessage.mockClear();

  const media = new MediaSource();
  const audio = media.addSourceBuffer("audio/webm");
  return {
    append: (value: number, size = 1) =>
      audio.appendBuffer(new Uint8Array(size).fill(value)),
    async request(request: string | object) {
      emit(
        typeof request === "string" ? requestMessage(request) : request,
        parent,
      );
      await vi.advanceTimersByTimeAsync(4100);
    },
    async finish() {
      media.endOfStream();
      await vi.advanceTimersByTimeAsync(0);
      return parent.postMessage.mock.calls.map(([message]) => message);
    },
  };
}

const failure = [
  { error: expect.any(String), payload: undefined, isAborted: false },
];
const success = [
  { payload: { buffer: new Uint8Array([1, 2]), isLastChunk: true } },
  { isStreamFinished: true },
];

test.each([german, undefined])(
  "does not relabel earlier MSE appends after the iframe changes tracks (%#)",
  async (initial) => {
    let current: typeof english | typeof german | undefined = initial;
    const iframe = installIframe({ ...multi, getAudioTrack: () => current });
    iframe.append(99);
    current = english;
    await iframe.request("en");
    iframe.append(1);
    expect(await iframe.finish()).toMatchObject(failure);
  },
);

test("rejects a live switch even if it is undone before endOfStream", async () => {
  let current: typeof english | typeof german = english;
  const iframe = installIframe({ ...multi, getAudioTrack: () => current });
  iframe.append(1);
  await iframe.request("en");
  current = german;
  iframe.append(99, config.minChunkSize);
  current = english;
  expect(await iframe.finish()).toMatchObject(failure);
});

async function relayFromWatchPage(player: object, language: string) {
  const emit = installMessageBus();
  const child = { postMessage: vi.fn() };
  vi.stubGlobal("location", new URL(`${watchOrigin}/watch?v=${videoId}`));
  vi.stubGlobal("fetch", async () => ({ text: async () => "" }));
  vi.stubGlobal("document", {
    querySelector: () => player,
    createElement: () => ({
      style: {},
      setAttribute() {},
      remove() {},
      contentWindow: child,
    }),
    body: { appendChild() {} },
  });
  initMseProxyHandler();
  emit(requestMessage(language), globalThis);
  await vi.advanceTimersByTimeAsync(0);
  emit(
    { messageType: "vot-mse-proxy-ready" },
    child,
    "https://www.youtube.com",
  );
  const request = child.postMessage.mock.calls[0][0];
  emit({ ...request, isAborted: true }, globalThis);
  return request;
}

const originalTrack = { getLanguageInfo: () => ({ id: "en.4" }) };
const russianDub = { getLanguageInfo: () => ({ id: "ru.3" }) };
const personalized = {
  getVideoData: multi.getVideoData,
  getAudioTrack: () => russianDub,
  getPlayerResponse: () => ({
    videoDetails: { videoId },
    streamingData: {
      adaptiveFormats: [
        { audioTrack: { id: "ru.3", audioIsDefault: true } },
        { audioTrack: { id: "en.4" }, xtags: "acont=original:lang=en" },
      ],
    },
  }),
};

test.each([
  { language: "auto", track: originalTrack, expected: success },
  { language: "auto", track: russianDub, expected: failure },
  { language: "auto", track: { id: "en.3" }, expected: failure },
  { language: "auto", track: undefined, expected: failure },
  { language: "en", track: { id: "en.2" }, expected: failure },
  { language: "en", track: { id: "en.3" }, expected: failure },
  { language: "en", track: originalTrack, expected: success },
  { language: "ru", track: russianDub, expected: success },
])(
  "MSE verifies the watch-page original unless explicitly overridden (%#)",
  async ({ language, track, expected }) => {
    const request = await relayFromWatchPage(personalized, language);
    const iframe = installIframe({
      getVideoData: multi.getVideoData,
      getAudioTrack: () => track,
    });
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(expected);
  },
);

test.each([
  { language: "auto", track: originalTrack },
  { language: "ru", track: russianDub },
  { language: "en", track: originalTrack },
])(
  "MSE downloads the chosen audio without switching the player track (%#)",
  async ({ language, track }) => {
    const watch = { ...personalized, setAudioTrack: vi.fn() };
    const request = await relayFromWatchPage(watch, language);
    expect(watch.setAudioTrack).not.toHaveBeenCalled();
    const iframePlayer = {
      getVideoData: multi.getVideoData,
      getAudioTrack: () => track,
      setAudioTrack: vi.fn(),
    };
    const iframe = installIframe(iframePlayer);
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(success);
    expect(iframePlayer.setAudioTrack).not.toHaveBeenCalled();
  },
);

test.each([
  [videoId, "auto"],
  [videoId, "en"],
  ["other", "auto"],
  ["other", "en"],
])(
  "MSE verifies a manual same-language track only for this video (%s, %s)",
  async (id, language) => {
    const request = await relayFromWatchPage(
      {
        getVideoData: () => ({ video_id: id }),
        getAudioTrack: () => ({ wM: { id: "en.2" } }),
      },
      language,
    );
    const iframe = installIframe({
      getVideoData: multi.getVideoData,
      getAudioTrack: () => originalTrack,
    });
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(
      id === videoId ? failure : success,
    );
  },
);

test("MSE also checks a confirmed original discovered in the iframe", async () => {
  const iframe = installIframe({ ...personalized });
  await iframe.request("auto");
  iframe.append(1);
  expect(await iframe.finish()).toMatchObject(failure);
});

test.each(["original", "dubbed"])(
  "MSE uses comparable role evidence for an ID-less original (%s)",
  async (role) => {
    const request = await relayFromWatchPage(
      {
        getPlayerResponse: () => ({
          videoDetails: { videoId },
          streamingData: { formats: [{ xtags: "lang=en:acont=original" }] },
        }),
      },
      "en",
    );
    const iframe = installIframe({
      getVideoData: multi.getVideoData,
      getAudioTrack: () => ({ id: "en", xtags: `acont=${role}` }),
    });
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(
      role === "original" ? success : failure,
    );
  },
);

test("MSE honors an explicitly requested locale over a different original", async () => {
  const request = await relayFromWatchPage(personalized, "en-US");
  const iframe = installIframe({
    getVideoData: multi.getVideoData,
    getAudioTrack: () => english,
  });
  iframe.append(1);
  await iframe.request(request);
  iframe.append(2);
  expect(await iframe.finish()).toMatchObject(success);
});

test.each(["auto", "en"])(
  "late original metadata cannot relabel a previous %s append",
  async (language) => {
    const otherTrack = { getLanguageInfo: () => ({ id: "en.2" }) };
    const player = {
      getVideoData: multi.getVideoData,
      getAudioTrack: () => (language === "auto" ? russianDub : otherTrack),
    };
    const iframe = installIframe(player);
    await iframe.request(language);
    iframe.append(99);
    Object.assign(player, {
      getPlayerResponse: personalized.getPlayerResponse,
      getAudioTrack: () => originalTrack,
    });
    expect(await iframe.finish()).toMatchObject(failure);
  },
);

test.each([videoId, "other"])(
  "uses the watch page only as a multi-track hint for the requested video (%s)",
  async (watchVideoId) => {
    const player = {
      ...multi,
      getVideoData: () => ({ video_id: watchVideoId }),
      getAudioTrack: () => english,
      setAudioTrack: vi.fn(),
    };
    const request = await relayFromWatchPage(player, "en");
    expect(player.setAudioTrack).not.toHaveBeenCalled();

    const iframe = installIframe({});
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(
      watchVideoId === videoId ? failure : success,
    );
  },
);

const germanTrack = { getLanguageInfo: () => ({ id: "de.10" }) };

function singleAudioWatchPage(tracks: object[], active = germanTrack) {
  return {
    getVideoData: multi.getVideoData,
    getAudioTrack: () => active,
    getPlayerResponse: () => ({
      videoDetails: { videoId },
      streamingData: { adaptiveFormats: tracks },
    }),
  };
}

const germanEncodings = [
  { mimeType: "audio/webm", audioTrack: { id: "de.10" } },
  { mimeType: "audio/webm", itag: 251, audioTrack: { id: "de.10" } },
];

test("MSE downloads the only supported track when the requested language is missing", async () => {
  const request = await relayFromWatchPage(
    singleAudioWatchPage(germanEncodings),
    "en",
  );
  // the watch page lists this single track of the video
  expect(request.audioLanguage).toBe("de");
  const iframe = installIframe({
    getVideoData: multi.getVideoData,
    getAudioTrack: () => germanTrack,
  });
  iframe.append(1);
  await iframe.request(request);
  iframe.append(2);
  expect(await iframe.finish()).toMatchObject(success);
});

test("MSE applies the same fallback to a video with several tracks", async () => {
  const request = await relayFromWatchPage(
    singleAudioWatchPage([
      ...germanEncodings,
      { mimeType: "audio/webm", audioTrack: { id: "ru.3" } },
    ]),
    "en",
  );
  // the active German track substitutes the missing English one
  expect(request.audioLanguage).toBe("de");
  const iframe = installIframe({
    getVideoData: multi.getVideoData,
    getAudioTrack: () => germanTrack,
  });
  iframe.append(1);
  await iframe.request(request);
  iframe.append(2);
  expect(await iframe.finish()).toMatchObject(success);
});

test.each(["auto", ""])(
  "MSE verifies the supported track auto downloads (%#)",
  async (language) => {
    const request = await relayFromWatchPage(
      singleAudioWatchPage([
        {
          mimeType: "audio/webm",
          audioTrackId: "sv.4",
          xtags: "lang=sv:acont=original",
        },
        ...germanEncodings,
      ]),
      language,
    );
    // auto cannot keep the Swedish original while German is available
    expect(request.audioLanguage).toBe("de");
    const iframe = installIframe({
      getVideoData: multi.getVideoData,
      getAudioTrack: () => germanTrack,
    });
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(success);
  },
);

test.each(["auto", ""])(
  "MSE rejects the unsupported original auto would have played (%#)",
  async (language) => {
    const request = await relayFromWatchPage(
      singleAudioWatchPage([
        {
          mimeType: "audio/webm",
          audioTrackId: "sv.4",
          xtags: "lang=sv:acont=original",
        },
        ...germanEncodings,
      ]),
      language,
    );
    const iframe = installIframe({
      getVideoData: multi.getVideoData,
      getAudioTrack: () => ({ getLanguageInfo: () => ({ id: "sv.4" }) }),
    });
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(failure);
  },
);

test.each(["auto", ""])(
  "MSE keeps the native choice without a supported track (%#)",
  async (language) => {
    const swedish = { getLanguageInfo: () => ({ id: "sv.4" }) };
    const request = await relayFromWatchPage(
      singleAudioWatchPage(
        [
          {
            mimeType: "audio/webm",
            audioTrackId: "sv.4",
            xtags: "lang=sv:acont=original",
          },
          { mimeType: "audio/webm", audioTrackId: "sv.3" },
        ],
        swedish,
      ),
      language,
    );
    expect(request.audioLanguage).toBeUndefined();
  },
);

test("MSE rejects another supported track than the substituted one", async () => {
  const request = await relayFromWatchPage(
    singleAudioWatchPage([
      ...germanEncodings,
      { mimeType: "audio/webm", audioTrack: { id: "ru.3" } },
    ]),
    "en",
  );
  expect(request.audioLanguage).toBe("de");
  const iframe = installIframe({
    getVideoData: multi.getVideoData,
    getAudioTrack: () => ({ getLanguageInfo: () => ({ id: "ru.3" }) }),
  });
  iframe.append(1);
  await iframe.request(request);
  iframe.append(2);
  expect(await iframe.finish()).toMatchObject(failure);
});

test("MSE still rejects a track switch after the language fallback", async () => {
  const watchPage = {
    ...singleAudioWatchPage(germanEncodings),
    setAudioTrack: vi.fn(),
  };
  const request = await relayFromWatchPage(watchPage, "en");
  expect(request.audioLanguage).toBe("de");
  const iframePlayer = {
    getVideoData: multi.getVideoData,
    getAudioTrack: () => germanTrack,
    setAudioTrack: vi.fn(),
  };
  const iframe = installIframe(iframePlayer);
  iframe.append(1);
  await iframe.request(request);
  Object.assign(iframePlayer, { getAudioTrack: () => english });
  iframe.append(2);
  expect(await iframe.finish()).toMatchObject(failure);
  // the fallback still never switches either player's track
  expect(watchPage.setAudioTrack).not.toHaveBeenCalled();
  expect(iframePlayer.setAudioTrack).not.toHaveBeenCalled();
});

test.each([
  { player: chinese, language: "zh-Hant", expected: failure },
  { player: chinese, language: "zh", expected: success },
  { player: chinese, language: "zh_Hans", expected: success },
  {
    player: { ...chinese, getAvailableAudioTracks: () => [hans] },
    language: "zh-Hant",
    expected: success,
  },
  {
    player: {
      getAudioTrack: () => hans,
      getPlayerResponse: () => trackResponse(),
    },
    language: "zh-Hant",
    expected: failure,
  },
  {
    player: {
      getAudioTrack: () => hans,
      getPlayerResponse: () => trackResponse("other"),
      getVideoData: chinese.getVideoData,
    },
    language: "zh-Hant",
    expected: success,
  },
])(
  "respects exact variants without disabling base fallback (%#)",
  async ({ player, language, expected }) => {
    const iframe = installIframe({ ...player });
    iframe.append(1);
    await iframe.request(language);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(expected);
  },
);

test.each([chinese, { getPlayerResponse: () => trackResponse() }])(
  "uses variant evidence from the watch page even for confirmed iframe audio (%#)",
  async (player) => {
    const request = await relayFromWatchPage(player, "zh-Hant");
    const iframe = installIframe({
      getAudioTrack: () => hans,
      getVideoData: chinese.getVideoData,
    });
    await iframe.request(request);
    iframe.append(1);
    expect(await iframe.finish()).toMatchObject(failure);
  },
);

test("does not finalize a fallback append when an exact track appears later", async () => {
  const player = {
    getVideoData: chinese.getVideoData,
    getAudioTrack: () => hans,
  };
  const iframe = installIframe(player);
  await iframe.request("zh-Hant");
  iframe.append(99);
  Object.assign(player, {
    getAudioTrack: () => hant,
    getPlayerResponse: () => trackResponse(),
  });
  expect(await iframe.finish()).toMatchObject(failure);
});

test("keeps variant evidence from a queued append if the list later disappears", async () => {
  const player = { ...chinese };
  const iframe = installIframe(player);
  iframe.append(99);
  player.getAvailableAudioTracks = () => [];
  await iframe.request("zh-Hant");
  expect(await iframe.finish()).toMatchObject(failure);
});

test.each(["en", "auto"])(
  "applies a single foreign watch-page track to any request (%s)",
  async (language) => {
    const request = await relayFromWatchPage(
      {
        getVideoData: multi.getVideoData,
        getAudioTrackList: () => [german],
      },
      language,
    );
    // the only track of the video is also the one VOT can translate
    if (language !== "auto") expect(request.audioLanguage).toBe("de");
    const iframe = installIframe({});
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(success);
  },
);

test.each(["en", "auto"])(
  "does not guess between several foreign watch-page tracks (%s)",
  async (language) => {
    const request = await relayFromWatchPage(
      {
        getVideoData: multi.getVideoData,
        getAudioTrackList: () => [german, english],
      },
      language,
    );
    if (language !== "auto") expect(request.audioLanguage).toBe("en");
    // appends that cannot be verified against a named track stay rejected
    const iframe = installIframe({});
    iframe.append(1);
    await iframe.request(request);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(
      language === "auto" ? success : failure,
    );
  },
);

test("checks late single-track evidence before releasing unconfirmed audio", async () => {
  const player = {};
  const iframe = installIframe(player);
  await iframe.request("en");
  iframe.append(99);
  Object.assign(player, { getAvailableAudioTracks: () => [german] });
  expect(await iframe.finish()).toMatchObject(failure);
});

test("does not finalize unconfirmed bytes when track metadata appears late", async () => {
  const player = {};
  const iframe = installIframe(player);
  iframe.append(99);
  await iframe.request("en");
  Object.assign(player, multi, { getAudioTrack: () => english });
  expect(await iframe.finish()).toMatchObject(failure);
});

test.each([{}, { ...multi }])(
  "allows a late player API when every append is confirmed (%#)",
  async (player) => {
    const iframe = installIframe(player);
    await iframe.request("en");
    Object.assign(player, multi, { getAudioTrack: () => english });
    iframe.append(1);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(success);
  },
);

test.each([
  { getAudioTrack: () => german },
  { getVideoData: () => ({ video_id: "other" }) },
])(
  "rejects known conflicts even before the first append (%#)",
  async (initial) => {
    const player = { ...multi, getAudioTrack: () => english, ...initial };
    const iframe = installIframe(player);
    await iframe.request("en");
    Object.assign(player, multi, { getAudioTrack: () => english });
    iframe.append(1);
    expect(await iframe.finish()).toMatchObject(failure);
  },
);

test.each([
  {
    formats: [{ audioTrack: { id: "de.4" }, languageCode: "de" }],
    expected: failure,
  },
  {
    formats: [{ xtags: "acont=original" }, { xtags: "acont=dubbed" }],
    expected: failure,
  },
  {
    formats: [
      { xtags: "lang=en:acont=original" },
      { xtags: "lang=en:acont=dubbed" },
    ],
    expected: failure,
  },
  {
    formats: [{ xtags: "acont=original" }, { xtags: "acont=original:drc=1" }],
    expected: success,
  },
  {
    formats: [{ audioTrack: { id: "en.4" } }, { languageCode: "en" }],
    expected: success,
  },
  {
    formats: [{ audioTrackId: "en-US.4" }, { languageCode: "en" }],
    expected: success,
  },
  {
    formats: [{ language: "en" }, { mimeType: "video/webm", xtags: "lang=es" }],
    expected: success,
  },
  {
    formats: [{ audioTrack: { id: "en.4" } }, { audioTrackId: "en.2" }],
    expected: failure,
  },
  {
    formats: [{ language: "en-US" }, { xtags: "lang=es-419" }],
    expected: failure,
  },
  {
    formats: [{ xtags: "lang=en-US" }, { xtags: "lang=en-GB" }],
    expected: failure,
  },
  {
    formats: [{ audioTrack: { id: "en.4" }, languageCode: "es" }],
    expected: failure,
  },
  {
    formats: [{ audioTrack: { id: "en.4" }, audioTrackId: "en.2" }],
    expected: failure,
  },
])(
  "distinguishes track IDs from format languages (%#)",
  async ({ formats, expected }) => {
    const iframe = installIframe({
      getPlayerResponse: () => ({
        videoDetails: { videoId },
        streamingData: {
          adaptiveFormats: formats.map((format) => ({
            mimeType: "audio/webm",
            ...format,
          })),
        },
      }),
    });
    iframe.append(1);
    await iframe.request("en");
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(expected);
  },
);

test.each([
  { ...multi, getAudioTrack: () => german },
  { getAudioTrackList: () => [german, english] },
  {
    ...multi,
    getAudioTrack: () => ({ getLanguageInfo: () => ({ id: "und" }) }),
  },
  {
    ...multi,
    getAudioTrack: () => english,
    getVideoData: () => ({ video_id: "other" }),
  },
  {
    getPlayerResponse: () => ({
      videoDetails: { videoId },
      streamingData: {
        adaptiveFormats: ["de.10", "en-US.4"].map((id) => ({
          audioTrack: { id },
        })),
      },
    }),
  },
])("rejects wrong or unconfirmed iframe audio (%#)", async (player) => {
  const iframe = installIframe(player);
  iframe.append(99);
  await iframe.request("en");
  expect(await iframe.finish()).toMatchObject(failure);
});

test.each([
  { language: " EN_us ", player: { ...multi, getAudioTrack: () => english } },
  { language: "de", player: { ...multi, getAudioTrack: () => german } },
  { language: "auto", player: multi },
  { language: "en", player: {} },
  { language: "en", player: { getAvailableAudioTracks: () => [{}] } },
])(
  "keeps compatible queued and live audio (%#)",
  async ({ language, player }) => {
    const iframe = installIframe(player);
    iframe.append(1);
    await iframe.request(language);
    iframe.append(2);
    expect(await iframe.finish()).toMatchObject(success);
  },
);
