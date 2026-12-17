import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { AppState } from "react-native";
import { useAuth, useAuthenticatedSession } from "@/providers/auth-provider";
import { createMobileIntegrations } from "@/data/integration-sdk";
import type {
  IntegrationClient,
  ModuleSnapshot,
} from "../../../sdk/typescript/integrations";
const Modules = createContext<ModuleSnapshot | null>(null);
const Context = createContext<Promise<IntegrationClient> | null>(null);
export function IntegrationProvider({ children }: { children: ReactNode }) {
  const target = useAuthenticatedSession();
  const { generation } = useAuth();
  const scope = JSON.stringify([
    target.id,
    target.url,
    target.userId,
    generation,
  ]);
  const [modules, setModules] = useState<{
    scope: string;
    snapshot: ModuleSnapshot;
  } | null>(null);
  const [entry, setEntry] = useState<{
    scope: string;
    client: Promise<IntegrationClient>;
  } | null>(null);
  useEffect(() => {
    let closed = false;
    let stop: (() => void) | undefined;
    const client = createMobileIntegrations(target);
    setEntry({ scope, client });
    void client
      .then(async (sdk) => {
        if (closed) {
          await sdk.close();
          return;
        }
        stop = sdk.subscribe((event) => {
          if (!closed && event.name === "integrations.changed")
            setModules({ scope, snapshot: event.data });
        });
        await sdk.modules.watch();
      })
      .catch(() => {});
    const subscription = AppState.addEventListener("change", (state) => {
      void client
        .then((sdk) => sdk.modules.setForeground(state === "active"))
        .catch(() => {});
    });
    return () => {
      closed = true;
      stop?.();
      subscription.remove();
      void client.then((sdk) => sdk.close()).catch(() => {});
    };
  }, [scope, target]);
  return (
    <Modules.Provider
      value={modules?.scope === scope ? modules.snapshot : null}
    >
      <Context.Provider value={entry?.scope === scope ? entry.client : null}>
        {children}
      </Context.Provider>
    </Modules.Provider>
  );
}
export function useIntegrations() {
  return useContext(Context);
}

export function useIntegrationModules() {
  return useContext(Modules);
}
