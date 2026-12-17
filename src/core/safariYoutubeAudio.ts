import type Chaimu from "chaimu/client";
import { browserInfo } from "../utils/browserInfo";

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
  // Chaimu 1.1.0 and the decoded player do not expose output switching.
  if (
    "setNativeOutput" in player &&
    typeof player.setNativeOutput === "function"
  ) {
    await player.setNativeOutput(!booster);
  }
}
