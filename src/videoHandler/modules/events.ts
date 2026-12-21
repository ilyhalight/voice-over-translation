import YoutubeHelper from "@vot.js/ext/helpers/youtube";
import { getVideoID } from "@vot.js/ext/utils/videoData";
import { availableLangs } from "@vot.js/shared/consts";
import type { RequestLang } from "@vot.js/shared/types/data";
import { DEFAULT_AUTO_HIDE_DELAY } from "../../config/config";
import {
  isDesktopYouTubeLikeSite,
  isMuteSyncDisabledHost,
  isYouTubeLikeHost,
} from "../../core/hostPolicies";
import { resetAndHideLifecycle } from "../../core/lifecycleShared";
import { getPlatformEventConfig } from "../../core/platformEvents";
import debug from "../../utils/debug";
import { containsCrossShadow } from "../../utils/dom";
import { GM_fetch } from "../../utils/gm";
import { isIframe } from "../../utils/iframeConnector";
import { clampPercentInt, volume01ToPercent } from "../../utils/volume";
import type { VideoHandler } from "../../VideoHandler";
import {
  isLinkedPlaybackMuted,
  rearmMediaVolumeGuard,
} from "../translationVolume";
import { handlePlaybackResumedTranslationRefresh } from "./translation";

type ScopedAddListener = (
  element: EventTarget,
  event: string,
  handler: EventListenerOrEventListenerObject,
  options?: AddEventListenerOptions,
) => void;
type ScopedAddListeners = (
  element: EventTarget,
  events: Iterable<string>,
  handler: EventListenerOrEventListenerObject,
  options?: AddEventListenerOptions,
) => void;
type ExtraEventsContext = {
  self: VideoHandler;
  overlayView: NonNullable<VideoHandler["uiManager"]["votOverlayView"]>;
  platformConfig: ReturnType<typeof getPlatformEventConfig>;
  add: ScopedAddListener;
  addMany: ScopedAddListeners;
};

function mergeListenerSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): AbortSignal {
  if (!secondary || secondary === primary) return primary;
  const signals = [primary, secondary];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);

  const controller = new AbortController();
  for (const signal of signals) {
    const abort = () => controller.abort(signal.reason);
    if (signal.aborted) {
      abort();
      break;
    }
    signal.addEventListener("abort", abort, {
      once: true,
      signal: controller.signal,
    });
  }
  return controller.signal;
}

function createScopedListeners(signal: AbortSignal): {
  add: ScopedAddListener;
  addMany: ScopedAddListeners;
} {
  const add: ScopedAddListener = (element, event, handler, options) => {
    element.addEventListener(event, handler, {
      ...options,
      signal: mergeListenerSignals(signal, options?.signal),
    });
  };
  const addMany: ScopedAddListeners = (element, events, handler, options) => {
    for (const event of events) {
      add(element, event, handler, options);
    }
  };
  return { add, addMany };
}
function bindOverlayHoverFocusEvents(
  addMany: ScopedAddListeners,
  target: EventTarget,
  overlayVisibility: NonNullable<VideoHandler["overlayVisibility"]>,
): void {
  const handleInteraction = (event: Event) =>
    overlayVisibility.handleOverlayInteraction(event);
  const scheduleHide = (event: Event) => overlayVisibility.scheduleHide(event);

  if (isIframe() && globalThis.window !== undefined) {
    addMany(target, ["focusin"], handleInteraction);
    addMany(target, ["focusout"], scheduleHide);
    return;
  }

  addMany(target, ["focusin", "pointerenter"], handleInteraction);
  addMany(target, ["pointermove"], handleInteraction, { passive: true });
  addMany(target, ["focusout", "pointerleave"], scheduleHide);
}

function toPercentInt(value: unknown, fallback = 0): number {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? clampPercentInt(numeric) : fallback;
}
export function syncAudioTranslationVolumeFromVideo(
  self: VideoHandler,
  videoPercent: number,
  options: {
    skipYouTubeLikeHosts?: boolean;
  } = {},
): void {
  if (options.skipYouTubeLikeHosts && isYouTubeLikeHost(self.site.host)) {
    return;
  }
  // While smart ducking is active, the script drives video volume itself.
  // Ignore observer-driven sync to avoid feedback loops/jitter.
  if (self.smartVolumeDuckingInterval !== undefined) return;
  if (!self.data?.syncVolume || !self.audioPlayer?.player?.src) return;
  if (
    isLinkedPlaybackMuted(
      self.data.syncVolume,
      self.isMuted(),
      self.video.volume,
    )
  ) {
    // The muted slider's zero would distort the offset between sliders.
    self.syncTranslationPlaybackVolume();
    return;
  }
  if (self.isLikelyInternalVideoVolumeChange(videoPercent)) {
    // The same event can report both our volume change and a site unmute.
    self.syncTranslationPlaybackVolume();
    return;
  }
  self.syncVolumeWrapper("video", videoPercent);
}

function bindOverlayMountEvents(ctx: ExtraEventsContext): void {
  const { self } = ctx;
  self.refreshOverlayMount();
}
export function bindVideoVolumeChangeEvents(ctx: ExtraEventsContext): void {
  const { self, add } = ctx;
  let lastVolume = self.video.volume;
  let lastMuted = self.video.muted;
  add(self.video, "volumechange", () => {
    const volume = self.video.volume;
    const muted = self.video.muted;
    if (volume === lastVolume && muted === lastMuted) return;

    // AutoVolume can cross zero while the native mute flag stays set.
    const wasLinkedMuted = isLinkedPlaybackMuted(
      self.data?.syncVolume,
      lastMuted,
      lastVolume,
    );
    const volumeChanged = volume !== lastVolume;
    lastVolume = volume;
    lastMuted = muted;
    // Toggling mute must not reset the retry limit.
    if (volumeChanged) rearmMediaVolumeGuard(self.audioPlayer?.player);

    const isLinkedMuted = isLinkedPlaybackMuted(
      self.data?.syncVolume,
      muted,
      volume,
    );
    if (
      isLinkedMuted &&
      volumeChanged &&
      isMuteSyncDisabledHost(self.site.host)
    ) {
      // These hosts skip the slider listener that normally updates the baseline.
      self.onVideoVolumeSliderSynced(volume01ToPercent(volume));
    }
    if (isLinkedMuted === wasLinkedMuted) return;
    if (self.data?.syncVolume && self.audioPlayer?.player?.src) {
      self.syncTranslationPlaybackVolume();
    }
  });
}

function bindYouTubeVolumeSync(ctx: ExtraEventsContext): void {
  const { self } = ctx;
  if (!isDesktopYouTubeLikeSite(self.site)) return;
  self.syncVolumeObserver = new MutationObserver((mutations) => {
    if (!self.audioPlayer?.player?.src) return;
    let hasVolumeMutation = false;
    for (const mutation of mutations) {
      if (
        mutation.type !== "attributes" ||
        mutation.attributeName !== "aria-valuenow"
      ) {
        continue;
      }
      hasVolumeMutation = true;
    }
    if (!hasVolumeMutation) return;
    self.syncVideoVolumeSlider();
    const overlayViewControls =
      self.uiManager.votOverlayView?.overlayViewControls;
    if (!overlayViewControls) {
      return;
    }
    const videoPercent = toPercentInt(overlayViewControls.getVideoVolume());
    syncAudioTranslationVolumeFromVideo(self, videoPercent);
  });
  const ytpVolumePanel = document.querySelector(".ytp-volume-panel");
  if (!ytpVolumePanel) return;
  self.syncVolumeObserver.observe(ytpVolumePanel, {
    attributes: true,
    subtree: true,
    attributeFilter: ["aria-valuenow"],
  });
}
function bindAudioTrackLanguageSync(ctx: ExtraEventsContext): void {
  const { self } = ctx;
  if (self.site.host !== "youtube" || self.site.additionalData === "mobile")
    return;
  let lastSyncedAudioTrackLanguage: RequestLang | undefined;
  const syncAudioTrackLanguage = async () => {
    try {
      if (!self.videoData) return;
      const player = YoutubeHelper.getPlayer();
      const availableTracks = player?.getAvailableAudioTracks?.() ?? null;
      if (!Array.isArray(availableTracks) || availableTracks.length <= 1)
        return;
      const currentTrackInfo = player?.getAudioTrack?.()?.getLanguageInfo?.();
      const currentTrackId = currentTrackInfo?.id;
      const currentLanguageCode =
        currentTrackId && currentTrackId !== "und"
          ? currentTrackId.toLowerCase().split(/[-_.]/)[0]
          : undefined;
      if (!currentLanguageCode) return;
      if (!availableLangs.includes(currentLanguageCode as RequestLang)) return;
      const currentLanguage = currentLanguageCode as RequestLang;
      if (currentLanguage === lastSyncedAudioTrackLanguage) return;
      lastSyncedAudioTrackLanguage = currentLanguage;
      if (currentLanguage === self.videoData.detectedLanguage) return;
      self.videoManager.rememberDetectedLanguage(
        self.videoData.videoId,
        currentLanguage,
      );
      self.setSelectMenuValues(
        currentLanguage,
        self.videoData.responseLanguage,
      );
      if (
        self.data?.autoTranslate &&
        currentLanguage !== self.videoData.responseLanguage
      ) {
        debug.log(
          `Audio track language changed to ${currentLanguage}, triggering auto-translation`,
        );
        try {
          await self.uiManager.handleTranslationBtnClick();
        } catch (error) {
          debug.log(
            "Failed to trigger auto-translation on audio track change:",
            error,
          );
        }
      }
    } catch (error) {
      debug.log("Failed to sync audio track language", error);
    }
  };
  const player = YoutubeHelper.getPlayer();
  const listeners = ["onApiChange", "onStateChange"] as const;
  if (player?.addEventListener) {
    for (const eventName of listeners) {
      try {
        player.addEventListener(eventName, syncAudioTrackLanguage);
      } catch (error) {
        debug.log(`Failed to bind ${eventName}`, error);
      }
    }
  }
  void syncAudioTrackLanguage();
  self.abortController.signal.addEventListener(
    "abort",
    () => {
      if (!player?.removeEventListener) return;
      for (const eventName of listeners) {
        try {
          player.removeEventListener(eventName, syncAudioTrackLanguage);
        } catch (error) {
          debug.log(`Failed to unbind ${eventName}`, error);
        }
      }
    },
    { once: true },
  );
}
function bindGlobalDismiss(ctx: ExtraEventsContext): void {
  const { self, overlayView, add, addMany, platformConfig } = ctx;
  const dismissFloatingUI = () => {
    const controls = overlayView.overlayViewControls;
    if (!controls) return;

    const isMenuOpen = !controls.getMenuHidden();
    const isVoicePopoverOpen = controls.isVoicePopoverOpen();

    if (isMenuOpen) {
      controls.setMenuHidden(true);
    }

    if (isVoicePopoverOpen) {
      controls.closeVoicePopover();
    }

    if (isMenuOpen || isVoicePopoverOpen) {
      self.overlayVisibility?.queueAutoHide();
    }
  };

  add(document, "click", (event) => {
    const overlayViewControls = overlayView.overlayViewControls;
    const button = overlayViewControls?.getButtonOverlayEl();
    const menu = overlayViewControls?.getMenuOverlayEl();
    const settings = self.uiManager.votSettingsView?.root;
    const path = event.composedPath();
    const isInPath = (element?: EventTarget | null) =>
      Boolean(element && path.includes(element));
    const isButton = isInPath(button);
    const isMenu = isInPath(menu);
    const isVideo = isInPath(self.container);
    const isSettings = isInPath(settings);
    const isSelectInner = path.some(
      (element) =>
        element instanceof HTMLElement &&
        element.classList.contains("vot-select-inner"),
    );
    debug.log(
      `[document click] ${isButton} ${isMenu} ${isVideo} ${isSettings}`,
    );
    if (isButton || isMenu || isSelectInner || isSettings) return;
    if (!isVideo) overlayView.updateButtonOpacity(0);
    dismissFloatingUI();
  });
  if (self.site.host === "custom") {
    addMany(self.video, ["play", "pause", "seeking"], dismissFloatingUI);
  }

  const eventContainer = self.getEventContainer();
  if (eventContainer) {
    const useWindowEvents = isIframe() && globalThis.window !== undefined;
    const defaultInteractionTarget = platformConfig.useDocumentInteractionTarget
      ? document
      : eventContainer;
    const interactionTarget = useWindowEvents
      ? globalThis.window
      : defaultInteractionTarget;

    if (useWindowEvents) {
      addMany(
        interactionTarget,
        ["pointermove", "pointerdown"],
        (event) => self.overlayVisibility.handleHostInteraction(event),
        { passive: true },
      );
      add(interactionTarget, "blur", () =>
        self.overlayVisibility.scheduleHide(),
      );
    } else {
      addMany(interactionTarget, ["pointerenter", "pointerdown"], (event) =>
        self.overlayVisibility.handleHostInteraction(event),
      );
      add(
        interactionTarget,
        "pointermove",
        (event) => self.overlayVisibility.handleHostInteraction(event),
        { passive: true },
      );
    }
  }
  self.rebindOverlayVisibilityTargets();
  if (platformConfig.allowTouchMoveHandler) {
    add(
      document,
      "touchmove",
      (event) => self.overlayVisibility.handleHostInteraction(event),
      { passive: true },
    );
  }
  if (platformConfig.disableContainerDrag) {
    self.container.draggable = false;
  }
}
function bindPlaybackRefreshOnResume(ctx: ExtraEventsContext): void {
  const { self, add } = ctx;
  let wasPausedSinceLastPlay = false;

  const resetPauseState = () => {
    wasPausedSinceLastPlay = false;
  };

  add(self.video, "pause", () => {
    // Pauses made by autoPauseOnTranslate must not trigger a refresh on resume.
    if (self.pausedByTranslation) return;
    wasPausedSinceLastPlay = true;
  });

  add(self.video, "playing", () => {
    if (!wasPausedSinceLastPlay || document.visibilityState === "hidden") {
      return;
    }
    wasPausedSinceLastPlay = false;
    handlePlaybackResumedTranslationRefresh.call(self).catch((error) => {
      debug.log("Failed to refresh translation after playback resumed", error);
    });
  });

  add(self.video, "loadstart", resetPauseState);
  add(self.video, "emptied", resetPauseState);
}
function bindVideoLifecycleEvents(ctx: ExtraEventsContext): void {
  const { self, overlayView, add } = ctx;
  const safeSetCanPlay = async () => {
    try {
      await self.setCanPlay();
    } catch (err) {
      debug.log("setCanPlay() failed", err);
    }
  };
  let setCanPlayQueued = false;
  const queueSetCanPlay = () => {
    if (setCanPlayQueued) return;
    setCanPlayQueued = true;
    queueMicrotask(async () => {
      setCanPlayQueued = false;
      await safeSetCanPlay();
    });
  };
  let emptiedHandled = false;
  add(self.video, "canplay", () => {
    emptiedHandled = false;
    if (self.site.host === "rutube" && self.video.src) return;
    queueSetCanPlay();
  });
  const handleVideoEmptied = async () => {
    if (emptiedHandled) return;
    emptiedHandled = true;
    let videoId: string | undefined;
    try {
      videoId = await getVideoID(self.site, {
        fetchFn: GM_fetch,
        video: self.video,
      });
    } catch (error) {
      debug.log("Failed to resolve video id on emptied", error);
    }
    if (self.videoData && videoId && videoId === self.videoData.videoId) {
      // Quality changes can trigger media reload (`emptied`) for the same
      // logical video. Re-arm the guard and keep state intact.
      emptiedHandled = false;
      return;
    }
    debug.log("lipsync mode is emptied");
    resetAndHideLifecycle(self, overlayView.overlayViewControls, {
      clearVideoData: true,
      hideMenu: true,
    });
  };
  add(self.video, "emptied", () => {
    void handleVideoEmptied().catch((error) => {
      debug.log("Failed to handle emptied lifecycle event", error);
    });
  });
  if (!isMuteSyncDisabledHost(self.site.host)) {
    add(self.video, "volumechange", () => {
      self.syncVideoVolumeSlider();
      const overlayViewControls =
        self.uiManager.votOverlayView?.overlayViewControls;
      if (!overlayViewControls) {
        return;
      }
      const videoPercent = toPercentInt(overlayViewControls.getVideoVolume());
      syncAudioTranslationVolumeFromVideo(self, videoPercent, {
        skipYouTubeLikeHosts: true,
      });
    });
  }
  if (self.site.host === "youtube" && !self.site.additionalData) {
    add(document, "yt-page-data-updated", () => {
      debug.log("yt-page-data-updated");
      if (!globalThis.location.pathname.startsWith("/shorts/")) return;
      queueSetCanPlay();
    });
  }
}

function bindGlobalHotkeyActions(ctx: ExtraEventsContext): void {
  const { self, add } = ctx;

  add(document, "keydown", (event: KeyboardEvent) =>
    self.hotkeyController.keydownHandler(event),
  );
  add(document, "keyup", (event: KeyboardEvent) =>
    self.hotkeyController.keyupHandler(event),
  );
  add(document, "blur", () => self.hotkeyController.blurHandler());
  add(document, "visibilitychange", () =>
    self.hotkeyController.visibilitychangeHandler(),
  );
  add(globalThis, "blur", () => self.hotkeyController.blurHandler());
}

export function initExtraEvents(this: VideoHandler) {
  const overlayView = this.uiManager.votOverlayView;
  if (!overlayView?.overlayViewControls) {
    return;
  }

  const { add, addMany } = createScopedListeners(this.abortController.signal);
  const ctx: ExtraEventsContext = {
    self: this,
    overlayView,
    platformConfig: getPlatformEventConfig(this.site.host),
    add,
    addMany,
  };
  bindPlaybackRefreshOnResume(ctx);
  bindVideoVolumeChangeEvents(ctx);
  bindOverlayMountEvents(ctx);
  bindYouTubeVolumeSync(ctx);
  bindAudioTrackLanguageSync(ctx);
  bindGlobalDismiss(ctx);
  bindGlobalHotkeyActions(ctx);
  bindVideoLifecycleEvents(ctx);
}
export function rebindOverlayVisibilityTargets(this: VideoHandler) {
  this.overlayVisibilityTargetsAbortController?.abort();
  this.overlayVisibilityTargetsAbortController = new AbortController();
  const { signal } = this.overlayVisibilityTargetsAbortController;
  const overlayViewControls =
    this.uiManager?.votOverlayView?.overlayViewControls;
  if (!overlayViewControls) {
    return;
  }

  const overlayButton = overlayViewControls.getButtonOverlayEl();
  const overlayMenu = overlayViewControls.getMenuOverlayEl();
  if (!overlayButton || !overlayMenu || !this.overlayVisibility) {
    return;
  }

  const overlayVisibility = this.overlayVisibility;
  const { addMany } = createScopedListeners(signal);
  bindOverlayHoverFocusEvents(addMany, overlayButton, overlayVisibility);
  bindOverlayHoverFocusEvents(addMany, overlayMenu, overlayVisibility);

  // Keep the overlay visible while the voice popover is hovered/focused.
  // Popover is portaled next to the menu under the overlay root (not under the
  // button subtree), so visibility logic must treat it like the menu.
  const voicePopoverContainer = overlayViewControls.getVoicePopoverEl();
  if (voicePopoverContainer) {
    bindOverlayHoverFocusEvents(
      addMany,
      voicePopoverContainer,
      overlayVisibility,
    );
  }
}
export function isOverlayInteractiveNode(
  this: VideoHandler,
  node: unknown,
): boolean {
  if (!(node instanceof Node)) return false;
  const overlayViewControls =
    this.uiManager?.votOverlayView?.overlayViewControls;
  const buttonContainer = overlayViewControls?.getButtonOverlayEl();
  const menuContainer = overlayViewControls?.getMenuOverlayEl();
  const voicePopoverContainer = overlayViewControls?.getVoicePopoverEl();
  return (
    (buttonContainer instanceof Node &&
      containsCrossShadow(buttonContainer, node)) ||
    (menuContainer instanceof Node &&
      containsCrossShadow(menuContainer, node)) ||
    (voicePopoverContainer instanceof Node &&
      containsCrossShadow(voicePopoverContainer, node))
  );
}
export function getAutoHideDelay(this: VideoHandler): number {
  const delay = this.data?.autoHideButtonDelay;
  return typeof delay === "number" && Number.isFinite(delay)
    ? delay
    : DEFAULT_AUTO_HIDE_DELAY;
}
export function releaseExtraEvents(this: VideoHandler) {
  this.overlayVisibilityTargetsAbortController?.abort();
  this.overlayVisibilityTargetsAbortController = undefined;
  if (isDesktopYouTubeLikeSite(this.site)) {
    this.syncVolumeObserver?.disconnect();
  }
}
