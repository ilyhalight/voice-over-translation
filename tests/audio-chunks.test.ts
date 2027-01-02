import { expect, test } from "vitest";
import {
  AudioChunkBatcher,
  toLocalUint8Array,
} from "../src/audioDownloader/core/chunks";

const bytes = (...values: number[]) => new Uint8Array(values);

test("keeps a short stream body as the final chunk", () => {
  const batcher = new AudioChunkBatcher(4);

  expect(batcher.push(bytes(1, 2))).toBeUndefined();
  expect(batcher.flushTail()).toBeUndefined();

  expect([...(batcher.readyChunk as Uint8Array)]).toEqual([1, 2]);
  expect(batcher.bufferedSize).toBe(0);
});

test("emits the previous chunk when the next one completes", () => {
  const batcher = new AudioChunkBatcher(4);

  expect(batcher.push(bytes(1, 2))).toBeUndefined();
  expect(batcher.push(bytes(3, 4))).toBeUndefined();
  expect([...(batcher.readyChunk as Uint8Array)]).toEqual([1, 2, 3, 4]);

  expect(batcher.push(bytes(5, 6))).toBeUndefined();
  expect([...(batcher.push(bytes(7, 8)) as Uint8Array)]).toEqual([1, 2, 3, 4]);
  expect([...(batcher.readyChunk as Uint8Array)]).toEqual([5, 6, 7, 8]);
  expect(batcher.flushTail()).toBeUndefined();
});

test("flushes a tail behind the ready chunk", () => {
  const batcher = new AudioChunkBatcher(4);

  batcher.push(bytes(1, 2, 3, 4));
  batcher.push(bytes(9));
  expect(batcher.bufferedSize).toBe(1);

  expect([...(batcher.flushTail() as Uint8Array)]).toEqual([1, 2, 3, 4]);
  expect([...(batcher.readyChunk as Uint8Array)]).toEqual([9]);
  expect(batcher.bufferedSize).toBe(0);
});

test("splits an oversized read into minChunkSize pieces", () => {
  const batcher = new AudioChunkBatcher(4);
  const read = bytes(1, 2, 3, 4, 5, 6, 7, 8, 9);
  const emitted: Uint8Array[] = [];

  let offset = 0;
  while (offset < read.byteLength) {
    const take = Math.min(4 - batcher.bufferedSize, read.byteLength - offset);
    const ready = batcher.push(read.subarray(offset, offset + take));
    offset += take;
    if (ready) emitted.push(ready);
  }
  const tail = batcher.flushTail();
  if (tail) emitted.push(tail);

  expect(emitted.map((chunk) => [...chunk])).toEqual([
    [1, 2, 3, 4],
    [5, 6, 7, 8],
  ]);
  expect([...(batcher.readyChunk as Uint8Array)]).toEqual([9]);
});

test("an empty stream leaves nothing to emit", () => {
  const batcher = new AudioChunkBatcher(1024);

  expect(batcher.flushTail()).toBeUndefined();
  expect(batcher.readyChunk).toBeNull();
  expect(batcher.bufferedSize).toBe(0);
});

test("toLocalUint8Array copies a view window into its own buffer", () => {
  const backing = new Uint8Array([9, 1, 2, 3, 9]);
  const view = backing.subarray(1, 4);

  const local = toLocalUint8Array(view);

  expect([...local]).toEqual([1, 2, 3]);
  expect(local).not.toBe(view);
  expect(local.buffer).not.toBe(backing.buffer);

  backing[1] = 7;
  expect([...local]).toEqual([1, 2, 3]);
  expect([...toLocalUint8Array(local.buffer)]).toEqual([1, 2, 3]);
});
