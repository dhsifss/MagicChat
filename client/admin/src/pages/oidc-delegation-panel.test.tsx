// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { OIDCDelegationPanel } from "./oidc-delegation-panel"
import type { OIDCSettings } from "@/lib/admin-oidc"
const api = vi.hoisted(() => ({
  saveOIDCDelegation: vi.fn(),
  rotateDelegationSigningKey: vi.fn(),
  getOIDCSettings: vi.fn(),
}))
vi.mock("@/lib/admin-oidc", async (original) => ({
  ...(await original<typeof import("@/lib/admin-oidc")>()),
  ...api,
}))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})
function state(): OIDCSettings {
  return {
    version: 4,
    delegation_version: 2,
    enabled: true,
    issuer: "https://chat.example",
    discovery_url: "",
    jwks_url: "",
    signing_keys: { keys: [] },
    clients: [
      {
        client_id: "source",
        client_instance_id: "new-instance",
        name: "Source",
        disabled: false,
        generation: 1,
        scopes: ["openid"],
        service_scopes: [],
        redirect_uris: [],
        post_logout_redirect_uris: [],
        backchannel_logout_uri: "",
        secret_configured: true,
      },
    ],
    delegation: {
      enabled: false,
      senders: [{ client_id: "source", dpop_jkts: [] }],
      resources: [
        {
          client_id: "source",
          audience: "api",
          enabled: false,
          scopes: ["api.read"],
        },
      ],
      policies: [],
      bindings: [
        {
          client_id: "source",
          client_instance_id: "old-instance",
          mismatch: true,
        },
      ],
      activation_generation: "generation",
    },
  }
}
it("preserves list separators and explicitly confirms instance reapproval with both versions", async () => {
  const s = state()
  api.saveOIDCDelegation.mockResolvedValue(s)
  const saved = vi.fn()
  render(<OIDCDelegationPanel settings={s} onSaved={saved} />)
  expect(screen.getByText(/实例失配/)).toBeTruthy()
  const key = screen.getByLabelText("来源公钥指纹 1")
  fireEvent.change(key, { target: { value: "key1\n" } })
  expect((key as HTMLTextAreaElement).value).toBe("key1\n")
  fireEvent.change(key, { target: { value: "key1\nkey2" } })
  const scopes = screen.getByLabelText("目标 scopes 1")
  fireEvent.change(scopes, { target: { value: "api.read " } })
  expect((scopes as HTMLInputElement).value).toBe("api.read ")
  fireEvent.change(scopes, { target: { value: "api.read api.write" } })
  fireEvent.click(screen.getByRole("checkbox", { name: "source" }))
  fireEvent.click(screen.getByRole("button", { name: "重新批准并保存" }))
  expect(api.saveOIDCDelegation).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "确认保存" }))
  await waitFor(() =>
    expect(api.saveOIDCDelegation).toHaveBeenCalledWith(
      4,
      2,
      expect.objectContaining({
        senders: [{ client_id: "source", dpop_jkts: ["key1", "key2"] }],
        resources: [
          expect.objectContaining({ scopes: ["api.read", "api.write"] }),
        ],
      }),
      ["source"]
    )
  )
  expect(saved).toHaveBeenCalled()
})
it("new policies default to disabled with an empty user allowlist", async () => {
  const s = state()
  api.saveOIDCDelegation.mockResolvedValue(s)
  render(<OIDCDelegationPanel settings={s} onSaved={vi.fn()} />)
  fireEvent.click(screen.getByRole("button", { name: "添加策略" }))
  fireEvent.click(screen.getByRole("button", { name: "保存委托配置" }))
  fireEvent.click(screen.getByRole("button", { name: "确认保存" }))
  await waitFor(() =>
    expect(api.saveOIDCDelegation).toHaveBeenCalledWith(
      4,
      2,
      expect.objectContaining({
        policies: [
          expect.objectContaining({
            enabled: false,
            subject_policy: "allowlist",
            subject_ids: [],
          }),
        ],
      }),
      []
    )
  )
})

it.each(["omitted", "null"])(
  "renders and saves policies with %s optional lists",
  async (mode) => {
    const s = state()
    s.delegation!.policies = JSON.parse(
      JSON.stringify([
        {
          source_client_id: "source",
          target_client_id: "source",
          enabled: false,
          approval_source: "admin_policy",
          subject_policy: "allowlist",
          scopes: ["api.read"],
          ...(mode === "null"
            ? { subject_ids: null, identity_context: null }
            : {}),
        },
      ])
    )
    api.saveOIDCDelegation.mockResolvedValue(s)
    render(<OIDCDelegationPanel settings={s} onSaved={vi.fn()} />)
    expect(
      (screen.getByLabelText("策略用户 UUID 1") as HTMLTextAreaElement).value
    ).toBe("")
    expect(
      (
        screen.getByRole("checkbox", {
          name: "允许查询用户群成员事实",
        }) as HTMLInputElement
      ).checked
    ).toBe(false)
    fireEvent.click(screen.getByRole("button", { name: "保存委托配置" }))
    fireEvent.click(screen.getByRole("button", { name: "确认保存" }))
    await waitFor(() =>
      expect(api.saveOIDCDelegation).toHaveBeenCalledWith(
        4,
        2,
        expect.objectContaining({
          policies: [
            expect.objectContaining({ subject_ids: [], identity_context: [] }),
          ],
        }),
        []
      )
    )
  }
)

it("selects MagicDoc permissions explicitly and limits policies to the resource approval", async () => {
  const s = state()
  s.delegation!.resources[0] = {
    client_id: "source",
    audience: "magicdoc-api",
    enabled: false,
    scopes: [],
  }
  s.delegation!.scope_catalog = [
    { scope: "magicdoc.documents.create", description: "创建空白文档" },
    { scope: "magicdoc.permissions.write", description: "设置成员权限" },
    { scope: "magicdoc.content.read", description: "读取正文" },
  ]
  api.saveOIDCDelegation.mockResolvedValue(s)
  render(<OIDCDelegationPanel settings={s} onSaved={vi.fn()} />)
  // The catalog supplies options, never automatic approval.
  expect(
    (screen.getByLabelText("目标 scopes 1") as HTMLInputElement).value
  ).toBe("")
  fireEvent.click(screen.getByText("选择 MagicDoc scopes"))
  fireEvent.click(
    screen.getByRole("checkbox", { name: "目标 1 magicdoc.documents.create" })
  )
  fireEvent.click(
    screen.getByRole("checkbox", { name: "目标 1 magicdoc.permissions.write" })
  )
  fireEvent.click(screen.getByRole("button", { name: "添加策略" }))
  fireEvent.change(screen.getByLabelText("策略目标 1"), {
    target: { value: "source" },
  })
  fireEvent.click(screen.getByText("从目标允许范围选择"))
  expect(
    screen.queryByRole("checkbox", { name: "策略 1 magicdoc.content.read" })
  ).toBeNull()
  fireEvent.click(
    screen.getByRole("checkbox", { name: "策略 1 magicdoc.documents.create" })
  )
  fireEvent.click(screen.getByRole("button", { name: "保存委托配置" }))
  fireEvent.click(screen.getByRole("button", { name: "确认保存" }))
  await waitFor(() =>
    expect(api.saveOIDCDelegation).toHaveBeenCalledWith(
      4,
      2,
      expect.objectContaining({
        resources: [
          expect.objectContaining({
            scopes: ["magicdoc.documents.create", "magicdoc.permissions.write"],
            enabled: false,
          }),
        ],
        policies: [
          expect.objectContaining({
            scopes: ["magicdoc.documents.create"],
            enabled: false,
          }),
        ],
      }),
      []
    )
  )
})

it("keeps meeting and document choices separate and approves only selected meeting operations", async () => {
  const s = state()
  s.delegation!.resources[0] = {
    client_id: "source",
    audience: "magicmeet-api",
    enabled: false,
    scopes: [],
  }
  s.delegation!.scope_catalog = [
    { scope: "magicdoc.documents.read", description: "读取文档元数据" },
    { scope: "magicmeet.meetings.read", description: "查询会议" },
    { scope: "magicmeet.meetings.create", description: "创建会议" },
    { scope: "magicmeet.invitations.create", description: "邀请参会者" },
  ]
  api.saveOIDCDelegation.mockResolvedValue(s)
  render(<OIDCDelegationPanel settings={s} onSaved={vi.fn()} />)
  const meeting = screen.getByText("选择 MagicMeet scopes").closest("details")!
  const document = screen.getByText("选择 MagicDoc scopes").closest("details")!
  expect(meeting.textContent).not.toContain("magicdoc.documents.read")
  expect(document.textContent).not.toContain("magicmeet.meetings.read")
  expect(
    (screen.getByLabelText("目标 scopes 1") as HTMLInputElement).value
  ).toBe("")
  fireEvent.click(screen.getByText("选择 MagicMeet scopes"))
  fireEvent.click(
    screen.getByRole("checkbox", { name: "目标 1 magicmeet.meetings.create" })
  )
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "目标 1 magicmeet.invitations.create",
    })
  )
  fireEvent.click(screen.getByRole("button", { name: "添加策略" }))
  fireEvent.change(screen.getByLabelText("策略目标 1"), {
    target: { value: "source" },
  })
  fireEvent.click(screen.getByText("从目标允许范围选择"))
  expect(
    screen.queryByRole("checkbox", { name: "策略 1 magicmeet.meetings.read" })
  ).toBeNull()
  fireEvent.click(
    screen.getByRole("checkbox", { name: "策略 1 magicmeet.meetings.create" })
  )
  fireEvent.click(screen.getByRole("button", { name: "保存委托配置" }))
  fireEvent.click(screen.getByRole("button", { name: "确认保存" }))
  await waitFor(() =>
    expect(api.saveOIDCDelegation).toHaveBeenCalledWith(
      4,
      2,
      expect.objectContaining({
        resources: [
          expect.objectContaining({
            scopes: [
              "magicmeet.meetings.create",
              "magicmeet.invitations.create",
            ],
            enabled: false,
          }),
        ],
        policies: [
          expect.objectContaining({
            scopes: ["magicmeet.meetings.create"],
            enabled: false,
          }),
        ],
      }),
      []
    )
  )
})
