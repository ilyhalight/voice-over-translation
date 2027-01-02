import type { GetAudioFromAPIOptions } from "../../types/audioDownloader";
import { getAudioFromBridge } from "../bridge/client";
import {
  SABR_STRATEGY,
  WEB_ABR_STRATEGY,
  WEB_MSE_PROXY_STRATEGY,
} from "../core/strategy";

import "./mse/handler";

export { SABR_STRATEGY, WEB_ABR_STRATEGY, WEB_MSE_PROXY_STRATEGY };

export const strategies = {
  [SABR_STRATEGY]: (options: GetAudioFromAPIOptions) =>
    getAudioFromBridge(options, SABR_STRATEGY),
  [WEB_ABR_STRATEGY]: (options: GetAudioFromAPIOptions) =>
    getAudioFromBridge(options, WEB_ABR_STRATEGY),
  [WEB_MSE_PROXY_STRATEGY]: (options: GetAudioFromAPIOptions) =>
    getAudioFromBridge(options, WEB_MSE_PROXY_STRATEGY),
} as const;

export type AvailableAudioDownloadType = keyof typeof strategies | "auto";
