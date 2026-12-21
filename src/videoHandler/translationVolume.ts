import { clamp } from "../utils/number";
import { volume01ToPercent } from "../utils/volume";

type MediaElementLike = {
  volume: number;
  muted?: boolean;
  addEventListener?: (type: string, listener: () => void) => void;
};

type GainBackedPlayer = {
  volume: number;
  gainNode?: GainNode;
  audio?: MediaElementLike;
  audioElement?: MediaElementLike;
};

const MEDIA_VOLUME_RESTORE_BUDGET = 3;
const MEDIA_VOLUME_STABLE_WINDOW_MS = 1_000;

type MediaVolumeGuardState = {
  restoring: boolean;
  restoresLeft: number;
  stableSince?: number;
};

const mediaVolumeGuards = new WeakMap<object, MediaVolumeGuardState>();

// Infinity must not reach AudioParam (TypeError) or saturate to max volume.
function normalizeMediaElementVolume(volume: number): number {
  return clamp(Number.isFinite(volume) ? volume : 0, 0, 1);
}

function normalizeGainVolume(volume: number): number {
  return clamp(Number.isFinite(volume) ? volume : 0, 0, Infinity);
}

function setAudioParamInstant(
  param: AudioParam,
  value: number,
  context: BaseAudioContext | undefined,
): void {
  const now = context?.currentTime;
  const hasNow = typeof now === "number" && Number.isFinite(now);

  try {
    if (typeof param.cancelScheduledValues === "function") {
      param.cancelScheduledValues(0);
    } else if (hasNow && typeof param.cancelAndHoldAtTime === "function") {
      param.cancelAndHoldAtTime(now);
    }
  } catch {
    // Some engines reject canceling when no automation exists yet.
  }

  param.value = value;

  if (hasNow && typeof param.setValueAtTime === "function") {
    try {
      param.setValueAtTime(value, now);
    } catch {
      // The direct assignment still takes effect if scheduling fails.
    }
  }
}

function getPlayerMedia(
  player: GainBackedPlayer,
): MediaElementLike | undefined {
  return player.audio ?? player.audioElement;
}

function restoreMediaVolume(media: MediaElementLike): void {
  const state = mediaVolumeGuards.get(media);
  if (!state) {
    media.volume = 1;
    return;
  }

  if (state.restoring) {
    return;
  }

  if (media.volume === 1) {
    state.stableSince ??= Date.now();
    return;
  }

  const now = Date.now();
  if (
    state.stableSince !== undefined &&
    now - state.stableSince >= MEDIA_VOLUME_STABLE_WINDOW_MS
  ) {
    state.restoresLeft = MEDIA_VOLUME_RESTORE_BUDGET;
  }

  if (state.restoresLeft <= 0) {
    state.stableSince = undefined;
    return;
  }

  state.restoresLeft -= 1;
  state.restoring = true;
  try {
    media.volume = 1;
  } finally {
    state.restoring = false;
  }

  // An extension can synchronously undo the write before the setter returns.
  state.stableSince = media.volume === 1 ? now : undefined;
}

/**
 * The GainNode already controls loudness, so lowering the element volume
 * would attenuate the translation twice.
 * Retries are bounded because extensions can undo every correction.
 */
function ensureMediaVolumeGuard(
  player: GainBackedPlayer,
  media: MediaElementLike,
): void {
  if (
    mediaVolumeGuards.has(media) ||
    typeof media.addEventListener !== "function"
  ) {
    return;
  }

  mediaVolumeGuards.set(media, {
    restoring: false,
    restoresLeft: MEDIA_VOLUME_RESTORE_BUDGET,
    stableSince: media.volume === 1 ? Date.now() : undefined,
  });

  media.addEventListener("volumechange", () => {
    if (!player.gainNode?.gain) {
      return;
    }

    restoreMediaVolume(media);
  });
}

export function rearmMediaVolumeGuard(
  player: GainBackedPlayer | undefined,
): void {
  if (!player) {
    return;
  }

  const media = getPlayerMedia(player);
  const state = media ? mediaVolumeGuards.get(media) : undefined;
  if (!media || !state) {
    return;
  }

  state.restoresLeft = MEDIA_VOLUME_RESTORE_BUDGET;

  // With unlinked sliders, changing the video may trigger no audio update.
  if (player.gainNode?.gain) {
    restoreMediaVolume(media);
  }
}

// #1650
export function safeSetPlayerVolume(
  player: GainBackedPlayer,
  volume: number,
): void {
  const gainNode = player.gainNode;
  if (gainNode?.gain) {
    const normalizedGain = normalizeGainVolume(volume);
    player.volume = normalizedGain;
    setAudioParamInstant(gainNode.gain, normalizedGain, gainNode.context);
    const media = getPlayerMedia(player);
    if (media) {
      ensureMediaVolumeGuard(player, media);
      if ("muted" in media) {
        media.muted = normalizedGain === 0;
      }
      if (media.volume !== 1) {
        restoreMediaVolume(media);
      }
    }
    return;
  }

  const normalizedVolume = normalizeMediaElementVolume(volume);
  player.volume = normalizedVolume;
  const media = getPlayerMedia(player);
  if (media && "muted" in media) {
    media.muted = normalizedVolume === 0;
  }
}

/**
 * AutoVolume sets both muted and volume = 0 to silence only the original.
 * A native mute with a nonzero volume also silences the linked translation.
 */
export function isLinkedPlaybackMuted(
  syncVolume: boolean | undefined,
  muted: boolean | undefined,
  rawVideoVolume: number,
): boolean {
  return Boolean(syncVolume && muted) && rawVideoVolume > 0;
}

/**
 * A zero baseline would turn unmuting into a volume increase.
 */
export function resolveLinkedVideoPercent(
  syncVolume: boolean | undefined,
  muted: boolean | undefined,
  rawVideoVolume: number,
  displayedPercent: number,
): number {
  return isLinkedPlaybackMuted(syncVolume, muted, rawVideoVolume)
    ? volume01ToPercent(rawVideoVolume)
    : displayedPercent;
}

export function applyTranslationPlaybackVolume(
  player: GainBackedPlayer | undefined,
  volumePercent: number | undefined,
  fallbackVolumePercent: number | undefined,
): void {
  const nextVolume =
    typeof volumePercent === "number" && Number.isFinite(volumePercent)
      ? volumePercent
      : fallbackVolumePercent;

  if (
    !player ||
    typeof nextVolume !== "number" ||
    !Number.isFinite(nextVolume)
  ) {
    return;
  }

  safeSetPlayerVolume(player, nextVolume / 100);
}
