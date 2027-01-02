import { VOTJSError } from "@vot.js/core/client";
import { VideoTranslationStatus } from "@vot.js/core/types/providers/yandex";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
  getTranslationServerErrorMessage,
  isTranslationAuthError,
  mapVotClientErrorForUi,
} from "#core/translation/errors.ts";
import { localizationProvider } from "#localization/provider.ts";
import VOTLocalizedError from "../src/VOTLocalizedError";

// mirrors @vot.js/core: SESSION_REQUIRED is thrown as VOTJSError with the decoded response as data
function makeSessionRequiredError() {
  return new VOTJSError(
    "Yandex auth required to translate video. See docs for more info",
    { status: VideoTranslationStatus.SESSION_REQUIRED },
  );
}

function localizedKey(value: unknown): string | undefined {
  return value instanceof VOTLocalizedError
    ? value.unlocalizedMessage
    : undefined;
}

describe("isTranslationAuthError", () => {
  test("detects session_required in the nested data of a real VOTJSError", () => {
    expect(isTranslationAuthError(makeSessionRequiredError())).toBe(true);
  });

  test("a root-level status alone is not an auth error", () => {
    expect(
      isTranslationAuthError({
        status: VideoTranslationStatus.SESSION_REQUIRED,
      }),
    ).toBe(false);
    expect(
      isTranslationAuthError(
        new VOTJSError("some failure", {
          status: VideoTranslationStatus.FAILED,
        }),
      ),
    ).toBe(false);
  });
});

describe("mapVotClientErrorForUi", () => {
  // VOTLocalizedError resolves messages through the provider, which is not
  // initialized in unit tests, so feed it the bundled locale
  const originalLocale = localizationProvider.locale;

  beforeAll(() => {
    localizationProvider.locale = localizationProvider.defaultLocale;
  });

  afterAll(() => {
    localizationProvider.locale = originalLocale;
  });

  test("picks the token message from hasAccountToken", () => {
    expect(
      localizedKey(mapVotClientErrorForUi(makeSessionRequiredError())),
    ).toBe("VOTAccountRequired");
    expect(
      localizedKey(mapVotClientErrorForUi(makeSessionRequiredError(), true)),
    ).toBe("VOTYandexTokenExpired");
  });

  test("keeps server message and other cases untouched", () => {
    const refusal = new VOTJSError("Yandex couldn't translate video", {
      message: "too many requests",
    });
    expect(mapVotClientErrorForUi(refusal)).toBe(refusal);
    expect(getTranslationServerErrorMessage(refusal)).toBe("too many requests");

    const transport = new VOTJSError("Failed to request video translation");
    expect(localizedKey(mapVotClientErrorForUi(transport))).toBe(
      "requestTranslationFailed",
    );

    const plain = new Error("boom");
    expect(mapVotClientErrorForUi(plain)).toBe(plain);
  });
});
