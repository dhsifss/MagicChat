# MagicDoc 文档接入与迁移设计

> 状态：首版接入已实施；本地验证与生产验收范围见 [接入、迁移与验证](magicdoc.md)。富文本文档使用 DOCX。
> 范围：server、document-server、client/web、MagicDoc、Compose 与反向代理。

本文定义文档的业务归属、编辑接入、保存协议和存量迁移。新增表、接口及服务端适配已进入首版实现；上线仍需按第 11 节在目标环境验收，存量迁移由独立命令显式执行。上游源码依据见文末。

## 1. 核心原则与功能范围

- MagicChat 管理项目、目录、文档身份、标题、权限、分享和贡献者；MagicDoc 提供 Office 编辑、排版与实时协作。
- 现有 Tiptap 富文本文档转换为 DOCX；Markdown 保留现有格式、编辑器和协作链路。
- 保留文档 ID、目录层级、排序、创建者、历史贡献者及已有消息卡片链接。正文逐份备份、校验和切换。
- PostgreSQL 管理业务状态和正文版本指针，私有对象存储保存不可变 DOCX，DocumentServer 管理活动编辑状态。
- 同一活动协作房间共用一个 `document.key`；持久保存产生新文件版本，房间关闭后再次打开才更换 key。
- 文档引擎、协作同步和文件持久化分别判断；只有正文及版本指针提交成功，才能确认文件已保存。
- 写操作幂等，旧连接、旧 worker 和迟到回调按代次隔离；恢复期间保留原正文与恢复材料。

| 文档 | 目标编辑方式 | 正文与协作 |
| --- | --- | --- |
| 富文本 `document`，迁移完成或新建启用 | MagicDoc Office | 私有 DOCX + DocumentServer |
| 富文本 `document`，尚未迁移 | 原 Tiptap 编辑器 | Yjs `body` + Hocuspocus |
| Markdown `markdown` | 原 CodeMirror 编辑器 | Yjs `markdown` + Hocuspocus |
| 目录 `folder` | MagicChat 目录操作 | Go CRUD，无正文 |

第一阶段支持新建、编辑、多人协作、重命名、移动、删除、发送文档卡片、下载 DOCX/PDF。表格、演示、外部 Office 文件导入、匿名分享、细粒度 ACL 和版本历史 UI 属于后续扩展；内部文件版本用于恢复。

首批交付覆盖已有 Web 文档页面。原生桌面和移动端的完整入口另行验收；窄屏访问需明确提供可用的编辑或只读体验。

## 2. 架构与模块职责

```mermaid
flowchart TD
  C["MagicChat 文档页面"] --> G["Go 文档与权限 API"]
  G --> D["PostgreSQL 数据库"]
  C --> T{"正文引擎"}
  T -->|"Markdown / 待迁移"| Y["Hocuspocus / Yjs"]
  Y --> D
  T -->|"MagicDoc"| H["MagicDoc 嵌入宿主页"]
  H --> E["MagicDoc DocumentServer"]
  E -->|"正文读取 / 保存回调"| G
  E -->|"鉴权 / 编辑事件"| G
  G --> S["私有对象存储"]
```

MagicChat 作为生产文件宿主。MagicDoc 当前通过 `/example/` 示例宿主管理文件，本机工作台的账号、分享和文件权限不能替代业务鉴权；生产使用独立嵌入宿主页。

| 位置 | 职责 |
| --- | --- |
| `server/internal/application/document/` | 元数据、项目权限、Office 房间、保存、贡献者与迁移协调 |
| `server/internal/api/http/client/document.go` | 用户身份、请求校验、客户端协议与错误响应 |
| `server/internal/store/`、`server/migrations/` | 正文引擎、版本、参与者、任务及数据库约束 |
| `server/internal/objectstore/`、`server/internal/infrastructure/filestorage/` | 补齐 private bucket 的持久读写与授权下载 |
| `document-server/src/` | Markdown/旧富文本协作、迁移写入屏障、显式落盘及引擎守卫 |
| `client/web/src/pages/document-page.tsx` 及文档组件 | 引擎分流、项目侧栏、标题、分享、编辑状态和离开保护 |
| `MagicDoc/studio/` | 嵌入宿主页、SDK 配置、宿主命令与错误展示 |
| `MagicDoc/editor/` | 定制工具栏、消息桥，以及新增服务端鉴权和编辑事件适配 |
| `compose.yml`、`deploy/caddy/` | 独立 DocumentServer、域名代理、WebSocket 和服务网络 |

MagicDoc 的服务端适配需纳入源码、构建和版本锁定。现有 `editor/Dockerfile` 主要替换前端，发布前端不能替代服务端能力交付。

## 3. 数据模型与一致性

### 3.1 权威状态

| 数据 | 权威来源 |
| --- | --- |
| 项目、目录、排序、MagicDoc 文档标题 | `documents` |
| Markdown/旧富文本标题 | `Y.Text("title")`，`documents.title` 为投影 |
| Markdown/旧富文本正文 | `document_collab_states.ydoc_state` |
| MagicDoc 已持久化正文 | 当前 revision 指向的私有 DOCX |
| Office 正在编辑的内容 | DocumentServer 活动状态，保存完成后发布为 revision |
| 在线人员、光标与选区 | 编辑器的临时协作状态，不作为贡献者记录 |

迁移后的 Yjs 源状态冻结保留，不与 DOCX 双向同步。DocumentServer 缓存参与故障恢复，但不替代正文版本备份。

### 3.2 元数据与新增表

`documents` 增加 `content_engine`、`content_epoch` 和 `metadata_version`：

- `content_engine`：文档为 `yjs / magicdoc`，目录为空；Markdown 固定为 `yjs`。升级仅将已有文档节点回填为 `yjs`，由数据库 CHECK 约束合法组合。
- `content_epoch`：每次引擎切换、完成冻结或恢复写入时递增，正文提交核对当前 epoch，隔离旧实例写入。
- `metadata_version`：标题等业务字段的条件更新版本，避免多页面延迟请求覆盖新值；与现有 `schema_version` 分开。

| 拟新增表 | 主要字段与用途 |
| --- | --- |
| `document_office_contents` | `document_id`、`current_revision_id`、`current_session_id`；已保存正文和当前房间 |
| `document_office_revisions` | `id`、`document_id`、`revision_no`、`object_key`、`sha256`、大小、来源及创建时间；不可变 DOCX 版本 |
| `document_office_sessions` | `id`、`document_id`、`document_key`、`generation`、基础/最后保存 revision、状态；协作房间 |
| `document_office_participants` | 房间、用户、MagicChat 登录 Session、`connection_id`、加入/撤销时间；区分设备与标签页 |
| `document_office_save_requests` | 房间、`save_seq`、来源、状态、结果 revision、错误；手动及定时保存任务 |
| `document_office_callbacks` | 房间、回调摘要、类型、处理状态、候选对象、结果与错误；去重和崩溃恢复 |
| `document_migrations` | 文档、源 revision/hash、转换器版本、状态、产物、报告、重试、租约与任务代次；可恢复迁移 |

数据库保证：文档版本号唯一、key 唯一、每份文档至多一个 `opening/active/finalizing/recovering` 房间、每房间至多一个在途保存请求。保存序号唯一键为 `(session_id, save_seq)`，迁移唯一键为 `(document_id, source_hash, converter_version)`；复合外键确保当前及基础 revision 属于同一文档。

### 3.3 事务与外部副作用

同一文档的房间创建、版本发布、引擎切换和删除按数据库状态串行裁决。对象读写及 DocumentServer 命令在事务外执行，结果提交时重新核对文档状态、epoch、房间 generation 和任务所有权。

创建或迁移先写私有 DOCX，再事务建立正文指针。回调处理先登记候选对象键，文件校验成功后原子提交版本、指针和处理结果；响应丢失后重放返回原结果。文件写成功而事务失败时保留候选对象恢复，清理任务仅回收已确认无引用的孤立对象。

任务租约带单调递增的 fencing token，过期 worker 无权发布结果。进程内锁仅减少竞争，数据库约束与条件更新负责最终裁决。

## 4. 协作房间与打开流程

### 4.1 房间生命周期

| 状态 | 行为与转换条件 |
| --- | --- |
| `opening` | 锁定文档，从当前已保存版本创建房间；并发打开复用同一房间 |
| `active` | 授权参与者加入和编辑；force-save 产生新 revision，沿用当前 key |
| `finalizing` | 等待最终保存或可信的无修改关闭结果；暂停新的编辑接入 |
| `recovering` | 文件或房间状态不确定，保留原房间并对账；确认后恢复原阶段或封存 |
| `sealed` | 房间终态；下一次打开使用最新 DOCX 和新 generation/key |

key 例如 `mc_<document-id>_<generation>`，与文件名、用户和下载地址无关。所有参与者共用房间级 callback URL，回调授权不依赖最后加入者的登录状态。

页面卸载、退出或心跳超时只提供关闭线索。房间是否结束以可信回调及 DocumentServer 查询结果裁决；状态不确定时不能仅凭超时创建新 key。旧房间回调不能覆盖新 generation 的正文。

### 4.2 打开流程

1. 页面读取文档元数据，按 `content_engine` 选择原编辑器或 MagicDoc；保持原 `/documents/document/:id` 路径。
2. Go 检查登录 Session、用户启用状态、文档/项目未删除及项目访问权。权限规则沿用项目所有者和关联群组有效成员规则。
3. 事务创建或复用房间，为当前登录 Session 和标签页登记 participant/connection；最终保存或恢复中返回可重试状态。
4. 返回房间和参与者标识、generation、编辑器地址及签名配置。配置包含 `fileType=docx`、`documentType=word`、key、受控正文地址、callback、可信用户信息和权限。
5. MagicDoc 宿主页创建 `DocsAPI.DocEditor`，本地绑定 SDK 事件；DocumentServer 用服务凭证读取房间绑定的基础 DOCX。

新建富文本通过幂等创建请求生成空白 DOCX。文件及内容记录均建立成功后才允许打开；不能让可见文档指向尚未创建的文件。

## 5. 保存、回调与恢复

### 5.1 保存调度

MagicChat 按钮、MagicDoc 标题菜单/文件菜单和 Ctrl/Cmd+S 统一进入保存 API：先确认当前编辑已同步到 SDK 服务端，再由 Go 发起 force-save。保留正常协作同步，关闭嵌入模式下独立的 SDK force-save 入口和定时 force-save；Go 对活跃房间每 30 秒合并调度一次保存，周期可配置。最后关闭仍使用 DocumentServer 最终保存。

每个保存请求持久分配 request ID 与 `save_seq`，在命令 `userdata` 中携带两者。每房间只执行一个在途请求，Go 重启后继续恢复原任务。若需保留其他 force-save 来源，须先建立可验证的内容顺序标识。

请求状态为 `queued / processing / recovering / persisted / failed`；只有 `persisted` 返回可下载的结果 revision。可恢复故障保留原请求，明确失败才进入 `failed`；最终保存可以完成被它覆盖的请求，不能把未确认结果记为成功。

命令 `error=0` 仅表示受理；`error=4` 为 `NotModified`，不保证再产生文件回调。只有确认已持久化 revision 覆盖本次请求才能直接完成，否则进入对账。SDK 同步屏障、无变更分支及关闭竞争在 P0 验证。

### 5.2 回调处理

| 上游状态 | 宿主处理 |
| --- | --- |
| `1` 编辑状态 | 更新房间信息，不生成正文版本 |
| `2` 最终保存 | 校验并持久化正文，原子封存房间 |
| `3` 保存错误 | 记录失败，进入恢复 |
| `4` 无修改关闭 | 确认与当前版本一致后封存 |
| `6` force-save 成功 | 关联保存请求，持久化 revision，保持当前 key |
| `7` force-save 错误 | 记录失败并恢复对应保存请求 |

状态及字段的实际组合以锁定镜像验收为准。文件回调按以下顺序处理：

1. 校验签名、用途、房间/key、generation 和文档状态，持久登记收据。
2. 校验产物 URL 的协议、主机、端口及全部重定向目标，只读取受信 DocumentServer 输出；限制体积、下载时间和解压大小。
3. 写入不可变私有对象，核对大小、SHA-256 和 DOCX 包结构。
4. 事务重查文档/房间与保存顺序，提交 revision、当前指针和回调结果。最终保存同时封存房间，结束尚未完成的保存请求。
5. 需要写文件的回调在文件和事务均完成后返回 `{"error":0}`；失败保留旧版本及恢复记录，不能提前确认成功。

去重使用 key、状态、保存请求标识及规范化回调摘要；不能只按 key 去重或按 HTTP 到达时间发布版本。重复成功回调返回原结果，迟到 force-save 不能覆盖已封存结果；未知请求或顺序不明的产物隔离留存后对账。

### 5.3 故障恢复

| 故障 | 恢复方式 |
| --- | --- |
| 命令或 HTTP 响应丢失 | 保留原幂等键、任务和目标，查询结果后继续；不新建并行房间 |
| 对象已写入、数据库提交失败 | 按回调收据复用候选对象，重试事务，避免重复发布 |
| force-save 下载失败 | 记录可恢复任务，必要时再次请求保存；不能只依赖上游重试 |
| 最终回调产物不可读取 | 转 `recovering`，保留 DocumentServer 缓存和输出并告警；恢复前禁止新房间 |
| Go 或 DocumentServer 重启 | 从持久房间/任务恢复并对账，核实最新有效正文后再开放写入 |

回调不携带足够信息、上游状态未知或依赖不可达时，保留恢复状态。恢复命令、输出有效期和缓存保留窗口必须在目标镜像验证，不能用健康检查通过代替保存恢复证明。

## 6. 权限、元数据与贡献者

### 6.1 准入与撤权

配置 JWT、participant 接入凭证、正文读取凭证和回调凭证分别限定用途、文档、房间、权限及有效范围。配置绑定具体 participant/connection；房间读取和回调使用独立服务身份，不依赖浏览器 Cookie。长会话重新拉取文件及凭证过期行为需要实测。

MagicDoc 服务端新增鉴权和强制断开适配，覆盖首次加入、自动重连、已建立连接、编辑消息及后续文件/导出访问。退群、用户禁用、登录 Session 撤销、项目权限变更和删除先撤销业务资格，再关闭受影响连接；后台周期复查补漏，并能在 Go 重启后恢复任务。

现有上游 `drop` 路径只发送客户端消息，不能独立保证撤权。验收须用忽略该消息的客户端继续发编辑及重放旧配置。正常运行时，撤权生效目标与现有协作服务一致，为 30 秒内；依赖故障时暂停新准入、停止失去有效授权的写入并持续告警恢复，不能继续沿用无限期缓存许可。

身份映射到用户、登录 Session 和 participant。若只能按用户 ID 关闭，撤销一个登录 Session 可关闭该用户在房间中的全部连接，其他有效设备重新鉴权加入。可信旧房间的合法收尾保存继续执行，避免因单人撤权丢弃整个房间的合法修改。

### 6.2 标题、分享与删除

- MagicDoc 文档通过 Go `PATCH /documents/:id` 改标题，携带 `expected_version`；Markdown/旧富文本继续走原协作标题接口。标题不影响文档 ID、对象键和活动 key，回调文件名不得覆盖业务标题。
- 编辑器内部重命名复用同一 API；无法可靠代理时关闭该入口，统一使用 MagicChat 标题栏。
- 分享继续发送原文档卡片，打开后重新鉴权；复制链接不授予项目访问权。
- 删除先软删除业务节点，并持久记录受影响房间的关闭工作。递归删除目录时处理全部子文档；迟到产物可隔离保留，不得复活节点或推进当前指针。

### 6.3 贡献者归因

保留历史贡献者，创建者和标题修改者沿用既有记录规则。正文贡献者取自 DocumentServer 已接受并持久化的编辑操作身份；保存回调的 `users` 只含该路径的最后修改者，`actions` 是退出/保存动作，均不能枚举全部编辑者。

服务端适配基于持久变更记录可靠产生编辑事件，携带唯一 event ID、房间 generation、用户身份及编辑时间，Go 幂等消费。投递失败可恢复，不使用浏览器自报身份或失败即丢弃的内存通知。只查看、移动和排序不增加正文贡献者；事件不能复活已删除文档。

正文版本提交推进文档更新时间，最后修改者取可信编辑身份；定时保存执行者和迁移账户不能作为业务编辑者。

## 7. 接口与客户端同步

### 7.1 客户端接口

以下路径相对 `/api/client`，为拟新增协议；元数据 CRUD 沿用现有接口。身份取自认证上下文，普通 JSON 响应沿用 `success/data` 和 `success/error` Envelope。

| 接口 | 用途 |
| --- | --- |
| `POST /documents/:id/editor-session` | 创建或加入 Office 房间，返回签名配置和 participant 信息 |
| `POST /documents/:id/save` | 请求保存，受理后返回 request ID、房间与保存序号 |
| `GET /documents/:id/save-status/:request_id` | 查询对应保存请求及结果 revision |
| `GET /documents/:id/editor-status` | 权威快照：房间、元数据、持久化版本、权限及恢复状态 |
| `GET /documents/:id/download?format=docx&revision_id=...` | 授权下载属于该文档的指定持久化版本 |

打开结果包含 `document_id`、`session_id`、`participant_id`、`connection_id`、`generation`、编辑器 URL、凭证有效期和配置。状态快照包含 `content_engine`、`content_epoch`、`metadata_version`、标题、房间状态、最新 revision/保存时间、`allowed_actions` 和服务端时间。

创建、打开和保存携带 `Idempotency-Key`，幂等范围包含认证用户、登录 Session、文档和操作；打开还包含稳定标签页连接标识。同键同载荷恢复原结果，同键不同载荷返回冲突；重放仍检查当前权限与终态，不重新签发已撤销目标的配置。保存成功响应示例：

```json
{
  "success": true,
  "data": {
    "request_id": "<uuid>",
    "session_id": "<uuid>",
    "generation": 3,
    "save_seq": 12,
    "status": "persisted",
    "revision_id": "<uuid>"
  }
}
```

活跃编辑的 DOCX 下载先完成保存，再使用返回的确切 revision，避免保存与下载间目标变化。PDF 走 SDK 授权导出，后续需要服务端转换时独立提供接口。

| 场景 | HTTP / 错误码与处理 |
| --- | --- |
| 参数或文档类型不合法 | `400 invalid_request` |
| 未登录或登录失效 | `401`，沿用认证中间件 |
| 文档不存在或项目不可访问 | `404 not_found`，沿用现有文档规则 |
| 元数据版本冲突、幂等键载荷不同、迁移期间修改 | `409 conflict`，刷新状态后处理 |
| 房间最终保存/恢复中、依赖暂不可用 | `503 service_unavailable`，按 `Retry-After` 重试原操作 |
| 未分类内部故障 | `500 internal_error` |

### 7.2 服务间契约

正文读取与回调路径分别为 `GET /internal/magicdoc/sessions/:session_id/content` 和 `POST /internal/magicdoc/sessions/:session_id/callback`。它们只接受独立服务凭证，在服务网络开放；读取只返回房间绑定的基础版本。

新增服务端适配还需提供 participant 准入复核、权限失效通知与可信编辑事件交付；Hocuspocus 提供文档停止接收、显式 flush、冻结确认和恢复控制。所有控制绑定文档、generation/epoch 与任务代次，支持去重、失败恢复及旧请求拒绝。具体传输与签名格式在 P0 固定，不把配置 JWT 自动视为内部接口授权。

### 7.3 页面与宿主生命周期

MagicChat 保留项目侧栏、导航、业务标题、贡献者、分享和删除；MagicDoc 提供工具栏、画布及协作光标。页面只展示一份标题和分享操作。格式命令在编辑器内部执行并检查权限，React 不读取 iframe DOM。

宿主页、SDK 和协作 WebSocket 通过独立编辑器域名提供，保留 DocumentServer 原始路径结构并隔离登录 Cookie。MagicChat 带 Cookie 请求 API，再通过内存 `postMessage` 握手交付配置；登录凭证和完整编辑配置不放 URL，双方 CSP 限制允许的嵌入来源。

消息沿“编辑器 ↔ 宿主页 ↔ MagicChat”逐层传递，包含协议版本、文档/房间、participant、generation 和 request ID；验证固定 origin、预期 source 及允许的命令。改造现有 `window.top` 和 iframe 层级假设，覆盖就绪、修改、离线、命令、结果、关闭及错误。

客户端以状态快照恢复标题、删除和保存状态，实时通知只加速刷新；前台恢复或连接变化立即查询，合并并发请求并拒绝旧版本结果。切换文档、账号或卸载时销毁原 SDK 实例、监听和轮询，迟到回调不能写入新目标。

界面区分编辑中、协作已同步、正在保存文件、已保存和保存失败。保存请求记录本地修改计数，等待结果时继续输入仍标记待保存；其他协作者展示最新持久化时间/版本，不能据一次保存推断全房间无后续修改。离开和关闭保留未同步、保存失败及恢复中的提示，不以页面卸载回调保证持久化。

## 8. 存量迁移与回退

### 8.1 转换与资源保留

迁移工具采用“Yjs 快照 → ProseMirror JSON → 显式映射 DOCX”。提取与原编辑器一致、不依赖 React/浏览器的 schema；转换库可采用 `docx`，版本和覆盖能力在 P0 固定。保留原始 Yjs 字节后再解码，解码前检查未知节点、mark 与属性，禁止序列化时静默过滤内容。

| 原内容 | DOCX 映射与校验 |
| --- | --- |
| 段落、H1–H3、换行 | 段落/标题样式，保留顺序和空段落 |
| 粗体、斜体、删除线、下划线、颜色、高亮、链接 | run 属性、底纹和链接关系，目标一致 |
| 列表、嵌套、任务项 | 编号、层级和勾选状态；优先可持久化复选控件，符号降级须经样本验收接受 |
| 引用、代码、块背景 | 缩进、边框、等宽字体和底纹；保留代码空白、换行及语言元数据报告 |
| 表格、表头、合并、宽度、底色 | OOXML 表格结构和样式，核对逻辑网格及文字 |
| 自定义分割线 | 保留线型与粗细的段落边框 |
| 自定义图片 | 嵌入原字节，保留宽度比例、对齐和替代文字 |
| 业务元数据 | 原 ID、标题、创建时间及贡献者保留；标题不重复插入正文，原撤销栈和在线光标不导入 Office 历史 |

现有图片引用临时文件或外链。盘点时将仍可获取的资源复制到持久迁移区，转换时嵌入 `word/media`；检查外链目标及跳转，限制抓取范围。过期、缺失、不可解码的资源阻塞该份迁移。按内容识别 MIME，验证 AVIF/WebP/GIF 的显示和导出；转换兼容图片时保留原件，动画/交互变化进入报告。

校验覆盖规范化文字、顺序、层级、列表状态、表格合并、链接、图片数量及解码内容、核心样式和 DOCX 结构。未知 schema 和不一致均生成阻塞报告；分页等版式差异经样本验收处理。

### 8.2 单文档切换

```mermaid
flowchart TD
  A["盘点与试转换"] --> B["停止接收新编辑"]
  B --> C["排空已接收变更"]
  C --> D["冻结并备份源快照"]
  D --> E["转换 DOCX 并校验"]
  E --> F{"校验通过"}
  F -->|"是"| G["事务切换正文引擎"]
  F -->|"否"| H["恢复原引擎写入"]
  G --> I["MagicDoc 保存再打开"]
```

1. 盘点全部富文本，包括软删除、有状态、从未打开的空文档、缺失资源和未知 schema。软删除文档保留源快照和台账，恢复前完成转换校验。
2. 先在线试转换并记录源 revision/hash；后台候选产物不影响当前编辑。
3. 取得迁移租约和 fencing token，持久标记 `quiescing`；调用 Hocuspocus 内部控制，在文档消息应用前和 DirectConnection 标题入口建立屏障，停止新接入/编辑，排空已进入处理后关闭旧连接。
4. `quiescing` 仍允许已接收的 Y.Doc 和待记贡献者落盘。显式 flush 返回源 revision/hash 后，锁内转为 `frozen` 并递增 epoch，存储路径此时才拒绝旧 epoch 写入。落盘未确认或进程失联进入恢复，不继续转换。
5. 备份最终状态、标题和资源；源 hash 与试转换不一致则重新转换，没有状态的文档按原初始化规则处理。写入合格 DOCX 后，事务复查任务代次、租约、冻结状态、未删除、源 revision/hash 和 epoch，发布首版并切换引擎。
6. 旧 Hocuspocus 的鉴权、标题、fetch/store 全部拒绝已迁移文档；通知页面按原 ID 刷新。Markdown 链路持续运行。

客户端尚未同步的编辑不计入源快照，页面保留内容并提示先同步或导出。迁移期间重命名返回冲突，删除可取消迁移且禁止发布产物。确认可恢复的转换失败解除冻结；先递增 epoch、丢弃旧内存实例，再从最终持久状态重载。

任务中断后由新租约持有者按最后完成阶段恢复，超时不自动换引擎或开放写入。迁移按份幂等，迁移账户不增加贡献者或改写创建时间；冻结超预算告警并提供明确状态。

### 8.3 回退边界

| 已发生行为 | 恢复策略 |
| --- | --- |
| 未签发任何可编辑 Office 配置 | 可事务恢复原 Yjs；保留切换后业务标题，先同步回 Yjs 再恢复原标题链路 |
| 已签发配置，尚无新 DOCX revision | 仍可能有未落盘编辑；停止新接入、收尾保存并核验等价性，无法证明时保留 Office 正文 |
| 已有 Office 编辑 | 保留全部版本，修复或回退兼容 MagicDoc 镜像；必要时只读并提供授权下载 |

恢复旧快照不能覆盖新 Office 内容。若需将已编辑 DOCX 转回旧 schema，另走受控反向迁移与校验。

## 9. 部署、凭据与数据保留

生产增加独立 `magicdoc-editor`，初期单实例；镜像固定产品提交及配套 DocumentServer/SDK/web-apps，新增服务端适配从锁定源码构建。关闭并阻断 `/example/` 文件操作，验证实际路由及启动参数。多实例需先验收上游路由与共享状态能力。

编辑器域名代理 HTTP/WebSocket，正文读取及回调地址从 DocumentServer 容器实际连通。服务间接口仅允许需要的目标；本机示例的宽泛私网访问开关不能替代生产网络边界。凭证和完整配置不进入日志、指标标签或消息，授权响应禁用缓存。

私有 DOCX、迁移快照及恢复产物使用不可变对象键，独立于 public/temporary 文件生命周期。持久化 DocumentServer 所需的 Data/state/cache 等卷；数据库、正文对象和恢复卷协调备份，并完成一次恢复验证。保留许可证、署名及对应版本源码入口。

清理候选按部署保留策略产生，期限在上线前确定；当前 revision、迁移源及首版、未完成任务、隔离产物和故障恢复依赖在验证及保留条件满足前不得删除。监控打开失败、回调失败/滞留、保存耗时、撤权延迟、孤立房间、存储失败和迁移阻塞，部署容量通过目标环境压测确定。

## 10. 发布兼容与实施顺序

数据库扩展和双引擎守卫先发布；全部 Go、Hocuspocus 实例及 Web 资源达到兼容版本后再启用项目开关。首份 DOCX 创建后，最低可回退版本仍须识别 `content_engine` 并拒绝向 MagicDoc 文档写 Yjs，数据库不做破坏性降级。

项目开关决定新文档引擎及是否允许发起迁移，既有文档始终按已记录引擎打开。关闭开关不恢复旧正文；旧客户端无法识别引擎时要求升级。

| 阶段 | 交付与完成条件 |
| --- | --- |
| P0 技术闭环 | 嵌入、服务端权限/编辑事件适配、最小 Go 宿主；真实协作、全部保存入口、撤权防重连、贡献者和跨域命令通过 |
| P1 正式接入 | 数据模型/API、私有存储、标题/分享/删除/下载、状态恢复及部署配置通过 |
| P2 存量迁移 | schema/转换工具、Hocuspocus 屏障/flush/epoch、全量试转换报告、备份恢复和逐份迁移通过 |
| P3 分批切换 | 内部项目试用后分批启用；既有链接和 Markdown 回归通过 |
| P4 收尾 | 活跃富文本迁移完成后，按保留策略清理原富文本专用实现和正文；继续保留 Markdown 及其他功能所需依赖 |

## 11. 验证

以下为验收要求，实际执行结果单独交付。P0 通过后才能推进正式接入，生产迁移还需 P1/P2 的完整证明。

| 边界 | 必须覆盖的场景 |
| --- | --- |
| 接入与界面 | 双用户真实协作、首次/慢加载/刷新/错误页、跨域命令、单/双行及隐藏工具栏恢复、窄屏体验 |
| 保存与顺序 | 菜单/快捷键/定时/关闭交错，`userdata` 关联，`NotModified`，回调重复/乱序，保存中继续输入，保存后下载指定 revision |
| 持久化与重启 | 对象成功但事务失败、HTTP 响应丢失、输出过期、最后一人关闭、Go/DocumentServer 重启，保存/导出/重新打开并检查文件内容 |
| 撤权 | 退群、禁用、单 Session 撤销、删除、旧配置重放；忽略 `drop` 继续发编辑失败，其他合法参与者可继续 |
| 贡献者 | A/B 编辑、C 只查看、B 最后保存，只增加 A/B 的正文贡献；事件失败/重放/重启不漏记、不重复 |
| 元数据与兼容 | 多页面改标题、分享旧链接、删除期间回调、滚动部署和旧客户端，旧进程不能重写 Yjs |
| 迁移与资源 | 中文/emoji/空文档/长文、嵌套列表/任务项、代码、合并表格、图片格式、资源缺失和未知 schema |
| 冻结与恢复 | 最后一笔正文/标题落盘、数据库短暂失败、旧页面继续发编辑、worker 崩溃/旧租约提交、迁移期间删除及恢复 |
| 回退与备份 | 未落盘 Office 编辑禁止恢复旧快照；切换后标题保留，数据库/对象/恢复卷联合恢复 |

上游配置/回调签名格式、服务凭证生命周期、SDK 同步屏障、最终保存恢复和服务端适配在锁定镜像验证；Hocuspocus 显式 flush、写入屏障与 epoch 在 P2 验证。功能、容量和恢复材料的保留条件均需形成记录。

交付包括可重跑迁移命令、逐份校验报告、待处理清单、锁定镜像与源码版本、故障恢复步骤、实际测试记录，以及上线所用的超时、体积和保留期参数。

## 参考

本方案的源码基线：MagicDoc 产品提交 `134812e0d982464f9886fc48dfe648d6b2a67b12`；其 [上游锁定文件](../MagicDoc/editor/upstream.env) 指定 DocumentServer `8f3597157ce1c91009f5bb9e20ffedb252742a92`（9.3.8 / build 37），对应 server gitlink 为 `2e7a2a131061b6cf867e18e9c8676d1623fd7308`。以下源码事实不代表目标镜像已完成运行验收。

- 现有业务与协作：[Go 文档服务](../server/internal/application/document/service.go)、[基础表结构](../server/migrations/00030_add_documents.sql)、[协作说明](../document-server/README.md)、[正文存储](../document-server/src/document-store.ts)、[协作权限](../document-server/src/auth.ts)。
- 现有 Web：[文档页面](../client/web/src/pages/document-page.tsx)、[Tiptap schema](../client/web/src/components/documents/document-editor.tsx)、[图片节点](../client/web/src/components/documents/document-image-extension.ts)、[图片上传](../client/web/src/lib/document-image-api.ts)。
- MagicDoc 分层与发布：[项目说明](../MagicDoc/README.md)、[工作台边界](../MagicDoc/studio/README.md)、[宿主消息桥](../MagicDoc/studio/src/editor.jsx)、[上游维护](../MagicDoc/editor/README.md)。
- 保存请求关联：上游 [forcesave 命令入口](https://github.com/Euro-Office/server/blob/2e7a2a131061b6cf867e18e9c8676d1623fd7308/DocService/sources/DocsCoServer.js#L4552) 传入 `userdata`，[文件回调](https://github.com/Euro-Office/server/blob/2e7a2a131061b6cf867e18e9c8676d1623fd7308/DocService/sources/canvasservice.js#L1127) 取回它；[错误常量](https://github.com/Euro-Office/server/blob/2e7a2a131061b6cf867e18e9c8676d1623fd7308/Common/sources/commondefines.js#L1170) 定义 `NotModified=4`。
- 贡献者来源：[回调组装](https://github.com/Euro-Office/server/blob/2e7a2a131061b6cf867e18e9c8676d1623fd7308/DocService/sources/canvasservice.js#L1110) 只填最后修改者与退出/保存动作；[saveChanges](https://github.com/Euro-Office/server/blob/2e7a2a131061b6cf867e18e9c8676d1623fd7308/DocService/sources/DocsCoServer.js#L3547) 从连接读取身份并持久化变更，是可信编辑事件的基础。
- 撤权行为：[drop 命令](https://github.com/Euro-Office/server/blob/2e7a2a131061b6cf867e18e9c8676d1623fd7308/DocService/sources/DocsCoServer.js#L4532) 经 [用户处理](https://github.com/Euro-Office/server/blob/2e7a2a131061b6cf867e18e9c8676d1623fd7308/DocService/sources/DocsCoServer.js#L1463) 最终只 [发送消息](https://github.com/Euro-Office/server/blob/2e7a2a131061b6cf867e18e9c8676d1623fd7308/DocService/sources/DocsCoServer.js#L584)，该路径不强制关闭连接或记录持续撤权。
