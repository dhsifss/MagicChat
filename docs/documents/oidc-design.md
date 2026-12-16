# MagicChat 与独立文档服务的身份设计

本文说明当前架构、职责边界及待联调要求。配置和精确接口分别以 [OIDC Provider](oidc-provider.md)、[集成 API](integration-api.md) 和 [通知反向校验协议](document-notification-protocol.md) 为准。

## 职责

MagicDoc 独立部署并允许单独访问。MagicChat 文档模块进入其工作台，不再把新文档绑定到 MagicChat 项目。当前没有依赖项目目录的资源创建、自动绑定或嵌入上下文协议。

| 能力 | 权威方 |
| --- | --- |
| 用户身份、账号状态、父登录与群关系 | MagicChat |
| 文档资源、创建者、目录、正文、ACL 与操作权限 | MagicDoc |
| 文档入口配置、通知投递及聊天卡片 | MagicChat |
| 旧数据来源盘点、离线转换与迁移审计 | MagicChat 迁移工具；完整迁移流程仍待实现 |

```mermaid
flowchart TD
  C["MagicChat 客户端"] --> D["独立 MagicDoc"]
  B["独立浏览器"] --> D
  D --> I["MagicChat OIDC"]
  D --> A["身份与群关系 API"]
  D --> N["通知 API"]
  N --> V["MagicDoc 权限反查"]
  D --> P["资源与 ACL"]
  D --> S["正文与协作存储"]
```

MagicChat 不部署文档编辑器或协作运行时，也不维护第二套文档 ACL。发送、转发、撤回和删除聊天卡片不创建或撤销文档授权。

## 集成身份与认证

`integration_id` 直接使用 OIDC Client ID，没有第二个集成 ID 字段。管理员登记精确回调、退出回调、通知应用、批准 scopes 及可选反查地址。修改客户端配置会撤销其现有授权。

MagicDoc 后端使用 Client ID / Secret，通过 `client_secret_basic` 完成授权码兑换、轮换刷新或 client_credentials。Secret 只保存在接入方后端，MagicChat 保存 bcrypt 摘要。用户与服务 Access Token 使用同一批准机制及 `magicchat-integrations` audience，但不能互换身份或用途。

ID Token / Logout Token 使用 RS256，MagicDoc 从固定 issuer 的 JWKS 验签。通知反查采用独立 typ、audience、scope 的短期签名请求，也复用该 JWKS；不要求额外的 MagicDoc 服务 Token 端点。浏览器和原生客户端不持有 Client Secret 或服务 Token。

MagicChat issuer 为 HTTPS origin。客户端登录、退出及反查地址支持精确 HTTP/HTTPS，局域网测试可用 HTTP；生产传输安全由实际部署保障。

## 用户会话

用户以 `(issuer, sub)` 标识，sub 为稳定且不复用的用户 UUID；不能按邮箱或昵称合并文档归属。sid 是按客户端隔离的父登录引用，同一账号不同设备独立校验。

授权码流程要求 PKCE S256、state、nonce 和精确回调。用户 Token 的使用和刷新核对账号、父登录、客户端批准与授权状态。Access Token 五分钟到期，刷新轮换受首次授权后 24 小时及父登录截止时间约束；刷新失败时回到标准重新认证，不用机器 Token 代替用户委托。

Web 从独立标签页进入 MagicDoc。原生客户端在隔离浏览器中建立受父登录约束的 MagicChat 子会话，再进入标准 OIDC；当前未使用另有实现的事务专用 native-session 引导。密码、验证码和受控第三方登录用于重新认证。同源部署中，issuer 顶层身份路由保留浏览器 Cookie，编辑器请求剥离 MagicChat 凭据。

注销、停用和撤销客户端授权使后续身份检查失效。Back-Channel Logout 加速远端失效处理，短租约检查负责通知漏送时的兜底。

## 文档权限与关系租约

MagicDoc 决定所有者及个人/群组授权，合并仍有效的权限来源后判断查看、编辑、分享、导出和下载。MagicChat 的群成员结果只表达关系事实，不等于具体文档操作许可。

- `GET /users`、`GET /groups` 由用户委托调用，返回当前可见、集成可使用的候选对象。候选列表不授权文档。
- `POST /sessions/check` 以服务 Token 按 `(subject, sid)` 批量核对本客户端登记的登录。
- `POST /memberships/check` 以服务 Token 按 `(subject, sid, group_id)` 批量核对当前群成员关系及集成是否启用，无需先遍历群列表。
- 批量上限 100；有效租约不超过请求开始后五秒和父登录截止时间。未知、越权、退出或停用不放行，不披露额外账号状态。

MagicDoc 应合并相同会话和关系的并发查询，按键匹配结果，采用会话、关系和本地策略中最早的截止时间；漏项、冲突、超时或过期不能续期。收到退出通知后，晚到旧响应不能恢复已撤销会话。

已打开协作、下载和导出也需要持续校验。目标为撤权提交后十秒内停止受影响的新操作；群授权失效时，独立有效的个人权限仍由 MagicDoc 保留。该目标需要双端实测，本机 API 测试不能证明编辑器端已实现。

项目候选及项目关系接口保留为附加兼容能力，当前工作台无需调用，也不据此自动创建项目文档授权。单 issuer 当前对应一个部署实例，不提供多企业或访客成员资格模型。

## 分享通知与资源卡片

MagicDoc 先提交文档授权，再以用户 Token、完整目标集及唯一 operation_key 发起通知。主站校验客户端绑定、用户委托和消息策略，通过反查取得可信标题、格式及短期许可；不能采信任意 URL 或靠卡片授予文档权限。

反查在数据库事务之间执行，释放连接，允许 MagicDoc 回调会话或关系检查。后续事务重新验证当前配置与委托，按操作回执互斥，逐目标发送并记录结果。消息与结果原子提交，实时推送在提交后执行，不依赖 HTTP 响应送达。

同一操作键绑定规范化请求。成功目标复用消息 ID，永久失败保留结果，只重试临时失败；数据库查询故障不能被转换成永久权限拒绝。反查失败保留操作绑定，不能用改写请求或切换新旧格式绕过去重。接入方单独显示授权成功与通知失败。

卡片使用 `/documents/external/{client_id}/{resource_id}`。三端验证登记来源与当前文档模块匹配后进入 MagicDoc 的固定资源路由，内容由 MagicDoc 重新鉴权。卡片转发沿用普通消息能力。

## 存量迁移

迁移把旧文档交给 MagicDoc 独立管理，保留最新正文、附件、真实创建者和原有权限。Tiptap/Yjs 富文本转换为 DOCX，Markdown 保留 Markdown；已在远端编辑的资源优先核对复用。

不要求旧 UUID、历史聊天卡片或收藏链接继续可用。来源映射用于幂等、恢复和审计；正文依赖的图片与附件必须完整迁移。原项目访问范围在切换时转换为 MagicDoc 的明确授权，不继续依赖项目目录绑定。

MagicDoc 的受限导入、真实归属、ACL 恢复、已有资源接管和失败查询能力仍需确认。当前没有完整迁移命令或自动任务，旧项目绑定脚本不能直接充当这一流程。详细方案见 [升级迁移](upgrade-migration-feasibility.md)。

## 实现状态与验收

MagicChat 已实现 OIDC、批量目录/关系接口、批量通知、反查适配和三端卡片打开。实际 MagicDoc 的反向接口、资源 ACL 和持续撤权需要联调，不能推断已完成。

验收覆盖登录/刷新/退出、跨账号与跨客户端隔离、目录筛选、批量边界、权限变化、反查不可用、同键重试、事务回滚、原生保存保护及导出清理。性能结论注明数据规模、负载、环境和未测范围，统一维护在 [契约与性能验证](magicdoc-contract-verification.md)，不按修复轮次追加记录。
