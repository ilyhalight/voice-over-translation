export type YouTubePageAudioTrack = {
  id?: string;
  xtags?: string;
  getXtags?: () => string;
};

/**
 * Partial view of the native page player (`#movie_player`).
 *
 * Every member is optional: this is a private, build-dependent API, so callers
 * narrow with `typeof ... === "function"` before calling.
 */
export type YouTubePagePlayer<
  TPlayerResponse = { videoDetails?: { videoId?: string } },
> = HTMLElement & {
  getPlayerResponse?: () => TPlayerResponse;
  getAudioTrack?: () => YouTubePageAudioTrack;
  getAudioTrackList?: () => readonly YouTubePageAudioTrack[];
  getAvailableAudioTracks?: () => readonly YouTubePageAudioTrack[];
  getVideoData?: () => { video_id?: string };
  getOption?: (namespace: string, key: string) => unknown;
};

export type YouTubeConfig = {
  data_?: Record<string, unknown>;
  get?: (key: string) => unknown;
};

export type WebAbrWindow = Window & {
  ytcfg?: YouTubeConfig;
  _yt_player?: Record<string, unknown>;
  ytInitialPlayerResponse?: WebEmbeddedPlayerResponse;
};

export type WebEmbeddedFormat = {
  itag?: number;
  url?: string;
  mimeType?: string;
  bitrate?: number;
  averageBitrate?: number | string;
  contentLength?: string | number;
  lastModified?: string;
  signatureCipher?: string;
  audioQuality?: string;
  language?: string;
  languageCode?: string;
  audioTrackId?: string;
  audioSampleRate?: string;
  audioChannels?: number;
  displayName?: string;
  xtags?: string;
  approxDurationMs?: string | number;
  quality?: string;
  qualityLabel?: string;
  width?: number;
  height?: number;
  audioTrack?: {
    id?: string;
    languageCode?: string;
    language?: string;
    displayName?: string;
    audioIsDefault?: boolean;
    audioIsOriginal?: boolean;
    isOriginal?: boolean;
  };
};

export type WebEmbeddedPlayerResponse = {
  responseContext?: {
    mainAppWebResponseContext?: { datasyncId?: string };
  };
  videoDetails?: { videoId?: string };
  playabilityStatus?: {
    status?: string;
    reason?: string;
    messages?: string[];
  };
  streamingData?: {
    adaptiveFormats?: WebEmbeddedFormat[];
    formats?: WebEmbeddedFormat[];
    serverAbrStreamingUrl?: string;
  };
  playerConfig?: {
    mediaCommonConfig?: {
      mediaUstreamerRequestConfig?: {
        videoPlaybackUstreamerConfig?: string;
      };
    };
  };
};
