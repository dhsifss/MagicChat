# 旧文档离线转换工具

本目录提供 Yjs 状态解码、Markdown 导出、原生结构化 JSON 和 DOCX 转换及资产校验。它不是在线文档服务，不加入 Compose，也不发布编辑器或协作镜像。

文档由独立部署的 [MagicDoc](https://github.com/chaitin/MagicDoc) 管理，配置见 [接入说明](../docs/documents/integration.md)。当前迁移方向为 Tiptap/Yjs 富文本转 DOCX、Markdown 保留 UTF-8 原文；完整无人值守导入与权限恢复尚未实现，前提见 [迁移方案](../docs/documents/upgrade-migration-feasibility.md)。

## 构建和检查

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

命令在本目录执行。转换环境尚未包含在 MagicChat 的 Go 发行镜像中，迁移器需另外提供固定版本的 Node 与构建产物。

## DOCX 转换

```sh
node dist/convert-cli.js inspect input.ydoc
node dist/convert-cli.js convert input.ydoc output.docx assets.json
```

`input.ydoc` 为已冻结的 Yjs 二进制快照，不是接口 JSON。`assets.json` 可选；正文含图片时必须提供对应字节、格式和尺寸：

```json
{"原图片引用":{"path":"/private/image.png","type":"png","width":640,"height":480}}
```

未知节点、不能保真的样式或缺失图片会使转换失败；保留源数据并处理失败，不应发布简化后的正文。转换产物还需在目标服务中验证显示和编辑。重试应复用已保存的产物，不能假设每次 DOCX 转换的文件字节摘要一致。

## 历史项目绑定转换

```sh
node dist/external-migrate-cli.js source.json seed.json [assets.json]
```

该入口接收旧 `GET /api/client/documents/:id/external-source` 的源快照 JSON，校验摘要后导出 Markdown 或原生结构化 JSON。它由 `scripts/migrate-external-documents.py` 包装，旧流程向 `external-session` 提交并建立项目绑定。

此入口不负责将富文本转为 DOCX，也不完成 MagicDoc 的受限服务认证、真实所有者和原有权限导入。旧脚本不能作为当前独立文档迁移命令；可复用解码、资产检查和源摘要验证，不应沿用旧发布语义。原数据库状态及文件须保留。
