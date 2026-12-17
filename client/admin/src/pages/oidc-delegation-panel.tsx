import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import {
  saveOIDCDelegation,
  rotateDelegationSigningKey,
  OIDCRequestError,
  getOIDCSettings,
  type DelegationConfig,
  type OIDCSettings,
} from "@/lib/admin-oidc"

const words = (v: string) => v.split(/[\s,]+/).filter(Boolean)
function editable(s: OIDCSettings): DelegationConfig {
  const d = s.delegation!
  return structuredClone({
    enabled: d.enabled,
    senders: d.senders,
    resources: d.resources,
    policies: d.policies.map((policy) => ({
      ...policy,
      subject_ids: policy.subject_ids ?? [],
      identity_context: policy.identity_context ?? [],
    })),
  })
}
export function OIDCDelegationPanel({
  settings,
  onSaved,
}: {
  settings: OIDCSettings
  onSaved: (s: OIDCSettings) => void
}) {
  const [draft, setDraft] = useState(() => editable(settings))
  const [reapprove, setReapprove] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [confirm, setConfirm] = useState(false)
  const [rotate, setRotate] = useState(false)
  const bindings = settings.delegation!.bindings
  const mismatches = bindings.filter((b) => b.mismatch)
  const clientIDs = settings.clients
    .filter((c) => !c.disabled && c.secret_configured)
    .map((c) => c.client_id)
  async function save() {
    setBusy(true)
    setError("")
    try {
      const s = rotate
        ? await rotateDelegationSigningKey(settings.version)
        : await saveOIDCDelegation(
            settings.version,
            settings.delegation_version!,
            draft,
            reapprove
          )
      onSaved(s)
      setDraft(editable(s))
      setReapprove([])
      setConfirm(false)
      setRotate(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : "委托配置保存失败")
      setConfirm(false)
      setRotate(false)
      if (e instanceof OIDCRequestError && e.status === 409) {
        try {
          const s = await getOIDCSettings()
          onSaved(s)
          setDraft(editable(s))
          setReapprove([])
        } catch {
          /* retain error */
        }
      }
    } finally {
      setBusy(false)
    }
  }
  function choose(
    value: string,
    options: string[],
    onChange: (v: string) => void,
    label: string
  ) {
    return (
      <label className="grid gap-1 text-sm">
        {label}
        <select
          aria-label={label}
          className="h-9 rounded-md border bg-background px-2"
          value={value}
          disabled={busy}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">选择客户端</option>
          {[...new Set([value, ...options])].filter(Boolean).map((id) => (
            <option key={id} value={id}>
              {id}
              {!clientIDs.includes(id) ? "（不可用）" : ""}
            </option>
          ))}
        </select>
      </label>
    )
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>跨服务用户委托</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        <p className="text-sm text-muted-foreground">
          管理员批准来源后端可代表哪些用户调用目标 API。启用前请核对部署、DPoP
          公钥指纹、目标权限与联调验收结果；目标服务继续检查资源权限。
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={draft.enabled}
            disabled={busy}
            onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
          />
          启用用户委托
        </label>
        {bindings.length > 0 && (
          <div className="space-y-2 rounded-md border p-3">
            <p className="text-sm font-medium">批准的客户端实例</p>
            {bindings.map((b) => (
              <div key={b.client_id} className="text-xs break-all">
                <span>
                  {b.client_id}: {b.client_instance_id}
                </span>
                {b.mismatch && (
                  <p className="text-destructive">
                    实例失配，相关批准不可用。当前实例：
                    {settings.clients.find((c) => c.client_id === b.client_id)
                      ?.client_instance_id ?? "登记已删除"}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
        <section className="space-y-3">
          <h3 className="text-sm font-medium">来源与 DPoP 密钥</h3>
          {draft.senders.map((s, i) => (
            <div
              key={i}
              className="grid gap-3 rounded-md border p-3 sm:grid-cols-2"
            >
              {choose(
                s.client_id,
                clientIDs,
                (v) =>
                  setDraft({
                    ...draft,
                    senders: draft.senders.map((x, j) =>
                      j === i ? { ...x, client_id: v } : x
                    ),
                  }),
                `来源客户端 ${i + 1}`
              )}
              <label className="grid gap-1 text-sm">
                批准的公钥指纹（每行一个，最多 16 个）
                <ListInput
                  multiline
                  aria-label={`来源公钥指纹 ${i + 1}`}
                  values={s.dpop_jkts}
                  disabled={busy}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      senders: draft.senders.map((x, j) =>
                        j === i ? { ...x, dpop_jkts: e } : x
                      ),
                    })
                  }
                />
              </label>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  setDraft({
                    ...draft,
                    senders: draft.senders.filter((_, j) => j !== i),
                  })
                }
              >
                移除来源
              </Button>
            </div>
          ))}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              setDraft({
                ...draft,
                senders: [...draft.senders, { client_id: "", dpop_jkts: [] }],
              })
            }
          >
            添加来源
          </Button>
        </section>
        <section className="space-y-3">
          <h3 className="text-sm font-medium">目标 API</h3>
          {draft.resources.map((r, i) => (
            <div
              key={i}
              className="grid gap-3 rounded-md border p-3 sm:grid-cols-2"
            >
              {choose(
                r.client_id,
                clientIDs,
                (v) =>
                  setDraft({
                    ...draft,
                    resources: draft.resources.map((x, j) =>
                      j === i ? { ...x, client_id: v } : x
                    ),
                  }),
                `目标客户端 ${i + 1}`
              )}
              <label className="grid gap-1 text-sm">
                Audience
                <Input
                  aria-label={`目标 Audience ${i + 1}`}
                  value={r.audience}
                  disabled={busy}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      resources: draft.resources.map((x, j) =>
                        j === i ? { ...x, audience: e.target.value } : x
                      ),
                    })
                  }
                />
              </label>
              <label className="grid gap-1 text-sm">
                允许的业务 scopes
                <ListInput
                  aria-label={`目标 scopes ${i + 1}`}
                  values={r.scopes}
                  disabled={busy}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      resources: draft.resources.map((x, j) =>
                        j === i ? { ...x, scopes: e } : x
                      ),
                    })
                  }
                />
              </label>
              <ScopePicker
                title="选择 MagicDoc scopes"
                label={`目标 ${i + 1}`}
                options={(settings.delegation!.scope_catalog ?? []).filter(
                  (option) => option.scope.startsWith("magicdoc.")
                )}
                selected={r.scopes}
                disabled={busy}
                onChange={(scopes) =>
                  setDraft({
                    ...draft,
                    resources: draft.resources.map((x, j) =>
                      j === i ? { ...x, scopes } : x
                    ),
                  })
                }
              />
              <ScopePicker
                title="选择 MagicMeet scopes"
                label={`目标 ${i + 1}`}
                options={(settings.delegation!.scope_catalog ?? []).filter(
                  (option) => option.scope.startsWith("magicmeet.")
                )}
                selected={r.scopes}
                disabled={busy}
                onChange={(scopes) =>
                  setDraft({
                    ...draft,
                    resources: draft.resources.map((x, j) =>
                      j === i ? { ...x, scopes } : x
                    ),
                  })
                }
              />
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={r.enabled}
                  disabled={busy}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      resources: draft.resources.map((x, j) =>
                        j === i ? { ...x, enabled: e.target.checked } : x
                      ),
                    })
                  }
                />
                启用目标
              </label>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  setDraft({
                    ...draft,
                    resources: draft.resources.filter((_, j) => j !== i),
                  })
                }
              >
                移除目标
              </Button>
            </div>
          ))}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              setDraft({
                ...draft,
                resources: [
                  ...draft.resources,
                  { client_id: "", audience: "", enabled: false, scopes: [] },
                ],
              })
            }
          >
            添加目标
          </Button>
        </section>
        <section className="space-y-3">
          <h3 className="text-sm font-medium">定向批准策略</h3>
          {draft.policies.map((p, i) => {
            const update = (v: Partial<typeof p>) =>
              setDraft({
                ...draft,
                policies: draft.policies.map((x, j) =>
                  j === i ? { ...x, ...v } : x
                ),
              })
            return (
              <div
                key={i}
                className="grid gap-3 rounded-md border p-3 sm:grid-cols-2"
              >
                {choose(
                  p.source_client_id,
                  draft.senders.map((s) => s.client_id),
                  (v) => update({ source_client_id: v }),
                  `策略来源 ${i + 1}`
                )}
                {choose(
                  p.target_client_id,
                  draft.resources.map((r) => r.client_id),
                  (v) => update({ target_client_id: v }),
                  `策略目标 ${i + 1}`
                )}
                <label className="grid gap-1 text-sm">
                  批准的 scopes
                  <ListInput
                    aria-label={`策略 scopes ${i + 1}`}
                    values={p.scopes}
                    disabled={busy}
                    onChange={(e) => update({ scopes: e })}
                  />
                </label>
                <ScopePicker
                  title="从目标允许范围选择"
                  label={`策略 ${i + 1}`}
                  options={(
                    draft.resources.find(
                      (r) => r.client_id === p.target_client_id
                    )?.scopes ?? []
                  ).map((scope) => ({
                    scope,
                    description:
                      settings.delegation!.scope_catalog?.find(
                        (option) => option.scope === scope
                      )?.description ?? scope,
                  }))}
                  selected={p.scopes}
                  disabled={busy}
                  onChange={(scopes) => update({ scopes })}
                />
                <label className="grid gap-1 text-sm">
                  用户范围
                  <select
                    aria-label={`策略用户范围 ${i + 1}`}
                    className="h-9 rounded-md border bg-background px-2"
                    value={p.subject_policy}
                    disabled={busy}
                    onChange={(e) =>
                      update({
                        subject_policy: e.target
                          .value as typeof p.subject_policy,
                        subject_ids: [],
                      })
                    }
                  >
                    <option value="allowlist">指定用户（默认无人获批）</option>
                    <option value="active_users">全部启用用户</option>
                  </select>
                </label>
                {p.subject_policy === "allowlist" && (
                  <label className="grid gap-1 text-sm sm:col-span-2">
                    用户 UUID（每行一个，最多 1000 人）
                    <ListInput
                      multiline
                      aria-label={`策略用户 UUID ${i + 1}`}
                      values={p.subject_ids}
                      disabled={busy}
                      onChange={(e) => update({ subject_ids: e })}
                    />
                  </label>
                )}
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={p.identity_context.includes("groups.membership")}
                    disabled={busy}
                    onChange={(e) =>
                      update({
                        identity_context: e.target.checked
                          ? ["groups.membership"]
                          : [],
                      })
                    }
                  />
                  允许查询用户群成员事实
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={p.enabled}
                    disabled={busy}
                    onChange={(e) => update({ enabled: e.target.checked })}
                  />
                  启用此方向
                </label>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    setDraft({
                      ...draft,
                      policies: draft.policies.filter((_, j) => j !== i),
                    })
                  }
                >
                  移除策略
                </Button>
              </div>
            )
          })}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              setDraft({
                ...draft,
                policies: [
                  ...draft.policies,
                  {
                    source_client_id: "",
                    target_client_id: "",
                    enabled: false,
                    approval_source: "admin_policy",
                    subject_policy: "allowlist",
                    subject_ids: [],
                    scopes: [],
                    identity_context: [],
                  },
                ],
              })
            }
          >
            添加策略
          </Button>
        </section>
        {mismatches.length > 0 && (
          <fieldset className="space-y-2 rounded-md border p-3">
            <legend className="text-sm font-medium">重新批准新登记</legend>
            <p className="text-xs text-muted-foreground">
              选择已核对的新实例，并填写新公钥。受影响目标和策略保存后关闭，需要联调后再次启用。
            </p>
            {mismatches.map((b) => (
              <label
                key={b.client_id}
                className="flex items-center gap-2 text-sm"
              >
                <input
                  type="checkbox"
                  disabled={busy || !clientIDs.includes(b.client_id)}
                  checked={reapprove.includes(b.client_id)}
                  onChange={(e) =>
                    setReapprove(
                      e.target.checked
                        ? [...reapprove, b.client_id]
                        : reapprove.filter((id) => id !== b.client_id)
                    )
                  }
                />
                {b.client_id}
              </label>
            ))}
          </fieldset>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy}
            onClick={() => {
              setRotate(false)
              setConfirm(true)
            }}
          >
            {reapprove.length ? "重新批准并保存" : "保存委托配置"}
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setRotate(true)
              setConfirm(true)
            }}
          >
            轮换委托签名密钥
          </Button>
        </div>
        <Dialog
          open={confirm}
          onOpenChange={(open) => {
            if (!busy) setConfirm(open)
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {rotate ? "轮换委托签名密钥" : "确认委托批准"}
              </DialogTitle>
            </DialogHeader>
            <p className="text-sm">
              {rotate
                ? "新令牌使用新密钥，历史验证公钥保留。"
                : reapprove.length
                  ? `重新批准 ${reapprove.join("、")} 的当前实例，旧授权不会恢复。`
                  : "保存当前来源、目标、用户范围和业务权限批准。扩大批准后，已有来源授权需要重新授权才能获得新能力。"}
            </p>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setConfirm(false)}
              >
                取消
              </Button>
              <Button disabled={busy} onClick={() => void save()}>
                {busy ? "正在保存…" : "确认保存"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}

function ListInput({
  values,
  onChange,
  multiline,
  disabled,
  "aria-label": label,
}: {
  values: string[]
  onChange: (v: string[]) => void
  multiline?: boolean
  disabled?: boolean
  "aria-label": string
}) {
  const [raw, setRaw] = useState(values.join(multiline ? "\n" : " "))
  const canonical = values.join("\u0000")
  const displayed =
    words(raw).join("\u0000") === canonical
      ? raw
      : values.join(multiline ? "\n" : " ")
  const props = {
    "aria-label": label,
    disabled,
    value: displayed,
    onChange: (
      e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
    ) => {
      setRaw(e.target.value)
      onChange(words(e.target.value))
    },
  }
  return multiline ? <Textarea {...props} /> : <Input {...props} />
}

function ScopePicker({
  title,
  label,
  options,
  selected,
  disabled,
  onChange,
}: {
  title: string
  label: string
  options: { scope: string; description: string }[]
  selected: string[]
  disabled: boolean
  onChange: (scopes: string[]) => void
}) {
  if (!options.length) return null
  return (
    <details className="space-y-2 text-sm sm:col-span-2">
      <summary className="cursor-pointer">{title}</summary>
      <p className="text-xs text-muted-foreground">
        按实际部署与业务需要逐项批准。写入不包含读取，资源权限仍由目标服务检查。
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <label key={option.scope} className="flex items-start gap-2">
            <input
              type="checkbox"
              aria-label={`${label} ${option.scope}`}
              disabled={disabled}
              checked={selected.includes(option.scope)}
              onChange={(e) =>
                onChange(
                  e.target.checked
                    ? [...selected, option.scope]
                    : selected.filter((scope) => scope !== option.scope)
                )
              }
            />
            <span>
              {option.description}
              <code className="block text-xs break-all text-muted-foreground">
                {option.scope}
              </code>
            </span>
          </label>
        ))}
      </div>
    </details>
  )
}
