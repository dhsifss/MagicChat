// Offline conversion of a flushed legacy Yjs snapshot. The application compares
// source_state_sha256 again under its document lock before publishing a binding.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import * as Y from "yjs";
import { decodeRichState, type ImageAsset } from "./docx-converter.js";
import { convertNativeRich } from "./native-rich-converter.js";

const [input, output, assetPath] = process.argv.slice(2);
if (!input || !output) throw new Error("Usage: external-migrate-cli input.json output.json [assets.json]");
const source = JSON.parse(await readFile(input, "utf8"));
const state = Buffer.from(source.state, "base64");
if (createHash("sha256").update(state).digest("hex") !== source.source_state_sha256) throw new Error("Source snapshot checksum mismatch");
const seed: Record<string, unknown> = { source_state_sha256: source.source_state_sha256 };
if (source.document_type === "markdown") {
  const document = new Y.Doc();
  Y.applyUpdate(document, state);
  seed.markdown = document.getText("markdown").toString();
  document.destroy();
} else if (source.document_type === "document") {
  const assets = new Map<string, ImageAsset>();
  if (assetPath) {
    const files = JSON.parse(await readFile(assetPath, "utf8"));
    for (const [key, asset] of Object.entries(files) as Array<[string, ImageAsset & { path: string }]>) {
      assets.set(key, { ...asset, data: await readFile(asset.path) });
    }
  }
  seed.rich_content = convertNativeRich(decodeRichState(state), assets);
} else throw new Error("Unsupported legacy document type");
await writeFile(output, JSON.stringify(seed), { mode: 0o600 });
