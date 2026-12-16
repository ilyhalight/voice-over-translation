import { afterEach, expect, test, vi } from "vitest";
import {
  configureSafariAudio,
  isMacSafariYouTube,
} from "../src/core/safariYoutubeAudio";
import { browserInfo } from "../src/utils/browserInfo";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

test("native playback avoids a media source until the user enables gain", async () => {
  class AudioStub {
    volume = 1;
    pause() {}
    load() {}
    removeAttribute() {}
  }
  vi.stubGlobal("Audio", AudioStub);
  vi.stubGlobal("window", { fetch: globalThis.fetch });
  const { default: Chaimu } = await import("chaimu/client");
  const context = {
    createGain: () => ({ gain: { value: 1 }, connect: vi.fn() }),
    createMediaElementSource: vi.fn(() => ({ connect: vi.fn() })),
  } as unknown as AudioContext;
  const client = new Chaimu({
    video: { playbackRate: 1 } as HTMLVideoElement,
    preferAudio: true,
  });
  client.audioContext = context;
  configureSafariAudio(client, context, false);
  client.player.src = "test.mp3";
  client.player.volume = 0.6;
  if (!("audio" in client.player)) throw new Error("Expected HTML audio");
  expect(client.player.audio.volume).toBe(0.6);
  expect(context.createMediaElementSource).not.toHaveBeenCalled();
  configureSafariAudio(client, context, true);
  expect(client.player.audio.volume).toBe(1);
  expect(client.player.gainNode?.gain.value).toBe(0.6);
  configureSafariAudio(client, context, false);
  configureSafariAudio(client, context, true);
  expect(context.createMediaElementSource).toHaveBeenCalledTimes(1);
});
