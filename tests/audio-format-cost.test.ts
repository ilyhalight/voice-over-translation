import { expect, test } from "vitest";
import {
  selectCheapestAudioFormat,
  selectSmallestAudioFormat,
  selectYouTubeAudioFormat,
} from "../src/audioDownloader/selection/youtube";

const format = (bitrate: number, contentLength: number) => ({
  itag: 249,
  mimeType: "audio/webm",
  bitrate,
  contentLength,
  approxDurationMs: "1000",
  audioTrack: { id: "en.4" },
});

test("prefers bytes and breaks ties by bitrate", () => {
  const small = format(90_000, 1000);
  const big = format(50_000, 2000);

  expect(selectCheapestAudioFormat([big, small], [2000, 1000])).toBe(small);

  const lowBitrate = format(40_000, 1000);
  expect(selectCheapestAudioFormat([small, lowBitrate], [1000, 1000])).toBe(
    lowBitrate,
  );
});

test("falls back to bitrate when sizes are not comparable", () => {
  const lowBitrate = format(40_000, 1000);
  const highBitrate = format(90_000, 1000);

  expect(
    selectCheapestAudioFormat(
      [highBitrate, lowBitrate],
      [undefined, undefined],
    ),
  ).toBe(lowBitrate);
  expect(
    selectCheapestAudioFormat([highBitrate, lowBitrate], [1000, undefined]),
  ).toBe(lowBitrate);
});

test("selectSmallestAudioFormat keeps picking the smallest format", () => {
  const small = format(90_000, 1000);
  const big = format(50_000, 2000);

  expect(selectSmallestAudioFormat([big, small])).toBe(small);
  expect(selectSmallestAudioFormat([])).toBeUndefined();
});

test("supplied duration wins over the derived one", () => {
  const short = {
    itag: 249,
    mimeType: "audio/webm",
    bitrate: 100_000,
    approxDurationMs: "100",
    audioTrack: { id: "en.4" },
  };
  const long = {
    itag: 250,
    mimeType: "audio/webm",
    bitrate: 60_000,
    audioTrack: { id: "en.4" },
  };

  // derived duration (100ms) makes both sizes comparable, so the longer one wins
  expect(selectSmallestAudioFormat([short, long])).toBe(long);
  // an explicit duration scales the size long is missing and flips the pick
  expect(selectSmallestAudioFormat([short, long], 10_000)).toBe(short);
});

test("language selection uses the same cost ordering", () => {
  const small = format(90_000, 1000);
  const big = format(50_000, 2000);

  expect(
    selectYouTubeAudioFormat([small, big], {
      requestedLanguage: "en",
      durationMs: 1000,
    }),
  ).toBe(small);
});
