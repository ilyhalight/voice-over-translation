import { describe, expect, test } from "vitest";

import { isAdMarkerElement, isInsideAdMarker } from "../src/utils/adMarkers";
import { createElement } from "./helpers/dom";

// Reported X/Twitter app shell frame: `banner` only appears inside a CSS custom
// property name (`--x-cookie-banner-clearance`), not as a class semantics.
const X_APP_FRAME_CLASS =
  "group/app-frame mx-auto flex min-h-(--x-page-height) w-full flex-col " +
  "ps-(--safe-area-start) pe-(--safe-area-end) " +
  "pb-[max(0px,calc(var(--x-cookie-banner-clearance)-var(--safe-area-bottom)))] " +
  "[--x-main-column-width:600px] [--x-sidebar-wide:0] " +
  "has-[[data-bottom-bar]]:pb-[max(0px,calc(max(var(--x-bottom-bar-offset)," +
  "var(--x-cookie-banner-clearance))-var(--safe-area-bottom)))] " +
  "xl:[--x-sidebar-wide:1] max-w-[1024px] has-[[data-theater-mode]]:max-w-none " +
  "xl:max-w-[1280px]";

describe("isAdMarkerElement", () => {
  test("ignores X app frame whose classes hold CSS custom properties", () => {
    expect(isAdMarkerElement(createElement({ class: X_APP_FRAME_CLASS }))).toBe(
      false,
    );
  });

  test("ignores keywords that only appear inside Tailwind arbitrary values", () => {
    const frame = createElement({
      class:
        "[--x-cookie-banner-clearance:0px] p-[calc(var(--x-promo-width)+1px)]",
    });

    expect(isAdMarkerElement(frame)).toBe(false);
  });

  test.each([
    ["class", "ad-container"],
    ["class", "ytp-ad-module advertisement"],
    ["class", "promoted-tweet"],
    ["class", "preroll-video"],
    ["class", "commercial-break"],
    ["class", "promo-bar"],
    ["id", "banner-ad"],
    ["title", "Sponsored video"],
    ["title", "Advertisement"],
  ])("detects real ad marker in %s", (attr, value) => {
    expect(isAdMarkerElement(createElement({ [attr]: value }))).toBe(true);
  });

  test("keeps detecting ad markers next to styling payload", () => {
    const adFrame = createElement({
      class: "pb-[calc(var(--x-cookie-banner-clearance)+1px)] sponsored-video",
    });

    expect(isAdMarkerElement(adFrame)).toBe(true);
  });
});

describe("isInsideAdMarker", () => {
  test("does not flag videos nested in the X app frame", () => {
    const appFrame = createElement({ class: X_APP_FRAME_CLASS });
    const column = createElement({ class: "r-1ye8kvj r-13awgt0" }, appFrame);
    const video = createElement({}, column);

    expect(isAdMarkerElement(video)).toBe(false);
    expect(isInsideAdMarker(video)).toBe(false);
  });

  test("flags videos nested in ad containers", () => {
    const adContainer = createElement({ class: "video-ad-container" });
    const wrapper = createElement({}, adContainer);
    const video = createElement({}, wrapper);

    expect(isInsideAdMarker(video)).toBe(true);
  });

  test("walks ancestors only, not descendants", () => {
    const video = createElement({});
    createElement({ class: "ad-container" }, video);

    expect(isInsideAdMarker(video)).toBe(false);
  });
});
