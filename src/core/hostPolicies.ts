import { VideoService } from "@vot.js/ext/types/service";

const EXTERNAL_VOLUME_HOSTS = new Set(["youtube", "googledrive"]);
const YOUTUBE_LIKE_HOSTS = EXTERNAL_VOLUME_HOSTS;

const MUTE_SYNC_DISABLED_HOSTS = new Set(["rutube", "ok"]);
const TRANSLATION_DOWNLOAD_HOSTS = new Set(["youtube", "invidious", "piped"]);

export function isExternalVolumeHost(host: string): boolean {
  return EXTERNAL_VOLUME_HOSTS.has(host);
}

export function isYouTubeLikeHost(host: string): boolean {
  return YOUTUBE_LIKE_HOSTS.has(host);
}

export function isMuteSyncDisabledHost(host: string): boolean {
  return MUTE_SYNC_DISABLED_HOSTS.has(host);
}

export function isDesktopYouTubeLikeSite(site: {
  host: string;
  additionalData?: string | null;
}): boolean {
  return isYouTubeLikeHost(site.host) && site.additionalData !== "mobile";
}

export function isTranslationDownloadHost(host: string): boolean {
  return TRANSLATION_DOWNLOAD_HOSTS.has(host);
}

export function isSupportedVideoElement(
  host: VideoService,
  video: HTMLVideoElement,
  container: HTMLElement,
): boolean {
  switch (host) {
    case VideoService.rumble:
      // ignore timeline previews
      return video.parentElement === container;
    default:
      return true;
  }
}
