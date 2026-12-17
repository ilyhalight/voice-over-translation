import { afterEach, expect, test, vi } from "vitest";
import {
  isMacSafariYouTube,
  syncSafariAudioOutput,
} from "../src/core/safariYoutubeAudio";
import { browserInfo } from "../src/utils/browserInfo";

afterEach(() => {
  vi.restoreAllMocks();
});

test.each([
  ["Safari", "macOS", "youtube", true],
  ["Safari", "iOS", "youtube", false],
  ["Chrome", "macOS", "youtube", false],
  ["Safari", "macOS", "googledrive", false],
] as const)("audio routing for %s on %s and %s", (name, os, host, expected) => {
  vi.spyOn(browserInfo, "browser", "get").mockReturnValue({ name });
  vi.spyOn(browserInfo, "os", "get").mockReturnValue({ name: os });
  expect(isMacSafariYouTube(host)).toBe(expected);
});

test("requests direct output only when amplification is off", async () => {
  const setNativeOutput = vi.fn();
  const player = { setNativeOutput } as unknown as Parameters<
    typeof syncSafariAudioOutput
  >[0];
  await syncSafariAudioOutput(player, true);
  await syncSafariAudioOutput(player, false);
  expect(setNativeOutput.mock.calls).toEqual([[false], [true]]);
});

test("supports players without output switching", async () => {
  const player = {} as Parameters<typeof syncSafariAudioOutput>[0];
  await expect(syncSafariAudioOutput(player, true)).resolves.toBeUndefined();
});
