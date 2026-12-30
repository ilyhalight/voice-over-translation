import { FormatXTags, VideoPlaybackAbrRequest } from "googlevideo/protos";
import { expect, test, vi } from "vitest";
import {
  getYoutubeAudioFormatLanguage,
  resolveYouTubeAudioPreference,
  resolveYouTubeDownloadLanguage,
  sameYouTubeAudioTrack,
  selectYouTubeAudioFormat,
} from "../src/audioDownloader/selection/youtube";
import type {
  WebAbrWindow,
  WebEmbeddedFormat,
} from "../src/audioDownloader/strategies/webAbr/client";

(globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
const { getWebAbrAudioChunks, selectWebEmbeddedAudioFormat } = await import(
  "../src/audioDownloader/strategies/webAbr/client"
);
const { selectSabrAudioFormat, toSabrFormat, waitForSabrAudioTrackId } =
  await import("../src/audioDownloader/strategies/sabr/support");
const { trySabrAudioChunks } = await import(
  "../src/audioDownloader/strategies/sabr/client"
);

const audio = {
  itag: 249,
  mimeType: "audio/webm",
  bitrate: 50000,
  approxDurationMs: "1000",
  lastModified: "123",
  contentLength: "1",
};

function encodedTrack(language: string, role?: string) {
  const bytes = FormatXTags.encode({
    xtags: [
      ...(role ? [{ key: "acont", value: role }] : []),
      { key: "lang", value: language },
    ],
  }).finish();
  return encodeURIComponent(btoa(String.fromCharCode(...bytes)));
}

function encodedLanguage(value: string) {
  return encodedTrack(value);
}

function sabrFormat(format: WebEmbeddedFormat) {
  const converted = toSabrFormat(format);
  if (!converted) throw new Error("invalid SABR test fixture");
  return converted;
}

test("unknown audio cannot stand in for a missing language", () => {
  const formats = [audio, { ...audio, audioTrack: { id: "de.4" } }];
  expect(
    selectYouTubeAudioFormat(formats, { requestedLanguage: "en" }),
  ).toBeUndefined();
});

test("unknown audio cannot stand in for a missing concrete track", () => {
  const formats = [audio, { ...audio, audioTrack: { id: "de.4" } }];
  expect(
    selectYouTubeAudioFormat(formats, { requestedTrackId: "de.10" }),
  ).toBeUndefined();
});

test("only untagged audio and auto with a default track still work", () => {
  const preferred = {
    ...audio,
    audioTrack: { id: "de.4", audioIsDefault: true },
    contentLength: "9",
  };
  expect(selectYouTubeAudioFormat([audio], { requestedLanguage: "en" })).toBe(
    audio,
  );
  expect(
    selectYouTubeAudioFormat([audio, preferred], { requestedLanguage: "auto" }),
  ).toBe(preferred);
});

test("protobuf xtags identify tracks without IDs before size ranking", () => {
  const german = { ...audio, xtags: encodedLanguage("de") };
  const english = {
    ...audio,
    xtags: encodedLanguage("en"),
    contentLength: "9",
  };
  expect(
    selectYouTubeAudioFormat([german, english], { requestedLanguage: "en" }),
  ).toBe(english);
});

test("UI detection keeps its first supported hint while downloads check conflicts", () => {
  const format = {
    ...audio,
    languageCode: "und",
    language: " EN_us ",
    audioTrack: { id: "en.4" },
    xtags: encodedLanguage("de"),
  };
  expect(getYoutubeAudioFormatLanguage(format, (tag) => tag !== "und")).toBe(
    "en-us",
  );
  expect(getYoutubeAudioFormatLanguage({ ...audio, xtags: format.xtags })).toBe(
    "",
  );
  expect(
    selectYouTubeAudioFormat([format], { requestedLanguage: "en" }),
  ).toBeUndefined();
});

test("distinct audio content tags are track evidence, DRC alone is not", () => {
  const original = { ...audio, xtags: "acont=original" };
  const dubbed = { ...audio, xtags: "acont=dubbed" };
  const drc = { ...audio, xtags: "drc=1" };
  expect(
    selectYouTubeAudioFormat([original, dubbed], { requestedLanguage: "en" }),
  ).toBeUndefined();
  expect(
    selectYouTubeAudioFormat([audio, drc], { requestedLanguage: "en" }),
  ).toBe(audio);
});

test("SABR does not relabel an unknown representation next to foreign audio", () => {
  const foreign = sabrFormat({ ...audio, xtags: encodedLanguage("de") });
  const unknown = sabrFormat(audio);
  expect(
    selectSabrAudioFormat([foreign, unknown], "en.4", "en"),
  ).toBeUndefined();
  expect(
    selectSabrAudioFormat([foreign, unknown], undefined, "en"),
  ).toBeUndefined();
});

test("SABR conversion does not discard an explicit URL language conflict", () => {
  const url = "https://media.test/dub?xtags=lang%3Dde";
  expect(toSabrFormat({ ...audio, language: "en", url })).toBeUndefined();
});

test("SABR prefers the exact region and then a concrete runtime ID over size", () => {
  const us = sabrFormat({ ...audio, xtags: encodedLanguage("en-US") });
  const uk = sabrFormat({
    ...audio,
    xtags: encodedLanguage("en-GB"),
    contentLength: "2",
  });
  const exact = sabrFormat({
    ...audio,
    audioTrackId: "en-GB.4",
    contentLength: "3",
  });
  expect(selectSabrAudioFormat([us, uk], "en-GB.4", "en")).toBe(uk);
  expect(selectSabrAudioFormat([us, uk, exact], "en-GB.4", "en")).toBe(exact);
});

test.each([
  ["kX3nB4PpJko", "ar.3", "en.4"],
  ["IRCZ1Mt2a8M", "vi.3", "en.4"],
  ["8e3RC1L5V_Y", "de-DE.10", "en-US.4"],
])(
  "SABR keeps the default over cheaper tracks on %s",
  (_, cheaperId, defaultId) => {
    const cheaper = sabrFormat({ ...audio, audioTrack: { id: cheaperId } });
    const preferred = sabrFormat({
      ...audio,
      audioTrack: { id: defaultId, audioIsDefault: true },
      contentLength: "9",
    });
    const formats = [cheaper, preferred];
    expect(selectSabrAudioFormat(formats)).toBe(preferred);
    expect(selectSabrAudioFormat(formats, undefined, "auto")).toBe(preferred);
    expect(selectSabrAudioFormat(formats, cheaperId, "auto")).toBe(cheaper);
    expect(
      selectSabrAudioFormat(formats, undefined, cheaperId.split(".")[0]),
    ).toBe(cheaper);
  },
);

const videoId = "test-video";
const page = {
  location: new URL("https://www.youtube.com/"),
  document: { cookie: "" },
  ytcfg: {
    data_: { INNERTUBE_API_KEY: "test", INNERTUBE_CONTEXT: { client: {} } },
  },
};

function player(adaptiveFormats: WebEmbeddedFormat[]) {
  return { videoDetails: { videoId }, streamingData: { adaptiveFormats } };
}

// Kn56bMZ9OE8 roles, with the size ordering reversed
const descriptive = {
  ...audio,
  audioTrack: { id: "en.2" },
  xtags: "ChQKBWFjb250EgtkZXNjcmlwdGl2ZQoKCgRsYW5nEgJlbg",
};
const dubbed = {
  ...audio,
  audioTrack: { id: "en.3" },
  xtags: "Cg8KBWFjb250EgZkdWJiZWQKCgoEbGFuZxICZW4",
};
const original = {
  ...audio,
  audioTrack: { id: "en.4", audioIsDefault: true },
  xtags: "ChEKBWFjb250EghvcmlnaW5hbAoKCgRsYW5nEgJlbg",
  contentLength: "9",
};
const englishOriginal = { ...original, audioTrack: { id: "en.4" } };
const russianDefault = {
  ...audio,
  audioTrack: { id: "ru.3", audioIsDefault: true },
  xtags: encodedLanguage("ru"),
};
const manual = { ...audio, audioTrack: { id: "de.10" }, contentLength: "5" };

test("auto identifies a unique original across representations or uses the active ID", () => {
  const active = { getLanguageInfo: () => ({ getId: () => "de.10" }) };
  const formats = [
    russianDefault,
    manual,
    englishOriginal,
    { ...englishOriginal, itag: 251 },
  ];
  expect(resolveYouTubeAudioPreference(formats, active)).toEqual({
    source: "original",
    language: "en",
    trackId: "en.4",
  });
  const ambiguous = [
    ...formats,
    { ...audio, audioTrack: { id: "fr.9", audioIsOriginal: true } },
  ];
  expect(resolveYouTubeAudioPreference(ambiguous, active)).toEqual({
    source: "active",
    language: "de",
    trackId: "de.10",
  });
  expect(selectYouTubeAudioFormat(ambiguous, { activeTrack: active })).toBe(
    manual,
  );
  expect(
    resolveYouTubeAudioPreference(
      [russianDefault, { ...manual, isOriginal: true }],
      { id: "und" },
    ),
  ).toEqual({ source: "default", language: "ru", trackId: "ru.3" });
});

test("auto prefers the confirmed original, including without track IDs", () => {
  const anonymous = { ...englishOriginal, audioTrack: undefined };
  const anonymousDub = { ...dubbed, audioTrack: undefined };
  expect(
    selectYouTubeAudioFormat([anonymousDub, anonymous], {
      requestedLanguage: "en",
    }),
  ).toBe(anonymous);
  const urlOriginal = sabrFormat({
    ...audio,
    url: "https://media.test/en?xtags=acont%3Doriginal%3Alang%3Den",
  });
  expect(selectSabrAudioFormat([sabrFormat(russianDefault), urlOriginal])).toBe(
    urlOriginal,
  );
  for (const preferred of [
    englishOriginal,
    anonymous,
    { ...audio, xtags: "acont=original", contentLength: "9" },
  ]) {
    const formats = [russianDefault, manual, anonymousDub, preferred];
    expect(selectYouTubeAudioFormat(formats)).toBe(preferred);
    expect(selectYouTubeAudioFormat(formats, { requestedLanguage: "ru" })).toBe(
      russianDefault,
    );
    expect(
      selectYouTubeAudioFormat(formats, { requestedTrackId: "de.10" }),
    ).toBe(manual);
  }
  const direct = [russianDefault, englishOriginal].map((f) => ({
    ...f,
    url: "https://media.test/audio",
  }));
  expect(selectWebEmbeddedAudioFormat(direct, "auto")).toBe(direct[1]);
});

test("auto does not replace a known original with untagged or dubbed audio", () => {
  for (const candidate of [
    audio,
    russianDefault,
    { ...dubbed, audioTrack: undefined },
  ]) {
    expect(
      selectYouTubeAudioFormat([candidate], {
        trackContext: [englishOriginal],
      }),
    ).toBeUndefined();
  }
});

test("a concrete language also respects the original and the active identity", () => {
  const anonymous = { ...englishOriginal, audioTrack: undefined };
  for (const trackContext of [[englishOriginal], [anonymous], [manual]]) {
    expect(
      selectYouTubeAudioFormat([descriptive], {
        requestedLanguage: "en",
        activeTrack: { id: "en.3" },
        trackContext,
      }),
    ).toBeUndefined();
  }
  expect(
    selectYouTubeAudioFormat([anonymous], {
      requestedLanguage: "en",
      trackContext: [englishOriginal],
    }),
  ).toBe(anonymous);
  expect(
    selectYouTubeAudioFormat([manual], {
      requestedLanguage: "de",
      trackContext: [englishOriginal],
      activeTrack: { id: "en.3" },
    }),
  ).toBe(manual);
});

test("original outranks size and default but not explicit ID or exact locale", () => {
  const formats = [
    { ...descriptive, audioTrack: { id: "en.2", audioIsDefault: true } },
    dubbed,
    { ...original, audioTrack: { id: "en.4" } },
  ];
  const requestedLanguage = "en";
  expect(selectYouTubeAudioFormat(formats, { requestedLanguage })).toBe(
    formats[2],
  );
  expect(
    selectYouTubeAudioFormat(formats, {
      requestedLanguage,
      requestedTrackId: "en.3",
    }),
  ).toBe(dubbed);
  const uk = { ...audio, audioTrackId: "en-GB.2", contentLength: "12" };
  expect(
    selectYouTubeAudioFormat([...formats, uk], { requestedLanguage: "en-GB" }),
  ).toBe(uk);
  expect(selectYouTubeAudioFormat(formats, { requestedLanguage: "auto" })).toBe(
    formats[2],
  );
});

function trackWindow(
  formats: WebEmbeddedFormat[],
  id = videoId,
  runtimeIds: string[] = [],
) {
  return {
    ytInitialPlayerResponse: {
      ...player(formats),
      videoDetails: { videoId: id },
    },
    document: {
      querySelector: () => ({
        getAvailableAudioTracks: () => runtimeIds.map((id) => ({ wM: { id } })),
      }),
    },
  } as unknown as WebAbrWindow;
}

test("SABR resolves the original before sorting IDs, including with runtime tracks", async () => {
  const formats = [descriptive, dubbed, original];
  for (const ids of [[], ["en.2", "en.3", "en.4"]]) {
    const win = trackWindow(formats, videoId, ids);
    const signal = new AbortController().signal;
    expect((await waitForSabrAudioTrackId(win, signal, "en")).trackId).toBe(
      "en.4",
    );
    expect(
      (await waitForSabrAudioTrackId(win, signal, "auto")).trackId,
    ).toBeUndefined();
  }
});

test("a unique default is counted by ID, not by representation", async () => {
  const preferred = {
    ...original,
    xtags: undefined,
    audioTrack: { id: "en.7", audioIsDefault: true },
  };
  const formats = [
    descriptive,
    preferred,
    { ...preferred, contentLength: "10" },
  ];
  expect(selectYouTubeAudioFormat(formats, { requestedLanguage: "en" })).toBe(
    preferred,
  );
  const result = await waitForSabrAudioTrackId(
    trackWindow(formats),
    new AbortController().signal,
    "en",
  );
  expect(result.trackId).toBe("en.7");
});

test("SABR ignores the previous video's initial response and uses current formats", async () => {
  const win = trackWindow(
    [{ ...original, audioTrack: { id: "en.1", audioIsDefault: true } }],
    "previous-video",
  );
  const context = {
    videoId,
    formats: [descriptive, original],
  };
  const signal = new AbortController().signal;
  const result = await waitForSabrAudioTrackId(win, signal, "en", 500, context);
  expect(result.availableTrackIds).toEqual(["en.2", "en.4"]);
  expect(result.trackId).toBe("en.4");
  const auto = await waitForSabrAudioTrackId(win, signal, "auto", 500, context);
  expect(auto.availableTrackIds).not.toContain("en.1");
  expect(auto.trackId).toBeUndefined();
});

test("SABR keeps ambiguous regional alternatives separate even with a default", async () => {
  const win = trackWindow([
    { ...audio, audioTrack: { id: "en-US.4", audioIsDefault: true } },
    { ...audio, audioTrackId: "en-GB.2" },
  ]);
  await expect(
    waitForSabrAudioTrackId(win, new AbortController().signal, "en"),
  ).rejects.toThrow(/ambiguous/);
});

async function download(
  current: WebEmbeddedFormat[] | undefined,
  clients: WebEmbeddedFormat[][],
  language = "en",
  live?: ReturnType<typeof player>,
  activeId?: string,
  runtimeIds?: string[],
  signal = new AbortController().signal,
) {
  const media: string[] = [];
  const setAudioTrack = vi.fn();
  const realm = {
    ...page,
    document: {
      cookie: "",
      querySelector: () => ({
        getPlayerResponse: () => live,
        getAudioTrack: () => ({
          getLanguageInfo: () => ({ getId: () => activeId }),
        }),
        getVideoData: runtimeIds ? () => ({ video_id: videoId }) : undefined,
        getAvailableAudioTracks: () =>
          runtimeIds?.map((id) => ({ wM: { id } })),
        setAudioTrack,
      }),
    },
    ytInitialPlayerResponse: current ? player(current) : undefined,
    async fetch(input: string | URL) {
      const url = new URL(input);
      if (url.pathname === "/youtubei/v1/player") {
        return Response.json(player(clients.shift() ?? []));
      }
      if (url.hostname !== "media.test")
        return new Response(null, { status: 404 });
      media.push(url.pathname);
      return url.pathname === "/expired"
        ? new Response(null, { status: 403 })
        : new Response(new Uint8Array([1]));
    },
  } as unknown as WebAbrWindow;
  const chunks = getWebAbrAudioChunks(realm, videoId, signal, language);
  const result = await chunks.next();
  await chunks.return(undefined);
  expect(result.value).toMatchObject({ isLastChunk: true });
  // downloading a format must not change what the user is listening to
  expect(setAudioTrack).not.toHaveBeenCalled();
  return media;
}

const unknownUrl = { ...audio, url: "https://media.test/unknown" };
const englishUrl = {
  ...audio,
  audioTrackId: "en.4",
  url: "https://media.test/en",
};
const germanMetadata = { ...audio, audioTrack: { id: "de.4" } };

test("web ABR prefers the watch-page original over personalized and untagged URLs", async () => {
  const ru = { ...russianDefault, url: "https://media.test/ru" };
  expect(
    await download(
      [ru],
      [[unknownUrl], [englishUrl]],
      "auto",
      player([englishOriginal]),
      "ru.3",
    ),
  ).toEqual(["/en"]);
});

test.each(["auto", "en"])(
  "web ABR waits for the known original when only a substitute has a URL (%s)",
  async (language) => {
    for (const alternative of [descriptive, dubbed]) {
      expect(
        await download(
          [englishOriginal, { ...alternative, url: "https://media.test/dub" }],
          [[englishUrl]],
          language,
        ),
      ).toEqual(["/en"]);
    }
  },
);

test.each([videoId, "other"])(
  "web ABR uses the manual track only on the current video (%s)",
  async (id) => {
    const live = player([]);
    live.videoDetails.videoId = id;
    const formats = [
      { ...russianDefault, url: "https://media.test/ru" },
      { ...manual, contentLength: "1", url: "https://media.test/de" },
    ];
    expect(await download(formats, [], "auto", live, "de.10")).toEqual([
      id === videoId ? "/de" : "/ru",
    ]);
  },
);

test("web ABR keeps language evidence from formats without URLs", async () => {
  expect(await download([germanMetadata, unknownUrl], [[englishUrl]])).toEqual([
    "/en",
  ]);
});

test("web ABR keeps current player evidence across clients", async () => {
  expect(
    await download(
      [germanMetadata, { ...audio, audioTrackId: "en.4" }],
      [[unknownUrl], [englishUrl]],
    ),
  ).toEqual(["/en"]);
});

test("web ABR remembers conflicting metadata returned by an earlier client", async () => {
  expect(
    await download([], [[germanMetadata], [unknownUrl], [englishUrl]]),
  ).toEqual(["/en"]);
});

test("web ABR uses live player evidence only for the requested video", async () => {
  const live = player([germanMetadata]);
  expect(await download([unknownUrl], [[englishUrl]], "en", live)).toEqual([
    "/en",
  ]);
  live.videoDetails.videoId = "previous-video";
  expect(await download([unknownUrl], [], "en", live)).toEqual(["/unknown"]);
});

test("web ABR does not replace a known regional track without a URL with another region", async () => {
  const uk = { ...audio, language: "en-GB" };
  expect(
    await download(
      [uk, { ...unknownUrl, language: "en-US" }],
      [[{ ...uk, url: englishUrl.url }]],
      "en-GB",
    ),
  ).toEqual(["/en"]);
});

test("web ABR retains the ordinary single language fallback", async () => {
  expect(
    await download([{ ...audio, language: "en" }, unknownUrl], []),
  ).toEqual(["/unknown"]);
  expect(
    await download(
      [{ ...audio, language: "en", audioTrackId: "en-US.4" }, unknownUrl],
      [],
    ),
  ).toEqual(["/unknown"]);
});

const germanOnly = { ...audio, audioTrack: { id: "de.10" } };
const germanDirect = { ...germanOnly, url: "https://media.test/de" };

test("web ABR downloads a supported track for a missing language", async () => {
  expect(await download([germanOnly], [[germanDirect]], "en")).toEqual(["/de"]);
  // several encodings of that track are still one track
  expect(
    await download(
      [germanOnly, { ...germanOnly, itag: 251 }],
      [[{ ...germanDirect, itag: 251 }]],
      "en",
    ),
  ).toEqual(["/de"]);
  // another track reported by a client still overrules the watch page
  expect(await download([germanOnly], [[englishUrl]], "en")).toEqual(["/en"]);
});

test("web ABR downloads a supported track without a page track list", async () => {
  // embed and SPA realms expose no player response, so only clients list tracks
  expect(await download(undefined, [[germanDirect]], "en")).toEqual(["/de"]);
  expect(await download([], [[germanDirect]], "en")).toEqual(["/de"]);
  // every client returning the German track must not be reported as missing
  expect(
    await download(
      undefined,
      [[germanDirect], [germanDirect], [germanDirect]],
      "en",
    ),
  ).toEqual(["/de"]);
  // a page listing only a language VOT cannot translate from does not stop it
  expect(
    await download(
      [{ ...audio, audioTrack: { id: "sv.4" } }],
      [[germanDirect]],
      "en",
    ),
  ).toEqual(["/de"]);
});

test.each([
  { language: "auto", label: "auto" },
  { language: "", label: "no source language" },
])(
  "web ABR downloads a supported track instead of an unsupported original (language: $label)",
  async ({ language }) => {
    const swedishUrl = { ...swedishOriginal, url: "https://media.test/sv" };
    const germanUrl = { ...germanOnly, url: "https://media.test/de" };
    // the page lists German, so the Swedish client is not used for auto
    expect(
      await download(
        [swedishOriginal, germanOnly],
        [[swedishUrl], [germanUrl]],
        language,
      ),
    ).toEqual(["/de"]);
    // without a supported track the native choice is downloaded as before
    expect(await download([swedishOriginal], [[swedishUrl]], language)).toEqual(
      ["/sv"],
    );
  },
);

test.each([undefined, "auto"])(
  "auto keeps a mixed inventory on the supported track (language: %s)",
  async (language) => {
    // no role, default or active track: only the inventory names the languages
    // the German track has the richer bitrate, the Swedish one the lower cost
    const german = { ...germanOnly, bitrate: 80_000 };
    const swedish = { ...audio, audioTrack: { id: "sv.4" }, bitrate: 20_000 };
    const germanWithUrl = { ...german, url: "https://media.test/de" };
    const swedishWithUrl = { ...swedish, url: "https://media.test/sv" };
    expect(resolveYouTubeDownloadLanguage([german, swedish], language)).toBe(
      "de",
    );
    // the cheaper unsupported track must not win the size ranking
    expect(
      await download(
        [german, swedish],
        [[germanWithUrl, swedishWithUrl]],
        language,
      ),
    ).toEqual(["/de"]);
    // the track the player itself names stays the native choice
    expect(
      resolveYouTubeDownloadLanguage([german, swedish], language, {
        activeTrack: { id: "de.4" },
      }),
    ).toBe("");
  },
);

test.each([undefined, "auto"])(
  "web ABR waits for the supported track instead of playing an unsupported one (language: %s)",
  async (language) => {
    const swedishWithUrl = {
      ...swedishOriginal,
      url: "https://media.test/sv",
    };
    // no watch page: an early client only knows Swedish, a later one has German
    expect(
      await download(undefined, [[swedishWithUrl], [germanDirect]], language),
    ).toEqual(["/de"]);
    // without a supported track anywhere the native choice is still downloaded
    expect(await download(undefined, [[swedishWithUrl]], language)).toEqual([
      "/sv",
    ]);
    // a supported track that fails never hands the download to the Swedish one
    const media: string[] = [];
    const error = await downloadFailure(
      [],
      [
        [swedishWithUrl],
        [{ ...germanDirect, url: "https://media.test/expired" }],
      ],
      language,
      media,
    );
    expect(media).toEqual(["/expired"]);
    expect(error.message).toMatch(/403/);
  },
);

test("web ABR asks every client for the requested language before substituting", async () => {
  // the first client only has the German track, the next one the requested one
  for (const current of [undefined, []]) {
    expect(
      await download(current, [[germanDirect], [englishUrl]], "en"),
    ).toEqual(["/en"]);
  }
  expect(await download([], [[englishUrl], [germanDirect]], "de")).toEqual([
    "/de",
  ]);
  // a supported track the page never listed is still downloaded, once
  expect(await download([], [[germanOnly], [germanDirect]], "en")).toEqual([
    "/de",
  ]);
});

test("web ABR retries the substitute on the next client that has it", async () => {
  const expiredGerman = { ...germanOnly, url: "https://media.test/expired" };
  expect(await download([], [[expiredGerman], [germanDirect]], "en")).toEqual([
    "/expired",
    "/de",
  ]);
});

test("web ABR releases the abort wiring of a dropped substitute", async () => {
  const listeners = new Set<unknown>();
  const signal = {
    addEventListener: (_: string, listener: unknown) => listeners.add(listener),
    removeEventListener: (_: string, listener: unknown) => {
      listeners.delete(listener);
    },
    throwIfAborted: () => {},
  } as unknown as AbortSignal;
  // a later client provides the requested language, so the kept one is dropped
  expect(
    await download(
      [],
      [[germanDirect], [englishUrl]],
      "en",
      undefined,
      undefined,
      undefined,
      signal,
    ),
  ).toEqual(["/en"]);
  expect(listeners.size).toBe(0);
});

test("web ABR prefers the original or the active track of a multi-track video", async () => {
  // the original English track wins over the cheaper German dub
  expect(
    await download(
      [{ ...germanOnly, xtags: "lang=de:acont=dubbed" }, englishOriginal],
      [
        [
          { ...germanDirect, contentLength: "1" },
          { ...englishUrl, xtags: "lang=en:acont=original" },
        ],
      ],
      "ja",
    ),
  ).toEqual(["/en"]);
  // without an original the active player track is downloaded
  expect(
    await download(
      [
        { ...germanOnly, url: "https://media.test/de" },
        { ...russianDefault, url: "https://media.test/ru" },
      ],
      [],
      "ja",
      undefined,
      "ru.3",
    ),
  ).toEqual(["/ru"]);
});

function encodings(id: string) {
  return [
    { ...audio, audioTrack: { id } },
    { ...audio, itag: 251, audioTrack: { id } },
    { ...audio, itag: 140, isDrc: true, audioTrack: { id } },
  ];
}

test("a supported track replaces a missing requested language", () => {
  expect(resolveYouTubeDownloadLanguage(encodings("de.4"), "en")).toBe("de");
  // regional tags fall back to the language VOT can translate from
  expect(resolveYouTubeDownloadLanguage(encodings("en-US.4"), "de")).toBe("en");
  expect(resolveYouTubeDownloadLanguage(encodings("zh-Hant.3"), "en")).toBe(
    "zh",
  );
  // a requested language that is present always stays authoritative
  expect(resolveYouTubeDownloadLanguage(encodings("de.4"), "de")).toBe("de");
  expect(resolveYouTubeDownloadLanguage(encodings("de.4"), "de-DE")).toBe(
    "de-de",
  );
  expect(resolveYouTubeDownloadLanguage(encodings("de.4"), "auto")).toBe("");
  expect(resolveYouTubeDownloadLanguage(encodings("de.4"), undefined)).toBe("");
});

test("the requested language outranks cheaper, original and default tracks", () => {
  const formats = [
    {
      ...audio,
      audioTrack: { id: "de.4" },
      contentLength: "1",
      xtags: "lang=de:acont=dubbed",
    },
    { ...audio, audioTrack: { id: "ru.3", audioIsDefault: true } },
    {
      ...audio,
      audioTrack: { id: "en.4" },
      xtags: "lang=en:acont=original",
      contentLength: "9",
    },
  ];
  for (const language of ["de", "ru", "en"]) {
    expect(resolveYouTubeDownloadLanguage(formats, language)).toBe(language);
  }
  expect(resolveYouTubeDownloadLanguage(formats, "ru-RU")).toBe("ru-ru");
});

test("a missing language prefers the original, then the active and default track", () => {
  const other = { ...audio, audioTrack: { id: "de.4" } };
  const defaultDub = {
    ...audio,
    audioTrack: { id: "ru.3", audioIsDefault: true },
  };
  const original = {
    ...audio,
    audioTrack: { id: "en.4" },
    xtags: "lang=en:acont=original",
  };
  expect(
    resolveYouTubeDownloadLanguage([other, defaultDub, original], "ja"),
  ).toBe("en");
  // the active track beats the default one when nothing is an original
  expect(
    resolveYouTubeDownloadLanguage([other, defaultDub], "ja", {
      activeTrack: { id: "ru.3" },
    }),
  ).toBe("ru");
  expect(resolveYouTubeDownloadLanguage([other, defaultDub], "ja")).toBe("ru");
  expect(resolveYouTubeDownloadLanguage([defaultDub, other], "ja")).toBe("ru");
  // then any other supported track, in inventory order
  expect(resolveYouTubeDownloadLanguage([other], "ja")).toBe("de");
  // the runtime list and the player can name a track the formats omit
  expect(
    resolveYouTubeDownloadLanguage([], "ja", { runtimeLanguages: ["ko"] }),
  ).toBe("ko");
  expect(
    resolveYouTubeDownloadLanguage([], "ja", { activeTrack: { id: "de.4" } }),
  ).toBe("de");
});

test("a video without a supported track downloads its best other track", () => {
  const swedish = { ...audio, audioTrack: { id: "sv.4" } };
  expect(resolveYouTubeDownloadLanguage([swedish], "en")).toBe("sv");
  // several encodings of that track are still one track
  expect(
    resolveYouTubeDownloadLanguage([swedish, { ...swedish, itag: 251 }], "de"),
  ).toBe("sv");
  // an unsupported original never hides a supported dub
  expect(
    resolveYouTubeDownloadLanguage(
      [
        {
          ...audio,
          audioTrack: { id: "sv.4" },
          xtags: "lang=sv:acont=original",
        },
        { ...audio, audioTrack: { id: "de.4" } },
      ],
      "en",
    ),
  ).toBe("de");
});

const swedishOriginal = {
  ...audio,
  audioTrack: { id: "sv.4" },
  xtags: encodedTrack("sv", "original"),
};

test("auto never plays an unsupported track over a supported one", () => {
  const germanDub = { ...audio, audioTrack: { id: "de.4" } };
  for (const language of [undefined, "auto"]) {
    expect(
      resolveYouTubeDownloadLanguage([swedishOriginal, germanDub], language),
    ).toBe("de");
  }
  // the runtime list alone can name the supported track
  expect(
    resolveYouTubeDownloadLanguage([], "auto", {
      runtimeLanguages: ["sv", "de"],
    }),
  ).toBe("de");
  // an unsupported active track does not beat a supported one either
  expect(
    resolveYouTubeDownloadLanguage([swedishOriginal, germanDub], "auto", {
      activeTrack: { id: "sv.4" },
    }),
  ).toBe("de");
});

test("auto keeps the native choice while it is supported", () => {
  const englishOriginal = {
    ...audio,
    audioTrack: { id: "en.4" },
    xtags: "lang=en:acont=original",
  };
  const russianDefaultTrack = {
    ...audio,
    audioTrack: { id: "ru.3", audioIsDefault: true },
  };
  for (const language of [undefined, "auto"]) {
    // the original and the default track are the native choice
    expect(resolveYouTubeDownloadLanguage([englishOriginal], language)).toBe(
      "",
    );
    expect(
      resolveYouTubeDownloadLanguage([russianDefaultTrack], language),
    ).toBe("");
    // a video without a supported track keeps that choice as well
    expect(
      resolveYouTubeDownloadLanguage(
        [swedishOriginal, { ...audio, audioTrack: { id: "fi.3" } }],
        language,
      ),
    ).toBe("");
    // untagged or empty inventories are never guessed
    expect(resolveYouTubeDownloadLanguage([audio], language)).toBe("");
    expect(resolveYouTubeDownloadLanguage([], language)).toBe("");
  }
});

test("unsupported audio follows the same original, active and default order", () => {
  const original = {
    ...audio,
    audioTrack: { id: "sv.4" },
    xtags: "lang=sv:acont=original",
  };
  const active = { ...audio, audioTrack: { id: "fi.3" } };
  const defaultDub = {
    ...audio,
    audioTrack: { id: "pl.2", audioIsDefault: true },
  };
  expect(
    resolveYouTubeDownloadLanguage([defaultDub, active, original], "en"),
  ).toBe("sv");
  expect(
    resolveYouTubeDownloadLanguage([defaultDub, active], "en", {
      activeTrack: { id: "fi.3" },
    }),
  ).toBe("fi");
  expect(resolveYouTubeDownloadLanguage([active, defaultDub], "en")).toBe("pl");
  expect(resolveYouTubeDownloadLanguage([active], "en")).toBe("fi");
  // a track only the runtime list knows is still a real choice
  expect(
    resolveYouTubeDownloadLanguage([], "en", { runtimeLanguages: ["sv"] }),
  ).toBe("sv");
});

test("a supported track anywhere in the evidence outranks unsupported audio", () => {
  const swedish = { ...audio, audioTrack: { id: "sv.4" } };
  expect(
    resolveYouTubeDownloadLanguage([swedish], "en", {
      runtimeLanguages: ["de"],
    }),
  ).toBe("de");
  expect(
    resolveYouTubeDownloadLanguage([swedish], "en", {
      activeTrack: { id: "de.4" },
    }),
  ).toBe("de");
  // the supported track may have no URL at all
  expect(
    resolveYouTubeDownloadLanguage(
      [swedish, { ...audio, audioTrack: { id: "de.4" } }],
      "en",
    ),
  ).toBe("de");
});

test("unknown or contradictory audio is never substituted", () => {
  // an untagged track may still be the requested language
  expect(resolveYouTubeDownloadLanguage([audio], "en")).toBe("en");
  expect(
    resolveYouTubeDownloadLanguage(
      [{ ...audio, languageCode: "de" }, audio],
      "en",
    ),
  ).toBe("en");
  // a representation labelled as two languages describes no track
  expect(
    resolveYouTubeDownloadLanguage(
      [{ ...audio, audioTrack: { id: "en.4" }, languageCode: "de" }],
      "ru",
    ),
  ).toBe("ru");
  expect(resolveYouTubeDownloadLanguage([], "en")).toBe("en");
});

test("another client or the player vetoes substituting a present language", () => {
  const german = { ...audio, audioTrack: { id: "de.4" } };
  // the runtime list still reports the requested language
  expect(
    resolveYouTubeDownloadLanguage([german], "en", {
      runtimeLanguages: ["de", "en"],
    }),
  ).toBe("en");
  // the active track is the requested language
  expect(
    resolveYouTubeDownloadLanguage([german], "en", {
      activeTrack: { id: "en.3" },
    }),
  ).toBe("en");
  // ... while another active language is a valid substitute
  expect(
    resolveYouTubeDownloadLanguage([german], "fr", {
      activeTrack: { id: "de.4" },
    }),
  ).toBe("de");
});

async function downloadFailure(
  current: WebEmbeddedFormat[],
  clients: (WebEmbeddedFormat[] | "login" | "network")[],
  language = "en",
  media: string[] = [],
  runtimeIds?: string[],
) {
  const realm = {
    ...page,
    document: {
      cookie: "",
      querySelector: () =>
        runtimeIds
          ? {
              getVideoData: () => ({ video_id: videoId }),
              getAvailableAudioTracks: () =>
                runtimeIds.map((id) => ({ wM: { id } })),
            }
          : undefined,
    },
    ytInitialPlayerResponse: player(current),
    async fetch(input: string | URL) {
      const url = new URL(input);
      if (url.pathname === "/youtubei/v1/player") {
        const client = clients.shift() ?? [];
        if (client === "network") throw new Error("Failed to fetch");
        if (client === "login")
          return Response.json({
            playabilityStatus: { status: "LOGIN_REQUIRED" },
          });
        return Response.json(player(client));
      }
      if (url.hostname === "media.test") {
        media.push(url.pathname);
        return new Response(null, { status: 403 });
      }
      return new Response(new Uint8Array([1]));
    },
  } as unknown as WebAbrWindow;
  const chunks = getWebAbrAudioChunks(
    realm,
    videoId,
    new AbortController().signal,
    language,
  );
  const error = await chunks.next().then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

const germanUrl = { ...manual, url: "https://media.test/de" };
const videoOnlyUrl = {
  ...audio,
  mimeType: "video/mp4",
  width: 1280,
  height: 720,
  url: "https://media.test/video",
};

test("web ABR downloads the only available track even without a supported language", async () => {
  const tracks = [
    { ...audio, audioTrack: { id: "sv.4" }, url: "https://media.test/sv" },
    { ...audio, audioTrack: { id: "sv.3" }, url: "https://media.test/sv2" },
  ];
  expect(await download([], [tracks])).toEqual(["/sv"]);
});

test("web ABR keeps the generic failure without labeled audio formats", async () => {
  // the last client reports its own generic error
  const { message } = await downloadFailure([videoOnlyUrl], [[videoOnlyUrl]]);
  expect(message).toMatch(/audio downloader\./i);
  expect((await downloadFailure([], [])).message).toMatch(
    /audio downloader\./i,
  );
});

test("web ABR keeps the media failure when the only track fails", async () => {
  const error = await downloadFailure([germanOnly], [[germanDirect]]);
  expect(error.message).toMatch(/403/);
});

test("web ABR keeps a failed deferred track failure as a media failure", async () => {
  const media: string[] = [];
  const error = await downloadFailure([], [[germanDirect]], "en", media);
  expect(media).toEqual(["/de"]);
  expect(error.message).toMatch(/403/);
});

test("web ABR ignores a URL-less track that never becomes downloadable", async () => {
  // every client returns the German metadata without a URL
  const error = await downloadFailure([], [[germanMetadata]], "en");
  expect(error.message).toMatch(/audio downloader\./i);
});

test("web ABR keeps the runtime track list over a page without the language", async () => {
  const media: string[] = [];
  const error = await downloadFailure(
    [germanOnly],
    [[germanDirect]],
    "en",
    media,
    ["de.4", "en.3"],
  );
  // the player still reports English, so the German track is not downloaded
  expect(media).toEqual([]);
  expect(error.message).toMatch(/audio downloader\./i);
});

test("web ABR does not replace a known supported track with unsupported audio", async () => {
  const media: string[] = [];
  const swedishUrl = {
    ...audio,
    audioTrack: { id: "sv.4" },
    url: "https://media.test/sv",
  };
  // the page names German, so the Swedish client is not a substitute
  const fromPage = await downloadFailure(
    [germanMetadata],
    [[swedishUrl]],
    "en",
    media,
  );
  expect(media).toEqual([]);
  expect(fromPage.message).toMatch(/audio downloader\./i);
  // the runtime list alone is enough to prefer German over Swedish
  const runtime: string[] = [];
  await downloadFailure([], [[swedishUrl]], "en", runtime, ["de.4"]);
  expect(runtime).toEqual([]);
  // a later client with the supported track wins over the unsupported one
  expect(await download([], [[swedishUrl], [germanDirect]], "en")).toEqual([
    "/de",
  ]);
});

test("web ABR never falls back to unsupported audio when the supported track fails", async () => {
  const media: string[] = [];
  const swedishUrl = {
    ...audio,
    audioTrack: { id: "sv.4" },
    url: "https://media.test/sv",
  };
  const expiredGerman = { ...germanOnly, url: "https://media.test/expired" };
  const error = await downloadFailure(
    [germanOnly],
    [[swedishUrl], [expiredGerman]],
    "en",
    media,
  );
  // the supported track was the target, so its 403 is the failure
  expect(media).toEqual(["/expired"]);
  expect(error.message).toMatch(/403/);
});

test.each([true, false])(
  "web ABR keeps media failures when a different client omits the track (target first: %s)",
  async (first) => {
    const media: string[] = [];
    const target = [[englishUrl], [englishUrl]];
    const foreign = [[germanUrl]];
    const clients = first ? [...target, ...foreign] : [...foreign, ...target];
    const error = await downloadFailure([], clients, "en", media);
    expect(media).toEqual(["/en", "/en"]);
    expect(error.message).toMatch(/403/);
  },
);

test("web ABR considers URL-less tracks and distinguishes sign-in and network failures", async () => {
  for (const clients of [
    [[englishOriginal], [germanUrl]],
    [[germanUrl], [englishOriginal]],
  ]) {
    const error = await downloadFailure([], clients);
    // the English track exists without a URL, so no German URL is downloaded
    expect(error.message).toMatch(/audio downloader\./i);
  }
  const login = await downloadFailure(
    [englishOriginal],
    ["login", [germanUrl]],
  );
  expect(login.message).toBe("YOUTUBE_SIGN_IN_SUGGESTED");
  const network = await downloadFailure([], Array(10).fill("network"));
  expect(network.message).toMatch(/failed to fetch/i);
});

test("SABR still refuses to relabel unlabeled audio from a runtime list", async () => {
  const signal = new AbortController().signal;
  const formats = [audio];
  const win = trackWindow(formats, videoId, ["de.4"]);
  const error = await waitForSabrAudioTrackId(win, signal, "en", 20, {
    formats,
    videoId,
  }).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(/lookup timed out/i);
});

test("SABR resolves a labeled foreign track even without runtime IDs", async () => {
  const signal = new AbortController().signal;
  const formats = [
    { ...audio, language: "de" },
    { ...audio, language: "ru" },
  ];
  const resolved = await waitForSabrAudioTrackId(
    trackWindow(formats),
    signal,
    "en",
    20,
    { formats, videoId },
  );
  expect(resolved.language).toBe("de");
  expect(resolved.trackId).toBeUndefined();
});

test("web ABR does not switch concrete tracks on URL refresh", async () => {
  expect(
    await download(
      [{ ...englishUrl, url: "https://media.test/expired" }],
      [[{ ...unknownUrl, audioTrackId: "en.10" }, englishUrl]],
    ),
  ).toEqual(["/expired", "/en"]);
});

test("web ABR restarts instead of refreshing a concrete track with an untagged URL", async () => {
  expect(
    await download(
      [{ ...englishUrl, url: "https://media.test/expired" }],
      [[unknownUrl], [englishUrl]],
    ),
  ).toEqual(["/expired", "/en"]);
});

test("web ABR refresh checks URL xtags even without a track ID", async () => {
  const tags = "?xtags=lang%3Den%3Aacont%3Doriginal";
  expect(
    await download(
      [{ ...audio, url: `https://media.test/expired${tags}` }],
      [
        [
          {
            ...audio,
            url: "https://media.test/dub?xtags=lang%3Den%3Aacont%3Ddubbed",
          },
          { ...audio, url: `https://media.test/en${tags}` },
        ],
      ],
    ),
  ).toEqual(["/expired", "/en"]);
});

test("refresh compares unordered xtags, not just language or role", () => {
  const first = { xtags: "lang=en:acont=original:drc=1" };
  expect(
    sameYouTubeAudioTrack(first, {
      xtags: "drc=1:acont=original:lang=EN:lang=en",
    }),
  ).toBe(true);
  for (const xtags of [
    "lang=en:acont=dubbed:drc=1",
    "lang=de:acont=original:drc=1",
    "lang=en:acont=original",
  ]) {
    expect(sameYouTubeAudioTrack(first, { xtags })).toBe(false);
  }
});

async function sabrRequest(
  formats: WebEmbeddedFormat[],
  ids = ["en.4", "de.10"],
  {
    language,
    activeId,
    current = [],
    activeVideo = videoId,
    error = /abort|no compatible/i,
  }: {
    language?: string;
    activeId?: string;
    current?: WebEmbeddedFormat[];
    activeVideo?: string;
    error?: RegExp;
  } = { language: "en" },
) {
  const controller = new AbortController();
  const setAudioTrack = vi.fn();
  let request: VideoPlaybackAbrRequest | undefined;
  const realm = {
    ...page,
    Headers,
    Blob,
    ytInitialPlayerResponse: player(current),
    document: {
      cookie: "",
      querySelector: () => ({
        getVideoData: () => ({ video_id: activeVideo }),
        getAudioTrack: () => ({ wM: { id: activeId } }),
        setAudioTrack,
        getAvailableAudioTracks: () => ids.map((id) => ({ wM: { id } })),
      }),
    },
    async fetch(input: string, init: RequestInit) {
      if (new URL(input).pathname === "/youtubei/v1/player") {
        return Response.json({
          streamingData: {
            adaptiveFormats: formats,
            serverAbrStreamingUrl:
              "https://example.googlevideo.com/videoplayback?sabr=1",
          },
          playerConfig: {
            mediaCommonConfig: {
              mediaUstreamerRequestConfig: {
                videoPlaybackUstreamerConfig: "AA==",
              },
            },
          },
        });
      }
      request = VideoPlaybackAbrRequest.decode(
        new Uint8Array(init.body as ArrayBuffer),
      );
      controller.abort();
      return new Response(null, { status: 403 });
    },
  } as unknown as WebAbrWindow;
  const chunks = trySabrAudioChunks(
    realm,
    videoId,
    controller.signal,
    language,
  );
  await expect(chunks.next()).rejects.toThrow(error);
  // downloads must never switch the user's player track, explicit or not
  expect(setAudioTrack).not.toHaveBeenCalled();
  return { request, setAudioTrack };
}

test.each([undefined, "auto", "ru"])(
  "SABR uses the raw original over a personalized default (%s)",
  async (language) => {
    const { request } = await sabrRequest(
      [russianDefault, { ...englishOriginal, xtags: encodedLanguage("en") }],
      ["ru.3", "en.4"],
      { language, activeId: "ru.3", current: [englishOriginal] },
    );
    expect(request?.clientAbrState?.audioTrackId).toBe(
      language === "ru" ? "ru.3" : "en.4",
    );
  },
);

test.each([videoId, "other"])(
  "SABR uses the current manual track, not .4 or the default (%s)",
  async (activeVideo) => {
    const { request } = await sabrRequest(
      [russianDefault, { ...audio, audioTrackId: "en.4" }, manual],
      ["ru.3", "en.4", "de.10"],
      { language: "auto", activeId: "de.10", activeVideo },
    );
    expect(request?.clientAbrState?.audioTrackId).toBe(
      activeVideo === videoId ? "de.10" : "ru.3",
    );
  },
);

test("SABR picks an explicit language over the user's active track", async () => {
  const { request, setAudioTrack } = await sabrRequest(
    [russianDefault, englishOriginal],
    ["ru.3", "en.4"],
    { language: "ru", activeId: "en.4", current: [englishOriginal] },
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("ru.3");
  expect(request?.selectedAudioFormatIds[0]?.xtags).toBe(russianDefault.xtags);
  expect(setAudioTrack).not.toHaveBeenCalled();
});

test("SABR streams an explicit language while the user keeps another track", async () => {
  const { request } = await sabrRequest(
    [russianDefault, { ...englishOriginal, xtags: encodedLanguage("en") }],
    ["ru.3", "en.4"],
    { language: "en", activeId: "ru.3", current: [englishOriginal] },
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
});

test("SABR substitutes the original for a missing explicit language", async () => {
  const { request, setAudioTrack } = await sabrRequest(
    [russianDefault, englishOriginal],
    ["ru.3", "en.4"],
    { language: "de", activeId: "ru.3", current: [englishOriginal] },
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
  expect(setAudioTrack).not.toHaveBeenCalled();
});

test("SABR streams the only track even when VOT cannot translate its language", async () => {
  const swedish = { ...audio, audioTrack: { id: "sv.4" } };
  const { request } = await sabrRequest([swedish], ["sv.4"], {
    language: "en",
  });
  expect(request?.clientAbrState?.audioTrackId).toBe("sv.4");
});

test("SABR streams the only supported track for a missing language", async () => {
  const german = { ...audio, audioTrack: { id: "de.10" } };
  const { request, setAudioTrack } = await sabrRequest(
    [german, { ...german, itag: 251 }],
    ["de.10"],
    { language: "en" },
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("de.10");
  expect(request?.selectedAudioFormatIds).toHaveLength(1);
  expect(setAudioTrack).not.toHaveBeenCalled();
});

test.each([undefined, "auto"])(
  "SABR streams a supported track instead of an unsupported original (%s)",
  async (language) => {
    const german = { ...audio, audioTrack: { id: "de.10" } };
    const { request, setAudioTrack } = await sabrRequest(
      [swedishOriginal, german],
      ["sv.4", "de.10"],
      { language },
    );
    expect(request?.clientAbrState?.audioTrackId).toBe("de.10");
    expect(setAudioTrack).not.toHaveBeenCalled();
  },
);

test("SABR does not send an unsupported original's ID for another track", async () => {
  // only the runtime list knows the German track's ID
  const german = { ...audio, xtags: encodedLanguage("de") };
  const { request } = await sabrRequest(
    [swedishOriginal, german],
    ["sv.4", "de.7"],
    {
      language: "auto",
    },
  );
  expect(request?.selectedAudioFormatIds[0]?.xtags).toBe(encodedLanguage("de"));
  expect(request?.clientAbrState?.audioTrackId).toBe("de.7");
});

test("SABR resolves an explicit language with same-language IDs using watch-page evidence", async () => {
  const { request } = await sabrRequest(
    [descriptive, dubbed, { ...englishOriginal, xtags: encodedLanguage("en") }],
    ["en.2", "en.3", "en.4"],
    { language: "en", activeId: "en.2", current: [englishOriginal] },
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
});

test("partial runtime IDs cannot replace the original in SABR", async () => {
  const { request } = await sabrRequest(
    [descriptive, englishOriginal],
    ["en.2"],
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
  expect(
    (
      await sabrRequest([descriptive], ["en.2"], {
        language: "en",
        current: [englishOriginal],
      })
    ).request,
  ).toBeUndefined();
});

test("SABR does not assign the ID of a same-language dub to an ID-less original", async () => {
  const anonymous = { ...englishOriginal, audioTrack: undefined };
  const { request } = await sabrRequest([dubbed, anonymous], ["en.3"]);
  expect(request?.selectedAudioFormatIds[0]?.xtags).toBe(anonymous.xtags);
  expect(request?.clientAbrState?.audioTrackId).not.toBe("en.3");
  expect(
    selectSabrAudioFormat(
      [sabrFormat({ ...dubbed, audioTrack: undefined })],
      "en.4",
      "en",
      [englishOriginal],
    ),
  ).toBeUndefined();
});

test("SABR ignores stale same-language IDs not present in the current formats", async () => {
  const { request } = await sabrRequest(
    [{ ...audio, audioTrackId: "en.7" }],
    ["en.2"],
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.7");
});

test("SABR does not send an anonymous format instead of a known original", async () => {
  expect(
    (
      await sabrRequest([audio], ["en.4", "ru.3"], {
        language: "auto",
        current: [englishOriginal],
      })
    ).request,
  ).toBeUndefined();
});

test("SABR uses a known watch-page ID with an original marked only by xtags", async () => {
  const { request } = await sabrRequest(
    [russianDefault, { ...englishOriginal, audioTrack: undefined }],
    ["ru.3", "en.4"],
    { language: "auto", activeId: "ru.3", current: [englishOriginal] },
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
  expect(request?.selectedAudioFormatIds[0]?.xtags).toBe(englishOriginal.xtags);
});

test("SABR keeps auto on the original while the user listens to a translation", async () => {
  const { request, setAudioTrack } = await sabrRequest(
    [russianDefault, englishOriginal],
    ["ru.3", "en.4"],
    { language: "auto", activeId: "ru.3", current: [englishOriginal] },
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
  expect(setAudioTrack).not.toHaveBeenCalled();
});

test("SABR honors an active same-language ID without inferring the original from .4", async () => {
  const { request } = await sabrRequest(
    [descriptive, dubbed, { ...original, xtags: undefined }],
    ["en.2", "en.3", "en.4"],
    { language: "auto", activeId: "en.3" },
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.3");
});

test.each([undefined, "auto", "de"])(
  "SABR sends the default unless an explicit language overrides it (%s)",
  async (language) => {
    const german = {
      ...audio,
      audioTrack: { id: "de.10" },
      xtags: encodedLanguage("de"),
    };
    const { request } = await sabrRequest(
      [german, original],
      ["en.4", "de.10"],
      {
        language,
      },
    );
    const expected = language === "de" ? german : original;
    expect(request?.clientAbrState?.audioTrackId).toBe(expected.audioTrack.id);
    expect(request?.selectedAudioFormatIds[0]?.xtags).toBe(expected.xtags);
  },
);

test("SABR sends a runtime ID for truly trackless representations", async () => {
  const { request } = await sabrRequest([audio]);
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
  expect(request?.selectedAudioFormatIds[0]?.itag).toBe(audio.itag);
});

test("SABR resolves same-language runtime IDs from the fetched player formats", async () => {
  const { request } = await sabrRequest(
    [descriptive, dubbed, original],
    ["en.2", "en.3", "en.4"],
  );
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
  expect(request?.selectedAudioFormatIds[0]?.xtags).toBe(original.xtags);
});

test("SABR sends the requested xtags alongside the runtime ID", async () => {
  const xtags = encodedLanguage("en");
  const { request } = await sabrRequest([
    { ...audio, xtags: encodedLanguage("de") },
    { ...audio, xtags, contentLength: "2" },
  ]);
  expect(request?.clientAbrState?.audioTrackId).toBe("en.4");
  expect(request?.selectedAudioFormatIds[0]?.xtags).toBe(xtags);
});

test("SABR keeps evidence from foreign formats lost during conversion", async () => {
  expect(
    (await sabrRequest([audio, { ...germanMetadata, lastModified: undefined }]))
      .request,
  ).toBeUndefined();
});
