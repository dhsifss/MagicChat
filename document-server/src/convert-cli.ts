import { readFile, writeFile } from "node:fs/promises";
import {
  convertRichDocument,
  decodeRichState,
  inspectRichDocument,
  type ImageAsset,
} from "./docx-converter.js";

const [action, input, output, assetPath] = process.argv.slice(2);
if (!input || !["inspect", "convert"].includes(action ?? ""))
  throw new Error(
    "Usage: node dist/convert-cli.js inspect|convert input.ydoc [output.docx] [assets.json]",
  );
const root = decodeRichState(await readFile(input));
if (action === "inspect")
  process.stdout.write(
    JSON.stringify({ document: root, report: inspectRichDocument(root) }),
  );
else {
  if (!output) throw new Error("Output DOCX path required");
  const assets = new Map<string, ImageAsset>();
  if (assetPath) {
    const files = JSON.parse(await readFile(assetPath, "utf8")) as Record<
      string,
      { path: string; type: ImageAsset["type"]; width: number; height: number }
    >;
    for (const [key, asset] of Object.entries(files))
      assets.set(key, { ...asset, data: await readFile(asset.path) });
  }
  const result = await convertRichDocument(root, assets);
  await writeFile(output, result.data);
  process.stdout.write(JSON.stringify(result.report));
}
