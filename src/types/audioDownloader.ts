import type { AudioDownloader } from "../audioDownloader";

export type GetAudioFromAPIOptions = {
  videoId: string;
  signal: AbortSignal;
  sourceLanguage?: string;
};

export type AudioDownloadRequestOptions = {
  audioDownloader: AudioDownloader;
  translationId: string;
  videoId: string;
  signal: AbortSignal;
  sourceLanguage?: string;
};

export type DownloadedAudioData = {
  videoId: string;
  fileId: string;
  audioData: Uint8Array;
};

export type DownloadedPartialAudioData = {
  videoId: string;
  fileId: string;
  audioData: Uint8Array;
  version: 1;
  index: number;
  amount: number;
};

/** extra failure detail that the generic error text can't express */
export type AudioDownloadFailureReason = "sign-in-suggested";
