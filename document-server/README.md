# 旧文档数据迁移工具

MagicChat 的在线文档与协作由独立部署的 [MagicDoc](https://github.com/chaitin/MagicDoc) 提供，配置和操作见 [接入说明](../docs/documents/integration.md)。此目录不加入 Compose，不构建或发布在线服务镜像。

本目录提供 Yjs 状态解码、原生富文本/DOCX 转换、资产校验和离线命令。`pnpm build` 生成离线转换入口，`pnpm typecheck` 与 `pnpm test` 验证正文转换与保真校验。

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/external-migrate-cli.js source.json seed.json [assets.json]
```

`source.json` 来自认证的 `GET /api/client/documents/:id/external-source`，包含原状态和 SHA-256。工具将 Markdown 精确导出为 UTF-8，将富文本直接映射为原生结构化 JSON；无法保真的样式或缺失图片会中止迁移。输出文件权限为 0600。随后由迁移脚本提交到 `POST /api/client/documents/:id/external-session`，服务端核对源摘要后建立远端绑定。

[迁移脚本](../scripts/migrate-external-documents.py) 包装账号登录、状态获取、转换、提交和登出。原数据库状态和文件仍保留。
