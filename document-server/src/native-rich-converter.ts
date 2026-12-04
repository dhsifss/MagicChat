import type { RichNode, ImageAsset } from "./docx-converter.js";
import { inspectRichDocument, imageKey } from "./docx-converter.js";

// Convert the persisted Tiptap structure directly, preserving semantic nodes.
// Reject attributes the remote schema cannot retain instead of silently losing them.
export function convertNativeRich(
  root: RichNode,
  assets = new Map<string, ImageAsset>(),
): RichNode {
  inspectRichDocument(root);
  function visit(source: RichNode): RichNode {
    const node: RichNode = structuredClone(source);
    for (const [key, value] of Object.entries(node.attrs ?? {})) {
      if (value == null || (key === "blockBackgroundColor" && value === ""))
        delete node.attrs![key];
      else if (key === "blockBackgroundColor" && value !== "")
        throw new Error(
          "Review unsupported native background styling before migration",
        );
    }
    if (node.type === "documentImage") {
      const asset = assets.get(imageKey(source));
      if (!asset) throw new Error(`Missing image asset: ${imageKey(source)}`);
      if (source.attrs?.alignment && source.attrs.alignment !== "left")
        throw new Error("Review image alignment before native migration");
      node.type = "image";
      node.attrs = {
        src: `data:image/${asset.type === "jpg" ? "jpeg" : asset.type};base64,${Buffer.from(asset.data).toString("base64")}`,
        alt: source.attrs?.alt ?? null,
      };
      if (source.attrs?.width)
        throw new Error("Review image dimensions before native migration");
    }
    if (node.type === "horizontalRule") {
      if (
        (source.attrs?.thickness && source.attrs.thickness !== 1) ||
        (source.attrs?.lineStyle && source.attrs.lineStyle !== "solid")
      )
        throw new Error("Review custom separator before native migration");
      delete node.attrs;
    }
    if (["tableCell", "tableHeader"].includes(node.type)) {
      if (source.attrs?.align || source.attrs?.backgroundColor)
        throw new Error("Review table cell styling before native migration");
    }
    if (node.attrs && !Object.keys(node.attrs).length) delete node.attrs;
    if (source.content) node.content = source.content.map(visit);
    return node;
  }
  return visit(root);
}
