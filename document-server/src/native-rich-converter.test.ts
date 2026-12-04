import assert from "node:assert/strict";
import test from "node:test";
import { convertNativeRich } from "./native-rich-converter.js";
import type { RichNode } from "./docx-converter.js";

test("native migration preserves headings, marks, lists, checks and merged tables as JSON", () => {
  const root: RichNode = {
    type: "doc",
    content: [
      {
        type: "heading",
        attrs: { level: 2, textAlign: "center" },
        content: [
          {
            type: "text",
            text: "原生 😀",
            marks: [
              { type: "bold" },
              { type: "link", attrs: { href: "https://example.com" } },
            ],
          },
        ],
      },
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: true },
            content: [
              { type: "paragraph", content: [{ type: "text", text: "Done" }] },
            ],
          },
        ],
      },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                attrs: { colspan: 2, rowspan: 1, colwidth: [100, 100] },
                content: [{ type: "paragraph" }],
              },
            ],
          },
        ],
      },
    ],
  };
  assert.deepEqual(convertNativeRich(root), root);
});
test("native migration embeds private image bytes and refuses unsupported styling", () => {
  const root: RichNode = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "documentImage", attrs: { fileId: "image", alt: "sample" } },
        ],
      },
    ],
  };
  const result = convertNativeRich(
    root,
    new Map([
      [
        "file:image",
        {
          data: Buffer.from("image"),
          type: "png" as const,
          width: 1,
          height: 1,
        },
      ],
    ]),
  );
  assert.equal(result.content![0]!.content![0]!.type, "image");
  assert.match(
    String(result.content![0]!.content![0]!.attrs!.src),
    /^data:image\/png;base64,/,
  );
  assert.throws(() => convertNativeRich(root), /Missing image/);
  assert.throws(
    () =>
      convertNativeRich({
        type: "doc",
        content: [
          { type: "paragraph", attrs: { blockBackgroundColor: "#fff" } },
        ],
      }),
    /background/,
  );
  assert.deepEqual(
    convertNativeRich({
      type: "doc",
      content: [
        {
          type: "paragraph",
          attrs: { blockBackgroundColor: "", textAlign: null },
        },
      ],
    }),
    { type: "doc", content: [{ type: "paragraph" }] },
  );
});
