import { requireOptionalNativeModule, type EventSubscription } from "expo-modules-core"
import { Platform } from "react-native"

type PiPEvent = { scope: string; active: boolean; restore?: boolean; presentation?: "compact" | "fullScreen" }
type PiPModule = {
  configurePictureInPictureAsync?: (scope: string, enabled: boolean, audio?: boolean) => Promise<boolean>
  enterPictureInPictureAsync?: (scope: string) => Promise<boolean>
  isPictureInPictureAsync?: () => Promise<boolean>
  isPictureInPictureSupportedAsync?: () => Promise<boolean>
  addListener: (name: string, listener: (event: PiPEvent) => void) => EventSubscription
}
const native = requireOptionalNativeModule<PiPModule>("MagicChatRTCSystem")
let iosSource: { scope: string; start: () => void; stop: () => void } | null = null

export function registerIOSPictureInPicture(scope: string, start: () => void, stop: () => void = () => {}) {
  const source = { scope, start, stop }
  iosSource = source
  return () => { if (iosSource === source) { iosSource.stop(); iosSource = null } }
}

export async function enterSystemPictureInPicture(scope: string) {
  if (Platform.OS === "android") return native?.enterPictureInPictureAsync?.(scope) ?? false
  if (Platform.OS === "ios" && iosSource?.scope === scope && await native?.isPictureInPictureSupportedAsync?.()) {
    iosSource.start()
    return true
  }
  return false
}

export function configureSystemPictureInPicture(scope: string, enabled: boolean, audio = false) {
  if (Platform.OS === "ios" && !enabled && iosSource?.scope === scope) iosSource.stop()
  return (Platform.OS === "android"
    ? native?.configurePictureInPictureAsync?.(scope, enabled, audio)
    : native?.configurePictureInPictureAsync?.(scope, enabled)) ?? Promise.resolve(false)
}
export function subscribeSystemPictureInPicture(scope: string, listener: (active: boolean, restore?: boolean, presentation?: "compact" | "fullScreen") => void) {
  if (!native?.configurePictureInPictureAsync) return () => {}
  const subscription = native.addListener("onPictureInPicture", (event) => {
    if (event.scope === scope) listener(event.active, event.restore, event.presentation)
  })
  return () => subscription.remove()
}
export async function systemPictureInPictureActive() {
  return native?.isPictureInPictureAsync?.() ?? false
}
