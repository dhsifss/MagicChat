# 接入独立 MagicDoc

独立服务由文档系统维护，源码位于 [chaitin/MagicDoc](https://github.com/chaitin/MagicDoc)。当前局域网服务是 `http://10.10.4.141:18084/`。MagicChat 通过工作台兼容接口接入，不需要构建 MagicDoc 镜像或初始化子模块。

## 接入边界与协议

MagicChat维护登录、项目目录、文档卡片、ID与远端映射；MagicDoc独立维护正文、编辑、协作、保存和导出。网关仅转发，不运行编辑器或存另一份协作正文；项目不部署MagicDoc、不保留子模块。当前兼容接口核对基线为[4e1fc2ce](https://github.com/chaitin/MagicDoc/tree/4e1fc2ce678193f85f2aca70af9fe793ac67e515)。

| 能力 | 当前接口 |
| --- | --- |
| Office列表／上传／打开 | `/example/files/`、`/example/upload`、`/studio/?file=...` |
| Markdown | `/studio/api/markdown/`、`/studio/?md=...` |
| 原生富文本 | `/studio/api/documents/`、`/studio/?doc=...`，`file_type=rich`及 `rich:` key |
| 下载 | 从编辑配置取得签名地址，只访问配置服务下 `/example/download`，不执行返回脚本 |

适配入口为 `server/internal/application/document/external.go`。迁移63的 `document_external_bindings`保存服务地址、远端key及源SHA-256，正文引擎为external；同文档首次绑定通过数据库advisory lock串行协调，提交前重验源版本。远端成功但本地失败仅允许同源重试复用，不覆盖后续编辑；不因标题或部署地址变化静默创建副本。标题属于项目元数据，删除移除项目入口、远端文件保留。

卡片发送、转发、撤回和删除不授予或撤销文档权限；内容鉴权属于MagicDoc，目录管理、初始上传、迁移源及原文件仍要求项目权限。当前服务没有正式账号／ACL，不能视为生产文件隔离；MagicChat 的 [OIDC Provider](oidc-provider.md) 已实现，MagicDoc 统一身份与资源授权集成仍按[设计](oidc-design.md)待落地。客户端打开、导出与账号隔离见[文档工作区](clients.md)。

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

## 原生富文本修复

升级启动时只执行数据库结构迁移，不自动转换文档正文。图片内嵌为data URL，无法保真的节点／样式应中止迁移，保留原状态。旧 Tiptap/Yjs 富文本通过 `scripts/migrate-external-documents.py` 直接迁移为原生结构化正文；从未打开、没有协作快照的旧富文本也使用原生空正文。线上已经转为 DOCX 的原生文档需要按下述流程单独修复，不会在启动时自动重转。

新建富文本和未迁移的 Tiptap 数据直接接入原生 JSON 文档。已转成 DOCX 的原生文档要从远端最新文件转换，先停止旧编辑会话；使用 MagicDoc 的“导入 Word”为原生文档后核对正文，再用原项目成员的认证会话提交：

```json
{"source_sha256":"最新 DOCX 文件的 SHA-256","remote_key":"rich:新原生文档 ID"}
```

请求地址：`POST /api/client/documents/:id/native-rich`。源摘要不匹配返回冲突，原绑定保持不变。服务端备份源文件和目标正文，迁移64记录旧／新key、源摘要及备份位置，再原子切换绑定；重复相同修复请求不会再次创建审计。上传的 Word 文件保持 Office 格式。原生富文本的持久保存和冲突提示由当前 MagicDoc 提供，尚无实时合并能力。

## 验证准备

- 使用独立测试账号、项目和文档；迁移前备份数据库、私有文件与旧编辑器持久数据。
- 按接入说明配置 `MAGICDOC_URL` 和 `MAGICDOC_PUBLIC_URL`。Office 请求必须经过服务端与客户端共同可达的固定来源网关；HTTPS 客户端使用 HTTPS 文档入口。
- 原生客户端安装包含当前 WebView 补丁和注入脚本的构建；测试设备能访问 MagicChat、文档网关和会议服务。使用测试证书时，各设备须信任对应 CA。

## 自动化检查

以下命令从仓库根目录执行，各 Node 项目须先安装锁定依赖：

```sh
scripts/verify-deploy-config.sh
(cd server && go test ./...)
(cd client/web && pnpm typecheck && pnpm lint && pnpm test && pnpm build)
(cd client/desktop && pnpm typecheck && pnpm test && pnpm build)
(cd client/mobile && pnpm typecheck && pnpm test)
(cd document-server && pnpm typecheck && pnpm test && pnpm build)
```

桌面原生视图集成检查需要能够运行 Electron 的图形环境：

```sh
(cd client/desktop && pnpm test:documents:electron)
```

PostgreSQL 专项测试需要 `POSTGRES_TEST_DSN`；未配置时会跳过，普通测试通过不能代替数据库验收。使用隔离测试数据库配置该变量后执行：

```sh
(cd server && go test -count=1 ./internal/store ./internal/application/document)
(cd server && go test -race -count=1 ./internal/application/document)
```

这些测试覆盖数据库迁移、源数据保留、首次绑定并发及导入幂等。不要将测试 DSN 指向业务数据库。

独立服务连通性检查：

```sh
python3 scripts/magicdoc-qa.py --url http://10.10.4.141:18084
```

该脚本只检查健康接口、工作台、文件列表和编辑器脚本可访问，不验证编辑、持久保存或多人协作。

## 人工验收

| 场景 | 操作与预期 |
| --- | --- |
| 目录与打开 | 从主导航进入文档主页；从卡片打开指定文档。覆盖新建、导入、重命名、移动和下载；支持的格式均能打开。PDF 和图表通过导入创建，空白创建应明确拒绝。 |
| 持久保存与导出 | 输入中文、emoji 和格式内容，等待 MagicDoc 确认保存后重开；下载并回读文件核对内容。新文档首次打开前也能下载初始正文或原始上传文件。 |
| 多人编辑 | 两个独立账号在不同设备打开同一 Markdown 或 Office 文档，双向编辑并重开核对。原生富文本验证保存与过期版本冲突提示。 |
| 卡片与权限边界 | 向群聊、私聊及话题发送和转发卡片，接收方打开同一远端文档。卡片发送、撤回和删除不改变文档授权。非项目成员不能修改项目目录、初始化上传或读取迁移源与原文件。 |
| 导航与会议 | 编辑中使用侧栏、浏览器前进后退、原生返回、重连和退出，确认离开保护及取消后的状态。会议中切换文档和聊天，确认通话持续、会议控件可用、聊天阅读位置保留。 |
| 桌面视图 | 检查浅色/深色主题、窗口缩放、内容缩放、弹窗与会议浮层。模拟入口不可用，再恢复服务并重连，确认错误可见且能重新打开。 |
| 移动端导出 | 在 iOS 和 Android 真机上导出 Markdown、原生富文本 Word 和支持的 Office 文件；核对长中文文件名、扩展名、MIME/UTI、系统文件面板及文件内容。覆盖空 Markdown、账号切换、退出和失败时的缓存清理。 |
| 请求隔离 | 在浏览器及原生内嵌环境中确认外部编辑器不能携带 MagicChat 凭据修改应用数据；下载凭据仅发送至当前会话服务器，文档服务请求不携带 MagicChat Cookie 或 Bearer Token。 |
| 迁移与恢复 | 在备份副本上迁移已有文档，核对 ID、链接、正文、图片及源数据保留；摘要冲突时拒绝提交。模拟远端上传成功而本地提交失败，重试应复用已有远端文件；文件查询失败应中止，不重复上传初始正文。 |

每次发布按目标平台实际验收。自动化测试、浏览器模拟消息和 Electron 检查不能代替 iOS/Android 真机文件面板或实际远端多人编辑验证。测试结果、环境版本、跳过项和必要证据记录在对应 PR 或 CI 产物中。

## 当前能力限制

- 当前测试 MagicDoc 尚未提供正式账号与文件 ACL。文档授权由文档服务负责；独立入口和内嵌入口的统一身份与权限验收，需待其接口落地后完成，设计见 [OIDC 集成方案](oidc-design.md)。
- 原生富文本使用乐观版本冲突保护，尚无实时合并；Markdown 和 Office 的多人协作需分别验收。
- 外层客户端无法准确读取远端保存状态，离开保护要求用户先确认已保存或同步。
- Markdown 当前远端接口限制为 2 MiB；MagicChat 导入及远端响应限制由 `MAGICDOC_MAX_DOCUMENT_BYTES` 控制；移动端生成文件的分块导出上限为 50 MiB。分别验证对应边界。
