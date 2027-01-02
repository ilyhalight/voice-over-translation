import type { AudioChunk } from "#audioDownloader/core/chunks.ts";
import { getQueuedAudioChunks } from "#audioDownloader/core/queue.ts";
import { getWebAbrAudioChunks as getLegacyWebAbrAudioChunks } from "#audioDownloader/strategies/webAbr/client.ts";
import type { WebAbrWindow } from "#audioDownloader/youtube/player.ts";

const WEB_ABR_DOWNLOAD_QUEUE = new Map<string, Promise<void>>();

/** Pure WebABR strategy. SABR is implemented separately. */
export async function* getWebAbrAudioChunks(
  targetWindow: WebAbrWindow,
  videoId: string,
  signal: AbortSignal,
  sourceLanguage?: string,
): AsyncGenerator<AudioChunk> {
  yield* getQueuedAudioChunks(
    WEB_ABR_DOWNLOAD_QUEUE,
    "WebABR",
    videoId,
    signal,
    () =>
      getLegacyWebAbrAudioChunks(targetWindow, videoId, signal, sourceLanguage),
  );
}
