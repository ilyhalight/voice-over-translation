import { concatenateChunks } from "googlevideo/utils";

export type AudioChunk = {
  buffer: Uint8Array;
  isLastChunk: boolean;
};

// copy into the current realm; typed arrays from another compartment don't
// always survive structured cloning with their bytes intact
export function toLocalUint8Array(
  source: ArrayBuffer | ArrayBufferView,
): Uint8Array {
  const view = ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
  return view.slice();
}

// groups stream bytes into minChunkSize pieces while keeping one piece pending,
// so a caller can only mark the real tail as the final chunk
export class AudioChunkBatcher {
  private pending: Uint8Array[] = [];
  private pendingSize = 0;
  private ready: Uint8Array | null = null;

  constructor(private readonly minChunkSize: number) {}

  get bufferedSize(): number {
    return this.pendingSize;
  }

  get readyChunk(): Uint8Array | null {
    return this.ready;
  }

  // returns the previous ready chunk once enough bytes accumulated for a new one
  push(bytes: Uint8Array): Uint8Array | undefined {
    this.pending.push(bytes);
    this.pendingSize += bytes.byteLength;
    if (this.pendingSize < this.minChunkSize) return;
    return this.complete(concatenateChunks(this.pending));
  }

  // flushes the remaining bytes as a chunk; returns the previous ready chunk
  flushTail(): Uint8Array | undefined {
    if (this.pendingSize < 1) return;
    return this.complete(concatenateChunks(this.pending));
  }

  private complete(next: Uint8Array): Uint8Array | undefined {
    this.pending = [];
    this.pendingSize = 0;
    const previous = this.ready;
    this.ready = next;
    return previous ?? undefined;
  }
}
