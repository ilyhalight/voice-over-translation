import { availableLangs } from "@vot.js/shared/consts";
import { createMemo, type JSX, mergeProps, Show } from "solid-js";
import { Textfield } from "#components/Textfield/Textfield.tsx";
import {
  DETECT_SERVICES,
  TRANSLATE_TEXT_SERVICES,
} from "#modules/translateText/consts.ts";
import type {
  DetectService,
  TranslateTextService,
} from "#modules/translateText/types.ts";
import {
  localizationProvider,
  t,
} from "../../localization/localizationProvider";
import { setSettings, settings } from "../../stores/settings";
import type { LanguageSelectKey } from "../../types/components/select";
import { VolumeSyncMode } from "../../types/storage";
import { isSupportGMXhr } from "../../utils/gm";
import {
  getSyncVolumeRatio,
  MAX_SYNC_VOLUME_RATIO,
  MIN_SYNC_VOLUME_RATIO,
} from "../../videoHandler/volumeLink";
import {
  genSelectOptionsByLangs,
  Select,
  type SelectOption,
} from "../Control/Select";
import { Slider } from "../Control/Slider";
import { SliderLabel } from "../Control/SliderLabel";
import { SliderWrapper } from "../Control/SliderWrapper";
import { Switch } from "../Control/Switch";
import { SettingsSection } from "./SettingsSection";

export type SettingsTranslationSectionProps = {
  isAudioContextSupported?: boolean;
  isCanDetectMusic?: boolean;
  onAutoTranslateChange?: (checked: boolean) => void;
  onAutoPauseOnTranslateChange?: (checked: boolean) => void;
  onAutoSubtitlesChange?: (checked: boolean) => void;
  onDontTranslateLanguagesChange?: (
    selectedLanguages: LanguageSelectKey[],
    changedLanguage: LanguageSelectKey,
  ) => void;
  onDontTranslateByYTMusicChange?: (checked: boolean) => void;
  onEnabledAutoVolumeChange?: (checked: boolean) => void;
  onAutoVolumeInput?: (volume: number) => void;
  onSmartDuckingStrengthInput?: (volume: number) => void;
  onSyncVolumeRatioInput?: (ratio: number) => void;
  onEnabledSmartDuckingChange?: (checked: boolean) => void;
  onShowVideoSliderChange?: (checked: boolean) => void;
  onAudioBoosterChange?: (checked: boolean) => void;
  onSyncVolumeChange?: (mode: VolumeSyncMode) => void;
  onDownloadWithNameChange?: (checked: boolean) => void;
  onSendNotifyOnCompleteChange?: (checked: boolean) => void;
  onUseAudioDownloadChange?: (checked: boolean) => void;
  onTranslationServiceSelect?: (service: TranslateTextService) => void;
  onDeeplAPIKeyChange?: (apiKey: string) => void;
  onDetectServiceSelect?: (service: DetectService) => void;
};

export function SettingsTranslationSection(
  props: SettingsTranslationSectionProps,
): JSX.Element {
  const finalProps = mergeProps(
    {
      isAudioContextSupported: false,
      isCanDetectMusic: false,
    },
    props,
  );

  const dontTranslateLanguagesOptions = genSelectOptionsByLangs(availableLangs);
  const translationTextServiceOptions =
    TRANSLATE_TEXT_SERVICES.map<SelectOption>((service) => ({
      label: t(`services.${service}`),
      value: service,
    }));

  const detectServiceOptions = DETECT_SERVICES.map<SelectOption>((service) => ({
    label: t(`services.${service}`),
    value: service,
  }));

  const volumeSyncOptions = [
    { label: t("VOTSyncVolumeOff"), value: VolumeSyncMode.Disabled },
    { label: t("VOTSyncVolumeDelta"), value: VolumeSyncMode.Delta },
    { label: t("VOTSyncVolumeYandexLike"), value: VolumeSyncMode.Proportional },
  ];

  const isProportionalSync = () =>
    settings.syncVolume === VolumeSyncMode.Proportional;
  const volumeSlider = createMemo(() => {
    if (isProportionalSync()) {
      return {
        key: "syncVolumeRatio",
        label: t("VOTSyncVolumeRatio"),
        onInput: finalProps.onSyncVolumeRatioInput,
      } as const;
    }
    if (settings.enabledSmartDucking) {
      return {
        key: "smartDuckingStrength",
        label: t("VOTSmartDuckingStrength"),
        onInput: finalProps.onSmartDuckingStrengthInput,
      } as const;
    }
    return {
      key: "autoVolume",
      label: t("VOTReducedVolumeLevel"),
      onInput: finalProps.onAutoVolumeInput,
    } as const;
  });
  const volumeValue = () => {
    const value = settings[volumeSlider().key];
    return isProportionalSync() ? getSyncVolumeRatio(value) : value;
  };
  const volumeText = () =>
    isProportionalSync() ? `×${volumeValue().toFixed(1)}` : `${volumeValue()}%`;
  const volumeDisabled = () =>
    !isProportionalSync() && !settings.enabledAutoVolume;

  const audioBoosterDescription = () => {
    const messages = [];
    if (isProportionalSync()) {
      const mode = `${t("VOTSyncVolume")}: ${t("VOTSyncVolumeYandexLike")}`;
      messages.push(t("VOTIncompatibleWith").replace("{0}", mode));
    }
    if (!finalProps.isAudioContextSupported)
      messages.push(t("VOTNeedWebAudioAPI"));
    return messages.join(" ");
  };

  const useAudioDownloadDescription = () =>
    isSupportGMXhr
      ? t("VOTUseAudioDownloadWarning")
      : `${t("VOTUseAudioDownloadWarning")}. ${t("VOTNotSupportedByLoader")}`;

  return (
    <SettingsSection isOpen={true} title={t("translationSettings")}>
      <Switch
        heading={t("VOTAutoTranslate")}
        checked={settings.autoTranslate}
        onChange={(checked) => {
          setSettings("autoTranslate", checked);
          finalProps.onAutoTranslateChange?.(checked);
        }}
      />
      <Switch
        heading={t("VOTAutoPauseOnTranslate")}
        checked={settings.autoPauseOnTranslate}
        onChange={(checked) => {
          setSettings("autoPauseOnTranslate", checked);
          finalProps.onAutoPauseOnTranslateChange?.(checked);
        }}
      />
      <Switch
        heading={t("VOTAutoSubtitles")}
        checked={settings.autoSubtitles}
        onChange={(checked) => {
          setSettings("autoSubtitles", checked);
          finalProps.onAutoSubtitlesChange?.(checked);
        }}
      />
      <Select
        multiple={true}
        search={true}
        title={t("None")}
        options={dontTranslateLanguagesOptions}
        selectedValues={settings.dontTranslateLanguages}
        minSelected={0}
        onSelectionChange={(values, changedOption) => {
          setSettings("dontTranslateLanguages", values as LanguageSelectKey[]);
          finalProps.onDontTranslateLanguagesChange?.(
            values as LanguageSelectKey[],
            changedOption.value as LanguageSelectKey,
          );
        }}
      >
        {t("DontTranslateSelectedLanguages")}
      </Select>
      <Switch
        heading={t("DontTranslateByYTMusic")}
        description={t("VOTMusicDetectDesc")}
        checked={settings.dontTranslateByYTMusic}
        hidden={!finalProps.isCanDetectMusic}
        onChange={(checked) => {
          setSettings("dontTranslateByYTMusic", checked);
          finalProps.onDontTranslateByYTMusicChange?.(checked);
        }}
      />
      <Switch
        heading={t("VOTAutoReduceVolume")}
        hidden={isProportionalSync()}
        checked={settings.enabledAutoVolume}
        onChange={(checked) => {
          setSettings("enabledAutoVolume", checked);
          finalProps.onEnabledAutoVolumeChange?.(checked);
        }}
      />
      <SliderWrapper>
        <SliderLabel value={volumeText()} disabled={volumeDisabled()}>
          {volumeSlider().label}
        </SliderLabel>
        <Slider
          value={volumeValue()}
          min={isProportionalSync() ? MIN_SYNC_VOLUME_RATIO : 0}
          max={isProportionalSync() ? MAX_SYNC_VOLUME_RATIO : 100}
          step={isProportionalSync() ? 0.1 : 1}
          disabled={volumeDisabled()}
          onInput={(val) => {
            const { key, onInput } = volumeSlider();
            setSettings(key, val);
            onInput?.(val);
          }}
        />
      </SliderWrapper>
      <Switch
        heading={t("smartDucking")}
        description={localizationProvider
          .get("VOTIncompatibleWith")
          .replace("{0}", t("VOTSyncVolume"))}
        disabled={Boolean(settings.syncVolume) || !settings.enabledAutoVolume}
        checked={settings.enabledSmartDucking}
        onChange={(checked) => {
          setSettings("enabledSmartDucking", checked);
          finalProps.onEnabledSmartDuckingChange?.(checked);
        }}
      />
      <Switch
        heading={t("showVideoVolumeSlider")}
        checked={settings.showVideoSlider}
        onChange={(checked) => {
          setSettings("showVideoSlider", checked);
          finalProps.onShowVideoSliderChange?.(checked);
        }}
      />
      <Switch
        heading={t("VOTAudioBooster")}
        description={audioBoosterDescription()}
        checked={settings.audioBooster}
        disabled={!finalProps.isAudioContextSupported}
        onChange={(checked) => {
          setSettings("audioBooster", checked);
          finalProps.onAudioBoosterChange?.(checked);
        }}
      />
      <Select
        title={t("VOTSyncVolume")}
        options={volumeSyncOptions}
        selectedValue={settings.syncVolume}
        onSelect={({ value }) => {
          const mode = value as VolumeSyncMode;
          if (mode === settings.syncVolume) return;
          setSettings("syncVolume", mode);
          if (mode && settings.enabledSmartDucking) {
            setSettings("enabledSmartDucking", false);
            finalProps.onEnabledSmartDuckingChange?.(false);
          }
          finalProps.onSyncVolumeChange?.(mode);
        }}
      >
        {t("VOTSyncVolume")}
        <br />
        <vot-block class="vot-select-label__description">
          {t("VOTIncompatibleWith").replace("{0}", t("smartDucking"))}
        </vot-block>
      </Select>
      <Switch
        heading={t("VOTDownloadWithName")}
        description={isSupportGMXhr ? undefined : t("VOTNotSupportedByLoader")}
        disabled={!isSupportGMXhr}
        checked={settings.downloadWithName}
        onChange={(checked) => {
          setSettings("downloadWithName", checked);
          finalProps.onDownloadWithNameChange?.(checked);
        }}
      />
      <Switch
        heading={t("VOTSendNotifyOnComplete")}
        checked={settings.sendNotifyOnComplete}
        onChange={(checked) => {
          setSettings("sendNotifyOnComplete", checked);
          finalProps.onSendNotifyOnCompleteChange?.(checked);
        }}
      />
      <Switch
        heading={t("VOTUseAudioDownload")}
        description={useAudioDownloadDescription()}
        disabled={!isSupportGMXhr}
        checked={settings.useAudioDownload}
        onChange={(checked) => {
          setSettings("useAudioDownload", checked);
          finalProps.onUseAudioDownloadChange?.(checked);
        }}
      />
      <Select
        title={t("VOTTranslationTextService")}
        options={translationTextServiceOptions}
        selectedValue={settings.translationService}
        onSelect={(option) => {
          const value = option.value as TranslateTextService;
          setSettings("translationService", value);
          finalProps.onTranslationServiceSelect?.(value);
        }}
      >
        {t("VOTTranslationTextService")}
        <br />
        <vot-block class="vot-select-label__description">
          {t("VOTNotAffectToVoice")}
        </vot-block>
      </Select>
      <Show when={settings.translationService === "deeplapi"}>
        <Textfield
          labelText={t("VOTDeeplApiKey")}
          placeholder={t("VOTDeeplApiKeyPlaceholder")}
          type="password"
          value={settings.deeplApiKey}
          onChange={(value) => {
            setSettings("deeplApiKey", value);
            finalProps.onDeeplAPIKeyChange?.(value);
          }}
        />
      </Show>
      <Select
        title={t("VOTDetectService")}
        options={detectServiceOptions}
        selectedValue={settings.detectService}
        onSelect={(option) => {
          const value = option.value as DetectService;
          setSettings("detectService", value);
          finalProps.onDetectServiceSelect?.(value);
        }}
      >
        {t("VOTDetectService")}
      </Select>
    </SettingsSection>
  );
}
