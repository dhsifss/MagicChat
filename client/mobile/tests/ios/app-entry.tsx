// Selected only by the simulator acceptance build. It installs an isolated
// test account and renders the production Expo app and media adapters.
import React, { useEffect, useState } from "react"
import { ActivityIndicator } from "react-native"
import { ExpoRoot } from "expo-router"
const routes = require.context("../../src/app", true, /^(?:\.\/)(?!(?:(?:(?:.*\+api)|(?:\+html)|(?:\+middleware)))\.[tj]sx?$).*(?:\.ios|\.native)?\.[tj]sx?$/)
import { renderRootComponent } from "expo-router/build/renderRootComponent"
import { Room, RoomEvent } from "livekit-client"
import AsyncStorage from "@react-native-async-storage/async-storage"
import { login } from "@/data/auth/auth-api"
import { accountStore } from "@/data/auth/account-runtime-instance"
import { createAccountRecord } from "@/data/auth/account-store"

const base = process.env.EXPO_PUBLIC_RTC_E2E_URL!
const nonce = process.env.EXPO_PUBLIC_RTC_E2E_NONCE!
if (!base?.startsWith("https://127.0.0.1:") || !nonce) throw new Error("isolated simulator fixture required")
const headers = { Authorization: `Bearer ${nonce}`, "Content-Type": "application/json" }
const observe = (data: Record<string, unknown>) => fetch(base + "/__rtc-mobile/observe", {
  method: "POST", headers, body: JSON.stringify(data),
}).catch(() => undefined)
const intervals = new WeakMap<Room, ReturnType<typeof setInterval>>()
const emit = Room.prototype.emit as (...args: any[]) => boolean
Room.prototype.emit = function (event: any, ...args: any[]) {
  const result = emit.call(this, event, ...args)
  if (event === RoomEvent.Disconnected) { clearInterval(intervals.get(this)); intervals.delete(this); void observe({ event: "disconnected" }) }
  if (event !== RoomEvent.Connected) return result
  const room = this
  void room.getSid().then(sid => observe({ event: "connected", sid }))
  intervals.set(room, setInterval(() => { void (async () => {
    let packets = 0
    for (const participant of room.remoteParticipants.values()) for (const publication of participant.audioTrackPublications.values()) {
      const stats = await publication.track?.getRTCStatsReport()
      stats?.forEach(stat => { if (stat.type === "inbound-rtp" && !stat.isRemote) packets += Number(stat.packetsReceived ?? 0) })
    }
    if (packets > 0) void observe({ event: "audio", packets })
  })().catch(() => undefined) }, 500))
  return result
}
async function prepare() {
  const response = await fetch(base + "/__rtc-mobile/bootstrap", { headers })
  if (!response.ok) throw new Error("simulator fixture unavailable")
  const fixture = await response.json()
  const index = await accountStore.hydrate()
  const restored = index.accounts.some(account => account.userId === fixture.userId)
  if (!restored) {
    await AsyncStorage.setItem("@magicchat/servers/v1", JSON.stringify({ customServers: [{ id: fixture.serverId, url: base, name: "RTC simulator fixture", isBuiltIn: false }], recentServerId: fixture.serverId, selectedServerId: fixture.serverId }))
    await login(base, { account: fixture.email, password: fixture.password }, { onMobileSession: async credential => {
      const account = createAccountRecord({ serverId: fixture.serverId, url: base, userId: fixture.userId, name: "Bob", email: fixture.email, lastUsedAt: new Date().toISOString() })
      await accountStore.installAccount(account, credential)
      await accountStore.commitActive(account.id, (await accountStore.hydrate()).revision)
    } })
  }
  await observe({ event: "boot", restored })
}
function SimulatorApplicationTest() {
  const [ready, setReady] = useState(false)
  useEffect(() => { void prepare().then(() => setReady(true)).catch(error => { void observe({ event: "startup-error", message: String(error) }) }) }, [])
  return ready ? <ExpoRoot context={routes} /> : <ActivityIndicator />
}
renderRootComponent(SimulatorApplicationTest)
