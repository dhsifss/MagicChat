# 旧文档离线转换工具

本目录提供 Yjs 状态解码、Markdown 导出、DOCX 转换及资产校验。工具只读取调用者提供的本地快照和图片，生成本地文件，不需要数据库、账号密码或服务地址。

文档由独立部署的 [MagicDoc](https://github.com/chaitin/MagicDoc) 管理，配置见[接入说明](../../docs/documents/integration.md)。迁移方向为 Tiptap/Yjs 富文本转 DOCX、Markdown 保留 UTF-8 原文。工具不承担远端导入、所有者与权限恢复；完整升级迁移的前提见[迁移方案](../../docs/documents/upgrade-migration-feasibility.md)。

## 构建和检查

```sh
cd tools/document-migration
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

以下命令在本目录执行。转换环境需要固定版本的 Node 与构建产物，不包含在 MagicChat 的 Go 发行镜像中，也不加入 Compose 或发布在线服务镜像。

## 从源快照导出

```sh
node dist/export-cli.js source.json document.md
node dist/export-cli.js source.json document.docx assets.json
```

`source.json` 包含已冻结的旧文档快照，格式如下：

```json
{
  "document_type": "markdown",
  "state": "BASE64_YJS_UPDATE",
  "source_state_sha256": "SHA256_OF_DECODED_STATE"
}
```

`document_type` 为 `markdown` 时输出 `.md`，为 `document` 时输出 `.docx`。工具先校验解码后快照的 SHA-256；摘要错误、未知结构或缺少图片字节时中止，不覆盖输出文件。Markdown 的正文、空白和引用保持原样，引用的附件仍需在完整迁移流程中单独处理。

## 检查或转换原始富文本快照

```sh
node dist/convert-cli.js inspect input.ydoc
node dist/convert-cli.js convert input.ydoc output.docx assets.json
```

`input.ydoc` 为已冻结的 Yjs 二进制快照，不是接口 JSON。`assets.json` 可选；正文含图片时必须提供对应字节、格式和尺寸：

```json
{"file:image-id":{"path":"/private/image.png","type":"png","width":640,"height":480}}
```

图片映射键使用 `file:<fileId>` 或 `url:<externalUrl>`，与原快照中的图片引用对应。未知节点、不能保真的样式或缺失图片会使转换失败，应保留源数据并处理失败。转换产物还需在目标服务中验证显示和编辑。重试应复用已保存的产物，不能假设每次 DOCX 转换的文件字节摘要一致。
