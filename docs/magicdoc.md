# 接入独立 MagicDoc

独立服务由文档系统维护，源码位于 [chaitin/MagicDoc](https://github.com/chaitin/MagicDoc)。当前局域网服务是 `http://10.10.4.141:18084/`。MagicChat 通过工作台兼容接口接入，不需要构建 MagicDoc 镜像或初始化子模块。

## 配置

```dotenv
MAGICDOC_ENABLED=true
MAGICDOC_URL=http://10.10.4.141:18084
MAGICDOC_PUBLIC_URL=https://docs.example.com
MAGICDOC_HOSTNAME=docs.example.com
```

`MAGICDOC_URL` 是 MagicChat Server 与网关能够访问的独立服务 origin。配置独立服务时必须显式设置 `MAGICDOC_PUBLIC_URL`，它应是服务端与客户端均可访问的固定来源文档网关，不自动回退为独立服务地址。HTTPS 客户端必须使用 HTTPS 文档入口；内网 HTTP 服务可由 Caddy 转发到单独 HTTPS 域名，不关闭浏览器混合内容检查。网关转发 WebSocket、工作台、编辑器和下载资源，不转发 MagicChat 登录 Cookie 或 Authorization。

MagicDoc `/example/` 的 Office 文件按请求来源划分工作区。MagicChat 对这些接口的文件查询、上传、编辑配置和下载均经 `MAGICDOC_PUBLIC_URL`，与浏览器使用同一固定出口。网关须移除 `X-Forwarded-For`、`X-Real-IP`，服务端须能解析该域名并信任其 TLS 证书；仓库 Caddy 配置已移除这些来源头。多网关实例还需确保固定出口或共享同一提供方文件工作区。富文本和 Markdown 的服务端接口继续直连 `MAGICDOC_URL`。

已有 Office 文件若保存在其他来源的工作区，应先搬迁或恢复网关出口。现有绑定不会因文件不可见而重新上传初始正文。新绑定的上传重试必须先成功读取有效文件列表；查询失败直接报错，保留远端正文及本地未绑定状态，稍后可重试复用原文件。

MagicChat Server 进程的 `MAGICDOC_MAX_DOCUMENT_BYTES` 用于独立服务接入，默认 52428800 字节（50 MiB），允许 1 至 209715200 字节（200 MiB）；无效值会使配置加载失败。该值用于 MagicChat 的导入和远端响应读取限制，独立 MagicDoc 自身的限制仍由其部署配置决定。

```sh
docker compose up -d server caddy
python3 scripts/magicdoc-qa.py --url http://10.10.4.141:18084
```

当前 MagicDoc 工作台没有账号/ACL。MagicChat 管理自身登录、项目目录和文档映射，文档内容授权由文档服务负责，直接访问工作台的统一账号及权限控制由后续 MagicDoc 版本提供。具体边界见 [设计方案](magicdoc-integration-design.md)。

## 迁移已有文档

1. 备份 MagicChat PostgreSQL、私有文件和旧编辑器持久卷。
2. 让旧 Office 编辑会话完成最终保存；暂停旧编辑入口。旧 Markdown/Yjs 协作服务完成落盘后停止。
3. 更新 MagicChat Server，运行当前数据库迁移。新建文档使用远端引擎，已有文档保留 ID 和源数据。
4. 在 `document-server/` 安装依赖并运行 `pnpm build`，仅构建离线转换器。
5. 使用有权限的账号，对明确指定的文档执行迁移：

```sh
export MAGICCHAT_MIGRATION_PASSWORD='从安全凭据来源读取'
python3 scripts/migrate-external-documents.py \
  --server https://chat.example.com \
  --email owner@example.com \
  --document-id DOCUMENT_UUID
```

本地测试证书可通过 `--ca-cert /path/to/root.crt` 指定。富文本图片使用 `--assets-json` 提供已下载的原图及尺寸映射；格式与离线转换器的资产映射一致。转换出现警告时先检查，不发布简化后的文件。

迁移脚本只使用认证 API；Yjs 导出带摘要，提交时再次核对。Office 存在活动编辑会话时明确拒绝迁移；关闭并保存后重试。同一文档重试复用已有远端绑定。远端创建成功但本地尚未绑定时，须核对创建源指纹后才能恢复；源已变化或旧副本没有指纹时返回冲突，先核对源数据与远端内容，不直接覆盖或重传。部署地址变化时先按运维流程搬迁远端文件和绑定，不自动创建空白副本。

升级前须在原版本完成旧编辑器最终保存和落盘，当前版本仅接入独立 MagicDoc。迁移后的下载回读摘要与源快照核对一致后，再归档旧环境。保留数据库中的源状态和文件，不执行破坏性回退；后续编辑的正文权威在远端 MagicDoc。

## 检查

检查命令、数据库测试前提、各客户端人工验收步骤及当前限制见 [接入验证指南](magicdoc-validation.md)。健康检查只确认服务可访问，编辑保存与多人协作须单独验收。

## 原生富文本修复

升级启动时只执行数据库结构迁移，不自动转换文档正文。旧 Tiptap/Yjs 富文本通过 `scripts/migrate-external-documents.py` 直接迁移为原生结构化正文；从未打开、没有协作快照的旧富文本也使用原生空正文。线上已经转为 DOCX 的原生文档需要按下述流程单独修复，不会在启动时自动重转。

新建富文本和未迁移的 Tiptap 数据直接接入原生 JSON 文档。已转成 DOCX 的原生文档要从远端最新文件转换，先停止旧编辑会话；使用 MagicDoc 的“导入 Word”为原生文档后核对正文，再用原项目成员的认证会话提交：

```json
{"source_sha256":"最新 DOCX 文件的 SHA-256","remote_key":"rich:新原生文档 ID"}
```

请求地址：`POST /api/client/documents/:id/native-rich`。源摘要不匹配返回冲突，原绑定保持不变。服务端备份源文件和目标正文并写入迁移审计后切换绑定；重复相同修复请求不会再次创建审计。上传的 Word 文件保持 Office 格式。原生富文本的持久保存和冲突提示由当前 MagicDoc 提供，尚无实时合并能力。
