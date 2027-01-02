import type Chaimu from "chaimu/client";
import { browserInfo } from "#utils/browserInfo.ts";

export function isMacSafariYouTube(host: string) {
  return (
    host === "youtube" &&
    browserInfo.browser.name === "Safari" &&
    browserInfo.os.name === "macOS"
  );
}

export async function syncSafariAudioOutput(
  player: Chaimu["player"],
  booster: boolean,
) {
  if (
    "setNativeOutput" in player &&
    typeof player.setNativeOutput === "function"
  ) {
    await player.setNativeOutput(!booster);
  }
}
