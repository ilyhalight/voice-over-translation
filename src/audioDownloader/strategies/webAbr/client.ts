import type { AudioChunk } from "#audioDownloader/core/chunks.ts";
import {
  downloadMediaRanges,
  probeContentLength,
} from "#audioDownloader/strategies/webAbr/media.ts";
import { resolveWebEmbeddedFormatUrl } from "#audioDownloader/youtube/challenges.ts";
import {
  fetchTvConfig,
  getConfigValue,
  getPageExperimentFlags,
  getPlayerUrl,
  resolveYtcfg,
} from "#audioDownloader/youtube/config.ts";
import {
  buildMobilePlayerRequest,
  buildTvDowngradedPlayerRequest,
  buildWebCreatorPlayerRequest,
  buildWebEmbeddedPlayerRequest,
  buildWebPlayerRequest,
  MOBILE_PLAYER_CLIENTS,
  postInnertubePlayer,
} from "#audioDownloader/youtube/innertube.ts";
import type {
  WebAbrWindow,
  WebEmbeddedFormat,
} from "#audioDownloader/youtube/player.ts";
import {
  mintPagePoToken,
  selectGvsPoTokenBinding,
} from "#audioDownloader/youtube/poToken.ts";
import {
  audioLanguageMatches,
  getYoutubeAudioFormatLanguage as getAudioFormatLanguage,
  getPlayerFormats,
  hasOnlyUnsupportedAudioLanguages,
  hasRequestedAudioLanguage,
  isDrcAudioFormat,
  isSupportedDownloadLanguage,
  normalizeAudioLanguageTag as normalizeAudioLanguage,
  normalizeYouTubeAudioLanguage,
  preferredYouTubeAudioFormats,
  resolveYouTubeAudioPreference,
  resolveYouTubeDownloadLanguage,
  sameYouTubeAudioTrack,
  selectSmallestAudioFormat,
  selectYouTubeAudioFormat,
} from "#audioDownloader/youtube/selection.ts";
import { resolveYouTubeSessionAuth } from "#audioDownloader/youtube/session.ts";
import {
  getActiveYouTubeAudioTrack,
  getAvailableYouTubeAudioTrackLanguages,
  getCurrentAudioTrackContext,
} from "#audioDownloader/youtube/tracks.ts";
import { createTimeoutSignal } from "#utils/abort.ts";
import debug from "#utils/debug.ts";
import { toErrorMessage } from "#utils/errors.ts";
import { toPrimitiveString } from "#utils/text.ts";

export function selectWebEmbeddedAudioFormat(
  formats: WebEmbeddedFormat[],
  requestedLanguage?: string,
): WebEmbeddedFormat {
  const withUrl = formats.filter(
    ({ url, signatureCipher }) =>
      typeof url === "string" || typeof signatureCipher === "string",
  );
  const audioOnly = withUrl.filter(
    ({ mimeType }) =>
      mimeType?.includes("audio/") && !mimeType?.includes("video/"),
  );

  // If VOT explicitly selected a source language, prefer that YouTube audio
  // track. BCP-47 variants are matched by exact tag first, then base language.
  const normalizedRequestedLanguage = normalizeAudioLanguage(requestedLanguage);
  const exactLanguageCandidates =
    normalizedRequestedLanguage && normalizedRequestedLanguage !== "auto"
      ? audioOnly.filter(
          (format) =>
            getAudioFormatLanguage(format) === normalizedRequestedLanguage,
        )
      : [];
  let requestedLanguageCandidates = exactLanguageCandidates;
  if (
    requestedLanguageCandidates.length === 0 &&
    normalizedRequestedLanguage &&
    normalizedRequestedLanguage !== "auto"
  ) {
    requestedLanguageCandidates = audioOnly.filter((format) =>
      audioLanguageMatches(
        getAudioFormatLanguage(format),
        normalizedRequestedLanguage,
      ),
    );
  }

  const hasRequested = requestedLanguageCandidates.length > 0;
  const trackCandidates = preferredYouTubeAudioFormats(
    hasRequested ? requestedLanguageCandidates : audioOnly,
    resolveYouTubeAudioPreference(
      formats,
      undefined,
      hasRequested ? normalizedRequestedLanguage : "",
    ),
  );
  const nonDrcCandidates = trackCandidates.filter(
    (format) => !isDrcAudioFormat(format),
  );
  const selected = selectSmallestAudioFormat(
    nonDrcCandidates.length > 0 ? nonDrcCandidates : trackCandidates,
  );

  if (!selected) {
    throw new Error(
      "Audio downloader. web ABR returned no direct audio-only formats",
    );
  }

  return selected;
}

export async function* getWebAbrAudioChunks(
  targetWindow: WebAbrWindow,
  videoId: string,
  signal: AbortSignal,
  sourceLanguage?: string,
): AsyncGenerator<AudioChunk> {
  signal.throwIfAborted();
  const config = await resolveYtcfg(targetWindow, signal);
  const apiKey = getConfigValue(config, "INNERTUBE_API_KEY");
  if (typeof apiKey !== "string") {
    throw new TypeError("Audio downloader. web ABR config is unavailable");
  }

  const playerCodes = new Map<string, Promise<string>>();
  const fetchPlayerCode = (
    url = getPlayerUrl(config),
    parentSignal = signal,
  ) => {
    if (!url) return Promise.resolve(undefined);
    let code = playerCodes.get(url);
    if (!code) {
      const timeout = createTimeoutSignal(15_000, parentSignal);
      code = targetWindow
        .fetch(url, { signal: timeout.signal })
        .then(async (response) => {
          if (!response.ok) {
            throw new Error(
              `Audio downloader. YouTube player request failed (${response.status})`,
            );
          }
          return await response.text();
        })
        .catch((error) => {
          playerCodes.delete(url);
          throw error;
        })
        .finally(timeout.cleanup);
      playerCodes.set(url, code);
    }
    return code;
  };
  let sts = Number(getConfigValue(config, "STS"));
  if (Number.isNaN(sts) || sts <= 0) {
    try {
      sts = Number(
        (await fetchPlayerCode())?.match(
          /(?:signatureTimestamp|sts)\s*:\s*(\d{5})/,
        )?.[1],
      );
    } catch (error) {
      signal.throwIfAborted();
      debug.log("Audio downloader. optional signature timestamp unavailable", {
        videoId,
        error: toErrorMessage(error),
      });
    }
  }
  const context = getConfigValue(config, "INNERTUBE_CONTEXT") as
    | { client?: Record<string, unknown> }
    | undefined;
  const clientVersion = toPrimitiveString(
    getConfigValue(config, "INNERTUBE_CLIENT_VERSION") ??
      context?.client?.clientVersion,
  );
  const visitorData =
    context?.client?.visitorData ?? getConfigValue(config, "VISITOR_DATA");
  const dataSyncId = getConfigValue(config, "DATASYNC_ID");
  // Prefer guest playback, but keep the current YouTube session as a fallback
  // for videos that YouTube itself exposes only to the signed-in account.
  const authenticatedAuth = await resolveYouTubeSessionAuth(
    targetWindow,
    config,
  );
  const { authorization, sessionIndex, delegatedSessionId } = authenticatedAuth;
  const loggedIn = getConfigValue(config, "LOGGED_IN") === true;
  const pageExperimentFlags = getPageExperimentFlags(config);
  debug.log("Audio downloader. player auth state", {
    videoId,
    host: targetWindow.location.hostname,
    anonymousFirst: true,
    hasAuthorization: Boolean(authorization),
    sessionIndex: sessionIndex ?? "none",
    hasDelegatedSession: Boolean(delegatedSessionId),
    loggedIn,
  });
  let lastError: unknown;
  let emitted = false;
  let loginRequiredSeen = false;
  let mediaError: unknown;
  // the language a client actually tried to download
  let attemptedLanguage: string | undefined;
  const currentPlayer = targetWindow.ytInitialPlayerResponse;
  const pageFormats = getCurrentAudioTrackContext(targetWindow, videoId);
  const trackContext = [...pageFormats];
  const activeTrack = getActiveYouTubeAudioTrack(targetWindow, videoId);
  const runtimeLanguages = getAvailableYouTubeAudioTrackLanguages(
    targetWindow,
    videoId,
  );
  const requestedLanguage = normalizeYouTubeAudioLanguage(sourceLanguage);
  const evidence = { activeTrack, runtimeLanguages };
  // Only the watch page can name a substitute before a client responds: its
  // inventory, the active track and the runtime list are the whole video.
  const pageLanguage = resolveYouTubeDownloadLanguage(
    pageFormats,
    requestedLanguage,
    evidence,
  );
  // a client response may still report the requested track the watch page
  // omitted, so substitution stops as soon as any of them sees it
  const downloadLanguage = () =>
    pageLanguage === requestedLanguage ||
    hasRequestedAudioLanguage(trackContext, requestedLanguage, activeTrack)
      ? requestedLanguage
      : // a later client can name a supported track the page left out
        resolveYouTubeDownloadLanguage(
          trackContext,
          requestedLanguage,
          evidence,
        );
  // a client that can only offer a substitute waits until every client had the
  // chance to provide the requested language
  const deferred: {
    formats: WebEmbeddedFormat[];
    controller: AbortController;
    start: (
      language: string,
      stopAcquisition: () => void,
    ) => AsyncGenerator<AudioChunk>;
  }[] = [];
  // a client follows the downloader's abort only while it is in use
  const followSignal = (controller: AbortController) => {
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    return () => signal.removeEventListener("abort", abort);
  };
  // bound client acquisition, not the duration of an acquired track
  const boundAcquisition = (controller: AbortController) => {
    const timer = setTimeout(
      () =>
        controller.abort(
          new Error("Audio downloader. Client acquisition timed out"),
        ),
      45_000,
    );
    return () => clearTimeout(timer);
  };
  const hasCurrentPlayer =
    currentPlayer?.videoDetails?.videoId === videoId &&
    Boolean(
      currentPlayer.streamingData?.adaptiveFormats?.length ||
        currentPlayer.streamingData?.formats?.length,
    );
  for (const name of [
    ...(hasCurrentPlayer ? ["current"] : []),
    "web",
    "ios",
    "android",
    "mweb",
    "web_embedded",
    "tv_downgraded",
    "web_creator",
  ]) {
    signal.throwIfAborted();
    debug.log("Audio downloader. trying player client", {
      videoId,
      client: name,
    });
    const candidateController = new AbortController();
    const detach = followSignal(candidateController);
    const stopAcquisition = boundAcquisition(candidateController);
    const candidateSignal = candidateController.signal;
    const isMobileClient = name in MOBILE_PLAYER_CLIENTS;
    try {
      const fetchedConfig =
        name === "tv_downgraded"
          ? await fetchTvConfig(targetWindow, candidateSignal, videoId)
          : undefined;
      const options = {
        visitorData: fetchedConfig?.visitorData ?? visitorData,
        signatureTimestamp: fetchedConfig?.signatureTimestamp ?? sts,
        clientVersion: fetchedConfig?.clientVersion,
      };
      // Studio cannot be fetched from the embed realm without CORS permission.
      let candidateBody: Record<string, unknown>;
      switch (name) {
        case "web_embedded":
          candidateBody = buildWebEmbeddedPlayerRequest(config, videoId, sts);
          break;
        case "tv_downgraded":
          candidateBody = buildTvDowngradedPlayerRequest(videoId, options);
          break;
        case "current":
        case "web":
          candidateBody = buildWebPlayerRequest(config, videoId, sts);
          break;
        case "ios":
        case "android":
        case "mweb":
          candidateBody = buildMobilePlayerRequest(config, videoId, name, sts);
          break;
        default:
          candidateBody = buildWebCreatorPlayerRequest(videoId, options);
      }
      const candidateContext = candidateBody.context as {
        client: Record<string, unknown>;
      };
      if (typeof options.visitorData === "string") {
        candidateContext.client.visitorData = options.visitorData;
      }
      const postPlayer = (authenticated: boolean) =>
        postInnertubePlayer(
          targetWindow,
          candidateSignal,
          fetchedConfig?.apiKey ?? apiKey,
          candidateBody,
          {
            web_embedded: "56",
            tv_downgraded: "7",
            web: "1",
            current: "1",
            web_creator: "62",
            ios: "5",
            android: "3",
            mweb: "2",
          }[name] ?? "62",
          toPrimitiveString(
            candidateContext.client.clientVersion,
            clientVersion,
          ),
          authenticated ? authenticatedAuth : {},
        );
      let usedCurrentPlayer = false;
      const requestPlayer = async (authenticated = false) => {
        const response =
          name === "current" && currentPlayer && !usedCurrentPlayer
            ? currentPlayer
            : await postPlayer(authenticated);
        usedCurrentPlayer = true;
        const status = response.playabilityStatus?.status ?? "";
        if (status === "LOGIN_REQUIRED") {
          loginRequiredSeen = true;
        }
        if (
          !authenticated &&
          authorization &&
          !isMobileClient &&
          /LOGIN_REQUIRED|AGE_CHECK_REQUIRED|CONTENT_CHECK_REQUIRED/.test(
            status,
          )
        ) {
          debug.log("Audio downloader. retrying player with YouTube session", {
            videoId,
            client: name,
            status,
          });
          return { response: await postPlayer(true), authenticated: true };
        }
        return { response, authenticated };
      };
      const getCode = () =>
        fetchPlayerCode(fetchedConfig?.playerUrl, candidateSignal);
      const initialPlayer = await requestPlayer();
      const playerResponse = initialPlayer.response;
      const requestAuthenticated = initialPlayer.authenticated;
      const formats = getPlayerFormats(playerResponse);
      if (playerResponse !== currentPlayer) trackContext.push(...formats);
      if (!formats.length) {
        const status = playerResponse.playabilityStatus;
        throw new Error(
          `Audio downloader. ${name} ${status?.status ?? "failed"}: ${
            status?.reason ?? status?.messages?.join(" ") ?? "no streaming data"
          }`,
        );
      }
      // AudioChunk has no container metadata or demux stage: never label muxed/video bytes as audio.
      const directFormats = formats.filter((entry) =>
        Boolean(entry.url?.trim() || entry.signatureCipher?.trim()),
      );
      // a generator, so a client kept for a substitute still downloads from the
      // formats it already returned
      const start = async function* (
        language: string,
        stopAcquisition: () => void,
      ): AsyncGenerator<AudioChunk> {
        let mediaFailure: unknown;
        const format = selectYouTubeAudioFormat(directFormats, {
          requestedLanguage: language,
          trackContext,
          activeTrack,
        });
        if (!format) {
          throw new Error(
            "Audio downloader. web ABR returned no direct audio-only formats",
          );
        }
        attemptedLanguage = language;
        const fetchedFlags = fetchedConfig?.experimentFlags;
        const poTokenBinding = selectGvsPoTokenBinding(videoId, {
          loggedIn: requestAuthenticated,
          dataSyncId:
            playerResponse.responseContext?.mainAppWebResponseContext
              ?.datasyncId ||
            dataSyncId ||
            fetchedConfig?.dataSyncId,
          visitorData: candidateContext.client.visitorData ?? visitorData,
          experimentFlags: fetchedFlags?.length
            ? fetchedFlags
            : pageExperimentFlags,
        });
        let poToken: Promise<string | undefined> | undefined;
        const authorizeUrl = async (streamUrl: string) => {
          const url = new URL(streamUrl);
          if (
            name !== "ios" &&
            name !== "android" &&
            !url.searchParams.has("pot") &&
            poTokenBinding
          ) {
            poToken ??= mintPagePoToken(
              targetWindow,
              poTokenBinding.value,
              candidateSignal,
            );
            const token = await poToken;
            if (token) url.searchParams.set("pot", token);
          }
          return url.toString();
        };
        for await (const solvedUrl of resolveWebEmbeddedFormatUrl(
          targetWindow,
          format,
          getCode,
          candidateSignal,
        )) {
          try {
            const streamUrl = await authorizeUrl(solvedUrl);
            const contentLength =
              Number(format.contentLength) ||
              (await probeContentLength(
                targetWindow,
                streamUrl,
                candidateSignal,
              ));
            const refreshUrl = async () => {
              const refreshedPlayer = await requestPlayer(requestAuthenticated);
              const refreshedFormats = getPlayerFormats(
                refreshedPlayer.response,
              );
              trackContext.push(...refreshedFormats);
              const refreshed = selectYouTubeAudioFormat(
                refreshedFormats.filter(
                  (entry) =>
                    entry.itag === format.itag &&
                    entry.mimeType === format.mimeType &&
                    Number(entry.contentLength) === contentLength &&
                    entry.lastModified === format.lastModified &&
                    Boolean(
                      entry.url?.trim() || entry.signatureCipher?.trim(),
                    ) &&
                    sameYouTubeAudioTrack(format, entry),
                ),
                {
                  requestedLanguage: language,
                  trackContext,
                  activeTrack,
                },
              );
              if (!refreshed)
                throw new Error(
                  "Audio downloader. Refreshed audio format changed",
                );
              const urls = resolveWebEmbeddedFormatUrl(
                targetWindow,
                refreshed,
                getCode,
                candidateSignal,
              );
              try {
                const next = await urls.next();
                if (!next.done) return await authorizeUrl(next.value);
              } finally {
                await urls.return(undefined);
              }
              throw new Error(
                "Audio downloader. Refreshed audio URL unavailable",
              );
            };
            // Bound client acquisition, not the duration of a successfully acquired track.
            candidateSignal.throwIfAborted();
            stopAcquisition();
            for await (const chunk of downloadMediaRanges(
              targetWindow,
              streamUrl,
              contentLength,
              candidateSignal,
              refreshUrl,
            )) {
              emitted = true;
              yield chunk;
            }
            return;
          } catch (error) {
            signal.throwIfAborted();
            if (emitted) throw error;
            mediaFailure = error;
            mediaError = error;
            // Nothing escaped this candidate: try another solve or client from byte zero.
          }
        }
        // no solve produced audio, so this client failed as a whole
        throw (
          mediaFailure ??
          new Error("Audio downloader. web ABR returned no playable audio URL")
        );
      };
      if (!hasRequestedAudioLanguage(directFormats, requestedLanguage)) {
        const substitute = resolveYouTubeDownloadLanguage(
          trackContext,
          requestedLanguage,
          evidence,
        );
        // a supported track the page already named is downloaded at once; a
        // substitute, or an unsupported track auto would only play as a last
        // resort, waits for a client that knows a better one
        if (
          (substitute !== requestedLanguage &&
            hasRequestedAudioLanguage(directFormats, substitute) &&
            (pageLanguage === requestedLanguage ||
              !isSupportedDownloadLanguage(substitute))) ||
          (!requestedLanguage &&
            !substitute &&
            hasOnlyUnsupportedAudioLanguages(directFormats))
        ) {
          deferred.push({
            formats: directFormats,
            controller: candidateController,
            start,
          });
          continue;
        }
      }
      yield* start(downloadLanguage(), stopAcquisition);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof Error &&
        error.message === "YOUTUBE_SIGN_IN_SUGGESTED"
      ) {
        loginRequiredSeen = true;
      }
      if (emitted) throw error;
      debug.log("Audio downloader. player client format failed", {
        videoId,
        client: name,
        error: toErrorMessage(error),
      });
      lastError = error;
    } finally {
      stopAcquisition();
      detach();
    }
  }
  // no client provided the requested language, so the track the combined
  // inventory confirms is downloaded from a client that returned it
  const substitute = attemptedLanguage
    ? requestedLanguage
    : resolveYouTubeDownloadLanguage(trackContext, requestedLanguage, evidence);
  const candidates =
    substitute === requestedLanguage && requestedLanguage ? [] : deferred;
  // auto kept an unsupported track, which is only the native choice to play
  const language = substitute === requestedLanguage ? "" : substitute;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    // only the formats a client returned can prove it offers that track
    if (language && !hasRequestedAudioLanguage(candidate.formats, language))
      continue;
    // that track is the download target from now on
    attemptedLanguage = language;
    const detach = followSignal(candidate.controller);
    const stopAcquisition = boundAcquisition(candidate.controller);
    try {
      yield* candidate.start(language, stopAcquisition);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (emitted) throw error;
      lastError = error;
    } finally {
      stopAcquisition();
      detach();
    }
  }
  const cause = mediaError ?? lastError;
  let fallbackError =
    cause instanceof Error
      ? cause
      : new Error("Audio downloader. no playable audio formats");
  if (loginRequiredSeen && !authorization) {
    fallbackError = new Error("YOUTUBE_SIGN_IN_SUGGESTED", { cause });
  } else if (/LOGIN_REQUIRED|UNPLAYABLE/.test(fallbackError.message)) {
    fallbackError = new Error(
      `${fallbackError.message}. ${authorization ? "Anonymous playback and the available signed-in YouTube session were both unable" : "Anonymous playback was unable"} to provide a playable audio stream`,
      { cause: fallbackError },
    );
  }
  throw fallbackError;
}
