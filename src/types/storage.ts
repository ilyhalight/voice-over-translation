import type { ResponseLang } from "@vot.js/shared/types/data";
import type { RawHotkey } from "#modules/hotkeys/types.ts";
import type {
  DetectService,
  TranslateTextService,
} from "#modules/translateText/types.ts";
import type { UpdaterInfoStore } from "#modules/updater/store.ts";
import type { LangOverride } from "../localization/localizationProvider";
import type { QuickAction } from "../ui/quickAction.ts";
import type { LanguageSelectKey } from "./components/select";
import type { Position } from "./components/votButton";
import type { SubtitleFontFamily, SubtitleFormat } from "./subtitles.ts";

export type LocaleStorageKey =
  | "localePhrases"
  | "localeLang"
  | "localeHash"
  | "localeVersion"
  | "localeUpdatedAt"
  | "localeLangOverride";

export const AUTO_SUBTITLE_LANGUAGE_VALUE = "auto" as const;
export const ORIGINAL_SUBTITLE_LANGUAGE_VALUE = "original" as const;

export type SubtitleResponseLanguageMode =
  | typeof AUTO_SUBTITLE_LANGUAGE_VALUE
  | typeof ORIGINAL_SUBTITLE_LANGUAGE_VALUE;
export type ResponseLanguageSubtitles =
  | SubtitleResponseLanguageMode
  | Exclude<LanguageSelectKey, "auto">;

export const storageKeys = [
  "autoTranslate",
  "autoPauseOnTranslate",
  "autoSubtitles",
  "dontTranslateLanguages",
  "dontTranslateByYTMusic",
  "enabledAutoVolume",
  "enabledSmartDucking",
  "autoVolume",
  "smartDuckingStrength",
  "buttonPos",
  "showVideoSlider",
  "syncVolume",
  "syncVolumeRatio",
  "downloadWithName",
  "sendNotifyOnComplete",
  "subtitlesMaxLength",
  "subtitlesSmartLayout",
  "highlightWords",
  "subtitlesFontSize",
  "subtitlesFontFamily",
  "subtitlesOpacity",
  "subtitlesDownloadFormat",
  "responseLanguage",
  "responseLanguageSubtitles",
  "subtitlesTranslationLanguage",
  "defaultVolume",
  "onlyBypassMediaCSP",
  "newAudioPlayer",
  "quickAction1",
  "quickAction2",
  "translateAPIErrors",
  "sendErrorReports",
  "translationService",
  "deeplApiKey",
  "detectService",
  "translationHotkey",
  "subtitlesHotkey",
  "pipHotkey",
  "m3u8ProxyHost",
  "proxyWorkerHost",
  "mediaProxyHost",
  "translateProxyEnabled",
  "translateProxyEnabledDefault",
  "audioBooster",
  "useLivelyVoice",
  "autoHideButtonDelay",
  "useAudioDownload",
  "compatVersion",
  "localePhrases",
  "localeLang",
  "localeHash",
  "localeVersion",
  "localeUpdatedAt",
  "localeLangOverride",
  "account",
  "updaterInfo",
] as const;

export type TranslateProxyStatus = 0 | 1 | 2;
export const VolumeSyncMode = {
  Disabled: 0,
  Delta: 1,
  Proportional: 2,
} as const;
export type VolumeSyncMode =
  (typeof VolumeSyncMode)[keyof typeof VolumeSyncMode];

export type CompatibilityVersion =
  | ""
  | "2025-05-09"
  | "2026-08-18"
  | "2026-11-07"
  | "2026-12-26";

export type Account = {
  username: string | undefined;
  avatarId: string | undefined;
  expires: number;
  token: string;
};

export type StorageData = {
  autoTranslate: boolean;
  /**
   * Pause the video while translation is being prepared,
   * then auto-play once the translated audio is ready.
   */
  autoPauseOnTranslate: boolean;
  autoSubtitles: boolean;
  dontTranslateLanguages: LanguageSelectKey[];
  dontTranslateByYTMusic: boolean;
  enabledAutoVolume: boolean;
  /**
   * Smart Auto-Volume ducking: only lower original video volume while translated
   * audio is actually audible.
   *
   * When disabled, Auto-Volume behaves like a classic constant ducking.
   */
  enabledSmartDucking: boolean;
  /**
   * Classic Auto-Volume target: absolute original video volume (0-100) that is
   * applied for the whole translated playback. Ignored in Smart ducking mode.
   */
  autoVolume: number;
  /**
   * Smart Auto-Volume strength (0-100): relative lowering of the original track
   * against its baseline while translated audio is audible.
   * 0 keeps the baseline, 100 fully mutes it.
   * Classic mode keeps using {@link autoVolume} instead.
   */
  smartDuckingStrength: number;
  buttonPos: Position;
  showVideoSlider: boolean;
  syncVolume: VolumeSyncMode;
  /**
   * Translation-to-video volume multiplier for the proportional sync mode.
   */
  syncVolumeRatio: number;
  downloadWithName: boolean;
  sendNotifyOnComplete: boolean;
  subtitlesMaxLength: number;
  /**
   * Automatically adapts subtitle typography/line length to the current player size.
   * Enabled by default for new users.
   */
  subtitlesSmartLayout: boolean;
  highlightWords: boolean;
  subtitlesFontSize: number;
  subtitlesFontFamily: SubtitleFontFamily;
  subtitlesOpacity: number;
  subtitlesDownloadFormat: SubtitleFormat;
  responseLanguage: ResponseLang;
  responseLanguageSubtitles: ResponseLanguageSubtitles;
  subtitlesTranslationLanguage: LangOverride;
  defaultVolume: number;
  onlyBypassMediaCSP: boolean;
  newAudioPlayer: boolean;
  quickAction1: QuickAction;
  quickAction2: QuickAction;
  translateAPIErrors: boolean;
  sendErrorReports: boolean;
  translationService: TranslateTextService;
  deeplApiKey: string;
  detectService: DetectService;
  // hotkey block
  translationHotkey: RawHotkey;
  subtitlesHotkey: RawHotkey;
  pipHotkey: RawHotkey;
  // other
  m3u8ProxyHost: string;
  proxyWorkerHost: string;
  mediaProxyHost: string;
  translateProxyEnabled: TranslateProxyStatus;
  translateProxyEnabledDefault: boolean;
  audioBooster: boolean;
  useLivelyVoice: boolean;
  autoHideButtonDelay: number;
  useAudioDownload: boolean;
  compatVersion: CompatibilityVersion;
  // for have empty object if info isn't provided
  account: Partial<Account>;
  localePhrases: string;
  localeLang: string;
  localeHash: string;
  localeVersion: string;
  localeUpdatedAt: number;
  localeLangOverride: string;
  updaterInfo: UpdaterInfoStore;
};

// intentionally breaking type if StorageData has an extra keys
export type StorageKey = keyof StorageData extends (typeof storageKeys)[number]
  ? (typeof storageKeys)[number]
  : never;
