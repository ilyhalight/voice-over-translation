import YoutubeHelper from "@vot.js/ext/helpers/youtube";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { VOTVideoManager } from "../src/core/videoManager.ts";
import { UIManager } from "../src/ui/manager";
import {
  clampInt,
  clampPercentInt,
  percentToVolume01,
  snapVolume01,
  snapVolume01Towards,
  volume01ToPercent,
} from "../src/utils/volume";
import { VideoHandler } from "../src/VideoHandler";
import {
  computeSmartDuckingStep,
  initSmartDuckingRuntime,
  SMART_DUCKING_DEFAULT_CONFIG,
} from "../src/videoHandler/modules/ducking";
import {
  bindVideoVolumeChangeEvents,
  syncAudioTranslationVolumeFromVideo,
} from "../src/videoHandler/modules/events";
import { syncTranslationPlaybackVolume } from "../src/videoHandler/modules/translationPlayback";
import {
  applyTranslationPlaybackVolume,
  isLinkedPlaybackMuted,
  rearmMediaVolumeGuard,
  safeSetPlayerVolume,
} from "../src/videoHandler/translationVolume";
import {
  applyVolumeLinkDelta,
  syncTranslationLinkSnapshot,
  syncVideoLinkSnapshot,
  type VolumeLinkState,
} from "../src/videoHandler/volumeLink";

// These imports require browser APIs or Solid's JSX transform in Node tests.
vi.mock("chaimu/client", () => ({}));
vi.mock("chaimu/player", () => ({}));
vi.mock("../src/subtitles/widget", () => ({}));
vi.mock("../src/ui/overlayController", () => ({}));
vi.mock("../src/ui/settingsController", () => ({}));

function createMockGainPlayer(options?: {
  currentTime?: number;
  initialGain?: number;
  initialMediaVolume?: number;
  initialMuted?: boolean;
  mediaProp?: "audio" | "audioElement";
  cancelScheduledValues?: ReturnType<typeof vi.fn>;
  cancelAndHoldAtTime?: ReturnType<typeof vi.fn>;
  setValueAtTime?: ReturnType<typeof vi.fn>;
}) {
  const {
    currentTime = 4.5,
    initialGain = 1,
    initialMediaVolume = 1,
    initialMuted = false,
    mediaProp = "audio",
    cancelScheduledValues = vi.fn(),
    cancelAndHoldAtTime,
    setValueAtTime = vi.fn(),
  } = options ?? {};

  const gain: Record<string, unknown> = {
    value: initialGain,
    cancelScheduledValues,
    setValueAtTime,
  };
  if (cancelAndHoldAtTime) {
    gain.cancelAndHoldAtTime = cancelAndHoldAtTime;
  }

  const context = { currentTime };
  const media = { volume: initialMediaVolume, muted: initialMuted };
  let storedVolume = initialGain;
  const gainNode = {
    context,
    gain,
  } as unknown as GainNode;
  const player = {
    get storedVolume() {
      return storedVolume;
    },
    set volume(value: number) {
      storedVolume = value;
      gain.value = value;
    },
    get volume() {
      return storedVolume;
    },
    [mediaProp]: media,
    gainNode,
  };

  return {
    player: player as {
      volume: number;
      storedVolume: number;
      audio?: { volume: number; muted: boolean };
      audioElement?: { volume: number; muted: boolean };
      gainNode: GainNode;
    },
    gain: gain as { value: number },
    context,
    media,
    cancelScheduledValues,
    setValueAtTime,
  };
}

type GuardHarnessMedia = {
  volume: number;
  muted: boolean;
  addEventListener: (type: string, listener: () => void) => void;
};

function createGuardHarness(options?: {
  initialMediaVolume?: number;
  onVolumeWrite?: (media: GuardHarnessMedia, next: number) => void;
}) {
  const { player, media: rawMedia } = createMockGainPlayer({
    initialMediaVolume: options?.initialMediaVolume ?? 1,
  });
  const media = rawMedia as GuardHarnessMedia;
  const listeners: Array<() => void> = [];
  let volume = media.volume;
  let restoreWrites = 0;

  Object.defineProperty(media, "volume", {
    configurable: true,
    enumerable: true,
    get: () => volume,
    set: (next: number) => {
      if (volume === next) {
        return;
      }
      volume = next;
      if (next === 1) {
        restoreWrites += 1;
      }
      options?.onVolumeWrite?.(media, next);
    },
  });

  media.addEventListener = (type, listener) => {
    if (type === "volumechange") {
      listeners.push(listener);
    }
  };

  return {
    player,
    media,
    get restoreWrites() {
      return restoreWrites;
    },
    get listenerCount() {
      return listeners.length;
    },
    dispatchVolumeChange: () => {
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

async function withFakeTimers(run: () => void | Promise<void>): Promise<void> {
  vi.useFakeTimers();
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
}

function createGuardRearmHarness(options?: {
  host?: string;
  additionalData?: string;
  syncVolume?: boolean;
}) {
  const guard = createGuardHarness({ initialMediaVolume: 1 });
  const player = Object.assign(guard.player, { src: "blob:translation" });
  const videoListeners: Array<() => void> = [];
  const video = {
    volume: 1,
    muted: false,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "volumechange") {
        videoListeners.push(listener);
      }
    },
  };

  let syncPlaybackCalls = 0;
  const self = {
    site: {
      host: options?.host ?? "vk",
      additionalData: options?.additionalData,
    },
    data: { syncVolume: options?.syncVolume ?? false },
    video,
    audioPlayer: { player },
    smartVolumeDuckingInterval: undefined as number | undefined,
    isMuted: () => video.muted,
    syncTranslationPlaybackVolume: () => {
      syncPlaybackCalls += 1;
    },
  };

  bindVideoVolumeChangeEvents({
    self,
    add: (element: EventTarget, event: string, handler: EventListener) => {
      element.addEventListener(event, handler);
    },
  } as any);

  const emitVideoVolumeChange = () => {
    for (const listener of videoListeners) {
      listener();
    }
  };
  // Some extensions apply the video volume to every audio element.
  const mirrorVideoVolume = () => {
    guard.media.volume = video.volume;
    guard.dispatchVolumeChange();
  };

  return {
    player,
    media: guard.media,
    video,
    self,
    get restoreWrites() {
      return guard.restoreWrites;
    },
    get syncPlaybackCalls() {
      return syncPlaybackCalls;
    },
    // Extension listeners can run before or after VOT's listener.
    dragVideoVolume: (
      volumes: number[],
      order: "mirror-then-handler" | "handler-then-mirror",
    ) => {
      for (const volume of volumes) {
        video.volume = volume;
        if (order === "mirror-then-handler") {
          mirrorVideoVolume();
          emitVideoVolumeChange();
          continue;
        }
        emitVideoVolumeChange();
        mirrorVideoVolume();
      }
    },
    emitVideoVolumeChange,
    setVideoMuted: (muted: boolean) => {
      video.muted = muted;
      emitVideoVolumeChange();
    },
    writeMediaVolume: (volume: number) => {
      guard.media.volume = volume;
      guard.dispatchVolumeChange();
    },
  };
}

describe("translationVolume (GainNode & HTMLMediaElement)", () => {
  test("updates gainNode, intrinsic value, storedVolume, and prevents double attenuation", () => {
    const { player, gain, media, cancelScheduledValues, setValueAtTime } =
      createMockGainPlayer({
        currentTime: 4.5,
        initialMediaVolume: 0.2,
        initialMuted: true,
      });

    safeSetPlayerVolume(player, 0.85);

    expect(cancelScheduledValues).toHaveBeenCalledWith(0);
    expect(gain.value).toBe(0.85);
    expect(setValueAtTime).toHaveBeenCalledWith(0.85, 4.5);
    expect(player.storedVolume).toBe(0.85);
    expect(media.volume).toBe(1);
    expect(media.muted).toBe(false);
  });

  test("hard-mutes underlying media element at zero translation volume and unmutes above zero", () => {
    const { player, gain, media } = createMockGainPlayer({
      currentTime: 0,
      initialMediaVolume: 1,
      initialMuted: false,
    });

    safeSetPlayerVolume(player, 0);
    expect(gain.value).toBe(0);
    expect(player.storedVolume).toBe(0);
    expect(media.muted).toBe(true);

    safeSetPlayerVolume(player, 0.5);
    expect(gain.value).toBe(0.5);
    expect(player.storedVolume).toBe(0.5);
    expect(media.muted).toBe(false);
    expect(media.volume).toBe(1);
  });

  test("handles ChaimuPlayer audioElement the same as AudioPlayer audio", () => {
    const { player, gain, media } = createMockGainPlayer({
      mediaProp: "audioElement",
      initialMediaVolume: 0.3,
      initialMuted: false,
    });

    safeSetPlayerVolume(player, 0);
    expect(media.muted).toBe(true);
    expect(media.volume).toBe(1);

    safeSetPlayerVolume(player, 1);
    expect(gain.value).toBe(1);
    expect(media.muted).toBe(false);
    expect(media.volume).toBe(1);
  });

  test("stays accurate across rapid drags when currentTime is frozen/quantized (Firefox RFP)", () => {
    const { player, gain, media, cancelScheduledValues, setValueAtTime } =
      createMockGainPlayer({ currentTime: 0.1 });

    for (const step of [1, 0.75, 0.4, 0.1, 0, 0.25, 1]) {
      safeSetPlayerVolume(player, step);
      expect(gain.value).toBe(step);
      expect(player.storedVolume).toBe(step);
      expect(media.muted).toBe(step === 0);
    }

    expect(cancelScheduledValues).toHaveBeenCalledTimes(7);
    expect(cancelScheduledValues).toHaveBeenLastCalledWith(0);
    expect(setValueAtTime).toHaveBeenLastCalledWith(1, 0.1);
  });

  test("still updates intrinsic param.value when cancelScheduledValues or setValueAtTime throws", () => {
    const { player, gain, media } = createMockGainPlayer({
      currentTime: 2,
      cancelScheduledValues: vi.fn(() => {
        throw new Error("cancel failed");
      }),
      setValueAtTime: vi.fn(() => {
        throw new Error("schedule failed");
      }),
    });

    safeSetPlayerVolume(player, 0.6);

    expect(gain.value).toBe(0.6);
    expect(player.storedVolume).toBe(0.6);
    expect(media.muted).toBe(false);
  });

  test("falls back to cancelAndHoldAtTime when cancelScheduledValues is unavailable", () => {
    const cancelAndHoldAtTime = vi.fn();
    const setValueAtTime = vi.fn();
    const gain = {
      value: 1,
      cancelAndHoldAtTime,
      setValueAtTime,
    };
    const player = {
      volume: 1,
      gainNode: {
        context: { currentTime: 3.25 },
        gain,
      } as unknown as GainNode,
    };

    safeSetPlayerVolume(player, 0.3);

    expect(cancelAndHoldAtTime).toHaveBeenCalledWith(3.25);
    expect(gain.value).toBe(0.3);
    expect(setValueAtTime).toHaveBeenCalledWith(0.3, 3.25);
  });

  test("supports audio booster gain above 100% with gainNode and clamps without gainNode", () => {
    const { player, gain } = createMockGainPlayer();
    applyTranslationPlaybackVolume(player, 450, 100);
    expect(gain.value).toBe(4.5);
    expect(player.storedVolume).toBe(4.5);

    const plainPlayer = { volume: 1, audio: { volume: 1, muted: false } };
    applyTranslationPlaybackVolume(plainPlayer, 450, 100);
    expect(plainPlayer.volume).toBe(1);
    expect(plainPlayer.audio.muted).toBe(false);
  });

  test("sanitizes NaN, Infinity, and negative values to 0 without throwing", () => {
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const { player, gain, media } = createMockGainPlayer();
      safeSetPlayerVolume(player, invalid);
      expect(gain.value).toBe(0);
      expect(player.storedVolume).toBe(0);
      expect(media.muted).toBe(true);
    }
  });

  test("falls back to player.volume and mutes media at 0 when gainNode is absent", () => {
    const player = { volume: 1, audio: { volume: 1, muted: false } };

    applyTranslationPlaybackVolume(player, 40, 100);
    expect(player.volume).toBe(0.4);
    expect(player.audio.muted).toBe(false);

    applyTranslationPlaybackVolume(player, 0, 100);
    expect(player.volume).toBe(0);
    expect(player.audio.muted).toBe(true);
  });

  test("restores media.volume to 1 on a single external volumechange while gainNode is active", () => {
    const harness = createGuardHarness({ initialMediaVolume: 1 });

    safeSetPlayerVolume(harness.player, 0.7);
    safeSetPlayerVolume(harness.player, 0.8);
    expect(harness.listenerCount).toBe(1);

    harness.media.volume = 0.09;
    harness.dispatchVolumeChange();

    expect(harness.media.volume).toBe(1);
    expect(harness.restoreWrites).toBe(1);
  });

  test("gives up after three automatic restores instead of chasing a hostile hook forever", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });

      safeSetPlayerVolume(harness.player, 0.7);

      for (let i = 0; i < 6; i++) {
        harness.media.volume = 0.1;
        harness.dispatchVolumeChange();
      }

      expect(harness.media.volume).toBe(0.1);
      expect(harness.restoreWrites).toBe(3);
    }));

  test("stops a delayed hook that rewrites 0.2 after every restore write", () =>
    withFakeTimers(async () => {
      let dispatch = () => {};
      const harness = createGuardHarness({
        initialMediaVolume: 0.2,
        onVolumeWrite: (media, next) => {
          if (next === 1) {
            setTimeout(() => {
              media.volume = 0.2;
            }, 10);
          }
          setTimeout(() => dispatch(), 0);
        },
      });
      dispatch = harness.dispatchVolumeChange;

      safeSetPlayerVolume(harness.player, 0.7);
      await vi.advanceTimersByTimeAsync(500);

      expect(harness.restoreWrites).toBe(3);
      expect(harness.media.volume).toBe(0.2);

      await vi.advanceTimersByTimeAsync(500);
      expect(harness.restoreWrites).toBe(3);

      // Only time spent at full volume counts toward recovery.
      await vi.advanceTimersByTimeAsync(5_000);
      applyTranslationPlaybackVolume(harness.player, 60, 100);
      expect(harness.restoreWrites).toBe(3);
      expect(harness.media.volume).toBe(0.2);
    }));

  test("restores independent overwrites that stay at full volume past the stable window", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });
      safeSetPlayerVolume(harness.player, 0.7);

      for (const next of [0.8, 0.6, 0.4, 0.2]) {
        vi.advanceTimersByTime(2_000);
        harness.media.volume = next;
        harness.dispatchVolumeChange();
        expect(harness.media.volume).toBe(1);
      }

      expect(harness.restoreWrites).toBe(4);
    }));

  test("refills the budget after three burst restores once the element stays at full volume", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });
      safeSetPlayerVolume(harness.player, 0.7);

      for (let i = 0; i < 3; i++) {
        harness.media.volume = 0.2;
        harness.dispatchVolumeChange();
      }
      expect(harness.restoreWrites).toBe(3);
      expect(harness.media.volume).toBe(1);

      vi.advanceTimersByTime(1_500);
      harness.media.volume = 0.2;
      harness.dispatchVolumeChange();

      expect(harness.media.volume).toBe(1);
      expect(harness.restoreWrites).toBe(4);
    }));

  test("never retries a violation that stayed below full volume after the budget was spent", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });
      safeSetPlayerVolume(harness.player, 0.7);

      for (let i = 0; i < 6; i++) {
        harness.media.volume = 0.1;
        harness.dispatchVolumeChange();
      }
      expect(harness.restoreWrites).toBe(3);

      vi.advanceTimersByTime(10_000);
      applyTranslationPlaybackVolume(harness.player, 55, 100);
      safeSetPlayerVolume(harness.player, 0.3);

      expect(harness.restoreWrites).toBe(3);
      expect(harness.media.volume).toBe(0.1);
      expect(harness.player.storedVolume).toBe(0.3);
    }));

  test("recovers the budget once something puts the element back at full volume", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });
      safeSetPlayerVolume(harness.player, 0.7);

      for (let i = 0; i < 4; i++) {
        harness.media.volume = 0.1;
        harness.dispatchVolumeChange();
      }
      expect(harness.restoreWrites).toBe(3);
      expect(harness.media.volume).toBe(0.1);

      harness.media.volume = 1;
      harness.dispatchVolumeChange();
      const writesAfterRecovery = harness.restoreWrites;

      vi.advanceTimersByTime(2_000);
      harness.media.volume = 0.4;
      harness.dispatchVolumeChange();

      expect(harness.media.volume).toBe(1);
      expect(harness.restoreWrites).toBe(writesAfterRecovery + 1);
    }));

  test("ignores its own synchronous reentrant volumechange from a hostile setter", () =>
    withFakeTimers(() => {
      let dispatch = () => {};
      const harness = createGuardHarness({
        initialMediaVolume: 0.2,
        onVolumeWrite: (media, next) => {
          if (next !== 1) {
            return;
          }
          // At full volume, a nested restore would do nothing even without the guard.
          media.volume = 0.2;
          dispatch();
        },
      });
      dispatch = harness.dispatchVolumeChange;

      safeSetPlayerVolume(harness.player, 0.7);
      expect(harness.restoreWrites).toBe(1);

      for (let i = 0; i < 5; i++) {
        harness.dispatchVolumeChange();
      }

      expect(harness.restoreWrites).toBe(3);
      expect(harness.media.volume).toBe(0.2);
    }));

  test("keeps gain and mute handling while the restore budget is exhausted", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });

      safeSetPlayerVolume(harness.player, 0.7);
      for (let i = 0; i < 6; i++) {
        harness.media.volume = 0.05;
        harness.dispatchVolumeChange();
      }
      expect(harness.media.volume).toBe(0.05);

      safeSetPlayerVolume(harness.player, 0.4);
      expect(harness.player.storedVolume).toBe(0.4);
      expect(harness.media.volume).toBe(0.05);
      expect(harness.media.muted).toBe(false);

      safeSetPlayerVolume(harness.player, 0);
      expect(harness.media.muted).toBe(true);
    }));

  test("rearms after a manual volume adjustment", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });

      safeSetPlayerVolume(harness.player, 0.7);
      for (let i = 0; i < 6; i++) {
        harness.media.volume = 0.1;
        harness.dispatchVolumeChange();
      }
      expect(harness.media.volume).toBe(0.1);

      rearmMediaVolumeGuard(harness.player);
      safeSetPlayerVolume(harness.player, 0.6);
      expect(harness.media.volume).toBe(1);

      harness.media.volume = 0.1;
      harness.dispatchVolumeChange();
      expect(harness.media.volume).toBe(1);
    }));

  test("repairs the element on rearm even when no volume apply follows", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });

      safeSetPlayerVolume(harness.player, 0.3);
      for (let i = 0; i < 6; i++) {
        harness.media.volume = 0.1;
        harness.dispatchVolumeChange();
      }
      const writesBeforeRearm = harness.restoreWrites;
      expect(harness.media.volume).toBe(0.1);

      rearmMediaVolumeGuard(harness.player);

      expect(harness.media.volume).toBe(1);
      expect(harness.restoreWrites).toBe(writesBeforeRearm + 1);
      expect(harness.player.storedVolume).toBe(0.3);
      expect(harness.media.muted).toBe(false);

      safeSetPlayerVolume(harness.player, 0.3);
      expect(harness.restoreWrites).toBe(writesBeforeRearm + 1);
      expect(harness.media.volume).toBe(1);
    }));

  test("rearm leaves media.volume alone without an active gain node", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });

      safeSetPlayerVolume(harness.player, 0.5);
      for (let i = 0; i < 6; i++) {
        harness.media.volume = 0.1;
        harness.dispatchVolumeChange();
      }
      expect(harness.media.volume).toBe(0.1);

      (harness.player as { gainNode?: GainNode }).gainNode = undefined;
      rearmMediaVolumeGuard(harness.player);

      expect(harness.media.volume).toBe(0.1);
      expect(harness.restoreWrites).toBe(3);
    }));

  test("does not rearm on generic playback-volume syncs", () =>
    withFakeTimers(() => {
      const harness = createGuardHarness({ initialMediaVolume: 1 });

      applyTranslationPlaybackVolume(harness.player, 70, 100);
      for (let i = 0; i < 6; i++) {
        harness.media.volume = 0.1;
        harness.dispatchVolumeChange();
      }

      applyTranslationPlaybackVolume(harness.player, 50, 100);
      applyTranslationPlaybackVolume(harness.player, 30, 100);

      expect(harness.media.volume).toBe(0.1);
      expect(harness.restoreWrites).toBe(3);
      expect(() => rearmMediaVolumeGuard(undefined)).not.toThrow();
    }));

  test("uses fallbackVolumePercent when primary volumePercent is undefined or NaN", () => {
    const player = { volume: 1 };

    applyTranslationPlaybackVolume(player, undefined, 75);
    expect(player.volume).toBe(0.75);

    applyTranslationPlaybackVolume(player, Number.NaN, 30);
    expect(player.volume).toBe(0.3);

    applyTranslationPlaybackVolume(player, Number.NaN, undefined);
    expect(player.volume).toBe(0.3);

    expect(() =>
      applyTranslationPlaybackVolume(undefined, 50, 100),
    ).not.toThrow();
  });
});

describe("media volume guard rearmed by native video volume changes", () => {
  test("restores every fast native volume step mirrored onto the element", () =>
    withFakeTimers(() => {
      for (const syncVolume of [false, true]) {
        const harness = createGuardRearmHarness({ syncVolume });

        safeSetPlayerVolume(harness.player, 0.7);
        harness.dragVideoVolume([0.9, 0.8, 0.7, 0.6], "mirror-then-handler");

        expect(harness.media.volume).toBe(1);
        expect(harness.restoreWrites).toBe(4);
        expect(harness.player.storedVolume).toBe(0.7);
      }
    }));

  test("restores steps the extension copies only after the volumechange event", () =>
    withFakeTimers(() => {
      const harness = createGuardRearmHarness();

      safeSetPlayerVolume(harness.player, 0.7);
      harness.dragVideoVolume([0.9, 0.8, 0.7, 0.6], "handler-then-mirror");

      expect(harness.media.volume).toBe(1);
      expect(harness.restoreWrites).toBe(4);
    }));

  test("keeps correcting while smart ducking drives the native volume", () => {
    const harness = createGuardRearmHarness();
    harness.self.smartVolumeDuckingInterval = 50;
    safeSetPlayerVolume(harness.player, 1);

    const config = {
      ...SMART_DUCKING_DEFAULT_CONFIG,
      rmsAttackTauMs: 0,
      rmsReleaseTauMs: 0,
      maxDownPerSec: 0.2,
      holdMs: 100,
    };
    let runtime = initSmartDuckingRuntime(1);
    let nowMs = 0;
    const duckedVolumes: number[] = [];

    for (let tick = 0; tick < 10; tick++) {
      nowMs += 250;
      const decision = computeSmartDuckingStep(
        {
          nowMs,
          translationActive: true,
          enabledAutoVolume: true,
          smartEnabled: true,
          audioIsPlaying: true,
          rms: 0.05,
          currentVideoVolume: harness.video.volume,
          hostVideoActive: true,
          duckingStrength01: 0.3,
          volumeOnStart: 1,
        },
        runtime,
        config,
      );
      if (decision.kind === "stop") {
        continue;
      }
      runtime = decision.runtime;
      if (decision.kind !== "apply") {
        continue;
      }
      duckedVolumes.push(decision.volume01);
      harness.dragVideoVolume([decision.volume01], "mirror-then-handler");
    }

    // A shorter fade would pass even if the retry limit never reset.
    expect(duckedVolumes.length).toBeGreaterThan(3);
    expect(duckedVolumes.at(-1)).toBeCloseTo(0.7, 5);
    expect(harness.restoreWrites).toBe(duckedVolumes.length);
    expect(harness.media.volume).toBe(1);
    expect(harness.video.volume).toBe(duckedVolumes.at(-1));
  });

  test("rearms on hosts whose sliders are not linked (Rutube, mobile YouTube)", () =>
    withFakeTimers(() => {
      const hosts = [
        { host: "rutube" },
        { host: "youtube", additionalData: "mobile" },
      ];
      for (const host of hosts) {
        const harness = createGuardRearmHarness(host);

        safeSetPlayerVolume(harness.player, 0.7);
        harness.dragVideoVolume([0.8, 0.7, 0.6, 0.5], "mirror-then-handler");

        expect(harness.media.volume).toBe(1);
        expect(harness.restoreWrites).toBe(4);
      }
    }));

  test("ignores audio-only writes and unchanged reports but resyncs mute transitions", () =>
    withFakeTimers(() => {
      const harness = createGuardRearmHarness({ syncVolume: true });

      safeSetPlayerVolume(harness.player, 0.7);
      harness.dragVideoVolume([0.6], "mirror-then-handler");
      const writesAfterStep = harness.restoreWrites;

      for (let i = 0; i < 8; i++) {
        harness.writeMediaVolume(0.1);
        vi.advanceTimersByTime(10);
      }
      expect(harness.restoreWrites).toBe(writesAfterStep + 3);
      expect(harness.media.volume).toBe(0.1);

      harness.emitVideoVolumeChange();
      harness.setVideoMuted(true);
      harness.setVideoMuted(true);
      harness.setVideoMuted(false);
      expect(harness.restoreWrites).toBe(writesAfterStep + 3);
      expect(harness.media.volume).toBe(0.1);
      expect(harness.syncPlaybackCalls).toBe(2);

      harness.dragVideoVolume([0.5], "mirror-then-handler");
      expect(harness.media.volume).toBe(1);
      expect(harness.restoreWrites).toBe(writesAfterStep + 4);
    }));
});

describe("volumeLink (delta-based linked sliders)", () => {
  test("seeds state on first call and preserves relative offset between sliders", () => {
    const state: VolumeLinkState = {
      initialized: false,
      lastVideoPercent: 0,
      lastTranslationPercent: 0,
    };

    const down = applyVolumeLinkDelta({
      state,
      fromType: "video",
      newVolume: 10,
      currentVideo: 20,
      currentTranslation: 80,
      translationMin: 0,
      translationMax: 100,
    });
    expect(down).toEqual({ nextTranslation: 70 });
    expect(state).toEqual({
      initialized: true,
      lastVideoPercent: 10,
      lastTranslationPercent: 70,
    });

    const up = applyVolumeLinkDelta({
      state,
      fromType: "translation",
      newVolume: 90,
      currentVideo: 10,
      currentTranslation: 70,
      translationMin: 0,
      translationMax: 100,
    });
    expect(up).toEqual({ nextVideo: 30 });
    expect(state).toEqual({
      initialized: true,
      lastVideoPercent: 30,
      lastTranslationPercent: 90,
    });
  });

  test("caps linked translation range at 100% even when audio booster max is 900%", () => {
    const state: VolumeLinkState = {
      initialized: true,
      lastVideoPercent: 50,
      lastTranslationPercent: 95,
    };

    const result = applyVolumeLinkDelta({
      state,
      fromType: "video",
      newVolume: 80,
      currentVideo: 50,
      currentTranslation: 95,
      translationMin: 0,
      translationMax: 900,
    });

    expect(result).toEqual({ nextTranslation: 100 });
    expect(state.lastTranslationPercent).toBe(100);
  });

  test("applies linked translation delta to playback volume without leaving gain stale", () => {
    const state: VolumeLinkState = {
      initialized: true,
      lastVideoPercent: 0,
      lastTranslationPercent: 15,
    };
    const { player, gain, setValueAtTime } = createMockGainPlayer({
      currentTime: 1,
      initialGain: 0.15,
    });

    const result = applyVolumeLinkDelta({
      state,
      fromType: "video",
      newVolume: 85,
      currentVideo: 0,
      currentTranslation: 15,
      translationMin: 0,
      translationMax: 100,
    });

    expect(result).toEqual({ nextTranslation: 100 });
    applyTranslationPlaybackVolume(player, result.nextTranslation, 15);
    expect(gain.value).toBe(1);
    expect(setValueAtTime).toHaveBeenCalledWith(1, 1);
    expect(player.storedVolume).toBe(1);
  });

  test("sync snapshot helpers prevent stale deltas after syncVolume was paused", () => {
    const state: VolumeLinkState = {
      initialized: true,
      lastVideoPercent: 10,
      lastTranslationPercent: 20,
    };

    syncVideoLinkSnapshot(state, 50);
    syncTranslationLinkSnapshot(state, 90);

    const result = applyVolumeLinkDelta({
      state,
      fromType: "video",
      newVolume: 55,
      currentVideo: 50,
      currentTranslation: 90,
      translationMin: 0,
      translationMax: 100,
    });

    expect(result).toEqual({ nextTranslation: 95 });
  });
});

function createLinkedMuteHarness(options?: {
  videoPercent?: number;
  translationPercent?: number;
  syncVolume?: boolean;
  muted?: boolean;
  // Rutube and OK skip the site's volume slider listener.
  skipSliderListeners?: boolean;
  started?: boolean;
}) {
  const videoPercent = options?.videoPercent ?? 80;
  const translationPercent = options?.translationPercent ?? 30;
  const { player, gain } = createMockGainPlayer({
    initialGain: translationPercent / 100,
  });
  const audioPlayer = {
    player: Object.assign(player, {
      src: options?.started === false ? undefined : "blob:translation",
    }),
  };
  const state: VolumeLinkState = {
    initialized: true,
    lastVideoPercent: videoPercent,
    lastTranslationPercent: translationPercent,
  };
  const slider = { video: videoPercent, translation: translationPercent };
  const videoListeners: Array<() => void> = [];
  const video = {
    volume: videoPercent / 100,
    muted: options?.muted ?? false,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "volumechange") {
        videoListeners.push(listener);
      }
    },
  };
  const overlayViewControls = {
    getVideoVolume: () => slider.video,
    setVideoVolume: (value: number) => {
      slider.video = value;
    },
    getTranslationVolume: () => slider.translation,
    setTranslationVolume: (value: number) => {
      slider.translation = value;
    },
    getMaxTranslationVolume: () => 100,
  };
  const wrapperCalls: number[] = [];
  // Keep these thresholds in sync with isLikelyInternalVideoVolumeChange.
  let internalVideoVolumeChange: boolean | undefined;
  let now = 0;
  const internalVideoVolumeSetHistory: Array<{ at: number; percent: number }> =
    [];
  const isInternalVideoVolumeChange = (percent: number) =>
    internalVideoVolumeChange ??
    internalVideoVolumeSetHistory.some(
      (entry) =>
        now - entry.at <= 250 && Math.abs(percent - entry.percent) <= 1,
    );

  const self: Record<string, any> = Object.create(VideoHandler.prototype);
  Object.assign(self, {
    site: { host: options?.skipSliderListeners ? "rutube" : "vk" },
    data: {
      syncVolume: options?.syncVolume ?? true,
      defaultVolume: translationPercent,
    },
    video,
    audioPlayer,
    smartVolumeDuckingInterval: undefined,
    isLikelyInternalVideoVolumeChange: isInternalVideoVolumeChange,
    isMuted: () => self.videoManager.isMuted(),
    syncVideoVolumeSlider: () => self.videoManager.syncVideoVolumeSlider(),
    syncTranslationPlaybackVolume: () =>
      syncTranslationPlaybackVolume.call(self),
    volumeLinkState: state,
    setVideoVolume: (volume: number) =>
      self.videoManager.setVideoVolume(volume),
    applyManualVideoVolumeOverride: vi.fn(),
    syncVolumeWrapper: (
      fromType: "translation" | "video",
      newVolume: number,
    ) => {
      wrapperCalls.push(newVolume);
      return VideoHandler.prototype.syncVolumeWrapper.call(
        self,
        fromType,
        newVolume,
      );
    },
  });
  self.videoManager = new VOTVideoManager(self);
  const inputs: Record<string, (volume: number) => void> = {};
  self.uiManager = Object.create(UIManager.prototype);
  self.uiManager.videoHandler = self;
  self.uiManager.data = self.data;
  self.uiManager.votOverlayView = {
    overlayViewControls,
    addEventListener(type: string, listener: (volume: number) => void) {
      inputs[type] = listener;
      return this;
    },
  };
  self.uiManager.bindOverlayViewEvents();

  bindVideoVolumeChangeEvents({
    self,
    add: (element: EventTarget, event: string, handler: EventListener) => {
      element.addEventListener(event, handler);
    },
  } as any);

  const emitVideoVolumeChange = () => {
    for (const listener of videoListeners) {
      listener();
    }
  };
  const emitObservedVolumeChange = () => {
    if (options?.skipSliderListeners) {
      return;
    }
    self.syncVideoVolumeSlider();
    syncAudioTranslationVolumeFromVideo(
      self,
      overlayViewControls.getVideoVolume(),
      { skipYouTubeLikeHosts: true },
    );
  };

  return {
    self,
    gain,
    state,
    overlayViewControls,
    get wrapperCalls() {
      return wrapperCalls;
    },
    setTranslationSlider: (percent: number) => {
      overlayViewControls.setTranslationVolume(percent);
      self.data.defaultVolume = percent;
      inputs["input:translationVolume"](percent);
    },
    setNativeVolume: (percent: number) => {
      video.volume = percent / 100;
      emitVideoVolumeChange();
      emitObservedVolumeChange();
    },
    setProgrammaticVolume: (percent: number) => {
      internalVideoVolumeSetHistory.push({ at: now, percent });
      video.volume = percent / 100;
      emitVideoVolumeChange();
      emitObservedVolumeChange();
    },
    advanceTime: (ms: number) => {
      now += ms;
    },
    setNativeMuted: (muted: boolean) => {
      video.muted = muted;
      emitVideoVolumeChange();
      emitObservedVolumeChange();
    },
    // On restart the muted video slider reports zero even at nonzero volume.
    retranslate: () => {
      self.audioPlayer.player.src = "blob:translation";
      self.resetVolumeLinkState(0, overlayViewControls.getTranslationVolume());
      self.syncTranslationPlaybackVolume();
    },
    enableSync: () => {
      self.data.syncVolume = true;
      self.syncTranslationPlaybackVolume();
      self.resetVolumeLinkState(0, overlayViewControls.getTranslationVolume());
    },
    setInternalVideoVolumeChange: (value: boolean) => {
      internalVideoVolumeChange = value;
    },
  };
}

describe("linked playback through a native mute", () => {
  test("keeps the selected translation volume and offset across a mute cycle", () => {
    const harness = createLinkedMuteHarness({
      videoPercent: 80,
      translationPercent: 30,
    });

    harness.setNativeMuted(true);

    expect(harness.wrapperCalls).toEqual([]);
    expect(harness.gain.value).toBe(0);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
    expect(harness.self.data.defaultVolume).toBe(30);
    expect(harness.state.lastVideoPercent).toBe(80);

    harness.setNativeMuted(false);

    expect(harness.wrapperCalls).toEqual([80]);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
    expect(harness.gain.value).toBeCloseTo(0.3);

    harness.setNativeVolume(70);

    expect(harness.wrapperCalls).toEqual([80, 70]);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(20);
    expect(harness.gain.value).toBeCloseTo(0.2);
  });

  test.each([80, 100, 10])(
    "keeps native mute at video volume %i when editing the translation slider",
    (videoPercent) => {
      const harness = createLinkedMuteHarness({ videoPercent });
      harness.setNativeMuted(true);
      for (const percent of [40, 0, 35]) {
        harness.setTranslationSlider(percent);
        expect(harness.self.video.muted).toBe(true);
        expect(harness.self.video.volume).toBe(videoPercent / 100);
        expect(harness.gain.value).toBe(0);
        expect(harness.state.lastTranslationPercent).toBe(percent);
      }
      expect(
        harness.self.applyManualVideoVolumeOverride,
      ).not.toHaveBeenCalled();
      harness.setNativeMuted(false);
      expect(harness.gain.value).toBeCloseTo(0.35);
      expect(harness.self.data.defaultVolume).toBe(35);
      harness.setNativeVolume(videoPercent - 5);
      expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
    },
  );

  test.each(["vk", "youtube", "rutube"])(
    "uses the new video baseline after unmute on %s",
    (host) => {
      const harness = createLinkedMuteHarness({
        skipSliderListeners: host === "rutube",
      });
      if (host === "youtube") {
        harness.self.site.host = host;
        const player = vi.spyOn(YoutubeHelper, "getPlayer").mockReturnValue({
          isMuted: () => harness.self.video.muted,
          getVolume: () => harness.self.video.volume * 100,
        } as ReturnType<typeof YoutubeHelper.getPlayer>);
        onTestFinished(() => player.mockRestore());
      }
      harness.setNativeMuted(true);
      harness.setNativeVolume(40);
      expect(harness.state.lastVideoPercent).toBe(40);
      expect(harness.gain.value).toBe(0);
      expect(harness.wrapperCalls).toEqual([]);

      harness.setNativeMuted(false);
      if (host === "youtube") {
        // YouTube's aria-valuenow observer can run after the native unmute.
        expect(harness.wrapperCalls).toEqual([]);
        harness.self.syncVideoVolumeSlider();
        syncAudioTranslationVolumeFromVideo(
          harness.self,
          harness.overlayViewControls.getVideoVolume(),
        );
      }
      expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
      expect(harness.self.data.defaultVolume).toBe(30);
      expect(harness.gain.value).toBeCloseTo(0.3);
      harness.setTranslationSlider(35);
      expect(harness.self.video.volume).toBe(0.45);
      expect(harness.overlayViewControls.getTranslationVolume()).toBe(35);
    },
  );

  test("does not silence the translation while syncVolume is off", () => {
    const harness = createLinkedMuteHarness({
      videoPercent: 80,
      translationPercent: 30,
      syncVolume: false,
    });

    harness.setNativeMuted(true);

    expect(harness.wrapperCalls).toEqual([]);
    expect(harness.gain.value).toBeCloseTo(0.3);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);

    harness.setTranslationSlider(45);
    expect(harness.self.video.muted).toBe(true);
    expect(harness.self.video.volume).toBe(0.8);
    expect(harness.gain.value).toBeCloseTo(0.45);
  });

  test("restores the translation gain when an unmute follows a programmatic write", () => {
    const harness = createLinkedMuteHarness({
      videoPercent: 80,
      translationPercent: 30,
    });

    harness.setNativeMuted(true);
    expect(harness.gain.value).toBe(0);

    harness.setInternalVideoVolumeChange(true);
    harness.setNativeMuted(false);

    expect(harness.wrapperCalls).toEqual([]);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
    expect(harness.gain.value).toBeCloseTo(0.3);
  });

  test("follows the effective mute when a muted video volume is zeroed and restored", () => {
    const harness = createLinkedMuteHarness({
      videoPercent: 50,
      translationPercent: 30,
      skipSliderListeners: true,
    });

    harness.setNativeMuted(true);
    expect(harness.gain.value).toBe(0);

    harness.setNativeVolume(0);
    expect(harness.gain.value).toBeCloseTo(0.3);

    harness.setNativeVolume(20);
    expect(harness.gain.value).toBe(0);

    harness.setNativeMuted(false);

    expect(harness.gain.value).toBeCloseTo(0.3);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
    expect(harness.self.data.defaultVolume).toBe(30);
    expect(harness.wrapperCalls).toEqual([]);
  });

  test.each([
    { writes: [0, 20], name: "50 -> 0 -> 20" },
    { writes: [20], name: "50 -> 20" },
  ])(
    "keeps the link baseline when autoVolume writes $name while muted",
    ({ writes }) => {
      const harness = createLinkedMuteHarness({
        videoPercent: 50,
        translationPercent: 30,
      });

      harness.setNativeMuted(true);
      for (const percent of writes) {
        harness.setProgrammaticVolume(percent);
      }
      expect(harness.state.lastVideoPercent).toBe(20);

      // Let suppression expire so it cannot hide a stale baseline.
      harness.advanceTime(400);
      harness.setNativeMuted(false);

      expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
      expect(harness.self.data.defaultVolume).toBe(30);
      expect(harness.gain.value).toBeCloseTo(0.3);
    },
  );

  test("updates the baseline for a native change after our own muted writes", () => {
    const harness = createLinkedMuteHarness({
      videoPercent: 50,
      translationPercent: 30,
    });

    harness.setNativeMuted(true);
    harness.setProgrammaticVolume(0);
    harness.setProgrammaticVolume(20);
    expect(harness.state.lastVideoPercent).toBe(20);

    // The earlier write of 0 is still in the suppression window.
    harness.setNativeVolume(30);
    expect(harness.state.lastVideoPercent).toBe(30);

    harness.setNativeMuted(false);

    expect(harness.wrapperCalls).toEqual([30]);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
    expect(harness.gain.value).toBeCloseTo(0.3);
  });

  test("keeps the translation silent when a muted video keeps a positive volume", () => {
    const harness = createLinkedMuteHarness({
      videoPercent: 50,
      translationPercent: 30,
      skipSliderListeners: true,
    });

    harness.setNativeMuted(true);
    harness.setNativeVolume(20);
    harness.setNativeVolume(20);

    expect(harness.gain.value).toBe(0);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
    expect(harness.wrapperCalls).toEqual([]);
  });

  test("restores linked playback on hosts that never report the mute", () => {
    const harness = createLinkedMuteHarness({
      videoPercent: 80,
      translationPercent: 30,
      skipSliderListeners: true,
      started: false,
    });

    harness.setNativeMuted(true);

    harness.retranslate();
    expect(harness.gain.value).toBe(0);

    harness.setNativeMuted(false);

    expect(harness.gain.value).toBeCloseTo(0.3);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
  });

  test("keeps the translation volume when a source starts while muted", () => {
    const harness = createLinkedMuteHarness({
      videoPercent: 80,
      translationPercent: 30,
      started: false,
    });

    harness.setNativeMuted(true);
    expect(harness.state.lastVideoPercent).toBe(0);

    harness.retranslate();
    expect(harness.gain.value).toBe(0);

    harness.setNativeMuted(false);

    expect(harness.wrapperCalls).toEqual([80]);
    expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
    expect(harness.self.data.defaultVolume).toBe(30);
    expect(harness.gain.value).toBeCloseTo(0.3);
  });

  test("seeds the unmute baseline when link state is re-created while muted", () => {
    const scenarios: Array<{
      syncVolume: boolean;
      seed: (harness: ReturnType<typeof createLinkedMuteHarness>) => void;
    }> = [
      { syncVolume: true, seed: (harness) => harness.retranslate() },
      { syncVolume: false, seed: (harness) => harness.enableSync() },
    ];

    for (const { syncVolume, seed } of scenarios) {
      const harness = createLinkedMuteHarness({
        videoPercent: 80,
        translationPercent: 30,
        muted: true,
        syncVolume,
      });

      seed(harness);
      expect(harness.gain.value).toBe(0);

      harness.setNativeMuted(false);

      expect(harness.overlayViewControls.getTranslationVolume()).toBe(30);
      expect(harness.gain.value).toBeCloseTo(0.3);

      harness.setNativeVolume(70);

      expect(harness.overlayViewControls.getTranslationVolume()).toBe(20);
      expect(harness.gain.value).toBeCloseTo(0.2);
    }
  });

  test("limits the transient mute to linked playback with a real video volume", () => {
    expect(isLinkedPlaybackMuted(true, true, 0.8)).toBe(true);
    expect(isLinkedPlaybackMuted(true, true, 0)).toBe(false);
    expect(isLinkedPlaybackMuted(false, true, 0.8)).toBe(false);
    expect(isLinkedPlaybackMuted(true, false, 0.8)).toBe(false);
    expect(isLinkedPlaybackMuted(undefined, true, 0.8)).toBe(false);
  });
});

describe("utils/volume math", () => {
  test("clamps and converts volume percentages and 0..1 values accurately", () => {
    expect(clampInt(42.9, 0, 100)).toBe(42);
    expect(clampPercentInt(Number.NaN)).toBe(0);
    expect(clampPercentInt(150)).toBe(100);
    expect(clampPercentInt(-5)).toBe(0);
    expect(volume01ToPercent(0.15)).toBe(15);
    expect(percentToVolume01(15)).toBe(0.15);
  });

  test("snaps volume steps and converges without overshooting desired target", () => {
    expect(snapVolume01(0.154, "nearest")).toBe(0.15);
    expect(snapVolume01(0.154, "down")).toBe(0.15);
    expect(snapVolume01(0.154, "up")).toBe(0.16);

    expect(snapVolume01Towards(0.141, 0.2, 0.15)).toBe(0.15);
    expect(snapVolume01Towards(0.259, 0.2, 0.25)).toBe(0.25);
  });
});

describe("smartDuckingRuntime + translation volume integration", () => {
  test("setupAudioSettings applies defaultVolume to gainNode and forces classic mode when syncVolume is enabled", async () => {
    (globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
    const { setupAudioSettings } = await import(
      "../src/videoHandler/modules/smartDuckingRuntime.ts"
    );
    const { player, gain, media } = createMockGainPlayer({
      initialGain: 1,
      initialMediaVolume: 0.5,
    });

    let videoVolume = 0.8;
    const handler = {
      data: {
        defaultVolume: 65,
        enabledAutoVolume: true,
        enabledSmartDucking: true,
        syncVolume: true,
        autoVolume: 15,
      },
      audioPlayer: { player },
      video: {
        get volume() {
          return videoVolume;
        },
      },
      hasActiveSource: () => true,
      getVideoVolume: () => videoVolume,
      isMuted: () => false,
      setVideoVolume: (v: number) => {
        videoVolume = v;
      },
      setVideoMuted: vi.fn(),
    } as any;

    setupAudioSettings.call(handler);

    expect(gain.value).toBe(0.65);
    expect(player.storedVolume).toBe(0.65);
    expect(media.volume).toBe(1);
    expect(media.muted).toBe(false);
    expect(handler.smartVolumeDuckingInterval).toBeUndefined();
    expect(videoVolume).toBe(0.15);
    expect(handler.smartVolumeDuckingBaseline).toBe(0.8);
  });

  test("setupAudioSettings applies the default volume unless a linked mute is transient", async () => {
    (globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
    const { setupAudioSettings } = await import(
      "../src/videoHandler/modules/smartDuckingRuntime.ts"
    );
    const { player, gain, media } = createMockGainPlayer({ initialGain: 0.3 });

    let muted = true;
    let videoVolume = 0.8;
    const handler = {
      data: { defaultVolume: 65, enabledAutoVolume: false, syncVolume: true },
      audioPlayer: { player },
      video: {
        get volume() {
          return videoVolume;
        },
      },
      hasActiveSource: () => true,
      getVideoVolume: () => videoVolume,
      isMuted: () => muted,
      setVideoVolume: (v: number) => {
        videoVolume = v;
      },
      setVideoMuted: (next: boolean) => {
        muted = next;
      },
    } as any;

    setupAudioSettings.call(handler);

    expect(gain.value).toBe(0);
    expect(media.muted).toBe(true);

    videoVolume = 0;
    setupAudioSettings.call(handler);

    expect(gain.value).toBeCloseTo(0.65);
    expect(media.muted).toBe(false);
  });

  test("applyManualVideoVolumeOverride updates baseline (including 0%) only while autoVolume is active", async () => {
    (globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
    const { applyManualVideoVolumeOverride } = await import(
      "../src/videoHandler/modules/smartDuckingRuntime.ts"
    );

    const handler = {
      data: { enabledAutoVolume: true },
      hasActiveSource: () => true,
      smartVolumeDuckingBaseline: 0.8,
      smartVolumeLastApplied: 0.16,
    } as any;

    applyManualVideoVolumeOverride.call(handler, 0);
    expect(handler.smartVolumeDuckingBaseline).toBe(0);
    expect(handler.smartVolumeLastApplied).toBe(0);

    applyManualVideoVolumeOverride.call(handler, 0.45);
    expect(handler.smartVolumeDuckingBaseline).toBe(0.45);
    expect(handler.smartVolumeLastApplied).toBe(0.45);

    handler.data.enabledAutoVolume = false;
    applyManualVideoVolumeOverride.call(handler, 0.9);
    expect(handler.smartVolumeDuckingBaseline).toBe(0.45);
  });

  test("muting translation to 0% releases smart ducking so original video restores to baseline", () => {
    const { player, media } = createMockGainPlayer();
    const config = {
      ...SMART_DUCKING_DEFAULT_CONFIG,
      rmsAttackTauMs: 0,
      rmsReleaseTauMs: 0,
      attackTauMs: 0,
      releaseTauMs: 0,
      maxDownPerSec: 100,
      maxUpPerSec: 100,
      holdMs: 100,
    };

    let runtime = initSmartDuckingRuntime(1.0);
    let videoVol = 1.0;

    safeSetPlayerVolume(player, 1);
    const ducked = computeSmartDuckingStep(
      {
        nowMs: 0,
        translationActive: true,
        enabledAutoVolume: true,
        smartEnabled: true,
        audioIsPlaying: !media.muted,
        rms: 0.05,
        currentVideoVolume: videoVol,
        hostVideoActive: true,
        duckingStrength01: 0.8,
        volumeOnStart: 1.0,
      },
      runtime,
      config,
    );
    expect(ducked.kind).toBe("apply");
    if (ducked.kind === "apply") {
      videoVol = ducked.volume01;
      runtime = ducked.runtime;
    }
    expect(videoVol).toBe(0.2);

    safeSetPlayerVolume(player, 0);
    expect(media.muted).toBe(true);

    const restored = computeSmartDuckingStep(
      {
        nowMs: 250,
        translationActive: true,
        enabledAutoVolume: true,
        smartEnabled: true,
        audioIsPlaying: !media.muted,
        rms: 0,
        currentVideoVolume: videoVol,
        hostVideoActive: true,
        duckingStrength01: 0.8,
        volumeOnStart: 1.0,
      },
      runtime,
      config,
    );
    expect(restored.kind).toBe("apply");
    if (restored.kind === "apply") {
      expect(restored.volume01).toBe(1);
    }
  });
});
