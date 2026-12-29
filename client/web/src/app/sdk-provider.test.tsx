import { act, render, screen } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import type { Session } from "@/sdk/runtime"
import { SdkProvider } from "./sdk-provider"

const { openSession, setAppBadgeCount, navigate } = vi.hoisted(() => ({
  openSession: vi.fn(),
  setAppBadgeCount: vi.fn(async (_count: number) => true),
  navigate: vi.fn(),
}))

vi.mock("@/sdk/runtime", () => ({ openSession }))
vi.mock("@/sdk/app-badge", () => ({ setAppBadgeCount }))
vi.mock("react-router", () => ({ useNavigate: () => navigate }))
vi.mock("@/components/client-loading-page", () => ({
  ClientLoadingPage: () => <div>Loading SDK</div>,
}))

beforeEach(() => vi.clearAllMocks())

function deferredSession() {
  let resolve!: (session: Session) => void
  let reject!: (error: Error) => void
  const opened = new Promise<Session>((yes, no) => {
    resolve = yes
    reject = no
  })
  const close = vi.fn()
  openSession.mockReturnValue({ opened, close })
  return { resolve, reject, close }
}

it("does not clear another tab's badge while opening or after account_busy", async () => {
  const runtime = deferredSession()
  const view = render(<SdkProvider>Chat</SdkProvider>)
  expect(setAppBadgeCount).not.toHaveBeenCalled()

  await act(async () => runtime.reject(Error("account_busy")))
  expect(screen.getByRole("alert")).toHaveTextContent("当前浏览器已有聊天窗口")
  expect(setAppBadgeCount).not.toHaveBeenCalled()

  view.unmount()
  expect(runtime.close).toHaveBeenCalledOnce()
  expect(setAppBadgeCount).not.toHaveBeenCalled()
})

it("syncs and clears badges after successfully acquiring the SDK session", async () => {
  const runtime = deferredSession()
  let emit!: (value: { unmuted: number }) => void
  const stop = vi.fn()
  const session = {
    client: {
      setOnline: vi.fn(async () => {}),
      device: { setForeground: vi.fn(async () => {}) },
      conversations: {
        watchUnreadSummary: vi.fn((handler: typeof emit) => {
          emit = handler
          return stop
        }),
      },
    },
  } as unknown as Session
  const view = render(<SdkProvider>Chat</SdkProvider>)
  await act(async () => runtime.resolve(session))
  expect(screen.getByText("Chat")).toBeInTheDocument()
  expect(setAppBadgeCount).toHaveBeenLastCalledWith(0)

  await act(async () => emit({ unmuted: 7 }))
  expect(setAppBadgeCount).toHaveBeenLastCalledWith(7)

  await act(async () => view.unmount())
  expect(stop).toHaveBeenCalledOnce()
  expect(setAppBadgeCount).toHaveBeenLastCalledWith(0)
  expect(runtime.close).toHaveBeenCalledOnce()

  setAppBadgeCount.mockClear()
  await act(async () => emit({ unmuted: 9 }))
  expect(setAppBadgeCount).not.toHaveBeenCalled()
})

it("does not write a badge if the pending session opens after unmount", async () => {
  const runtime = deferredSession()
  const view = render(<SdkProvider>Chat</SdkProvider>)
  view.unmount()
  await act(async () => runtime.resolve({} as Session))
  expect(runtime.close).toHaveBeenCalledOnce()
  expect(setAppBadgeCount).not.toHaveBeenCalled()
})
