import {
  integrationWorkerHost,
  type IntegrationTransport,
} from "../../../sdk/hosts/integrations";
export function mobileIntegrationHost(request: IntegrationTransport) {
  return integrationWorkerHost((receive, fail) => {
    const worker = new Worker("/sdk/hosts/integration-web-worker.js", {
      type: "module",
    });
    worker.onmessage = (event) => receive(event.data);
    worker.onerror = fail;
    worker.postMessage({ t: "init", value: "/sdk/core.wasm" });
    return worker;
  }, request);
}
