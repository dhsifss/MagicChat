# MagicDoc 业务权限与委托接入

MagicChat 提供方支持 MagicDoc v1 草案中的全部 19 个业务 scope：管理员显式批准目标资源和定向策略，标准来源授权建立权限快照，交换时精确校验并签发。管理页面从服务端 `delegation.scope_catalog` 获取选项，目录只提供名称与说明，不自动批准或启用任何权限。

权限名称依据 [MagicDoc scope 指南（固定版本）](https://github.com/chaitin/MagicDoc/blob/ec00491f92ba770f9a2552ec52d27b7660aef021/docs/magicdoc-scopes.md)。该版本标注 `/openapi/v1` 为尚未上线的对接草案。当前文档业务适配器使用已部署的接口；直接调用新 OpenAPI、MagicDoc 对委托凭据的实际验证及资源 ACL 联调仍待完成。

## 权限目录

| 范围 | 完整 scope |
| --- | --- |
| 文档元数据及生命周期 | `magicdoc.documents.read`、`magicdoc.documents.create`、`magicdoc.documents.write`、`magicdoc.documents.delete`、`magicdoc.documents.export` |
| 正文 | `magicdoc.content.read`、`magicdoc.content.write` |
| 空间 | `magicdoc.spaces.read`、`magicdoc.spaces.create`、`magicdoc.spaces.manage` |
| 目录 | `magicdoc.folders.read`、`magicdoc.folders.create`、`magicdoc.folders.write`、`magicdoc.folders.delete` |
| 成员权限 | `magicdoc.permissions.read`、`magicdoc.permissions.write`、`magicdoc.permissions.check` |
| 分享链接 | `magicdoc.links.read`、`magicdoc.links.write` |

名称区分大小写，禁止通配符、前缀匹配和隐式继承。`magicdoc.*` 命名空间中的未知名称在配置和签发时拒绝；文档约定的 `magicdoc-api` audience 只接受上述目录中的权限。其他服务继续使用各自管理员批准的权限目录。

这些业务 scope 仅用于独立委托配置、快照和委托 JWT。普通 OIDC 客户端的用户 scopes、机器 service_scopes 与发现响应的 scopes_supported 保持原有语义。MagicDoc 调用 MagicChat 的 `messages.documents.send`、`directory.memberships.check` 等集成权限属于另一方向，不能填入 MagicDoc 目标资源的允许集合。

## 按业务动作批准

| 动作 | 本次请求所需 scope |
| --- | --- |
| 创建子目录 | `magicdoc.folders.create` |
| 展示目录及文档元数据列表 | `magicdoc.folders.read` + `magicdoc.documents.read` |
| 创建或获取绑定空间 | `magicdoc.spaces.create` + `magicdoc.spaces.read` |
| 创建空白文档并指定协作者 | `magicdoc.documents.create` + `magicdoc.permissions.write` |
| 创建文档并写入初始正文 | `magicdoc.documents.create` + `magicdoc.content.write` |
| 创建、写入正文并指定成员权限 | `magicdoc.documents.create` + `magicdoc.content.write` + `magicdoc.permissions.write` |
| 检查当前用户可执行的操作 | `magicdoc.permissions.check` |

目标资源只登记部署中已支持的操作，定向策略再选择其中的必要权限。交换时申请实际动作所需的集合，签发结果同时受历史快照、当前策略和资源批准限制。写入不会附带读取，文档创建不会附带正文写入或成员授权；扩大批准需要新的标准来源授权。空集合、未获批权限、未知或错误大小写的名称均拒绝。

MagicDoc 仍须检查用户对空间、目录、文档及群绑定的实际权限。创建请求含初始正文或 `grants` 时，目标在产生副作用前核验组合权限并保证业务原子性；提供方签发合法 Token 不能代替目标实现这些校验。

## 凭据契约与上线条件

本仓库的委托认证按 [OIDC 跨服务用户委托](../server/oidc-service-delegation.md) 执行；上述 MagicDoc 草案中的凭据流程需与此契约完成对齐。

| 项目 | MagicChat 当前提供方契约 |
| --- | --- |
| 来源资格 | 已登记来源后端持有本 Provider 的用户 Access Token，经标准 OIDC 授权建立快照 |
| 交换认证 | 来源 Client ID / Secret + 预登记 ES256 DPoP 公钥及 nonce |
| 目标凭据 | 单目标 RS256 `at+jwt`，含 `cnf.jkt`，请求使用 `Authorization: DPoP` 和新证明 |
| 签名用途 | 独立委托密钥，使用 `/oidc/jwks?purpose=delegation` |
| 目标 sid | 委托目标行的随机关联值，在线检查必须携带 `token_id`；不登记普通父会话 |
| 在线授权 | 最长五秒租约，逐请求 DPoP 和共享防重放，目标继续执行 scope 和 ACL |

草案提出的共用原 JWKS、Bearer 传递和 `RegisterParent` 内部直签尚未采用。主站已有登录本身不会产生新的标准 OIDC 来源授权，也不会自动给来源增加目标权限。接入方须按当前委托契约支持能力发现、DPoP、在线检查及定向撤销，完成真实接口联调后才能启用相关边。

仓库测试验证了 19 项逐项签发和常见组合签发、权限精确回显、普通 OIDC scope 隔离，以及未知/未批准权限拒绝。真实目标 API 的组合权限检查、ACL、创建原子性和幂等验收需在接入部署完成。部署与人工恢复见 [委托部署与验证](../server/oidc-service-delegation-operations.md)。
