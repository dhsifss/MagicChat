import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { QueryClient } from "@tanstack/react-query"
import type { ClientUser } from "@/core/models"

const queryKeys = {
  currentUser: (target: { id: string; url: string; userId: string }) => [
    "authenticated",
    target.id,
    target.url,
    target.userId,
    "current-user",
  ],
}

const source = ts.transpileModule(
  await readFile(
    new URL("../src/providers/auth-provider.tsx", import.meta.url),
    "utf8",
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  },
).outputText

for (const hasCache of [false, true])
  test(`offline account restoration supplies a complete profile (cached=${hasCache})`, async () => {
    const account = {
      id: "account",
      serverId: "server",
      url: "https://chat.test",
      userId: "user",
      name: "Stored Name",
      email: "me@test",
      avatar: "avatar",
      status: "ready",
    }
    const target = {
      id: account.serverId,
      url: account.url,
      userId: account.userId,
    }
    const index = { accounts: [account], activeAccountId: account.id }
    const queryClient = new QueryClient()
    const key = queryKeys.currentUser(target)
    const cached: ClientUser = {
      id: "user",
      name: "Cached Name",
      nickname: "Nick",
      phone: "123",
      email: "cached@test",
      avatar: "cached",
      createdAt: "2026-01-01",
      lastOnlineAt: null,
      status: "active",
    }
    if (hasCache) queryClient.setQueryData(key, cached)
    const effects: (() => unknown)[] = []
    const published: any[] = []
    const exports: any = {}
    runInNewContext(source, {
      exports,
      require: (name: string) => {
        if (name === "react/jsx-runtime") return { jsx: () => null }
        if (name === "react")
          return {
            createContext: () => ({}),
            useCallback: (fn: unknown) => fn,
            useContext: () => null,
            useEffect: (fn: () => unknown) => effects.push(fn),
            useMemo: (fn: () => unknown) => fn(),
            useRef: (current: unknown) => ({ current }),
            useState: (value: unknown) => [
              value,
              (next: unknown) => published.push(next),
            ],
          }
        if (name === "@tanstack/react-query")
          return { useQueryClient: () => queryClient }
        if (name === "@/data/auth/account-migration")
          return { migrateLegacyAccount: async () => {} }
        if (name === "@/providers/push-coordinator-provider")
          return { usePushCoordinator: () => ({}) }
        if (name === "@/data/query") return { queryKeys }
        if (name === "@/data/auth/account-runtime-instance")
          return {
            accountStore: {
              hydrate: async () => index,
              getCredential: async () => ({ status: "valid" }),
            },
            accountAuthRuntime: {
              prepare() {},
              install() {},
              setUnauthorizedHandler() {},
            },
          }
        if (name === "@/features/bootstrap/session-bootstrap")
          return {
            createSessionBootstrapOperations: () => ({}),
            sessionBootstrapCoordinator: {
              invalidate() {},
              start: async () => {
                throw new Error("offline")
              },
            },
          }
        return {}
      },
    })
    exports.AuthProvider({ children: null })
    const cleanups = effects.map((fn) => fn())
    try {
      for (let n = 0; n < 30 && !published.includes("authenticated"); n++)
        await new Promise((resolve) => setImmediate(resolve))
      assert.ok(published.includes("authenticated"))
      const user = queryClient.getQueryData<ClientUser>(key)!
      assert.equal(user.nickname.trim(), hasCache ? "Nick" : "")
      assert.equal(user.phone.trim(), hasCache ? "123" : "")
      assert.equal(user.id, account.userId)
      if (hasCache) assert.equal(user, cached)
      else
        assert.deepEqual(JSON.parse(JSON.stringify(user)), {
          id: "user",
          name: "Stored Name",
          email: "me@test",
          avatar: "avatar",
          nickname: "",
          phone: "",
          createdAt: "",
          lastOnlineAt: null,
          status: "active",
        })
    } finally {
      for (const cleanup of cleanups)
        if (typeof cleanup === "function") cleanup()
      queryClient.clear()
    }
  })
