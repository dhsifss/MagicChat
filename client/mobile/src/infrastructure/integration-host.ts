import { requireOptionalNativeModule } from "expo-modules-core";
import {
  integrationWorkerHost,
  type IntegrationTransport,
} from "../../../sdk/hosts/integrations";
import type { Frame } from "../../../sdk/hosts/common/protocol";
let serial = 0;
export function mobileIntegrationHost(request: IntegrationTransport) {
  return integrationWorkerHost((receive, fail) => {
    const native = requireOptionalNativeModule("MagicChatClientSDK");
    if (!native) throw new Error("客户端内核未安装，请重新构建应用");
    const scope = `integration-${Date.now()}-${++serial}`;
    const subscription = native.addListener(
      "onFrame",
      (event: { scope: string; frame: string }) => {
        if (event.scope !== scope) return;
        try {
          receive(JSON.parse(event.frame) as Frame);
        } catch {
          fail();
        }
      },
    );
    void native
      .openAsync(scope)
      .then(() => receive({ t: "ready" }))
      .catch(fail);
    return {
      postMessage: (frame) => {
        void native.postAsync(scope, JSON.stringify(frame)).catch(fail);
      },
      terminate: async () => {
        subscription.remove();
        await native.closeAsync(scope);
      },
    };
  }, request);
}
