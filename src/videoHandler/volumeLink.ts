import { clamp } from "../utils/number";
import { clampInt, clampPercentInt } from "../utils/volume";

export const DEFAULT_SYNC_VOLUME_RATIO = 2.5;
export const MIN_SYNC_VOLUME_RATIO = 0.1;
export const MAX_SYNC_VOLUME_RATIO = 4;

/**
 * Resolves the stored proportional-mode multiplier, falling back to the
 * default for missing or invalid values.
 */
export function getSyncVolumeRatio(ratio: number | undefined): number {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) {
    return DEFAULT_SYNC_VOLUME_RATIO;
  }
  return clamp(ratio, MIN_SYNC_VOLUME_RATIO, MAX_SYNC_VOLUME_RATIO);
}

/**
 * Derives the translation volume from the video volume and the static
 * proportional-mode multiplier, capped at 100%.
 */
export function applyProportionalVideoVolume(
  ratio: number | undefined,
  videoPercent: number,
): number {
  return clampPercentInt(videoPercent * getSyncVolumeRatio(ratio));
}

export function resolveProportionalVideoVolume(
  ratio: number | undefined,
  translationPercent: number,
  currentVideo: number,
): number {
  const multiplier = getSyncVolumeRatio(ratio);
  const requested = clampPercentInt(translationPercent);
  // Many video levels can produce a saturated translation.
  if (
    requested === 100 &&
    applyProportionalVideoVolume(multiplier, currentVideo) === 100
  ) {
    return currentVideo;
  }
  const video = clampPercentInt(requested / multiplier);
  // At ×3, for example, the nearest video level to 100 / 3 only yields 99.
  if (
    requested === 100 &&
    video < 100 &&
    applyProportionalVideoVolume(multiplier, video) < 100
  ) {
    return video + 1;
  }
  return video;
}

export function resolveProportionalTranslationStep(
  ratio: number | undefined,
  next: number,
  current: number,
): number {
  const multiplier = getSyncVolumeRatio(ratio);
  const step = next - current;
  if (multiplier <= 1 || Math.abs(step) !== 1) return next;

  // A one-percent arrow step can round straight back to the current level.
  const video = clampPercentInt(next / multiplier);
  const translation = applyProportionalVideoVolume(multiplier, video);
  return translation === current
    ? applyProportionalVideoVolume(multiplier, video + step)
    : translation;
}

export type VolumeLinkState = {
  initialized: boolean;
  lastVideoPercent: number;
  lastTranslationPercent: number;
  lastMuted?: boolean;
};

type VolumeLinkDirection = "translation" | "video";

type ApplyVolumeLinkDeltaInput = {
  state: VolumeLinkState;
  fromType: VolumeLinkDirection;
  newVolume: number;
  currentVideo: number;
  currentTranslation: number;
  translationMin: number;
  translationMax: number;
};

export type ApplyVolumeLinkDeltaResult = {
  nextVideo?: number;
  nextTranslation?: number;
};

export function syncVideoLinkSnapshot(
  state: VolumeLinkState,
  volumePercent: number,
): void {
  const normalized = clampPercentInt(volumePercent);
  state.lastVideoPercent = normalized;
}

export function syncTranslationLinkSnapshot(
  state: VolumeLinkState,
  volumePercent: number,
): void {
  const normalized = clampPercentInt(volumePercent);
  state.lastTranslationPercent = normalized;
}

export function resetVolumeLink(
  state: VolumeLinkState,
  videoPercent: number,
  translationPercent: number,
): void {
  syncVideoLinkSnapshot(state, videoPercent);
  syncTranslationLinkSnapshot(state, translationPercent);
  state.initialized = true;
}

function getSharedTranslationRange(
  translationMin: number,
  translationMax: number,
): { min: number; max: number } {
  const min = clampPercentInt(translationMin);
  const max = clampPercentInt(Math.min(100, translationMax), min, 100);

  return { min, max };
}

/**
 * Applies delta-based volume linking and mutates `state` in place.
 *
 * Rules:
 * - "video" initiator: translation changes by the same delta as video.
 * - "translation" initiator: video changes by the same delta as translation.
 *
 * This preserves relative offset between sliders (until clamped by bounds),
 * instead of forcing a 1:1 mirror.
 */
export function applyVolumeLinkDelta({
  state,
  fromType,
  newVolume,
  currentVideo,
  currentTranslation,
  translationMin,
  translationMax,
}: ApplyVolumeLinkDeltaInput): ApplyVolumeLinkDeltaResult {
  const sharedTranslationRange = getSharedTranslationRange(
    translationMin,
    translationMax,
  );

  if (!state.initialized) {
    state.lastVideoPercent = clampPercentInt(currentVideo);
    state.lastTranslationPercent = clampInt(
      Number(currentTranslation),
      sharedTranslationRange.min,
      sharedTranslationRange.max,
    );
    state.initialized = true;
  }

  if (fromType === "video") {
    const normalizedVideo = clampPercentInt(newVolume);
    const delta = normalizedVideo - clampPercentInt(state.lastVideoPercent);
    state.lastVideoPercent = normalizedVideo;
    const nextTranslation = clampInt(
      state.lastTranslationPercent + delta,
      sharedTranslationRange.min,
      sharedTranslationRange.max,
    );
    state.lastTranslationPercent = nextTranslation;
    return { nextTranslation };
  }

  const normalizedTranslation = clampInt(
    Number.isFinite(newVolume) ? newVolume : currentTranslation,
    sharedTranslationRange.min,
    sharedTranslationRange.max,
  );
  const delta = normalizedTranslation - state.lastTranslationPercent;
  state.lastTranslationPercent = normalizedTranslation;
  const nextVideo = clampPercentInt(state.lastVideoPercent + delta);
  state.lastVideoPercent = nextVideo;

  return { nextVideo };
}
