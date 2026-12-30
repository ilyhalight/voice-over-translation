import { afterEach, expect, test, vi } from "vitest";
import { captureGlobal } from "./helpers/globals";

(globalThis as unknown as { DEBUG_MODE: boolean }).DEBUG_MODE = false;

const MESSAGE_TYPE = "get-audio-chunks-by-mse-in-main-world";
const BOOT_KEY = "__VOT_MSE_PROXY_HANDLER__";
const VIDEO_ID = "dQw4w9WgXcQ";

const state = vi.hoisted(() => ({
  chunks: [] as { buffer: Uint8Array; isLastChunk: boolean }[],
  failure: undefined as string | undefined,
}));

vi.mock("../src/audioDownloader/strategies/sabr/adapter", () => ({
  getSabrAudioChunks: async function* () {
    for (const chunk of state.chunks) yield chunk;
    if (state.failure) throw new Error(state.failure);
  },
}));

const { initMseProxyHandler } = await import(
  "../src/audioDownloader/strategies/mse/handler"
);
const { getAudioFromBridge } = await import(
  "../src/audioDownloader/bridge/client"
);
const { SABR_STRATEGY } = await import("../src/audioDownloader/core/strategy");

type AnyMessage = {
  messageId?: string;
  messageType?: string;
  messageDirection?: string;
  payload?: { buffer: Uint8Array; isLastChunk: boolean };
  error?: string;
  isProgress?: boolean;
  isStreamFinished?: boolean;
  isAborted?: boolean;
};
type Listener = (event: {
  data: AnyMessage;
  origin: string;
  source: unknown;
}) => unknown;

const patchedKeys = [
  "location",
  "addEventListener",
  "removeEventListener",
  "postMessage",
] as const;

let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
  state.chunks = [];
  state.failure = undefined;
});

// fake top page: message bus to self plus the location the bridge validates
function installTopPage() {
  const url = new URL(`https://www.youtube.com/watch?v=${VIDEO_ID}`);
  const target = globalThis as unknown as Record<string, unknown>;
  const restoreGlobals = patchedKeys.map(captureGlobal);
  const listeners = new Set<Listener>();
  const posted: { message: AnyMessage; targetOrigin: string }[] = [];

  const emit = (data: AnyMessage, origin: string, source: unknown) => {
    for (const listener of [...listeners]) listener({ data, origin, source });
  };
  const define = (key: string, value: unknown) =>
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });

  define("location", {
    href: url.href,
    origin: url.origin,
    hostname: url.hostname,
    hash: "",
  });
  define("addEventListener", (type: string, listener: Listener) => {
    if (type === "message") listeners.add(listener);
  });
  define("removeEventListener", (type: string, listener: Listener) => {
    if (type === "message") listeners.delete(listener);
  });
  define("postMessage", (message: AnyMessage, targetOrigin: string) => {
    posted.push({ message, targetOrigin });
    setTimeout(() => emit(message, url.origin, globalThis), 0);
  });

  delete target[BOOT_KEY];
  initMseProxyHandler();

  restore = () => {
    delete target[BOOT_KEY];
    for (const restoreGlobal of restoreGlobals) restoreGlobal();
  };

  const responses = () =>
    posted
      .filter(
        ({ message }) =>
          message.messageType === MESSAGE_TYPE &&
          message.messageDirection === "response",
      )
      .map(({ message }) => message);

  return { responses };
}

async function collect() {
  const controller = new AbortController();
  const bridge = await getAudioFromBridge(
    { videoId: VIDEO_ID, signal: controller.signal } as never,
    SABR_STRATEGY,
  );
  const received: { buffer: Uint8Array; isLastChunk: boolean }[] = [];
  for await (const chunk of bridge.getMediaBuffers()) received.push(chunk);
  return received;
}

function kindOf(message: AnyMessage): string {
  if (message.isProgress) return "progress";
  if (message.isStreamFinished) return "finished";
  if (message.error) return "error";
  return "chunk";
}

test("streams direct strategy chunks after an initial progress ping", async () => {
  state.chunks = [
    { buffer: new Uint8Array([1, 2]), isLastChunk: false },
    { buffer: new Uint8Array([3, 4]), isLastChunk: true },
  ];
  const env = installTopPage();

  const received = await collect();

  expect(received.map((chunk) => [...chunk.buffer])).toEqual([
    [1, 2],
    [3, 4],
  ]);
  expect(received.map((chunk) => chunk.isLastChunk)).toEqual([false, true]);
  expect(env.responses().map(kindOf)).toEqual([
    "progress",
    "chunk",
    "chunk",
    "finished",
  ]);
});

test("copies direct strategy chunks into the page realm before posting", async () => {
  const source = new Uint8Array([9, 1, 2, 9]);
  const view = source.subarray(1, 3);
  state.chunks = [{ buffer: view, isLastChunk: true }];
  const env = installTopPage();

  const received = await collect();

  const posted = env.responses().find((message) => message.payload)?.payload;
  expect(posted?.buffer).not.toBe(view);
  expect(posted?.buffer.byteOffset).toBe(0);

  // the bridge only sees bytes copied out of the source window
  source[1] = 7;
  expect([...(received[0].buffer as Uint8Array)]).toEqual([1, 2]);
});

test("reports a failed direct request as a bridge error", async () => {
  state.failure = "Audio downloader. SABR config is unavailable";
  const env = installTopPage();

  await expect(collect()).rejects.toThrow(
    "Audio downloader. SABR config is unavailable",
  );

  const responses = env.responses();
  expect(kindOf(responses[0] as AnyMessage)).toBe("progress");
  const error = responses.find((message) => message.error) as AnyMessage;
  expect(error.error).toBe("Audio downloader. SABR config is unavailable");
  expect(error.isAborted).toBe(false);
});
