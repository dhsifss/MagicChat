// Run from a host project. This checks actual installed module resolution, not
// only package.json declarations, including the client's peer runtime imports.
import { createRequire } from "node:module";
import { realpathSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dirname, join, sep } from "node:path";
const host = createRequire(process.cwd() + "/package.json");
const entry = join(
  dirname(host.resolve("@chaitin/magicmeet/styles.css")),
  "rtc.js",
);
const pkg = createRequire(entry);
const sourceDirectory = realpathSync(new URL("../vendor/magicmeet/packages/client", import.meta.url));
if (realpathSync(entry).startsWith(sourceDirectory + sep))
  throw new Error("MagicMeet must be injected into the host, not linked to shared source dependencies");
const source = JSON.parse(
  readFileSync(
    new URL(
      "../vendor/magicmeet/packages/client/package.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const installed = JSON.parse(
  readFileSync(join(dirname(entry), "../package.json"), "utf8"),
);
const consumer = host("./package.json");
if (
  consumer.dependencies?.["@chaitin/magicmeet"] !== "workspace:*" ||
  installed.version !== source.version
)
  throw new Error(
    "MagicMeet must be built from the pinned submodule workspace",
  );
for (const name of ["react", "react-dom", "livekit-client"]) {
  const a = realpathSync(host.resolve(name)),
    b = realpathSync(pkg.resolve(name));
  if (a !== b) throw new Error(`duplicate runtime: ${name}`);
  process.stdout.write(`${name}: one resolved runtime\n`);
}
await import(pathToFileURL(entry).href);
