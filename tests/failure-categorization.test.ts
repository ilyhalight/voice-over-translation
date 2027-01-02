import { describe, expect, test } from "vitest";
import {
  AudioTrackSelectionError,
  categorizeFailure,
} from "../src/utils/errors";

describe("categorizeFailure", () => {
  test("generic TypeError returns error name", () => {
    expect(categorizeFailure(new TypeError("something broken"))).toBe(
      "TypeError",
    );
  });

  test("network failures", () => {
    expect(categorizeFailure(new TypeError("Failed to fetch"))).toBe("network");
  });

  test("status extraction", () => {
    expect(categorizeFailure(new Error("player request failed (403)"))).toBe(
      "status:403",
    );
    expect(categorizeFailure({ status: 404 })).toBe("status:404");
    expect(categorizeFailure({ status: 200 })).toBe("unknown");
    expect(
      categorizeFailure(new Error("Audio format (140) not available")),
    ).not.toBe("status:140");
  });

  test("timeout and stall messages", () => {
    expect(categorizeFailure(new Error("timed out"))).toBe("timeout");
    expect(categorizeFailure(new Error("stall"))).toBe("timeout");
    expect(categorizeFailure(new Error("stalled"))).toBe("timeout");
    expect(categorizeFailure(new Error("stalling"))).toBe("timeout");
    expect(categorizeFailure(new Error("time: out of memory"))).not.toBe(
      "timeout",
    );
  });

  test("a failed track selection is not a language category", () => {
    expect(
      categorizeFailure(
        new AudioTrackSelectionError("selection failed", {
          cause: new Error("network timeout"),
        }),
      ),
    ).toBe("timeout");
    expect(
      categorizeFailure(
        new AudioTrackSelectionError("SABR audio track lookup timed out"),
      ),
    ).toBe("timeout");
    expect(
      categorizeFailure(
        new Error(
          "Audio downloader. SABR audio track lookup timed out after 8000ms",
        ),
      ),
    ).toBe("timeout");
    expect(
      categorizeFailure(
        new Error(
          "Audio downloader. web ABR returned no direct audio-only formats",
        ),
      ),
    ).toBe("unknown");
  });

  test("challenge solver failures are not reclassified by their tail", () => {
    expect(
      categorizeFailure(
        new Error(
          "Audio downloader. YouTube challenge solve failed (no solutions: TypeError: Failed to fetch 'https://x/y')",
        ),
      ),
    ).toBe("challenge");
    expect(
      categorizeFailure(new Error("Unexpected YouTube player structure")),
    ).toBe("challenge");
  });

  test("plain network and timeout failures keep their category", () => {
    expect(
      categorizeFailure(
        new Error("Audio downloader. all clients failed", {
          cause: new Error("Failed to fetch"),
        }),
      ),
    ).toBe("network");
    expect(
      categorizeFailure(
        new Error("Audio downloader. all clients failed", {
          cause: new Error("timed out"),
        }),
      ),
    ).toBe("timeout");
  });

  test("plain missing audio track stays no_audio_track", () => {
    expect(
      categorizeFailure(
        new Error("Audio downloader. SABR has no audio track to play"),
      ),
    ).toBe("no_audio_track");
    expect(
      categorizeFailure(
        new Error(
          "Audio downloader. SABR found no VOT-supported audio track (requested: en, available: ru.3)",
        ),
      ),
    ).toBe("no_audio_track");
  });

  test("VOTJSError handling", () => {
    expect(
      categorizeFailure(
        Object.assign(new Error("audio request failed"), {
          name: "VOTJSError",
          data: { data: "network error" },
        }),
      ),
    ).toBe("network");
    expect(
      categorizeFailure(
        Object.assign(new Error("audio request failed"), {
          name: "VOTJSError",
        }),
      ),
    ).toBe("VOTJSError");
  });

  test("abort handling", () => {
    expect(categorizeFailure(new DOMException("aborted", "AbortError"))).toBe(
      "abort",
    );
    expect(
      categorizeFailure(
        Object.assign(new Error("aborted"), {
          code: 1,
          name: "MediaError",
        }),
      ),
    ).toBe("abort");
    expect(categorizeFailure({ code: 1 })).not.toBe("abort");
  });

  test("name sanitization and unknown fallback", () => {
    expect(categorizeFailure(null)).toBe("unknown");
    expect(categorizeFailure(undefined)).toBe("unknown");
    expect(categorizeFailure(new Error("unmatched message"))).toBe("unknown");
    expect(
      categorizeFailure(
        Object.assign(new Error("x"), { name: "A".repeat(100) }),
      ),
    ).toBe("unknown");
  });
});
