import type { RTCWindowMode } from "../../../../../shared/rtc-window"
import { RTCMeetingPages } from "../../../../../shared/rtc-meeting-pages"
import { UsersRound, UserRound } from "lucide-react"
import { Popover as PopoverPrimitive } from "radix-ui"
import { createPortal } from "react-dom"
import { RTCWindowHost } from "../../../../../shared/rtc-window"
import { rtcMainVideo, rtcVideoSource, rtcIdentityMembers } from "../../../../../shared/rtc-subscriptions"
import {
  memo,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { Mic, MicOff, Phone, PhoneOff, Video, VideoOff, Monitor, X, Lock, Hand } from "lucide-react"
import { Track, type Participant } from "livekit-client"
import {
  RTCController,
  incomingRTCInvitations,
  type RTCMediaMode,
  type RTCSession,
  type RTCTransport,
  type RTCResolvedMeeting,
} from "../../../../../shared/rtc"
import { BrowserRTCMedia, RTC_VIDEO_QUALITIES, type RTCVideoQuality } from "./browser-media"

import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu"

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"

import {
  resolveRTCMeetingTargets,
  type RTCMeetingTarget,
  type RTCMeetingTargets,
} from "../../../../../shared/rtc-meeting-targets"
export type { RTCMeetingTargets } from "../../../../../shared/rtc-meeting-targets"
type RTCMeetingConversation = { id: string; name: string; type: string }
type RTCMeetingRequest = {
  mode: RTCMediaMode
  conversations: RTCMeetingConversation[]
  selectedId?: string | null
  inviteSessionId?: string
}

const RTCContext = createContext<{
  controller: RTCController
  media: BrowserRTCMedia
  windowHost: RTCWindowHost
  present: (action: () => unknown, compact?: RTCWindowMode) => Promise<void>
  avatar?: (member: RTCSession["members"][number], size: number) => ReactNode
  openMeeting: (request: RTCMeetingRequest) => void
} | null>(null)

export function RTCProvider({
  children,
  request,
  userId,
  meetingTargets,
  renderAvatar,
  targetId,
}: {
  children: ReactNode
  request: RTCTransport
  userId: string
  meetingTargets?: RTCMeetingTargets
  renderAvatar?: (member: RTCSession["members"][number], size: number) => ReactNode
  targetId: string
}) {
  const [meetingRequest, setMeetingRequest] = useState<{
    controller: RTCController
    request: RTCMeetingRequest
  } | null>(null)
  const coreRuntime = useMemo(() => {
    const media = new BrowserRTCMedia()
    const controller = new RTCController(request, media, userId)
    const windowHost = new RTCWindowHost()
    windowHost.onClose = () => {
      setMeetingRequest((current) =>
        current?.controller === controller && current.request.inviteSessionId ? null : current,
      )
      controller.close()
    }
    const present = async (action: () => unknown, compact: RTCWindowMode = false) => {
      windowHost.open(compact)
      try {
        await action()
      } finally {
        if (!controller.getSnapshot().selected) windowHost.close()
      }
    }
    return {
      media,
      controller,
      windowHost,
      present,
      openMeeting: (request: RTCMeetingRequest) => setMeetingRequest({ controller, request }),
    }
  }, [request, userId])
  const runtime = useMemo(
    () => ({ ...coreRuntime, avatar: renderAvatar }),
    [coreRuntime, renderAvatar],
  )
  useEffect(() => {
    void coreRuntime.controller.start().catch(() => undefined)
    const refresh = () => {
      if (document.visibilityState === "visible") void coreRuntime.controller.refresh()
    }
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    const onSync = () => {
      void coreRuntime.controller.refresh()
    }
    window.addEventListener("magicchat-rtc-sync", onSync)
    return () => {
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
      window.removeEventListener("magicchat-rtc-sync", onSync)
      coreRuntime.controller.stop()
      coreRuntime.windowHost.close()
    }
  }, [coreRuntime])
  useEffect(() => {
    const system = window.desktop?.rtcSystem
    if (!system) return
    const controllerId = crypto.randomUUID()
    const sync = () => {
      const state = runtime.controller.getSnapshot()
      const incoming = incomingRTCInvitations(state.sessions, runtime.controller.serverNow())[0]
      const invitation = incoming?.invitations.find(
        (i) => i.status === "pending" && Date.parse(i.expires_at) > runtime.controller.serverNow(),
      )
      void system.sync({
        targetId,
        controllerId,
        active:
          !!state.selected &&
          (state.mediaActive || state.recovering) &&
          state.selected.status !== "ended",
        incoming:
          incoming && invitation
            ? {
                sessionId: incoming.id,
                invitationId: invitation.id,
                name:
                  incoming.members
                    .find((m) => m.user_id === incoming.created_by)
                    ?.name?.slice(0, 120) ?? "即应来电",
                expiresAt: runtime.controller.localDeadline(invitation.expires_at)!,
              }
            : null,
      })
    }
    const unsubscribe = runtime.controller.subscribe(sync)
    const events = system.onAction((event) => {
      if (event.targetId !== targetId || event.controllerId !== controllerId) return
      const state = runtime.controller.getSnapshot()
      const session = state.sessions.find(
        (s) =>
          s.id === event.sessionId &&
          s.allowed_actions.includes("accept") &&
          s.invitations.some(
            (i) =>
              i.id === event.invitationId &&
              i.status === "pending" &&
              Date.parse(i.expires_at) > runtime.controller.serverNow(),
          ),
      )
      if (!session) return
      if (event.action === "accept")
        void runtime.present(
          () => runtime.controller.accept(session),
          session.kind === "call" && session.media_mode === "audio",
        )
      else if (event.action === "reject") void runtime.controller.reject(session)
      else void runtime.present(() => runtime.controller.select(session))
    })
    const timer = setInterval(sync, 5000)
    sync()
    return () => {
      clearInterval(timer)
      unsubscribe()
      events()
      void system.clear(targetId, controllerId)
    }
  }, [runtime, targetId])
  return (
    <RTCContext.Provider value={runtime}>
      {children}
      <RTCHost />
      {meetingRequest?.controller === runtime.controller && (
        <RTCMeetingPicker
          key={`${meetingRequest.request.inviteSessionId ?? "create"}:${meetingRequest.request.mode}`}
          runtime={runtime}
          request={meetingRequest.request}
          targets={meetingTargets}
          close={() => setMeetingRequest(null)}
        />
      )}
    </RTCContext.Provider>
  )
}
export function RTCButtons({ conversationId, type }: { conversationId: string; type: string }) {
  const runtime = useContext(RTCContext)
  return runtime ? (
    <RTCButtonsInner runtime={runtime} conversationId={conversationId} type={type} />
  ) : null
}
function RTCButtonsInner({
  runtime,
  conversationId,
  type,
}: {
  runtime: NonNullable<React.ContextType<typeof RTCContext>>
  conversationId: string
  type: string
}) {
  const state = useSyncExternalStore(runtime.controller.subscribe, runtime.controller.getSnapshot)
  if (!state.enabled || !["direct", "group"].includes(type)) return null
  const meeting = state.sessions.find(
    (s) =>
      (s.conversation_id === conversationId || s.conversation_ids?.includes(conversationId)) &&
      s.kind === "meeting" &&
      s.status !== "ended",
  )
  if (!meeting && !state.creationEnabled) return null
  const start = (mode: RTCMediaMode) => {
    void runtime.present(
      () => runtime.controller.begin(conversationId, mode),
      mode === "audio" ? (type === "direct" ? true : "audio") : false,
    )
  }
  return (
    <div className="flex items-center gap-1">
      {meeting ? (
        <button
          className="rounded px-3 py-1 text-sm text-primary hover:bg-muted"
          onClick={() =>
            void runtime.present(
              () => runtime.controller.select(meeting),
              meeting.media_mode === "audio" ? "audio" : false,
            )
          }
        >
          加入{meeting.media_mode === "video" ? "视频" : "语音"}会议
        </button>
      ) : (
        <>
          <button
            className="rounded p-2 hover:bg-muted"
            title={type === "group" ? "发起语音会议" : "语音通话"}
            aria-label="语音通话"
            disabled={state.busy}
            onClick={() => start("audio")}
          >
            <Phone size={17} />
          </button>
          {type === "group" && (
            <button
              className="rounded p-2 hover:bg-muted"
              title="发起视频会议"
              aria-label="视频会议"
              disabled={state.busy}
              onClick={() => start("video")}
            >
              <Video size={17} />
            </button>
          )}
        </>
      )}
    </div>
  )
}
export function RTCMeetingMenuItems({
  conversations,
  selectedId,
}: {
  conversations: RTCMeetingConversation[]
  selectedId?: string | null
}) {
  const runtime = useContext(RTCContext)
  return runtime ? (
    <RTCMeetingMenuItemsInner
      runtime={runtime}
      conversations={conversations}
      selectedId={selectedId}
    />
  ) : null
}
function RTCMeetingMenuItemsInner({
  runtime,
  conversations,
  selectedId,
}: {
  runtime: NonNullable<React.ContextType<typeof RTCContext>>
  conversations: RTCMeetingConversation[]
  selectedId?: string | null
}) {
  const state = useSyncExternalStore(runtime.controller.subscribe, runtime.controller.getSnapshot)
  if (
    !state.enabled ||
    (!state.creationEnabled && !state.sessions.some((s) => s.status !== "ended"))
  )
    return null
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={state.busy}>
        <Video size={16} />
        发起会议
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuItem
          onSelect={() => runtime.openMeeting({ mode: "audio", conversations, selectedId })}
        >
          <Phone size={16} />
          语音会议
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => runtime.openMeeting({ mode: "video", conversations, selectedId })}
        >
          <Video size={16} />
          视频会议
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

function RTCMeetingPicker({
  runtime,
  request,
  targets,
  close,
}: {
  runtime: NonNullable<React.ContextType<typeof RTCContext>>
  request: RTCMeetingRequest
  targets?: RTCMeetingTargets
  close: () => void
}) {
  const state = useSyncExternalStore(runtime.controller.subscribe, runtime.controller.getSnapshot)
  const isInvite = !!request.inviteSessionId
  const [query, setQuery] = useState("")
  const [selected, setSelected] = useState<RTCMeetingTarget[]>([])
  const [kind, setKind] = useState<"group" | "user">("group")
  const [expanded, setExpanded] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [error, setError] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const alive = useRef(true)
  const picker = useRef<HTMLDivElement>(null)
  const resolved = useRef<(RTCResolvedMeeting & { key: string }) | null>(null)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const pages = useMemo(
    () =>
      new RTCMeetingPages(async (query) => {
        if (targets) return targets.loadPage(query)
        const items = request.conversations
          .filter(
            (c) =>
              c.type === (query.kind === "group" ? "group" : "direct") &&
              c.name.toLocaleLowerCase().includes(query.keyword.toLocaleLowerCase()),
          )
          .map((c) => ({ id: c.id, name: c.name, type: query.kind }))
        return {
          items: items.slice(query.offset, query.offset + query.limit),
          next_offset:
            items.length > query.offset + query.limit ? query.offset + query.limit : null,
        }
      }),
    [targets, request.conversations],
  )
  const page = useSyncExternalStore(pages.subscribe, pages.getSnapshot)
  useEffect(() => {
    if (!expanded) return
    const timer = setTimeout(
      () => {
        void pages.search(kind, query)
      },
      query ? 200 : 0,
    )
    return () => {
      clearTimeout(timer)
      pages.cancel()
    }
  }, [pages, kind, query, expanded])
  const currentPage = page.kind === kind && page.keyword === query.trim()
  const filtered = currentPage ? page.items : []
  const loading = page.loading || !currentPage
  const loadNext = () => {
    if (currentPage) void pages.more()
  }
  const isSelected = (item: RTCMeetingTarget) =>
    selected.some((s) => s.id === item.id && s.type === item.type)
  const existing =
    !isInvite && selected.length === 1 && selected[0].type === "group"
      ? state.sessions.find(
          (s) =>
            (s.conversation_id === selected[0].id ||
              s.conversation_ids?.includes(selected[0].id)) &&
            s.kind === "meeting" &&
            s.status !== "ended",
        )
      : undefined
  const mismatch = !!existing && existing.media_mode !== request.mode
  const busy = submitting || state.busy
  const toggle = (item: RTCMeetingTarget) => {
    if (busy) return
    setSelected((previous) =>
      previous.some((s) => s.id === item.id && s.type === item.type)
        ? previous.filter((s) => s.id !== item.id || s.type !== item.type)
        : [...previous, item],
    )
    setError("")
  }
  async function submit() {
    if (!selected.length || busy || mismatch) return
    setExpanded(false)
    setSubmitting(true)
    setError("")
    try {
      if (request.inviteSessionId) {
        if (!targets) throw new Error("暂时无法读取邀请对象，请重试")
        const destinations = await resolveRTCMeetingTargets(
          selected,
          targets,
          runtime.controller.userId,
          request.mode,
        )
        if (!alive.current) return
        await runtime.controller.inviteTargets(destinations, request.inviteSessionId)
        const latest = runtime.controller.getSnapshot()
        if (latest.error) throw new Error(latest.error)
        if (alive.current) close()
        return
      }
      const one = selected.length === 1 ? selected[0] : null
      const compact: RTCWindowMode =
        request.mode === "audio" ? (one?.type === "user" ? true : "audio") : false
      await runtime.present(async () => {
        if (existing) runtime.controller.select(existing)
        else
          await runtime.controller.beginResolved(async () => {
            const key = selected
              .map((s) => `${s.type}:${s.id}`)
              .sort()
              .join("|")
            if (resolved.current?.key === key) return resolved.current
            let result: RTCResolvedMeeting
            if (one)
              result = {
                conversationId:
                  one.type === "user" && targets ? (await targets.openUser(one.id)).id : one.id,
              }
            else {
              if (!targets) throw new Error("暂时无法通知会议对象，请重试")
              result = {
                targets: await resolveRTCMeetingTargets(
                  selected,
                  targets,
                  runtime.controller.userId,
                  request.mode,
                ),
              }
            }
            resolved.current = { key, ...result }
            if (!alive.current) throw new Error("会议已取消")
            return result
          }, request.mode)
        const latest = runtime.controller.getSnapshot()
        if (latest.error) throw new Error(latest.error)
        if (alive.current) close()
      }, compact)
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : "无法发起会议，请重试")
    } finally {
      if (alive.current) setSubmitting(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) close()
      }}
    >
      <DialogContent
        portalContainer={isInvite ? runtime.windowHost.root : undefined}
        className={`flex h-[min(32rem,85dvh)] flex-col overflow-hidden ${isInvite ? "top-1/2" : ""}`}
        onEscapeKeyDown={(event) => {
          if (expanded) {
            event.preventDefault()
            setExpanded(false)
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {isInvite ? "邀请参会" : `发起${request.mode === "video" ? "视频" : "语音"}会议`}
          </DialogTitle>
          <DialogDescription>搜索并选择群聊或用户。</DialogDescription>
        </DialogHeader>
        <div ref={picker} className="flex min-h-0 flex-1 flex-col gap-3">
          <PopoverPrimitive.Root open={expanded} onOpenChange={setExpanded}>
            <PopoverPrimitive.Anchor asChild>
              <input
                role="combobox"
                aria-label="搜索群聊或用户"
                aria-expanded={expanded}
                aria-controls="rtc-target-options"
                aria-autocomplete="list"
                aria-activedescendant={
                  expanded && filtered.length
                    ? `rtc-target-option-${Math.min(activeIndex, filtered.length - 1)}`
                    : undefined
                }
                placeholder="搜索群聊或用户"
                disabled={busy}
                className="w-full rounded-md border bg-background px-3 py-2"
                value={query}
                onClick={() => setExpanded(true)}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setActiveIndex(0)
                  setExpanded(true)
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault()
                    setExpanded(true)
                    setActiveIndex((value) =>
                      filtered.length
                        ? (value + (event.key === "ArrowDown" ? 1 : -1) + filtered.length) %
                          filtered.length
                        : 0,
                    )
                  } else if (event.key === "Enter") {
                    event.preventDefault()
                    if (expanded && filtered.length)
                      toggle(filtered[Math.min(activeIndex, filtered.length - 1)])
                    else setExpanded(true)
                  } else if (event.key === "Escape" && expanded) {
                    event.preventDefault()
                    event.stopPropagation()
                    setExpanded(false)
                  }
                }}
              />
            </PopoverPrimitive.Anchor>
            <PopoverPrimitive.Portal container={isInvite ? runtime.windowHost.root : undefined}>
              <PopoverPrimitive.Content
                asChild
                align="start"
                sideOffset={4}
                collisionPadding={16}
                onOpenAutoFocus={(event) => event.preventDefault()}
                onCloseAutoFocus={(event) => event.preventDefault()}
                onInteractOutside={(event) => {
                  if (event.target && picker.current?.contains(event.target as Node))
                    event.preventDefault()
                }}
                onEscapeKeyDown={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setExpanded(false)
                }}
              >
                <div className="z-50 w-[var(--radix-popover-trigger-width)] rounded-md border bg-popover p-1 text-popover-foreground shadow-md">
                  <div
                    role="tablist"
                    aria-label="会议对象分类"
                    className="mb-1 flex gap-1 border-b p-1"
                  >
                    {(["group", "user"] as const).map((value) => (
                      <button
                        key={value}
                        role="tab"
                        type="button"
                        aria-selected={kind === value}
                        className={`flex flex-1 items-center justify-center gap-2 rounded px-3 py-1.5 text-sm ${kind === value ? "bg-muted font-medium" : "text-muted-foreground"}`}
                        onClick={() => {
                          setKind(value)
                          setActiveIndex(0)
                        }}
                      >
                        {value === "group" ? <UsersRound size={16} /> : <UserRound size={16} />}
                        {value === "group" ? "群聊" : "用户"}
                      </button>
                    ))}
                  </div>
                  <div
                    id="rtc-target-options"
                    role="listbox"
                    aria-label={kind === "group" ? "群聊列表" : "用户列表"}
                    aria-multiselectable="true"
                    className="max-h-[min(14rem,calc(var(--radix-popover-content-available-height)-3rem))] overflow-y-auto overscroll-contain"
                    onScroll={(event) => {
                      const list = event.currentTarget
                      if (list.scrollHeight - list.scrollTop - list.clientHeight < 64) loadNext()
                    }}
                  >
                    {filtered.map((item, index) => (
                      <button
                        key={`${item.type}:${item.id}`}
                        id={`rtc-target-option-${index}`}
                        type="button"
                        role="option"
                        aria-label={`${item.name} ${item.type === "group" ? "群聊" : "用户"}`}
                        aria-selected={isSelected(item)}
                        disabled={busy}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggle(item)}
                        className={`flex w-full items-center gap-2 rounded px-3 py-2 text-left text-sm hover:bg-muted ${index === activeIndex ? "bg-muted/60" : ""}`}
                      >
                        <span aria-hidden className="w-4">
                          {isSelected(item) ? "✓" : ""}
                        </span>
                        <span
                          aria-hidden
                          className={`flex size-8 shrink-0 items-center justify-center rounded-md ${item.type === "group" ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}
                        >
                          {item.type === "group" ? (
                            <UsersRound size={16} />
                          ) : (
                            <UserRound size={16} />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{item.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {item.type === "group" ? "群聊" : "用户"}
                        </span>
                      </button>
                    ))}
                    {loading && (
                      <p role="status" className="p-3 text-sm text-muted-foreground">
                        正在加载…
                      </p>
                    )}
                    {!filtered.length && !loading && !page.error && (
                      <p className="p-3 text-sm text-muted-foreground">
                        暂无匹配的{kind === "group" ? "群聊" : "用户"}
                      </p>
                    )}
                    {page.error && (
                      <button
                        type="button"
                        className="w-full p-3 text-sm text-destructive"
                        onClick={() => void pages.retry()}
                      >
                        {page.error}
                      </button>
                    )}
                    {!loading && !page.error && filtered.length > 0 && page.nextOffset !== null && (
                      <p className="p-2 text-center text-xs text-muted-foreground">
                        向下滚动加载更多
                      </p>
                    )}
                  </div>
                </div>
              </PopoverPrimitive.Content>
            </PopoverPrimitive.Portal>
          </PopoverPrimitive.Root>
          <div aria-label="已选会议对象" className="grid min-h-0 flex-1 grid-cols-2 gap-3">
            {(["group", "user"] as const).map((type) => (
              <section
                key={type}
                aria-label={type === "group" ? "已选群聊" : "已选用户"}
                className="flex min-h-0 min-w-0 flex-col rounded-md border p-3"
              >
                <p className="mb-2 flex shrink-0 items-center gap-1.5 text-xs font-medium">
                  {type === "group" ? <UsersRound size={14} /> : <UserRound size={14} />}
                  {type === "group" ? "群聊" : "用户"}{" "}
                  {selected.filter((item) => item.type === type).length}
                </p>
                <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto overscroll-contain">
                  {!selected.some((item) => item.type === type) && (
                    <p className="text-xs text-muted-foreground">暂未选择</p>
                  )}
                  {selected
                    .filter((item) => item.type === type)
                    .map((item) => (
                      <div
                        key={item.id}
                        className={`flex items-center gap-1 rounded-md px-2 py-1.5 text-sm ${type === "group" ? "bg-primary/5 text-primary" : "bg-muted"}`}
                      >
                        <span className="min-w-0 flex-1 truncate" title={item.name}>
                          {item.name}
                        </span>
                        <button
                          type="button"
                          aria-label={`移除${item.name}`}
                          disabled={busy}
                          onClick={() => toggle(item)}
                        >
                          <X size={14} />
                        </button>
                      </div>
                    ))}
                </div>
              </section>
            ))}
          </div>
        </div>
        <div
          className="h-12 shrink-0 overflow-y-auto text-xs text-muted-foreground"
          aria-live="polite"
        >
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : mismatch ? (
            <p role="status">
              该群已有{existing.media_mode === "video" ? "视频" : "语音"}会议，请选择对应类型加入。
            </p>
          ) : (
            <p>所选群聊和用户将收到会议邀请。</p>
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={submitting} onClick={close}>
            取消
          </Button>
          <Button
            disabled={
              !selected.length ||
              busy ||
              mismatch ||
              (!isInvite && !existing && !state.creationEnabled)
            }
            onClick={() => void submit()}
          >
            {submitting
              ? isInvite
                ? "正在邀请…"
                : "正在发起…"
              : isInvite
                ? "发送邀请"
                : existing
                  ? "加入会议"
                  : "发起会议"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function RTCHost() {
  const runtime = useContext(RTCContext)!
  const { controller, media, windowHost } = runtime
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useSyncExternalStore(media.subscribe, media.getSnapshot)
  const invitations = incomingRTCInvitations(state.sessions, controller.serverNow())
  const s = state.selected
  useSyncExternalStore(windowHost.subscribe, windowHost.getSnapshot)
  const selectedID = s?.id
  const compactWindow: RTCWindowMode =
    s?.media_mode === "audio" ? (s.kind === "call" ? true : "audio") : false
  const windowTitle =
    s?.media_mode === "video" ? "视频会议" : s?.kind === "call" ? "语音通话" : "语音会议"
  useEffect(() => {
    if (selectedID && !state.minimized) {
      windowHost.open(compactWindow)
      windowHost.setTitle(windowTitle)
    } else windowHost.close()
  }, [windowHost, selectedID, state.minimized, windowTitle, compactWindow])
  const [speakerView, setSpeakerView] = useState(false)
  if (!state.enabled) return null
  const me = s?.participants.find((p) => p.user_id === controller.userId)
  const connected = s?.connection?.connection_phase === "connected"
  const compact = s?.kind === "call" && s.media_mode === "audio"
  const canManage = s?.kind === "meeting" && s.allowed_actions.includes("manage")
  const microphoneRequest = controller.microphoneRequest()
  const remote = media.room ? Array.from(media.room.remoteParticipants.values()) : []
  const participants: Participant[] = media.room ? [media.room.localParticipant, ...remote] : []
  return (
    <>
      {state.error && !s && (
        <div
          data-native-view-overlay
          role="alert"
          className="fixed bottom-5 right-5 z-50 max-w-sm rounded border bg-background p-4 shadow-xl"
        >
          {state.error}
          <button className="ml-3 text-sm text-primary" onClick={controller.clearError}>
            关闭
          </button>
        </div>
      )}
      {invitations
        .filter((i) => i.id !== s?.id)
        .map((i) => (
          <section
            key={i.id}
            data-native-view-overlay
            role="alert"
            className="fixed right-5 top-20 z-50 w-80 rounded-xl border bg-background p-4 shadow-xl"
          >
            <p className="mb-3 font-medium">
              {i.kind === "call"
                ? i.media_mode === "video"
                  ? "视频来电"
                  : "语音来电"
                : i.media_mode === "video"
                  ? "视频会议邀请"
                  : "语音会议邀请"}
            </p>
            <div className="flex gap-3">
              <button
                className="rounded bg-primary px-4 py-2 text-primary-foreground"
                disabled={state.busy}
                onClick={() =>
                  void runtime.present(
                    () => controller.accept(i),
                    i.media_mode === "audio" ? (i.kind === "call" ? true : "audio") : false,
                  )
                }
              >
                接听
              </button>
              <button
                className="rounded border px-4 py-2"
                disabled={state.busy}
                onClick={() => void controller.reject(i)}
              >
                拒绝
              </button>
            </div>
          </section>
        ))}
      {s && (
        <button
          data-native-view-overlay
          className="fixed bottom-5 right-5 z-50 rounded border bg-background px-4 py-3 shadow-lg"
          onClick={() => {
            windowHost.open(compactWindow)
            controller.restore()
          }}
        >
          {windowHost.root || state.minimized ? "返回通话" : "打开通话窗口（请允许弹出窗口）"}
        </button>
      )}
      {s && !state.minimized && (
        <RTCWindow container={windowHost.root}>
          <div className="mb-3 flex items-center justify-between">
            <div>
              <strong>
                {s.media_mode === "video"
                  ? "视频会议"
                  : s.kind === "call"
                    ? "语音通话"
                    : "语音会议"}
              </strong>
              <p className="text-xs text-muted-foreground" aria-live="polite">
                {state.recovering ? "正在恢复通话连接" : rtcStatus(s)}
                {s.locked ? " · 已锁定" : ""}
              </p>
            </div>
            <button
              aria-label="关闭通话窗口"
              title="关闭通话窗口"
              onClick={() => {
                controller.close()
                windowHost.close()
              }}
            >
              <X size={18} />
            </button>
          </div>
          {compact && (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 py-6 text-center">
              <RTCProfile
                member={
                  s.members.find((m) => m.user_id !== controller.userId) ?? {
                    user_id: "",
                    name: "语音通话",
                  }
                }
                size={80}
              />
              <h2 className="text-lg font-medium">
                {s.members.find((m) => m.user_id !== controller.userId)?.name || "语音通话"}
              </h2>
              <p className="text-sm text-muted-foreground">
                {connected ? (state.microphone ? "麦克风已开启" : "麦克风已关闭") : rtcStatus(s)}
              </p>
            </div>
          )}
          {s.media_mode === "audio" && s.kind === "meeting" && (
            <RTCAudioRoster session={s} participants={participants} />
          )}
          {s.media_mode === "video" && (
            <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
              <label className="flex items-center gap-2">
                摄像头清晰度
                <select
                  aria-label="摄像头清晰度"
                  className="rounded border bg-background p-2"
                  value={media.videoQuality}
                  disabled={state.busy || media.isChangingVideoQuality()}
                  onChange={(event) =>
                    void media.setVideoQuality(event.target.value as RTCVideoQuality)
                  }
                >
                  {Object.keys(RTC_VIDEO_QUALITIES).map((quality) => (
                    <option key={quality} value={quality}>
                      {quality === "360p" ? "流畅 360p" : "高清 720p"}
                    </option>
                  ))}
                </select>
              </label>
              {media.videoQualityError && (
                <p role="alert" className="text-destructive">
                  {media.videoQualityError}
                </p>
              )}
            </div>
          )}
          {s.media_mode === "video" && participants.length === 0 && (
            <div aria-label="参会成员" className="mb-3 grid grid-cols-2 gap-2">
              {s.participants
                .filter((p) => !p.removed)
                .map((p) => {
                  const member = s.members.find((m) => m.user_id === p.user_id) ?? {
                    user_id: p.user_id,
                    name: "参会成员",
                  }
                  return (
                    <div
                      key={p.user_id}
                      className="flex aspect-video flex-col items-center justify-center gap-2 rounded bg-muted"
                    >
                      <RTCProfile member={member} size={56} />
                      <p className="text-sm">{member.name}</p>
                    </div>
                  )
                })}
            </div>
          )}
          {s.media_mode === "video" && participants.length > 0 && (
            <>
              <button className="mb-2 self-end text-xs" onClick={() => setSpeakerView((v) => !v)}>
                {speakerView ? "宫格视图" : "发言人视图"}
              </button>
              <RTCVideoGrid
                participants={participants}
                session={s}
                media={media}
                speakerView={speakerView}
              />
            </>
          )}
          {microphoneRequest && (
            <div role="alert" className="my-2 rounded border p-3">
              <p className="mb-2 text-sm">主持人请求你开启麦克风，是否同意？</p>
              <div className="flex gap-2">
                <button
                  className="rounded bg-primary px-3 py-2 text-sm text-primary-foreground"
                  disabled={state.busy}
                  onClick={() =>
                    void controller.respondMicrophoneRequest(
                      microphoneRequest.microphone_request_id!,
                      true,
                    )
                  }
                >
                  同意并开麦
                </button>
                <button
                  className="rounded border px-3 py-2 text-sm"
                  disabled={state.busy}
                  onClick={() =>
                    void controller.respondMicrophoneRequest(
                      microphoneRequest.microphone_request_id!,
                      false,
                    )
                  }
                >
                  暂不开启
                </button>
              </div>
            </div>
          )}
          {state.syncError && (
            <p role="status" className="my-2 text-sm text-amber-600">
              通话状态同步中：{state.syncError}
            </p>
          )}
          {state.error && (
            <p role="alert" className="my-2 text-sm text-destructive">
              {state.error}
            </p>
          )}
          {s.lease?.status === "quarantined" && <p className="my-2 text-sm">上次连接正在清理</p>}
          {media.needsAudioGesture() && (
            <button className="my-2 rounded border p-2" onClick={() => void media.resumeAudio()}>
              点击播放通话声音
            </button>
          )}
          {(me?.audio_blocked || me?.microphone_blocked) && (
            <p role="status" aria-label="音频权限" className="my-2 text-sm text-amber-600">
              {me.audio_blocked
                ? "禁止音频"
                : s.media_mode === "video"
                  ? "麦克风受限，共享音频可继续"
                  : "麦克风受限"}
            </p>
          )}
          <div
            className={`my-3 flex flex-wrap items-center gap-2 ${compact ? "justify-center" : ""}`}
          >
            {s.allowed_actions.includes("accept") && (
              <>
                <button
                  className="rounded bg-primary p-2 text-primary-foreground"
                  onClick={() => void controller.accept(s)}
                >
                  接听
                </button>
                <button className="rounded border p-2" onClick={() => void controller.reject(s)}>
                  拒绝
                </button>
              </>
            )}
            {!connected && s.allowed_actions.includes("join") && (
              <button
                className="rounded bg-primary p-2 text-primary-foreground"
                disabled={state.busy}
                onClick={() => void controller.join(s)}
              >
                加入通话
              </button>
            )}
            {s.connections.some(
              (c) =>
                c.user_id === controller.userId && c.id !== s.connection?.id && c.status !== "left",
            ) && (
              <button
                className="rounded border p-2"
                disabled={state.busy}
                onClick={() => {
                  if (window.confirm("接管将断开其他设备的通话，是否继续？"))
                    void controller.takeover()
                }}
              >
                在此设备接管
              </button>
            )}
            {connected && (
              <>
                <button
                  className="rounded border p-2"
                  title={state.microphone ? "关闭麦克风" : "开启麦克风"}
                  aria-label="切换麦克风"
                  disabled={state.busy || me?.microphone_blocked || me?.audio_blocked}
                  onClick={() => void controller.toggleMicrophone()}
                >
                  {state.microphone ? <Mic size={18} /> : <MicOff size={18} />}
                </button>
                {s.media_mode === "video" && (
                  <>
                    <button
                      className="rounded border p-2"
                      aria-label="切换摄像头"
                      title={state.camera ? "关闭摄像头" : "开启摄像头"}
                      aria-pressed={state.camera}
                      disabled={state.busy || media.isChangingVideoQuality()}
                      onClick={() => void controller.toggleCamera()}
                    >
                      {state.camera ? <Video size={18} /> : <VideoOff size={18} />}
                    </button>
                    <button
                      className="rounded border p-2"
                      aria-label="共享屏幕"
                      aria-pressed={state.screen}
                      disabled={state.busy}
                      onClick={() => void controller.toggleScreen()}
                    >
                      <Monitor size={18} />
                    </button>
                  </>
                )}
                {s.kind === "meeting" && (
                  <button
                    className="rounded border p-2"
                    aria-label="举手"
                    aria-pressed={me?.hand_raised}
                    onClick={() =>
                      void controller.update({ hand_raised: !me?.hand_raised }, controller.userId)
                    }
                  >
                    <Hand size={18} />
                  </button>
                )}
              </>
            )}
            {s.allowed_actions.includes("leave") &&
              !(compact && s.allowed_actions.includes("end")) && (
                <button
                  className="rounded bg-destructive p-2 text-white"
                  title="离开通话"
                  disabled={state.leaving}
                  onClick={() => void controller.leave()}
                >
                  <PhoneOff size={18} />
                </button>
              )}
            {s.allowed_actions.includes("end") && (
              <button
                className="rounded border border-destructive px-3 py-2 text-sm text-destructive"
                disabled={state.leaving}
                onClick={() => void controller.leave(true)}
              >
                {s.kind === "call" ? "挂断" : "结束会议"}
              </button>
            )}
            {canManage && (
              <button
                className="rounded border p-2"
                title="锁定会议"
                onClick={() => void controller.update({ locked: !s.locked })}
              >
                <Lock size={18} />
              </button>
            )}
            {s.connection?.connection_phase === "recovering" && (
              <button className="rounded border p-2" onClick={() => void controller.rejoin()}>
                重新连接
              </button>
            )}
          </div>
          {canManage && s.participants.length > 0 && (
            <details className="shrink-0 space-y-2 border-t pt-3 text-sm">
              <summary className="cursor-pointer">成员管理</summary>
              {s.participants
                .filter((p) => !p.removed)
                .map((p, index) => (
                  <div key={p.user_id} className="flex flex-wrap items-center gap-2">
                    <span>
                      {p.user_id === controller.userId
                        ? "我"
                        : (s.members.find((m) => m.user_id === p.user_id)?.name ??
                          `成员 ${index + 1}`)}{" "}
                      · {p.role === "host" ? "主持人" : p.role === "cohost" ? "联席主持人" : "成员"}
                      {p.hand_raised ? " · 已举手" : ""}
                      {p.audio_blocked
                        ? " · 禁止音频"
                        : p.microphone_blocked
                          ? " · 麦克风受限，共享音频可继续"
                          : ""}
                    </span>
                    {canManage && p.user_id !== controller.userId && (
                      <>
                        <button
                          className="text-xs text-primary"
                          disabled={
                            state.busy ||
                            p.audio_blocked ||
                            p.microphone_blocked ||
                            !s.connections.some(
                              (c) => c.user_id === p.user_id && c.connection_phase === "connected",
                            )
                          }
                          onClick={() => void controller.requestMicrophone(p.user_id)}
                        >
                          请求开麦
                        </button>
                        <button
                          className="text-xs text-primary"
                          onClick={() =>
                            void controller.update({ audio_blocked: !p.audio_blocked }, p.user_id)
                          }
                        >
                          {p.audio_blocked ? "允许音频" : "禁止音频"}
                        </button>
                        <button
                          className="text-xs text-primary"
                          onClick={() =>
                            void controller.update(
                              { microphone_blocked: !p.microphone_blocked },
                              p.user_id,
                            )
                          }
                        >
                          {p.microphone_blocked ? "解除麦克风限制" : "仅关闭麦克风"}
                        </button>
                        <button
                          className="text-xs text-primary"
                          onClick={() =>
                            void controller.update(
                              { role: p.role === "cohost" ? "member" : "cohost" },
                              p.user_id,
                            )
                          }
                        >
                          联席主持人
                        </button>
                        <button
                          className="text-xs text-destructive"
                          onClick={() => void controller.update({ removed: true }, p.user_id)}
                        >
                          移除
                        </button>
                      </>
                    )}
                  </div>
                ))}
            </details>
          )}
          {s.allowed_actions.includes("invite") && (
            <button
              className="mt-3 shrink-0 rounded border px-3 py-2 text-sm"
              disabled={state.busy}
              onClick={() =>
                runtime.openMeeting({
                  mode: s.media_mode,
                  conversations: [],
                  inviteSessionId: s.id,
                })
              }
            >
              邀请参会
            </button>
          )}
        </RTCWindow>
      )}
    </>
  )
}
function RTCWindow({
  container,
  children,
}: {
  container: HTMLElement | null
  children: ReactNode
}) {
  return container
    ? createPortal(
        <section
          role="dialog"
          aria-label="通话"
          className="flex h-dvh min-h-0 w-full flex-col overflow-y-auto bg-background p-4 text-foreground"
        >
          {children}
        </section>,
        container,
      )
    : null
}

function RTCProfile({
  member,
  size = 48,
}: {
  member: RTCSession["members"][number]
  size?: number
}) {
  const runtime = useContext(RTCContext)
  const [failed, setFailed] = useState("")
  if (runtime?.avatar) return runtime.avatar(member, size)
  return (
    <span
      role="img"
      aria-label={`${member.name}的头像`}
      className="relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/10 text-xl font-medium text-primary"
      style={{ width: size, height: size }}
    >
      {member.avatar && failed !== member.avatar ? (
        <img
          alt=""
          src={member.avatar}
          className="size-full object-cover"
          onError={() => setFailed(member.avatar!)}
        />
      ) : (
        Array.from(member.name || "参")[0]
      )}
    </span>
  )
}

function RTCAudioRoster({
  session,
  participants,
}: {
  session: RTCSession
  participants: Participant[]
}) {
  const runtime = useContext(RTCContext)!
  const current = new Set(
    session.connections.filter((c) => c.status !== "left").map((c) => c.user_id),
  )
  const people = session.participants.filter(
    (p) =>
      !p.removed &&
      (session.status === "ended" ||
        !session.connections.length ||
        current.has(p.user_id) ||
        p.user_id === runtime.controller.userId),
  )
  return (
    <section
      aria-label="参会成员"
      className="mb-3 min-h-0 flex-1 overflow-y-auto rounded-lg bg-muted/30 p-3"
    >
      <p className="mb-3 text-xs text-muted-foreground">参会成员 · {people.length}</p>
      <div className="grid grid-cols-3 gap-3 min-[520px]:grid-cols-4">
        {people.map((p) => {
          const member = session.members.find((m) => m.user_id === p.user_id) ?? {
            user_id: p.user_id,
            name: "参会成员",
          }
          const connection = session.connections.find(
            (c) => c.user_id === p.user_id && c.status !== "left",
          )
          const participant = participants.find((peer) => peer.identity === connection?.identity)
          const speaking = participant?.isSpeaking
          return (
            <article
              key={p.user_id}
              aria-label={member.name}
              className={`flex min-w-0 flex-col items-center gap-1.5 rounded-lg p-2 text-center ${speaking ? "bg-primary/10 ring-1 ring-primary" : ""}`}
            >
              <RTCProfile member={member} size={48} />
              <p className="w-full truncate text-sm" title={member.name}>
                {member.name}
                {p.user_id === runtime.controller.userId ? "（我）" : ""}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {speaking
                  ? "正在发言"
                  : p.role === "host"
                    ? "主持人"
                    : p.role === "cohost"
                      ? "联席主持人"
                      : "成员"}
              </p>
            </article>
          )
        })}
      </div>
    </section>
  )
}

function RTCVideoTile({
  participant,
  member,
}: {
  participant: Participant
  member: RTCSession["members"][number]
}) {
  const source = rtcVideoSource(participant.videoTrackPublications.values())
  const publication = source
    ? participant.getTrackPublication(source as Track.Source)
    : undefined
  const track =
    publication && !publication.isMuted ? publication.track : undefined
  const memberSnapshot = useMemo(
    () => ({ ...member }),
    [member.user_id, member.name, member.avatar],
  )
  return (
    <RTCVideoSurface
      source={source}
      track={track}
      speaking={participant.isSpeaking}
      member={memberSnapshot}
    />
  )
}

// Snapshot mutable SDK state into props so memoization cannot hide a mute,
// source or speaking change. Unchanged tiles keep their mounted video element.
const RTCVideoSurface = memo(function RTCVideoSurface({
  source,
  track,
  speaking,
  member,
}: {
  source: string | null
  track: Track | undefined
  speaking: boolean
  member: RTCSession["members"][number]
}) {
  const [element, setElement] = useState<HTMLVideoElement | null>(null)
  useEffect(() => {
    if (!element || !track) return
    track.attach(element)
    return () => {
      track.detach(element)
    }
  }, [track, element])
  return (
    <div
      aria-label={member.name}
      className={`relative h-full min-h-0 overflow-hidden rounded bg-muted ${speaking ? "ring-2 ring-primary" : ""}`}
    >
      {track ? (
        <video
          ref={setElement}
          aria-label={`${member.name} · ${source === Track.Source.ScreenShare ? "屏幕共享" : "摄像头"}`}
          autoPlay
          playsInline
          muted
          className="h-full w-full object-contain"
        />
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-2">
          <RTCProfile member={member} size={56} />
          <p className="max-w-full truncate px-2 text-sm">{member.name}</p>
        </div>
      )}
      {track && (
        <span className="absolute bottom-1 left-1 rounded bg-black/60 px-1 text-xs text-white">
          {member.name}
        </span>
      )}
    </div>
  )
})

function rtcStatus(s: RTCSession) {
  if (s.status === "ended")
    return `已结束 · ${{ completed: "通话结束", rejected: "已拒绝", cancelled: "已取消", missed: "未接听", connection_failed: "连接失败", service_unavailable: "服务暂不可用", permission_revoked: "权限已撤销" }[s.end_reason] ?? s.end_reason}`
  if (s.connection?.connection_phase === "recovering") return "媒体正在重新连接"
  if (s.connection?.connection_phase === "connected") return "通话中 · 麦克风默认关闭"
  return (
    (
      {
        preparing: "正在准备",
        ringing: "等待接听",
        connecting: "正在连接",
        open: "等待加入",
        active: "会议进行中",
      } as Record<string, string>
    )[s.status] ?? s.status
  )
}

export function RTCRecordButton({ sessionId }: { sessionId: string }) {
  const runtime = useContext(RTCContext)
  return runtime ? (
    <button
      className="ml-2 text-xs text-primary underline"
      onClick={() => {
        const session = runtime.controller.getSnapshot().sessions.find((s) => s.id === sessionId)
        void runtime.present(
          () => runtime.controller.openRecord(sessionId),
          session?.media_mode === "audio" ? (session.kind === "call" ? true : "audio") : false,
        )
      }}
    >
      查看通话
    </button>
  ) : null
}

function RTCVideoGrid({
  participants,
  session,
  media,
  speakerView,
}: {
  participants: Participant[]
  session: RTCSession
  media: BrowserRTCMedia
  speakerView: boolean
}) {
  const [page, setPage] = useState(0)
  const identityMembers = useMemo(
    () => rtcIdentityMembers(session.members, session.connections),
    [session.members, session.connections]
  )
  const ordered = [...participants].sort(
    (a, b) =>
      Number(
        rtcVideoSource(b.videoTrackPublications.values()) ===
          Track.Source.ScreenShare
      ) -
        Number(
          rtcVideoSource(a.videoTrackPublications.values()) ===
            Track.Source.ScreenShare
        ) || (speakerView ? Number(b.isSpeaking) - Number(a.isSpeaking) : 0)
  )
  const pages = Math.max(1, Math.ceil(ordered.length / 9))
  const current = Math.min(page, pages - 1)
  const visible = speakerView
    ? ordered.slice(0, 1)
    : ordered.slice(current * 9, (current + 1) * 9)
  const mainVideo = rtcMainVideo(visible, media.room?.localParticipant.identity)
  const identities = visible.map((p) => p.identity).join(",")
  useEffect(() => {
    media.setVisibleVideos(identities.split(","), mainVideo)
  }, [media, identities, mainVideo])
  useEffect(() => () => media.setVisibleVideos([]), [media])
  return (
    <>
      <div
        className={`grid gap-2 ${speakerView || visible.length <= 1 ? "grid-cols-1" : "grid-cols-3"}`}
        style={{
          height: "calc(100dvh - 280px)",
          minHeight: 200,
          gridTemplateRows:
            speakerView || visible.length <= 1
              ? "minmax(0, 1fr)"
              : `minmax(0, 2fr) repeat(${Math.ceil((visible.length - 1) / 3)}, minmax(0, 1fr))`,
        }}
      >
        {[...visible]
          .sort(
            (a, b) =>
              Number(b.identity === mainVideo) -
              Number(a.identity === mainVideo)
          )
          .map((p) => (
            <div
              key={p.identity}
              className={
                !speakerView && visible.length > 1 && p.identity === mainVideo
                  ? "col-span-3 min-h-0"
                  : "min-h-0"
              }
            >
              <RTCVideoTile
                key={p.identity}
                participant={p}
                member={
                  identityMembers.get(p.identity) ?? {
                    user_id: p.identity,
                    name: p.name || "参会成员",
                  }
                }
              />
            </div>
          ))}
      </div>
      {!speakerView && pages > 1 && (
        <div className="my-2 flex justify-center gap-3 text-sm">
          <button disabled={current === 0} onClick={() => setPage(current - 1)}>
            上一页
          </button>
          <span>
            {current + 1} / {pages}
          </span>
          <button
            disabled={current + 1 >= pages}
            onClick={() => setPage(current + 1)}
          >
            下一页
          </button>
        </div>
      )}
    </>
  )
}

export function RTCNotificationSettings() {
  const runtime = useContext(RTCContext)
  return runtime ? <RTCNotificationSettingsInner controller={runtime.controller} /> : null
}
function RTCNotificationSettingsInner({ controller }: { controller: RTCController }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useEffect(() => {
    if (state.enabled) void controller.loadPreferences()
  }, [controller, state.enabled])
  return state.enabled ? <RTCSettings controller={controller} embedded close={() => {}} /> : null
}

export function RTCSettingsButton() {
  const runtime = useContext(RTCContext)
  return runtime ? <RTCSettingsButtonInner controller={runtime.controller} /> : null
}
function RTCSettingsButtonInner({ controller }: { controller: RTCController }) {
  const [open, setOpen] = useState(false)
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  if (!state.enabled) return null
  return (
    <>
      <button
        className="rounded p-2 text-xs hover:bg-muted"
        onClick={() => {
          setOpen(true)
          void controller.loadPreferences()
        }}
      >
        来电设置
      </button>
      {open && <RTCSettings controller={controller} close={() => setOpen(false)} />}
    </>
  )
}
function RTCSettings({
  controller,
  close,
  embedded = false,
}: {
  controller: RTCController
  close: () => void
  embedded?: boolean
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const p = state.preferences
  return (
    <section
      role={embedded ? undefined : "dialog"}
      aria-label="来电设置"
      className={
        embedded
          ? "mt-6 rounded-lg border p-4"
          : "fixed top-20 right-5 z-50 w-80 rounded-xl border bg-background p-4 shadow-xl"
      }
    >
      <div className="mb-3 flex justify-between">
        <strong>来电设置</strong>
        {!embedded && (
          <button aria-label="关闭来电设置" onClick={close}>
            关闭
          </button>
        )}
      </div>
      {p ? (
        <div className="space-y-4">
          <label className="block text-sm">
            接收来电
            <select
              className="mt-1 w-full rounded border bg-background p-2"
              value={p.receive_calls}
              disabled={state.busy}
              onChange={(e) =>
                void controller.savePreferences({
                  ...p,
                  receive_calls: e.target.value as typeof p.receive_calls,
                })
              }
            >
              <option value="members">会话成员</option>
              <option value="friends">仅好友</option>
              <option value="nobody">不接收</option>
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={p.do_not_disturb}
              disabled={state.busy}
              onChange={(e) =>
                void controller.savePreferences({ ...p, do_not_disturb: e.target.checked })
              }
            />
            来电免打扰
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={p.device_ring_enabled !== false}
              disabled={state.busy}
              onChange={(e) =>
                void controller.savePreferences({ ...p, device_ring_enabled: e.target.checked })
              }
            />
            在此设备提示来电
          </label>
          <p className="text-xs text-muted-foreground">
            此设备的设置独立保存，关闭后仍可主动加入会议。
          </p>
          <p className="text-xs text-muted-foreground">
            影响新的通话和会议邀请，群会议仍可主动加入。
          </p>
        </div>
      ) : (
        <p>正在读取设置</p>
      )}
      {state.error && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {state.error}
        </p>
      )}
    </section>
  )
}
