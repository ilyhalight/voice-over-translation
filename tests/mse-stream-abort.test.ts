import { expect, test } from "vitest";

(globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;

const { createAudioChunkStream } = await import(
  "../src/audioDownloader/strategies/mse/stream"
);

test("MSE chunk stream forwards the caller abort reason", async () => {
  const controller = new AbortController();
  const targetWindow = {
    document: { querySelector: () => null },
  } as unknown as Parameters<typeof createAudioChunkStream>[0];
  const stream = createAudioChunkStream(
    targetWindow,
    "dQw4w9WgXcQ",
    controller.signal,
    {} as Parameters<typeof createAudioChunkStream>[3],
  );
  controller.abort("stopped by caller");
  const reader = stream.getReader();
  await expect(reader.read()).rejects.toBe("stopped by caller");
});
