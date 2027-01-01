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
