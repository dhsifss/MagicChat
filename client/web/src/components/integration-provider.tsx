import { useEffect, useState, type ReactNode } from "react"
import { useClientData } from "@/lib/client-data-context"
import { createWebIntegrations } from "@/lib/integration-sdk"
import type { IntegrationClient } from "../../../sdk/typescript/integrations"
import { IntegrationContext as Context } from "@/lib/integration-context"
export function IntegrationProvider({ children }: { children: ReactNode }) {
  const { me } = useClientData()
  const [state, setState] = useState<{
    userId: string
    client: IntegrationClient
  } | null>(null)
  useEffect(() => {
    let disposed = false
    let client: IntegrationClient | undefined
    void createWebIntegrations(me.id)
      .then(async (value) => {
        if (disposed) {
          await value.close()
          return
        }
        client = value
        setState({ userId: me.id, client: value })
      })
      .catch(() => {
        if (!disposed) setState(null)
      })
    return () => {
      disposed = true
      void client?.close()
    }
  }, [me.id])
  return (
    <Context.Provider value={state?.userId === me.id ? state.client : null}>
      {children}
    </Context.Provider>
  )
}
