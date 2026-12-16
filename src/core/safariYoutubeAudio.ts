import type Chaimu from "chaimu/client";
import { browserInfo } from "../utils/browserInfo";

export function isMacSafariYouTube(host: string) {
  return (
    host === "youtube" &&
    browserInfo.browser.name === "Safari" &&
    browserInfo.os.name === "macOS"
  );
}

// Chaimu's HTMLAudioElement player also routes through Web Audio whenever
// a context is assigned. Leave the element on native output until gain is needed.
export function configureSafariAudio(
  client: Chaimu,
  context: AudioContext | undefined,
  booster: boolean,
) {
  if (!("audio" in client.player)) return;
  if (!booster) {
    // Disconnecting an existing MediaElementSource would silence the element.
    if (!client.player.audioSource) client.audioContext = undefined;
    return;
  }
  if (!context || client.audioContext) return;
  client.audioContext = context;
  if (client.player.src) {
    client.player.initAudioBooster();
    // Gain now carries the stored volume. Do not attenuate it a second time.
    client.player.audio.volume = 1;
    if (context.state === "suspended") void context.resume().catch(() => {});
  }
}
