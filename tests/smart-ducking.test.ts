import { describe, expect, test, vi } from "vitest";
import {
  computeSmartDuckingStep,
  initSmartDuckingRuntime,
  SMART_DUCKING_DEFAULT_CONFIG,
  type SmartDuckingConfig,
  type SmartDuckingInput,
  type SmartDuckingRuntime,
} from "../src/videoHandler/modules/ducking.ts";

type TickState = {
  nowMs: number;
  currentVolume: number;
  runtime: SmartDuckingRuntime;
};

const INSTANT_CONFIG: SmartDuckingConfig = {
  ...SMART_DUCKING_DEFAULT_CONFIG,
  rmsAttackTauMs: 0,
  rmsReleaseTauMs: 0,
  attackTauMs: 0,
  releaseTauMs: 0,
  maxDownPerSec: 100,
  maxUpPerSec: 100,
};

function runTick(
  state: TickState,
  overrides: Partial<SmartDuckingInput> = {},
  config: SmartDuckingConfig = INSTANT_CONFIG,
) {
  const input: SmartDuckingInput = {
    nowMs: state.nowMs,
    translationActive: true,
    enabledAutoVolume: true,
    smartEnabled: true,
    audioIsPlaying: true,
    rms: 0,
    currentVideoVolume: state.currentVolume,
    hostVideoActive: true,
    duckingStrength01: 0.5,
    volumeOnStart: 0.8,
    ...overrides,
  };

  if (typeof input.currentVideoVolume === "number") {
    state.currentVolume = input.currentVideoVolume;
  }

  const decision = computeSmartDuckingStep(input, state.runtime, config);
  if (decision.kind === "apply") {
    state.currentVolume = decision.volume01;
    state.runtime = decision.runtime;
  } else if (decision.kind === "noop") {
    state.runtime = decision.runtime;
  }
  return decision;
}

function createAudioSettingsHandler(data: Record<string, unknown>) {
  const volumeWrites: Array<{
    volume: number;
    preserveStorage: boolean | undefined;
  }> = [];
  const muteWrites: Array<{
    muted: boolean;
    preserveStorage: boolean | undefined;
  }> = [];
  let currentVolume = 0.7;
  let currentMuted = false;

  const handler = {
    data: {
      enabledAutoVolume: true,
      syncVolume: false,
      ...data,
    },
    audioPlayer: { player: { volume: 1 } },
    hasActiveSource: () => true,
    getVideoVolume: () => currentVolume,
    isMuted: () => currentMuted,
    setVideoVolume: (
      volume: number,
      options?: { preserveYoutubeVolumeStorage?: boolean },
    ) => {
      currentVolume = volume;
      volumeWrites.push({
        volume,
        preserveStorage: options?.preserveYoutubeVolumeStorage,
      });
    },
    setVideoMuted: (
      muted: boolean,
      options?: { preserveYoutubeVolumeStorage?: boolean },
    ) => {
      currentMuted = muted;
      muteWrites.push({
        muted,
        preserveStorage: options?.preserveYoutubeVolumeStorage,
      });
    },
  } as any;

  return { handler, volumeWrites, muteWrites };
}

describe("smart ducking engine", () => {
  test("hysteresis keeps gate open between ON and OFF thresholds", () => {
    const config: SmartDuckingConfig = {
      ...INSTANT_CONFIG,
      holdMs: 500,
    };
    const state: TickState = {
      nowMs: 0,
      currentVolume: 0.8,
      runtime: initSmartDuckingRuntime(0.8),
    };

    runTick(state, { rms: 0.02 }, config);
    expect(state.runtime.speechGateOpen).toBe(true);

    state.nowMs += 50;
    runTick(state, { rms: 0.01 }, config);
    expect(state.runtime.speechGateOpen).toBe(true);
  });

  test("hold keeps gate open during short inter-word gaps", () => {
    const config: SmartDuckingConfig = {
      ...INSTANT_CONFIG,
      holdMs: 120,
    };
    const state: TickState = {
      nowMs: 0,
      currentVolume: 0.8,
      runtime: initSmartDuckingRuntime(0.8),
    };

    runTick(state, { rms: 0.02 }, config);
    expect(state.runtime.speechGateOpen).toBe(true);

    state.nowMs += 50;
    runTick(state, { rms: 0.001 }, config);
    expect(state.runtime.speechGateOpen).toBe(true);

    state.nowMs += 130;
    runTick(state, { rms: 0.001 }, config);
    expect(state.runtime.speechGateOpen).toBe(false);
  });

  test("RMS missing grace does not open gate immediately", () => {
    const config: SmartDuckingConfig = {
      ...INSTANT_CONFIG,
      rmsMissingGraceMs: 200,
    };
    const state: TickState = {
      nowMs: 0,
      currentVolume: 0.7,
      runtime: initSmartDuckingRuntime(0.7),
    };

    runTick(state, { rms: undefined }, config);
    expect(state.runtime.speechGateOpen).toBe(false);
    expect(state.runtime.isDucked).toBe(false);

    state.nowMs += 150;
    runTick(state, { rms: undefined }, config);
    expect(state.runtime.speechGateOpen).toBe(false);
    expect(state.runtime.isDucked).toBe(false);
  });

  test("after grace, missing RMS falls back to playing-state ducking", () => {
    const config: SmartDuckingConfig = {
      ...INSTANT_CONFIG,
      rmsMissingGraceMs: 200,
    };
    const state: TickState = {
      nowMs: 0,
      currentVolume: 0.7,
      runtime: initSmartDuckingRuntime(0.7),
    };

    runTick(state, { rms: undefined }, config);
    expect(state.runtime.speechGateOpen).toBe(false);

    state.nowMs += 250;
    runTick(state, { rms: undefined }, config);
    expect(state.runtime.speechGateOpen).toBe(true);
    expect(state.runtime.isDucked).toBe(true);
    expect(state.currentVolume).toBe(0.35);
  });

  test("relative ducking strength scales the target against baseline", () => {
    const duck = (baseline: number, strength: number) => {
      const state: TickState = {
        nowMs: 0,
        currentVolume: baseline,
        runtime: initSmartDuckingRuntime(baseline),
      };

      runTick(state, { smartEnabled: false, duckingStrength01: strength });
      return state.currentVolume;
    };

    expect(duck(0.8, 0.5)).toBe(0.4);
    expect(duck(0.8, 0)).toBe(0.8);
    expect(duck(0.8, 1)).toBe(0);
  });

  test("quantize + slew converges to exact desired step", () => {
    const state: TickState = {
      nowMs: 0,
      currentVolume: 0.8,
      runtime: initSmartDuckingRuntime(0.8),
    };

    for (let i = 0; i < 200; i++) {
      runTick(
        state,
        {
          smartEnabled: false,
          duckingStrength01: 0.5,
        },
        SMART_DUCKING_DEFAULT_CONFIG,
      );
      state.nowMs += 50;
    }

    expect(state.currentVolume).toBe(0.4);
  });

  test("ducking strength change is applied on next tick", () => {
    const state: TickState = {
      nowMs: 0,
      currentVolume: 0.8,
      runtime: initSmartDuckingRuntime(0.8),
    };

    runTick(
      state,
      {
        smartEnabled: false,
        duckingStrength01: 0.5,
      },
      INSTANT_CONFIG,
    );
    expect(state.currentVolume).toBe(0.4);

    state.nowMs += 50;
    runTick(
      state,
      {
        smartEnabled: false,
        duckingStrength01: 0,
      },
      INSTANT_CONFIG,
    );
    expect(state.currentVolume).toBe(0.8);
  });

  test("classic zero auto-volume mutes the original track and restores mute state", async () => {
    (globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
    const { setupAudioSettings, stopSmartVolumeDucking } = await import(
      "../src/videoHandler/modules/smartDuckingRuntime.ts"
    );
    const { handler, volumeWrites, muteWrites } = createAudioSettingsHandler({
      autoVolume: 0,
      enabledSmartDucking: false,
    });

    setupAudioSettings.call(handler);

    expect(volumeWrites).toEqual([{ volume: 0, preserveStorage: true }]);
    expect(muteWrites).toEqual([{ muted: true, preserveStorage: undefined }]);
    expect(handler.smartVolumeDuckingBaseline).toBe(0.7);
    expect(handler.autoVolumeMutedOnStart).toBe(false);

    stopSmartVolumeDucking(handler);

    expect(volumeWrites.at(-1)).toEqual({
      volume: 0.7,
      preserveStorage: undefined,
    });
    expect(muteWrites.at(-1)).toEqual({
      muted: false,
      preserveStorage: undefined,
    });
  });

  test("classic NaN auto-volume does not take the mute branch", async () => {
    (globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
    const { setupAudioSettings } = await import(
      "../src/videoHandler/modules/smartDuckingRuntime.ts"
    );
    const { handler, volumeWrites, muteWrites } = createAudioSettingsHandler({
      autoVolume: Number.NaN,
      enabledSmartDucking: false,
    });

    setupAudioSettings.call(handler);

    expect(volumeWrites).toHaveLength(1);
    expect(volumeWrites[0]?.volume).toBeNaN();
    expect(muteWrites).toEqual([]);
  });

  test("smart ducking ignores classic zero auto-volume", async () => {
    (globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
    const { setupAudioSettings, stopSmartVolumeDucking } = await import(
      "../src/videoHandler/modules/smartDuckingRuntime.ts"
    );
    const { handler, volumeWrites, muteWrites } = createAudioSettingsHandler({
      autoVolume: 0,
      enabledSmartDucking: true,
      smartDuckingStrength: 50,
    });

    setupAudioSettings.call(handler);

    expect(volumeWrites).toEqual([]);
    expect(muteWrites).toEqual([]);
    expect(handler.smartVolumeDuckingInterval).toBeDefined();

    stopSmartVolumeDucking(handler);
    expect(handler.smartVolumeDuckingInterval).toBeUndefined();
  });

  test("stop decision returns restore volume from baseline or volumeOnStart", () => {
    const withBaseline = computeSmartDuckingStep(
      {
        nowMs: 0,
        translationActive: false,
        enabledAutoVolume: true,
        smartEnabled: true,
        audioIsPlaying: false,
        rms: 0,
        currentVideoVolume: 0.5,
        hostVideoActive: true,
        duckingStrength01: 0.5,
        volumeOnStart: 0.6,
      },
      initSmartDuckingRuntime(0.7),
      INSTANT_CONFIG,
    );
    expect(withBaseline.kind).toBe("stop");
    if (withBaseline.kind === "stop") {
      expect(withBaseline.restoreVolume).toBe(0.7);
    }

    const withoutBaseline = computeSmartDuckingStep(
      {
        nowMs: 0,
        translationActive: false,
        enabledAutoVolume: true,
        smartEnabled: true,
        audioIsPlaying: false,
        rms: 0,
        currentVideoVolume: 0.5,
        hostVideoActive: true,
        duckingStrength01: 0.5,
        volumeOnStart: 0.6,
      },
      initSmartDuckingRuntime(),
      INSTANT_CONFIG,
    );
    expect(withoutBaseline.kind).toBe("stop");
    if (withoutBaseline.kind === "stop") {
      expect(withoutBaseline.restoreVolume).toBe(0.6);
    }
  });

  test("external zero overrides baseline even when ducked within delta tolerance", () => {
    const config: SmartDuckingConfig = {
      ...INSTANT_CONFIG,
      holdMs: 100,
    };
    const state: TickState = {
      nowMs: 0,
      currentVolume: 0.05,
      runtime: initSmartDuckingRuntime(0.05),
    };

    runTick(
      state,
      { rms: 0.05, duckingStrength01: 0.8, volumeOnStart: 0.05 },
      config,
    );
    expect(state.runtime.isDucked).toBe(true);
    expect(state.currentVolume).toBe(0.01);

    state.nowMs += 50;
    runTick(
      state,
      {
        rms: 0,
        currentVideoVolume: 0,
        duckingStrength01: 0.8,
        volumeOnStart: 0.05,
      },
      config,
    );

    state.nowMs += 200;
    runTick(
      state,
      { rms: 0, duckingStrength01: 0.8, volumeOnStart: 0.05 },
      config,
    );

    expect(state.runtime.baseline).toBe(0);
    expect(state.currentVolume).toBe(0);
  });

  test("sub-step zero from ducking itself keeps the baseline", () => {
    const config: SmartDuckingConfig = {
      ...INSTANT_CONFIG,
      holdMs: 100,
    };
    const state: TickState = {
      nowMs: 0,
      currentVolume: 0.05,
      runtime: initSmartDuckingRuntime(0.05),
    };

    // 0.05 * (1 - 0.92) = 0.004, which snaps to 0 when written via setVideoVolume.
    const duckDecision = runTick(
      state,
      { rms: 0.05, duckingStrength01: 0.92, volumeOnStart: 0.05 },
      config,
    );
    expect(duckDecision.kind).toBe("apply");

    state.nowMs += 50;
    runTick(
      state,
      {
        rms: 0.05,
        currentVideoVolume: 0,
        duckingStrength01: 0.92,
        volumeOnStart: 0.05,
      },
      config,
    );

    expect(state.runtime.baseline).toBe(0.05);
  });

  test("smart ducking tick does not write video volume while muted", async () => {
    (globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;
    vi.useFakeTimers();

    try {
      const { setupAudioSettings, stopSmartVolumeDucking } = await import(
        "../src/videoHandler/modules/smartDuckingRuntime.ts"
      );
      const volumeWrites: number[] = [];
      let currentVolume = 0.05;
      const handler = {
        data: {
          enabledAutoVolume: true,
          syncVolume: false,
          enabledSmartDucking: true,
          smartDuckingStrength: 50,
        },
        audioPlayer: {
          player: {
            volume: 1,
            audio: { paused: false, muted: false, volume: 1 },
          },
        },
        video: { paused: false, ended: false },
        hasActiveSource: () => true,
        getVideoVolume: () => currentVolume,
        isMuted: () => true,
        setVideoVolume: (volume: number) => {
          currentVolume = volume;
          volumeWrites.push(volume);
        },
        setVideoMuted: () => {},
      } as any;

      setupAudioSettings.call(handler);
      vi.advanceTimersByTime(400);
      stopSmartVolumeDucking(handler);

      expect(volumeWrites).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
