import YoutubeHelper from "@vot.js/ext/helpers/youtube";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { OverlayView } from "../src/components/OverlayView/OverlayView";
import { VOTVideoManager } from "../src/core/videoManager.ts";
import { settings } from "../src/stores/settings";
import { VolumeSyncMode } from "../src/types/storage";
import { UIManager } from "../src/ui/manager";
import { OverlayController } from "../src/ui/overlayController";
import { updateConfig, votStorage } from "../src/utils/storage";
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
import {
  syncTranslationPlaybackVolume,
  updateTranslation,
} from "../src/videoHandler/modules/translationPlayback";
import {
  applyTranslationPlaybackVolume,
  isLinkedPlaybackMuted,
  rearmMediaVolumeGuard,
  safeSetPlayerVolume,
} from "../src/videoHandler/translationVolume";
import {
  applyProportionalVideoVolume,
  applyVolumeLinkDelta,
  DEFAULT_SYNC_VOLUME_RATIO,
  getSyncVolumeRatio,
  resolveProportionalTranslationStep,
  syncTranslationLinkSnapshot,
  syncVideoLinkSnapshot,
  type VolumeLinkState,
} from "../src/videoHandler/volumeLink";

// These imports require browser APIs or Solid's JSX transform in Node tests.
vi.mock("chaimu/client", () => ({}));
vi.mock("chaimu/player", () => ({}));
vi.mock("../src/subtitles/widget", () => ({}));
vi.mock("../src/components/OverlayView/OverlayView", () => ({
  OverlayView: vi.fn(),
}));
vi.mock("../src/ui/solid/renderer", () => ({
  render: (mount: () => void) => {
    mount();
    return () => {};
  },
}));
vi.mock("../src/ui/shadowMount", () => ({
  createShadowMount: () => ({ root: {} }),
  destroyShadowMount: () => {},
}));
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
  syncVolume?: VolumeSyncMode;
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
    data: { syncVolume: options?.syncVolume ?? VolumeSyncMode.Disabled },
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
      for (const syncVolume of [
        VolumeSyncMode.Disabled,
        VolumeSyncMode.Delta,
      ]) {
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
      const harness = createGuardRearmHarness({
        syncVolume: VolumeSyncMode.Delta,
      });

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
  syncVolume?: VolumeSyncMode;
  syncVolumeRatio?: number;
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
      removeVideoEvents: vi.fn(),
      clear: vi.fn(),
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
    getStatus: () => "success",
    setShowTranslationVolume: vi.fn(),
    setShowDownloadTranslation: vi.fn(),
  };
  const wrapperCalls: number[] = [];
  const self: Record<string, any> = Object.create(VideoHandler.prototype);
  Object.assign(self, {
    site: { host: options?.skipSliderListeners ? "rutube" : "vk" },
    data: {
      syncVolume: options?.syncVolume ?? VolumeSyncMode.Delta,
      syncVolumeRatio: options?.syncVolumeRatio,
      defaultVolume: translationPercent,
    },
    video,
    audioPlayer,
    stopTranslatePromise: null,
    transformBtn: vi.fn(),
    resetActionsAbortController: vi.fn(),
    smartVolumeDuckingInterval: undefined,
    internalVideoVolumeSetHistory: [],
    internalVideoVolumeSetPercent: null,
    internalVideoVolumeSuppressionMs: 250,
    internalVideoVolumeSetHistoryLimit: 48,
    isMuted: () => self.videoManager.isMuted(),
    getVideoVolume: () => self.videoManager.getVideoVolume(),
    syncVideoVolumeSlider: () => self.videoManager.syncVideoVolumeSlider(),
    syncTranslationPlaybackVolume: () =>
      syncTranslationPlaybackVolume.call(self),
    volumeLinkState: state,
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
  vi.spyOn(self, "applyManualVideoVolumeOverride");
  self.videoManager = new VOTVideoManager(self);
  self.uiManager = Object.create(UIManager.prototype);
  self.uiManager.videoHandler = self;
  self.uiManager.data = self.data;
  const controller = new OverlayController({
    data: self.data,
    mount: {} as any,
    intervalIdleChecker: {} as any,
    videoHandler: self as VideoHandler,
  });
  vi.spyOn(controller as any, "setupResizeObserver").mockImplementation(
    () => {},
  );
  controller.initUI();
  const overlay = vi.mocked(OverlayView).mock.lastCall?.[0];
  if (
    !overlay?.controlsRef ||
    !overlay.onVideoVolumeInput ||
    !overlay.onTranslationVolumeInput
  ) {
    throw new Error("Overlay volume controls are not connected");
  }
  const { onVideoVolumeInput, onTranslationVolumeInput } = overlay;
  overlay.controlsRef(overlayViewControls as any);
  onTestFinished(() => {
    clearTimeout((controller as any).defaultVolumePersistTimer);
  });
  self.uiManager.votOverlayView = controller;
  self.uiManager.bindOverlayViewEvents();
  if (self.data.syncVolume === VolumeSyncMode.Proportional) {
    self.refreshVolumeLink();
  }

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
    if (
      options?.skipSliderListeners ||
      self.data.syncVolume === VolumeSyncMode.Proportional
    ) {
      return;
    }
    syncAudioTranslationVolumeFromVideo(self, { skipYouTubeLikeHosts: true });
  };

  return {
    self,
    gain,
    state,
    controller,
    emitVideoVolumeChange,
    overlayViewControls,
    get wrapperCalls() {
      return wrapperCalls;
    },
    setMode: (mode: VolumeSyncMode, ratio = self.data.syncVolumeRatio) =>
      self.applyVolumeLinkSettings(mode, ratio),
    setVideoSlider: (percent: number) => {
      overlayViewControls.setVideoVolume(percent);
      onVideoVolumeInput(percent);
      emitVideoVolumeChange();
      emitObservedVolumeChange();
    },
    setTranslationSlider: (percent: number) => {
      overlayViewControls.setTranslationVolume(percent);
      onTranslationVolumeInput(percent);
    },
    setNativeVolume: (percent: number) => {
      video.volume = percent / 100;
      emitVideoVolumeChange();
      emitObservedVolumeChange();
    },
    setProgrammaticVolume: (percent: number) => {
      self.setVideoVolume(percent / 100);
      emitVideoVolumeChange();
      emitObservedVolumeChange();
    },
    setNativeMuted: (muted: boolean) => {
      video.muted = muted;
      emitVideoVolumeChange();
      emitObservedVolumeChange();
    },
    retranslate: () => {
      self.audioPlayer.player.src = "blob:translation";
      self.setupAudioSettings();
    },
  };
}

describe("volume link migration", () => {
  test.each([
    [false, VolumeSyncMode.Disabled],
    [true, VolumeSyncMode.Delta],
    [VolumeSyncMode.Disabled, VolumeSyncMode.Disabled],
    [VolumeSyncMode.Delta, VolumeSyncMode.Delta],
    [VolumeSyncMode.Proportional, VolumeSyncMode.Proportional],
    [3, VolumeSyncMode.Disabled],
    ["invalid", VolumeSyncMode.Disabled],
  ] as const)(
    "migrates %s and persists the compatible mode",
    async (previous, mode) => {
      const write = vi.spyOn(votStorage, "set").mockResolvedValue(undefined);
      onTestFinished(() => write.mockRestore());
      const data = await updateConfig({
        compatVersion: "2026-11-07",
        syncVolume: previous,
        enabledSmartDucking: true,
      });
      expect(data).toMatchObject({
        syncVolume: mode,
        enabledSmartDucking: !mode,
      });
      const writes = [];
      if (previous !== mode) writes.push(["syncVolume", mode]);
      if (mode) writes.push(["enabledSmartDucking", false]);
      expect(write.mock.calls).toEqual(writes);
      write.mockClear();
      expect(await updateConfig(data as Record<string, unknown>)).toEqual(data);
      expect(write).not.toHaveBeenCalled();
    },
  );
});

describe("proportional volume math", () => {
  test("derives the translation level from the static ratio, capped at 100%", () => {
    for (const [ratio, video, expected] of [
      [0.1, 40, 4],
      [0.5, 40, 20],
      [1, 40, 40],
      [2.5, 40, 100],
      [4, 40, 100],
      [4, 10, 40],
      [4, 0, 0],
      [5, 10, 50],
    ] as const) {
      expect(applyProportionalVideoVolume(ratio, video)).toBe(expected);
    }
  });

  test("defaults missing ratios and clamps the multiplier to 0.1–5", () => {
    expect(getSyncVolumeRatio(undefined)).toBe(DEFAULT_SYNC_VOLUME_RATIO);
    expect(getSyncVolumeRatio(Number.NaN)).toBe(DEFAULT_SYNC_VOLUME_RATIO);
    expect(getSyncVolumeRatio(9)).toBe(5);
    expect(getSyncVolumeRatio(-1)).toBe(0.1);
    expect(applyProportionalVideoVolume(undefined, 25)).toBe(75);
  });

  test("larger native range changes keep their requested targets", () => {
    for (const next of [0, 50, 70, 100]) {
      expect(resolveProportionalTranslationStep(3, next, 60)).toBe(next);
    }
  });
});

describe("proportional playback", () => {
  const createHarness = (
    videoPercent = 20,
    translationPercent = 80,
    syncVolumeRatio = 4,
  ) =>
    createLinkedMuteHarness({
      videoPercent,
      translationPercent,
      syncVolume: VolumeSyncMode.Proportional,
      syncVolumeRatio,
    });

  test.each(["vk", "youtube", "rutube"])(
    "tracks native levels and mute on %s without saving transient levels",
    (host) => {
      const h = createHarness();
      h.self.site.host = host;
      if (host === "youtube") {
        const player = vi.spyOn(YoutubeHelper, "getPlayer").mockReturnValue({
          isMuted: () => h.self.video.muted,
          getVolume: () => h.self.video.volume * 100,
        } as ReturnType<typeof YoutubeHelper.getPlayer>);
        onTestFinished(() => player.mockRestore());
      }
      const saved = settings.defaultVolume;
      const syncPlayback = vi.spyOn(h.self, "syncTranslationPlaybackVolume");
      for (const [video, translation] of [
        [50, 100],
        [10, 40],
        [0, 0],
        [20, 80],
      ]) {
        syncPlayback.mockClear();
        h.setNativeVolume(video);
        if (host === "youtube") {
          syncAudioTranslationVolumeFromVideo(h.self);
        }
        expect(syncPlayback).toHaveBeenCalledTimes(1);
        expect(h.overlayViewControls.getVideoVolume()).toBe(video);
        expect(h.overlayViewControls.getTranslationVolume()).toBe(translation);
        expect(h.gain.value).toBe(translation / 100);
        h.setNativeMuted(true);
        expect(h.gain.value).toBe(0);
        h.setNativeMuted(false);
        expect(h.gain.value).toBe(translation / 100);
        expect(h.self.data.defaultVolume).toBe(80);
        expect(settings.defaultVolume).toBe(saved);
      }
    },
  );

  test("YouTube uses the player volume, not the underlying media gain or the muted slider", () => {
    const h = createHarness();
    h.self.site.host = "youtube";
    let level = 40;
    let muted = false;
    const setVolume = vi.fn((value: number) => {
      level = value;
      h.emitVideoVolumeChange();
    });
    const player = vi.spyOn(YoutubeHelper, "getPlayer").mockReturnValue({
      isMuted: () => muted,
      getVolume: () => level,
      setVolume,
    } as ReturnType<typeof YoutubeHelper.getPlayer>);
    onTestFinished(() => player.mockRestore());
    const observe = () => syncAudioTranslationVolumeFromVideo(h.self);
    h.self.refreshVolumeLink();
    expect(h.overlayViewControls.getTranslationVolume()).toBe(100);
    muted = true;
    level = 15;
    h.self.refreshVolumeLink();
    expect(h.overlayViewControls.getTranslationVolume()).toBe(60);
    h.setTranslationSlider(40);
    expect(setVolume).not.toHaveBeenCalled();
    expect(h.gain.value).toBe(0);
    muted = false;
    observe();
    expect(h.gain.value).toBe(0.6);
    level = 10;
    observe();
    expect(h.gain.value).toBe(0.4);
    const playback = vi.spyOn(h.self, "syncTranslationPlaybackVolume");
    h.setTranslationSlider(51);
    observe();
    expect(setVolume).toHaveBeenCalledExactlyOnceWith(13);
    expect(h.overlayViewControls.getVideoVolume()).toBe(13);
    expect(h.overlayViewControls.getTranslationVolume()).toBe(52);
    expect(h.gain.value).toBe(0.52);
    expect(playback).toHaveBeenCalledTimes(1);
  });

  test("both overlay sliders and native changes share the fixed ratio without saving derived levels", () => {
    const write = vi.spyOn(votStorage, "set").mockResolvedValue(undefined);
    onTestFinished(() => write.mockRestore());
    const h = createHarness(30, 75, 2);
    const saved = settings.defaultVolume;
    h.self.afterUpdateTranslation("blob:translation");
    expect(h.overlayViewControls.setShowTranslationVolume).toHaveBeenCalledWith(
      true,
    );
    expect(h.overlayViewControls.getTranslationVolume()).toBe(60);
    h.setTranslationSlider(40);
    expect(h.self.video.volume).toBe(0.2);
    expect(h.overlayViewControls.getVideoVolume()).toBe(20);
    expect(h.overlayViewControls.getTranslationVolume()).toBe(40);
    expect(h.gain.value).toBe(0.4);
    expect(h.self.audioPlayer.player.storedVolume).toBe(0.4);
    h.setVideoSlider(65);
    expect(h.overlayViewControls.getTranslationVolume()).toBe(100);
    expect(h.gain.value).toBe(1);
    h.setNativeVolume(21);
    expect(h.overlayViewControls.getVideoVolume()).toBe(21);
    expect(h.overlayViewControls.getTranslationVolume()).toBe(42);
    expect(h.gain.value).toBe(0.42);
    expect(h.self.data).toMatchObject({
      defaultVolume: 75,
      syncVolumeRatio: 2,
    });
    expect(settings.defaultVolume).toBe(saved);
    h.controller.release();
    expect(write).not.toHaveBeenCalled();
  });

  test.each([
    [0.1, 30, 8, 80, 8],
    [0.1, 30, 80, 100, 10],
    [0.5, 30, 80, 100, 50],
    [0.5, 30, 18, 36, 18],
    [1.5, 30, 20, 13, 20],
    [2, 30, 41, 21, 42],
    [4, 20, 63, 16, 64],
    [4, 16, 63, 16, 64],
    [2, 85, 100, 85, 100],
    [2, 30, 100, 50, 100],
  ])(
    "×%s at %i: requesting %i gives video %i and translation %i even after echoes",
    (ratio, start, requested, video, translation) => {
      const h = createHarness(start, 70, ratio);
      const write = vi.spyOn(h.self, "setVideoVolume");
      const playback = vi.spyOn(h.self, "syncTranslationPlaybackVolume");
      h.setTranslationSlider(requested);
      expect(h.self.video.volume).toBe(video / 100);
      expect(h.overlayViewControls.getVideoVolume()).toBe(video);
      expect(h.overlayViewControls.getTranslationVolume()).toBe(translation);
      expect(h.gain.value).toBe(translation / 100);
      h.emitVideoVolumeChange();
      h.overlayViewControls.setVideoVolume(start);
      syncAudioTranslationVolumeFromVideo(h.self);
      expect(h.overlayViewControls.getVideoVolume()).toBe(video);
      expect(write).toHaveBeenCalledTimes(start === video ? 0 : 1);
      expect(playback).toHaveBeenCalledTimes(1);
      expect(h.gain.value).toBe(translation / 100);
      expect(h.self.data.syncVolumeRatio).toBe(ratio);
      expect(h.self.data.defaultVolume).toBe(70);
    },
  );

  test.each([
    [2, 30, [60, 58, 56, 54, 56, 58, 60]],
    [3, 30, [90, 87, 84, 87, 90, 93]],
    [1.5, 30, [45, 44, 42, 41, 42, 44, 45, 47]],
    [2, 70, [100, 98, 96, 98, 100]],
    [3, 50, [100, 99, 96, 93, 96, 99, 100]],
    [4, 30, [100, 96, 92, 96, 100]],
    [0.5, 100, [50, 49, 48, 49, 50]],
    [1, 0, [0, 1, 2, 1, 0]],
  ] as const)(
    "native steps at ×%s from video %i traverse adjacent reachable levels",
    (ratio, video, levels) => {
      const h = createHarness(video, 75, ratio);
      expect(h.overlayViewControls.getTranslationVolume()).toBe(levels[0]);
      for (const expected of levels.slice(1)) {
        const current = h.overlayViewControls.getTranslationVolume();
        const next = current + Math.sign(expected - current);
        h.setTranslationSlider(
          resolveProportionalTranslationStep(ratio, next, current),
        );
        h.emitVideoVolumeChange();
        expect(h.overlayViewControls.getTranslationVolume()).toBe(expected);
        expect(h.gain.value).toBe(expected / 100);
        expect(h.self.data.syncVolumeRatio).toBe(ratio);
      }
    },
  );

  test("both sliders can leave zero without a native unmute", () => {
    const h = createHarness(30, 75, 2);
    for (const silence of [h.setTranslationSlider, h.setVideoSlider]) {
      silence(0);
      expect(h.self.video.volume).toBe(0);
      expect(h.self.video.muted).toBe(false);
      expect(h.gain.value).toBe(0);
      h.setTranslationSlider(40);
      expect(h.self.video.volume).toBe(0.2);
      expect(h.gain.value).toBe(0.4);
      expect(h.self.audioPlayer.player.audio.muted).toBe(false);
    }
  });

  test("editing translation while natively muted cannot write the player or leak sound", () => {
    const h = createHarness(30, 75, 2);
    const write = vi.spyOn(h.self, "setVideoVolume");
    h.setNativeMuted(true);
    for (const value of [40, 0, 100]) {
      h.setTranslationSlider(value);
      expect(h.self.video.muted).toBe(true);
      expect(h.gain.value).toBe(0);
      expect(h.overlayViewControls.getVideoVolume()).toBe(0);
      expect(h.overlayViewControls.getTranslationVolume()).toBe(60);
    }
    h.setNativeVolume(0);
    h.setTranslationSlider(40);
    expect(h.gain.value).toBe(0);
    expect(write).not.toHaveBeenCalled();
    h.setNativeVolume(15);
    h.setNativeMuted(false);
    expect(h.gain.value).toBe(0.3);
    expect(h.overlayViewControls.getTranslationVolume()).toBe(30);
  });

  test("both sliders stay adjustable at the minimum multiplier", () => {
    const h = createHarness(20, 80, 0.1);
    expect(h.gain.value).toBe(0.02);
    h.setTranslationSlider(5);
    expect(h.self.video.volume).toBe(0.5);
    expect(h.gain.value).toBe(0.05);
    h.setVideoSlider(30);
    expect(h.gain.value).toBe(0.03);
    h.setMode(VolumeSyncMode.Proportional, 1.5);
    expect(h.gain.value).toBe(0.45);
    expect(h.self.video.volume).toBe(0.3);
  });

  test.each([VolumeSyncMode.Disabled, VolumeSyncMode.Delta])(
    "restores the manual non-booster level directly on return to mode %i",
    (mode) => {
      const h = createHarness(30, 75, 2);
      h.setTranslationSlider(40);
      h.setMode(mode);
      expect(h.overlayViewControls.getTranslationVolume()).toBe(75);
      expect(h.gain.value).toBe(0.75);
      h.setNativeVolume(25);
      expect(h.gain.value).toBe(mode === VolumeSyncMode.Disabled ? 0.75 : 0.8);
    },
  );

  test("teardown after returning to Off does not save a proportional adjustment", () => {
    const write = vi.spyOn(votStorage, "set").mockResolvedValue(undefined);
    onTestFinished(() => write.mockRestore());
    const h = createHarness();
    h.setTranslationSlider(40);
    h.setMode(VolumeSyncMode.Disabled);
    h.controller.release();
    expect(write).not.toHaveBeenCalled();
  });

  test.each([
    [VolumeSyncMode.Delta, 70],
    [VolumeSyncMode.Disabled, 55],
  ] as const)(
    "teardown only saves the pending level from mode %i",
    (syncVolume, expected) => {
      const write = vi.spyOn(votStorage, "set").mockResolvedValue(undefined);
      onTestFinished(() => write.mockRestore());
      const h = createLinkedMuteHarness({
        videoPercent: 30,
        translationPercent: 60,
        syncVolume,
      });
      if (syncVolume === VolumeSyncMode.Delta) h.setVideoSlider(40);
      else h.setTranslationSlider(55);
      h.setMode(VolumeSyncMode.Proportional, 2);
      h.setTranslationSlider(40);
      h.setNativeVolume(5);
      expect(h.self.data.defaultVolume).toBe(expected);
      h.controller.release();
      expect(write).toHaveBeenCalledExactlyOnceWith("defaultVolume", expected);
    },
  );

  test("starts muted using the nonzero player level, not the displayed zero", () => {
    const h = createLinkedMuteHarness({
      videoPercent: 25,
      translationPercent: 75,
      syncVolume: VolumeSyncMode.Proportional,
      syncVolumeRatio: 3,
      muted: true,
    });
    expect(h.overlayViewControls.getVideoVolume()).toBe(0);
    expect(h.overlayViewControls.getTranslationVolume()).toBe(75);
    expect(h.gain.value).toBe(0);
    h.setNativeMuted(false);
    expect(h.gain.value).toBe(0.75);
    h.setNativeVolume(10);
    expect(h.gain.value).toBe(0.3);
  });

  test("a zero video level silences the translation until the level returns", () => {
    const h = createHarness(0);
    expect(h.gain.value).toBe(0);
    h.setNativeMuted(true);
    expect(h.gain.value).toBe(0);
    h.setNativeMuted(false);
    expect(h.gain.value).toBe(0);
    h.setNativeVolume(40);
    expect(h.gain.value).toBe(1);
    h.setNativeVolume(10);
    expect(h.gain.value).toBe(0.4);
  });

  test("classic auto-volume never applies in proportional mode", () => {
    const h = createHarness(80);
    Object.assign(h.self.data, { enabledAutoVolume: true, autoVolume: 20 });
    h.self.setupAudioSettings();
    expect(h.self.video.volume).toBe(0.8);
    expect(h.overlayViewControls.getVideoVolume()).toBe(80);
    expect(h.gain.value).toBe(1);
  });

  test("reapplies the derived level after a translation restart", async () => {
    const h = createHarness(80);
    h.self.volumeOnStart = h.self.getVideoVolume();
    Object.assign(h.self.data, {
      enabledAutoVolume: true,
      enabledSmartDucking: true,
      autoVolume: 20,
    });
    h.self.video.paused = true;
    await updateTranslation.call(h.self, "blob:translation");
    // Classic auto-volume ducking must not apply in proportional mode.
    expect(h.overlayViewControls.getVideoVolume()).toBe(80);
    expect(h.self.smartVolumeDuckingInterval).toBeUndefined();
    expect(h.gain.value).toBe(1);
    h.setNativeVolume(0);
    expect(h.gain.value).toBe(0);
    await updateTranslation.call(h.self, "blob:translation");
    expect(h.gain.value).toBe(0);
    h.setNativeVolume(10);
    expect(h.gain.value).toBe(0.4);
    h.self.data.syncVolumeRatio = 2.5;
    h.self.setupAudioSettings();
    expect(h.gain.value).toBe(0.25);
  });

  test.each([VolumeSyncMode.Disabled, VolumeSyncMode.Delta])(
    "switching from mode %i undoes classic zero-volume ducking but preserves native mute",
    (syncVolume) => {
      for (const muted of [false, true]) {
        const h = createLinkedMuteHarness({
          videoPercent: 30,
          syncVolume,
          syncVolumeRatio: 2,
          muted,
        });
        Object.assign(h.self.data, {
          enabledAutoVolume: true,
          enabledSmartDucking: false,
          autoVolume: 0,
        });
        h.self.setupAudioSettings();
        expect(h.self.video.volume).toBe(0);
        expect(h.self.video.muted).toBe(true);
        h.setMode(VolumeSyncMode.Proportional);
        expect(h.self.video.volume).toBe(0.3);
        expect(h.self.video.muted).toBe(muted);
        expect(h.gain.value).toBe(muted ? 0 : 0.6);
        h.setTranslationSlider(40);
        expect(h.self.video.volume).toBe(muted ? 0.3 : 0.2);
        expect(h.gain.value).toBe(muted ? 0 : 0.4);
      }
    },
  );

  test.each([
    [false, VolumeSyncMode.Proportional],
    [true, VolumeSyncMode.Proportional],
    [false, VolumeSyncMode.Disabled],
    [true, VolumeSyncMode.Delta],
  ] as const)(
    "keeps native volume on stop after proportional playback (classic before: %s, final mode: %i)",
    async (classic, finalMode) => {
      const h = createLinkedMuteHarness({
        videoPercent: 80,
        syncVolume: classic
          ? VolumeSyncMode.Delta
          : VolumeSyncMode.Proportional,
        syncVolumeRatio: 2,
      });
      h.self.volumeOnStart = h.self.getVideoVolume();
      Object.assign(h.self.data, { enabledAutoVolume: true, autoVolume: 20 });
      h.self.setupAudioSettings();
      if (classic) {
        expect(h.self.video.volume).toBe(0.2);
        h.setMode(VolumeSyncMode.Proportional);
      }
      expect(h.self.video.volume).toBe(0.8);
      h.setTranslationSlider(40);
      h.setNativeVolume(35);
      expect(h.gain.value).toBe(0.7);
      if (finalMode !== VolumeSyncMode.Proportional) h.setMode(finalMode);
      await h.self.stopTranslate();
      expect(h.self.video.volume).toBe(0.35);
    },
  );

  test.each([VolumeSyncMode.Disabled, VolumeSyncMode.Delta])(
    "manual translation changes in mode %i stay local to the overlay",
    (syncVolume) => {
      const saved = settings.defaultVolume;
      const h = createLinkedMuteHarness({ syncVolume });
      h.setTranslationSlider(12);
      expect(h.gain.value).toBe(0.12);
      expect(settings.defaultVolume).toBe(saved);
      h.setVideoSlider(50);
      expect(settings.defaultVolume).toBe(saved);
    },
  );

  test("entering proportional mode keeps native adjustments made after ducking", () => {
    const h = createLinkedMuteHarness({ videoPercent: 80, syncVolumeRatio: 2 });
    Object.assign(h.self.data, { enabledAutoVolume: true, autoVolume: 20 });
    h.self.setupAudioSettings();
    h.setNativeVolume(35);
    h.setMode(VolumeSyncMode.Proportional);
    expect(h.self.video.volume).toBe(0.35);
    expect(h.gain.value).toBe(0.7);
    expect(h.self.smartVolumeIsDucked).toBe(false);
  });

  test("preserves a site adjustment before the first smart ducking tick", () => {
    const h = createLinkedMuteHarness({ syncVolume: VolumeSyncMode.Disabled });
    Object.assign(h.self.data, {
      enabledAutoVolume: true,
      enabledSmartDucking: true,
    });
    h.self.setupAudioSettings();
    h.setNativeVolume(35);
    h.setMode(VolumeSyncMode.Proportional, 2);
    expect(h.self.smartVolumeDuckingInterval).toBeUndefined();
    expect(h.self.video.volume).toBe(0.35);
    expect(h.gain.value).toBe(0.7);
  });

  test("stops smart ducking when switching to proportional mode", () => {
    const h = createLinkedMuteHarness({
      videoPercent: 15,
      translationPercent: 80,
      syncVolume: VolumeSyncMode.Disabled,
      syncVolumeRatio: 4,
    });
    Object.assign(h.self.data, { enabledAutoVolume: true, autoVolume: 20 });
    h.self.smartVolumeDuckingBaseline = 0.8;
    h.self.smartVolumeLastApplied = 0.15;
    h.self.smartVolumeDuckingInterval = setTimeout(() => {}, 0);
    h.setMode(VolumeSyncMode.Proportional);
    expect(h.self.smartVolumeDuckingInterval).toBeUndefined();
    expect(h.self.video.volume).toBe(0.8);
    expect(h.gain.value).toBe(1);
    h.setProgrammaticVolume(20);
    expect(h.gain.value).toBe(0.8);
    h.setNativeVolume(19);
    expect(h.gain.value).toBe(0.76);
  });

  test("switches modes without reapplying auto-volume or losing booster defaults", () => {
    const h = createLinkedMuteHarness({
      videoPercent: 50,
      translationPercent: 200,
      syncVolume: VolumeSyncMode.Disabled,
      syncVolumeRatio: 2,
    });
    Object.assign(h.self.data, {
      enabledAutoVolume: true,
      autoVolume: 10,
      audioBooster: true,
    });
    h.setMode(VolumeSyncMode.Proportional);
    expect(h.gain.value).toBe(1);
    h.setMode(VolumeSyncMode.Disabled);
    expect(h.gain.value).toBe(2);
    h.setMode(VolumeSyncMode.Proportional);
    h.setNativeVolume(30);
    expect(h.gain.value).toBe(0.6);
    expect(h.self.data.defaultVolume).toBe(200);
    h.setMode(VolumeSyncMode.Delta);
    h.setNativeVolume(25);
    expect(h.gain.value).toBe(0.95);
    h.setMode(VolumeSyncMode.Disabled);
    h.setNativeVolume(10);
    expect(h.gain.value).toBe(0.95);
    h.setMode(VolumeSyncMode.Proportional);
    expect(h.gain.value).toBe(0.2);
  });
});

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
        syncAudioTranslationVolumeFromVideo(harness.self);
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
      syncVolume: VolumeSyncMode.Disabled,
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

    harness.setProgrammaticVolume(80);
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
      vi.useFakeTimers();
      onTestFinished(() => vi.useRealTimers());
      vi.advanceTimersByTime(400);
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
      syncVolume: VolumeSyncMode;
      seed: (harness: ReturnType<typeof createLinkedMuteHarness>) => void;
    }> = [
      {
        syncVolume: VolumeSyncMode.Delta,
        seed: (harness) => harness.retranslate(),
      },
      {
        syncVolume: VolumeSyncMode.Disabled,
        seed: (harness) => harness.setMode(VolumeSyncMode.Delta),
      },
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
    expect(isLinkedPlaybackMuted(VolumeSyncMode.Delta, true, 0.8)).toBe(true);
    expect(isLinkedPlaybackMuted(VolumeSyncMode.Delta, true, 0)).toBe(false);
    expect(isLinkedPlaybackMuted(VolumeSyncMode.Disabled, true, 0.8)).toBe(
      false,
    );
    expect(isLinkedPlaybackMuted(VolumeSyncMode.Delta, false, 0.8)).toBe(false);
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
  test("setupAudioSettings applies defaultVolume and forces classic ducking in Delta mode", () => {
    const { self, gain } = createLinkedMuteHarness({
      videoPercent: 80,
      translationPercent: 65,
    });
    Object.assign(self.data, {
      enabledAutoVolume: true,
      enabledSmartDucking: true,
      autoVolume: 15,
    });
    const { player } = self.audioPlayer;
    player.volume = 1;
    player.audio.volume = 0.5;
    self.setupAudioSettings();
    expect(gain.value).toBe(0.65);
    expect(player.storedVolume).toBe(0.65);
    expect(player.audio.volume).toBe(1);
    expect(player.audio.muted).toBe(false);
    expect(self.smartVolumeDuckingInterval).toBeUndefined();
    expect(self.video.volume).toBe(0.15);
    expect(self.smartVolumeDuckingBaseline).toBe(0.8);
  });

  test("setupAudioSettings applies the default volume unless a linked mute is transient", () => {
    const { self, gain } = createLinkedMuteHarness({
      translationPercent: 65,
      muted: true,
    });
    const media = self.audioPlayer.player.audio;
    self.setupAudioSettings();
    expect(gain.value).toBe(0);
    expect(media.muted).toBe(true);

    self.video.volume = 0;
    self.setupAudioSettings();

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
