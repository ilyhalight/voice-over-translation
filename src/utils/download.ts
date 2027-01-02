import { isAbortError } from "#utils/errors.ts";
import { clamp } from "#utils/number.ts";

const DEFAULT_OBJECT_URL_REVOKE_DELAY_MS = 30_000;
const ASCII_CONTROL_CHARS_RE = /\p{Cc}/gu;
const INVALID_FILENAME_CHARS_RE = /[\\/:*?"'<>|]+/g;
const URL_PROTOCOL_RE = /^https?:\/\//i;
const MULTIPLE_DASHES_RE = /-{2,}/g;
const FILENAME_EDGE_WHITESPACE_RE = /^\s$/u;

const isFilenameEdgeChar = (char: string): boolean =>
  char === "." || char === "-" || FILENAME_EDGE_WHITESPACE_RE.test(char);

const trimFilenameEdgeChars = (value: string): string => {
  let startIndex = 0;
  let endIndex = value.length;

  while (startIndex < endIndex && isFilenameEdgeChar(value[startIndex])) {
    startIndex += 1;
  }
  while (endIndex > startIndex && isFilenameEdgeChar(value[endIndex - 1])) {
    endIndex -= 1;
  }

  return value.slice(startIndex, endIndex);
};

type NavigatorWithShare = Navigator & {
  canShare?: (data?: ShareData) => boolean;
};
type DownloadFileWritable = {
  write: (data: Blob) => Promise<void> | void;
  close: () => Promise<void> | void;
};

export type DownloadFileHandle = {
  createWritable: () => Promise<DownloadFileWritable>;
};
export type DownloadBlobOptions = {
  fileHandle?: DownloadFileHandle | null;
  preferShare?: boolean;
};

function getDateFallbackFilename(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function stripAsciiControlChars(value: string): string {
  return value.replace(ASCII_CONTROL_CHARS_RE, "");
}

function toUint32BE(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function toSynchsafeInt(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 21) & 0x7f,
    (value >>> 14) & 0x7f,
    (value >>> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function createTitleId3Tag(title: string): Uint8Array {
  const titleBytes = new TextEncoder().encode(title);
  const frameData = new Uint8Array(titleBytes.length + 1);
  frameData[0] = 0x03; // UTF-8
  frameData.set(titleBytes, 1);

  const frame = new Uint8Array(10 + frameData.length);
  frame.set([0x54, 0x49, 0x54, 0x32], 0); // TIT2
  frame.set(toUint32BE(frameData.length), 4);
  frame.set(frameData, 10);

  const tag = new Uint8Array(10 + frame.length);
  tag.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00], 0); // ID3v2.3
  tag.set(toSynchsafeInt(frame.length), 6);
  tag.set(frame, 10);
  return tag;
}

async function readResponseChunks(
  res: Response,
  onProgress: (progress: number) => void,
): Promise<Uint8Array[]> {
  if (!res.body) return [];

  const total = Number(res.headers.get("Content-Length") ?? 0);
  // ReadableStream async iteration is unavailable in Chrome 106.
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;

    chunks.push(value);
    loaded += value.byteLength;
    if (total > 0) {
      onProgress(clamp(Math.round((loaded / total) * 100)));
    }
  }

  return chunks;
}

async function writeBlobToHandle(
  handle: DownloadFileHandle,
  blob: Blob,
): Promise<boolean> {
  try {
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return true;
  } catch {
    return false;
  }
}

async function shareBlob(
  blob: Blob,
  filename: string,
): Promise<"shared" | "unsupported" | "error"> {
  const nav =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as NavigatorWithShare);
  if (!nav?.share || typeof File === "undefined") {
    return "unsupported";
  }

  let file: File;
  try {
    file = new File([blob], filename, {
      type: blob.type || "application/octet-stream",
    });
  } catch {
    return "unsupported";
  }

  if (typeof nav.canShare === "function" && !nav.canShare({ files: [file] })) {
    return "unsupported";
  }

  try {
    await nav.share({ files: [file], title: filename });
    return "shared";
  } catch (err) {
    if (isAbortError(err)) {
      // Treat user cancellation as a completed interaction.
      return "shared";
    }

    return "error";
  }
}

type DownloadAnchorOptions = {
  stopPropagation?: boolean;
};

export function clickDownloadAnchor(
  href: string,
  filename: string,
  { stopPropagation = true }: DownloadAnchorOptions = {},
): boolean {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  // Cross-origin downloads can ignore `download`; keep navigation off the
  // current tab in that case.
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";

  if (stopPropagation) {
    anchor.addEventListener(
      "click",
      (event) => {
        event.stopPropagation();
      },
      { once: true },
    );
  }

  try {
    (document.body ?? document.documentElement).append(anchor);
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    anchor.remove();
  }
}

function triggerBlobDownload(blob: Blob, filename: string): boolean {
  const url = URL.createObjectURL(blob);
  try {
    return clickDownloadAnchor(url, filename);
  } finally {
    revokeObjectUrlLater(url);
  }
}

/** Downloads binary file with entered filename */
export async function downloadBlob(
  blob: Blob,
  filename: string,
  options: DownloadBlobOptions = {},
): Promise<boolean> {
  if (options.fileHandle) {
    const saved = await writeBlobToHandle(options.fileHandle, blob);
    if (saved) {
      return true;
    }
  }

  if (options.preferShare) {
    const shareResult = await shareBlob(blob, filename);
    if (shareResult === "shared") {
      return true;
    }
  }
  return triggerBlobDownload(blob, filename);
}

function revokeObjectUrlLater(
  url: string,
  delayMs = DEFAULT_OBJECT_URL_REVOKE_DELAY_MS,
): void {
  const safeDelayMs =
    Number.isFinite(delayMs) && delayMs >= 0
      ? delayMs
      : DEFAULT_OBJECT_URL_REVOKE_DELAY_MS;

  globalThis.setTimeout(() => URL.revokeObjectURL(url), safeDelayMs);
}

export function clearFileName(filename: string): string {
  const trimmed = filename.trim();
  if (!trimmed) return getDateFallbackFilename();

  const normalized = stripAsciiControlChars(trimmed)
    .replace(URL_PROTOCOL_RE, "")
    .replace(INVALID_FILENAME_CHARS_RE, "-")
    .replace(MULTIPLE_DASHES_RE, "-");
  const sanitized = trimFilenameEdgeChars(normalized);

  return sanitized || getDateFallbackFilename();
}

/**
 * Downloads a translation file and saves it as an MP3 file with metadata,
 * tracking progress when Content-Length is available.
 */
export async function downloadTranslation(
  res: Response,
  filename: string,
  onProgress: (progress: number) => void = () => {},
  saveOptions: DownloadBlobOptions = {},
) {
  const chunks = await readResponseChunks(res, onProgress);
  onProgress(100);

  const blob = new Blob(
    [createTitleId3Tag(filename), ...chunks] as BlobPart[],
    {
      type: "audio/mpeg",
    },
  );
  return await downloadBlob(blob, `${filename}.mp3`, saveOptions);
}
