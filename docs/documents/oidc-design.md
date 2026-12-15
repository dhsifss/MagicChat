# MagicChat OIDC 与独立文档服务集成设计

状态：设计草案 v1。MagicChat OIDC Provider 已实现，配置、接口与当前接入边界见 [Provider 实现说明](oidc-provider.md)；MagicDoc 及资源/授权集成仍按本文分阶段落地。

MagicChat 提供身份、用户与群组关系，MagicDoc 独立管理资源、正文和文档授权。首期由标准 OIDC、受限集成 API、MagicDoc ACL、短有效性租约、独立通知和客户端登录引导组成。

**文档授权由 MagicDoc 服务端执行。发送、转发、撤回和删除聊天消息不创建或撤销文档授权。**

本文描述拟议协议；MagicDoc 侧能力由其独立仓库实现。当前接入、配置和迁移仍以 [独立接入方案](integration.md) 为准。

## 1. 目标与职责

- 用户登录 MagicChat 后，在 Web、macOS、Windows、Linux、iOS 和 Android 内打开文档，无需再输入一套账号密码。
- MagicDoc 可独立访问；独立入口和内嵌入口使用相同身份和文档权限。
- 创建者持有独立的文档所有权；在 MagicDoc 中选择用户或群组，授予查看或编辑权限，并独立选择是否发送聊天通知。
- 退群、踢人、群组解散、用户停用及父登录撤销后，相关权限和活动连接按规定时限失效。
- 保留现有文档 ID、格式、正文、目录及旧链接；身份接入不重新转换正文。

```mermaid
flowchart TD
  C["MagicChat 客户端"] --> I["MagicChat OIDC"]
  C --> D["独立 MagicDoc"]
  B["独立浏览器"] --> D
  D --> I
  D --> A["MagicChat 集成 API"]
  A --> G["账号与群组数据库"]
  D --> P["MagicDoc 资源与 ACL"]
  D --> S["正文与协作存储"]
```

| 领域 | 权威方 | 职责 |
| --- | --- | --- |
| 身份、账号状态、父登录 | MagicChat | 提供稳定身份和当前登录状态 |
| 群聊、成员及项目关系 | MagicChat | 返回业务关系事实；不判定文档角色 |
| 资源、所有者、正文、ACL | MagicDoc | 决定文档查看、编辑、授权、导出和下载权限 |
| 项目目录、排序、目录显示名、资源映射 | MagicChat | 管理目录；目录权限不能代替内容授权 |
| 聊天通知与消息生命周期 | MagicChat | 展示卡片和打开入口 |

MagicChat 不部署文档运行时或保留 MagicDoc 子模块。正文只保留一个协作权威。MagicChat 原生凭据始终留在受信 MagicChat 通信范围内。

## 2. 当前基础

| 当前实现 | 位置 | 接入方式 |
| --- | --- | --- |
| 消费外部身份源 | [external_auth.go](../../server/internal/api/http/client/external_auth.go) | 保留其登录消费方职责，另建 OIDC Provider 模块 |
| 原生登录派生浏览器会话 | [document_session.go](../../server/internal/application/account/document_session.go) | 复用父登录生命周期；正式 OIDC 引导仅签发事务专用凭据 |
| 原生文档浏览器入口 | [document_workspace.go](../../server/internal/api/http/client/document_workspace.go) | 保留账号隔离，切换为受限登录引导 |
| 资源兼容适配器 | [external.go](../../server/internal/application/document/external.go) | 使用稳定资源接口替换示例工作台协议 |
| 项目目录与文档映射 | [service.go](../../server/internal/application/document/service.go) | 保留目录与原 ID，映射到 MagicDoc 资源 |
| 消息权限清理 | [迁移 65](../../server/migrations/00065_retire_document_message_access.sql) | 当前内容授权不再由消息派生 |
| 应用通知 | [应用开发指南](../../APPLICATION_DEVELOPMENT.md) | 复用应用身份、发言策略和消息幂等能力 |

当前局域网 MagicDoc 尚未提供正式账号及 ACL。OIDC 登录必须与资源保护一起上线，涵盖正文、附件、导出、历史版本和协作连接。正式部署为两方配置稳定 HTTPS origin；局域网测试地址 `http://10.10.4.141:18084/` 不是 MagicChat 的 OIDC issuer。

## 3. 集成配置与服务认证

管理员建立一份集成配置，包含 integration_id、两方 HTTPS origin、MagicChat issuer、OIDC Client ID / Client Secret、精确回调地址、退出通知地址、允许的 scopes，以及通知应用标识。通知应用复用已有应用实体，不另设一套独立接入流程。

v1 使用 Client ID + Client Secret（`client_secret_basic`）做后端客户端认证。凭据由提供 Token 端点的一方生成，Secret 仅在创建或重置时展示，由接入方后端保管；提供方只保存 bcrypt 摘要。双方服务调用使用独立凭据、不同 audience 和批准范围；不在浏览器或原生客户端中分发 Secret。Secret 重置立即撤销旧凭据和现有授权。OIDC 令牌签名仍由 MagicChat 的 RSA 签名密钥完成，接入方通过公开 JWKS 验证 ID Token / Logout Token，无需上传客户端认证公钥。

- MagicDoc 在 MagicChat 注册为 confidential client，支持授权码、会话刷新及获批的 client_credentials。
- MagicChat 后端访问 MagicDoc 集成接口时，在 MagicDoc 的服务 Token 端点认证，仅获得相应机器权限；该端点不签发用户身份。
- 服务 Token 不接受调用方任选 subject，不继承应用创建者权限。用户委托与服务能力使用不同 scope 和校验规则。
- 所有连接使用 HTTPS。浏览器和原生客户端不持有集成私钥、服务 Token 或用户刷新凭据。

## 4. 身份与文档授权

### 4.1 身份

用户主键为 issuer + sub，群组主键为 issuer + group_id。sub 稳定且不可复用，目录接口返回与 OIDC 相同的标识，不使用邮箱或昵称合并账号。v1 为每个 MagicChat 实例配置独立集成，目录和缓存均按 issuer 隔离。

群组指 MagicChat 群聊；私聊和话题不是新的授权主体。向私聊分享选择对应用户；向话题发送通知时，文档授权仍明确指向个人或其所属群组，界面展示实际授权范围。

### 4.2 角色及来源

| 角色 | 查看与下载 | 编辑 | 授权管理 |
| --- | --- | --- | --- |
| owner（创建者） | 是 | 是 | 可管理授权和删除文档 |
| editor | 是 | 是 | 仅在额外具备 can_share 时允许 |
| viewer | 是 | 否 | 否 |

文档创建者固定为 owner，所有权作为资源固有属性保存，不通过普通 grant 创建、降级或撤销。创建者退群、离开项目、目录入口移除、消息撤回及其他人的授权变化都不影响其查看、编辑、分享和授权管理能力。项目所有者或管理员仅凭项目角色不取得文档所有权，也不能撤销创建者权限。账号停用、当前登录失效和文档删除仍阻止访问，恢复有效状态后按资源所有权重新判定。

owner 可为 editor 授予或撤销 can_share。具备 can_share 的 editor 只管理 can_share=false 的手工 viewer/editor 授权，不能转授或撤销他人的 can_share、修改资源所有者或删除资源。目录移动、排序等仍要求 MagicChat 项目权限。新分享默认 editor，可选择 viewer；匿名公共链接不在首期范围内。

手工授权按 `(resource_id, principal_type, issuer, principal_id, source, source_id)` 唯一。手工来源的 source_id 由 MagicDoc 固定为该资源的手工授权范围，不按操作者或分享次数生成。对同一对象重复分享复用 grant_id，更新角色或恢复授权；历史变化写审计，不堆叠多条有效权限。目标为资源创建者时返回其所有者状态，不生成替代所有权的普通授权。

多个来源合并计算权限：个人、不同群组及项目来源分别存在。撤销某一来源不撤销其余来源；界面显示剩余有效来源。owner 单独保存在资源上，不通过普通 grant 增删。分享者退群不自动撤销其已完成的手工授权。

| 变化 | 文档权限 |
| --- | --- |
| 授权给个人 | 用户独立获得指定角色 |
| 授权给群组 | 当前及未来有效成员获得指定角色，不依赖聊天历史可见性 |
| 退群、被踢或群组解散 | 对应群组来源失效，其他来源继续计算 |
| 转发或复制卡片 | 只转发入口，不扩大权限 |
| 撤回、删除消息或关闭私聊 | 不影响已建立的授权 |
| 显式撤销普通授权 | 该来源失效；创建者所有权及其他有效来源保留 |
| 创建者退群、离开项目或移除目录入口 | 所有权及其查看、编辑、分享能力保持不变 |
| 用户停用 | 全部文档会话失效，即使用户是 owner |

### 4.3 最小数据模型与并发

| 对象 | 必要字段 |
| --- | --- |
| 外部身份 | issuer、subject、local_user_id |
| 文档资源 | resource_id、creator（issuer/sub，唯一 owner）、acl_version、status |
| 项目目录绑定（可选） | integration_id、external_document_id、resource_id、project_source、creation_request_hash、status |
| 接入操作 | integration_id、external_document_id、operation_key、operation_kind、generation、predecessor_key、request_hash、status、expires_at |
| 授权 | grant_id、resource_id、principal、role、can_share、source、source_id、status、expires_at（可空） |
| 文档会话 | session_id、issuer、subject、oidc_sid、parent_valid_until、expires_at、revoked_at |
| 通知任务 | notification_id、grant_id、acl_version_at_enqueue、target、idempotency_key、status、message_id、attempts |
| 幂等记录与审计 | operation_key、request_hash、result_reference、actor、变更前后值 |

ACL 使用资源级 `acl_version` 做并发控制。授权管理请求先完成身份认证，并在事务外取得所需账号及关系租约；随后在 MagicDoc 本地事务中锁定资源行，读取该资源创建者身份、当前 ACL 版本、操作者有效授权和目标授权，重新判定操作权限，再检查 expected_acl_version、写入变更、幂等结果和审计并推进版本。权限判定和 ACL 写入使用同一事务内的当前状态，事务外的预检查仅用于提前报错。

can_share 修改及其他 ACL 写入遵循同一资源锁顺序。撤权事务先提交时，之后的请求即使猜中最新 expected_acl_version，也必须重新判权并拒绝失权操作者；授权事务先提交时，已合法完成的授权保留。事务内不执行远端 RPC，提交前再次检查租约及授权到期时间，过期则回滚并在事务外重新获取状态。外部成员变化仍按第 10 节的租约边界收敛。

所有授权写请求带 Idempotency-Key。事务内完成当前权限检查后，先查幂等记录，再校验预期版本；相同请求重试返回原操作结果，同键不同摘要返回 409。摘要包含完整稳定业务参数和 expected_acl_version，不包含临时 Token。原操作结果是收据，界面再读取当前 ACL，不能将历史成功结果当作当前有效权限。新操作使用新键；有管理权限的操作者重复撤销已撤销授权返回当前状态，不恢复权限。

原有正文版本和 MagicChat 目录 metadata_version 分别保留，各自负责对应数据的并发控制。授权到期时间在每次访问时检查，定时任务只负责整理状态。

## 5. 文档创建、资源绑定与归属

### 5.1 新资源

MagicDoc 独立界面新建或导入时，owner 为当前 OIDC 用户。MagicChat 项目内新建或导入时，后端先验证当前登录和项目操作权限，再提交受限资源创建请求：

- external_document_id 使用 MagicChat 文档 ID；同一集成内唯一，与 resource_id 建立一对一映射。独立文档可以仅有 MagicDoc resource_id，目录绑定是可选关系。
- 创建者取 MagicChat 持久化待创建记录的 created_by，转换为稳定 issuer/sub 后作为资源 owner。其身份进入不可变创建摘要，不取项目所有者、首次打开者或重试者；当前 actor/sid 仅表示当次操作人。
- 创建请求包含创建者、源格式、初始内容摘要、创建操作键、项目来源引用及经后端核验的 actor/sid。MagicDoc 按 5.4 校验服务身份、项目范围及待创建记录，不接受浏览器自行指定所有者。
- MagicDoc 在一个本地事务中确定资源身份、创建者所有权和初始项目 ACL；正文可分步准备，发布前不可访问。相同外部 ID、generation 和操作键返回同一准备结果，同键更换创建者、源摘要或项目来源返回冲突。未发布资源重新准备须执行 5.6 的代次替换流程。
- MagicChat 持久化返回的 resource_id。远端成功而本地提交失败时按原操作恢复映射。已发布资源的恢复使用 5.5 的创建收据，不重写所有权、正文或 ACL。

用户在 MagicDoc 中已有的资源附加到 MagicChat 目录，按 5.7 同时核对文档分享权限及目标项目操作权限。附加目录不改变创建者所有权；单纯发送文档卡片使用 12.1 的资源入口。

### 5.2 项目来源

MagicDoc 为项目目录中的文档保存已批准的项目来源引用，并将该来源的文档角色固定为 editor。访问时通过 MagicChat 批量关系接口取得项目、目录关联及当前成员关系，由 MagicDoc 计算该来源是否有效。项目来源不自动提供 can_share。

解绑群组、删除项目或移除目录入口只影响对应项目来源。创建者所有权、独立个人及群组授权分别计算；创建者即使已不是任何项目或群组成员，仍可从 MagicDoc 的“我的文档”打开、编辑和分享自己创建的文档。目录移除不删除正文，项目关系服务故障也不影响仍有有效账号和登录的创建者访问。

该方式读取当前项目关系，避免向 MagicDoc 复制接收者或持续同步全量成员；关系租约规则见第 10 节。

### 5.3 已有资源

已有文档按真实数据库映射生成经管理员核准的迁移清单，包含 external_document_id、resource_id/旧远端 key、真实创建者 issuer/sub、项目来源和当前内容摘要。MagicDoc 的受限迁移绑定接口按清单认领资源，校验唯一性和资源范围，写入审计；不允许普通打开请求或第一个访问者认领所有权。

绑定不重传旧正文，不覆盖远端新编辑。资源已有相冲突的创建者归属、摘要不符或映射不唯一时返回冲突；核对原创建审计后重新批准清单。创建者以可核实的原创建记录为依据，不能用项目所有者代替；无法确认时隔离资源，由管理员核准归属后再发布。

### 5.4 首次创建前的关系检查与发布

MagicChat 先在本地事务中验证创建权限，持久化文档 ID、project_id、created_by、源格式/摘要及不可变创建操作键，状态为 pending；此时 resource_id 可以为空。外部文档接入槽位保存单调递增 generation，首次为 1；每代操作有自己的 creation_version 和有效期，项目关系及集成批准状态也有可比较版本，不能依赖已完成的远端映射才能校验。creation_version 标识该代操作的业务参数；生命周期推进和填写 resource_id 不改变这些参数或创建摘要。

`POST /integrations/v1/project-relationships/check` 支持 `purpose=create`，请求包含 integration_id、external_document_id、operation_key、generation 和当次 actor/sid。MagicChat 从该集成对应的操作记录解析项目，核对当前登录及创建资格，返回记录状态、project_id、creator_subject、actor_has_create_permission、源格式/摘要、项目来源、creation_version、project_relation_version、integration_version 和 valid_until。此模式不要求 resource_id，也不接受任意 project_id 的全局探测。普通访问使用 `purpose=access`，只检查已登记映射。

MagicDoc 准备好正文后，在资源发布事务之前重新调用 create 检查，并比对创建记录、创建者、源摘要、项目来源及集成批准版本；不使用准备开始时的旧快照。记录取消或过期、当次 actor 失权、项目关系或集成批准版本变化时，不发布资源并返回冲突，保留可恢复的准备数据。所有外部租约必须在本地提交时仍有效。

远端创建先进入 prepared 状态，查询和下载均不可见。MagicChat 收到同一操作键对应的 resource_id 后，在本地事务中复核记录版本和当前资格，将本地记录推进为 mapped 并完成映射登记，再重试原资源创建操作以请求发布。create 模式同时支持 pending 和 mapped：前者仅允许准备，后者返回该操作已登记的 resource_id。MagicDoc 仅在该操作、generation、resource_id 和创建版本一致时转为 active。同一键可查询准备结果或已发布收据，状态只向前推进。MagicChat 取得发布收据后按原操作、generation 及映射版本将本地记录推进为 ready。响应丢失不会重复创建；映射已登记但尚未发布时，目录展示“接入中”，不能当作可用资源。

两方不承诺跨库原子提交。最终关系检查后发生的撤销由短租约约束；发布后普通访问始终重新计算当前来源。pending 取消后禁止发布，临时正文仅按准备数据清理规则处理，不删除既有绑定的正文或审计。源快照变化、版本冲突或操作过期后，重新准备按 5.6 执行；已发布资源使用 5.5 恢复。

### 5.5 已发布资源的重试恢复

资源创建接口按以下顺序处理重试：

1. 验证服务身份、integration_id 及该操作的调用范围，按 external_document_id、generation 和创建操作键读取原创建记录，比对其不可变请求摘要；同键不同摘要返回冲突。已终止或被替换的代次仅返回终态，不执行创建或发布。
2. 资源尚未存在或处于 prepared 时，执行 5.4 的当前创建资格、记录有效期和版本复核，只有符合发布条件才能转为 active。
3. 资源已经发布时，获批 `resources.recover` 的 MagicChat 后端可以取得原创建收据及当前资源状态。收据仅含集成、操作键、external_document_id、resource_id、创建摘要及发布结果；不返回正文、标题、ACL 或用户会话。此路径不再要求原创建记录未过期、操作者仍有创建资格，或项目/集成业务策略版本仍与创建时相同；当前服务凭据及恢复范围必须仍有效。
4. MagicChat 按收据修复同一映射及本地接入状态；前台展示、打开、下载和授权操作另按当前用户权限检查。本地目录已删除或项目已移除时只记录操作完成，保留删除标记，不重新创建目录或项目来源。已经删除或隔离的远端资源标记不可用，不能因原收据记载发布成功而重新激活。创建收据、外部 ID 唯一性及删除标记的保留覆盖整个可恢复窗口，清理后原键仍不得作为新创建使用。

创建摘要从本地原操作记录读取，不从当前项目配置、当前权限或远端正文重算。发布收据与本地 ready 更新之间的响应丢失可由同一恢复流程处理。恢复只确认已完成的事实，不重新初始化所有权或授权，不重复上传，也不延长或恢复已撤销的权限。待发布资源始终执行当前创建校验，不能借恢复权限发布 prepared 资源。

### 5.6 未发布资源重新准备

创建记录过期、源快照变化或关系版本冲突时，由当前有项目创建权限的用户重新确认接入。MagicChat 保留原操作及摘要，写入候选操作，包含新 operation_key、新 generation、predecessor_key、原创建者及当前源摘要；每个 external_document_id 同时最多存在一个候选替换。候选有效期从此次批准起算，不能延长或改写旧操作。`purpose=create` 可按精确候选键返回当前批准事实，但在替换完成前候选只能用于重新准备校验，不能发布。

1. 后端调用 `POST /integrations/v1/resources/reprepare`，使用 `resources.reprepare` 服务范围，携带预期旧 generation/operation_key 和候选参数。MagicDoc 先在事务外校验候选及当前资格，再锁定 `(integration_id, external_document_id)` 接入槽位，与准备写入、取消和发布使用同一锁。
2. 旧操作尚未发布时，MagicDoc 在同一事务中将其标记为 superseded，保存新键及摘要，推进槽位 generation，并返回替换收据。旧资源尚未落库也要保存旧代次终态，防止迟到的首次创建重新占位。原创建者保持不变；新代使用独立临时正文，未发布的旧临时文件按回收规则清理。
3. MagicChat 收到收据后，以旧代及候选键做条件更新，将候选设为当前 pending，并清除仅属于旧准备操作的 mapped 状态，再执行 5.4。替换结果未知时继续查询或重试同一候选键；两方代次尚未一致时不允许发布。相同候选键返回原收据，同键不同摘要或另一竞争候选返回冲突。收据恢复只需仍有效的服务范围，实际准备和发布仍重新检查当次 actor 的资格，不能因重试恢复旧批准期限。
4. 替换先提交时，旧上传完成回调、发布请求及旧 create 检查的缓存结果即使尚在租约内，也不能通过槽位代次和 superseded 检查。发布先提交时，reprepare 返回 already_published 及原创建收据；MagicChat 放弃候选并按 5.5 恢复，不能替换正文或资源身份。资源曾发布后又删除、隔离时同样不得重新准备。

锁保护的是本地操作及代次切换，不跨远端 RPC。任何 prepared 正文落库或发布都须在锁内确认当前代次；代次不匹配的文件留在临时区，不关联当前资源。替换保留 MagicChat 文档 ID；仅当前代能形成最终 resource_id 绑定，一对一约束作用于已发布绑定。旧代临时资源可以保留审计引用，但不能成为可访问副本或有效项目来源。

### 5.7 将已有文档附加到项目

文档分享权限和目标项目添加入口的权限分别验证；两方批准可以由不同用户完成，并各自记录 actor/sid。MagicChat 先由有目标项目添加权限的当前用户建立 `operation_kind=attach` 的待绑定记录，固定 integration_id、external_document_id、resource_id、project_id、目标目录、请求角色 editor、operation_key、generation、binding_version、状态及到期时间。记录不上传正文，不改变 resource_id 或创建者。

`project-relationships/check` 增加 `purpose=attach`，仅查询精确待绑定记录，支持 pending、mapped 和已完成状态。请求带 operation_key、generation 和目标项目操作者的已登记 actor/sid；返回目标项目/目录有效性、actor_has_attach_permission、resource_id、项目来源、binding_version、project_relation_version、integration_version 和 valid_until。它在尚无完成映射时也可执行，并验证该记录属于当前集成。调用者不能通过替换 project_id 或资源 ID 查询任意目标。

1. MagicDoc 根据该记录展示经过验证的目标项目及授权范围；文档 owner 或有 can_share 的用户明确批准后，建立 60 秒单次凭据。凭据绑定待绑定操作键、generation、binding_version、resource_id、项目来源、角色、批准者 RP 会话及 expected_acl_version，受限后端取得不透明凭据。
2. 后端提交 `POST /integrations/v1/resource-bindings`，使用 `bindings.attach` 服务范围。MagicDoc 在事务外重新取得 attach 关系及双方登录租约；在资源锁内核对当前批准者的分享能力、expected_acl_version、凭据有效期和目标记录版本，将项目来源保存为 prepared，并原子写入凭据消费、幂等结果及审计。此时没有有效项目权限。检查失败不消费凭据，不创建来源；外部 RPC 不在事务内执行。
3. MagicChat 收到准备收据后，在本地事务中重新检查目标项目操作者的当前权限及 binding_version，再登记该资源对应的 mapped 入口。随后按同一操作键请求完成绑定；MagicDoc 再次取得 attach 关系，逐项核对 resource_id、操作键、版本及 mapped 状态，在同一资源锁内复核文档批准者仍有分享权限、ACL 未发生变化及双方租约仍有效，才激活项目来源并推进 acl_version。期间权限或版本变化时保持不可用并返回冲突，须当前用户重新批准；不能因凭据已经消费就跳过最终判权。
4. MagicChat 根据完成收据将目录标记 ready。来源激活之后的项目撤销由当前关系及短租约收敛；文档 owner 可独立撤销该项目授权来源。发生在激活之前的冲突，只能使对应准备来源失效，不能影响已有手工授权或其他项目来源。

批准凭据只用于首次准备；已消费后可在同一操作范围内恢复收据，不能用于其他键或目标。准备阶段可继续的批准截止时间固定为凭据原到期时间，到期前未激活须重新批准。已完成绑定的重试由获批 `bindings.recover` 的后端恢复最小收据，不依赖旧凭据或双方旧登录仍有效，不重新激活已撤销来源，也不恢复已删除目录。部分失败保留双方操作状态；查询到准备结果后重用原来源，禁止叠加授权。

已过期或取消的准备来源保留终态。重新批准使用新操作键和递增 generation，MagicDoc 在同一接入槽位及资源锁下终止旧准备、登记新代和批准凭据；重新批准与旧激活使用相同锁顺序。旧激活先完成时返回完成收据，不新增授权；新代先登记时旧激活拒绝。已完成且后来被 owner 撤销的来源，恢复操作不能重新启用；再次附加须文档及目标项目双方重新批准。所有阶段写入和 MagicChat 目录状态更新都匹配精确 operation_key/generation/binding_version，迟到结果不能改写新操作或恢复已删除入口。

## 6. OIDC 与会话续期

### 6.1 协议与凭据

MagicChat 提供标准 Authorization Code Flow + PKCE S256，使用成熟 Provider 库并固定版本。管理员登记精确 redirect_uri、post_logout_redirect_uri 和 Back-Channel Logout 地址，不开放动态客户端注册。

| MagicChat 端点 | 用途 |
| --- | --- |
| GET /.well-known/openid-configuration | 发现文档 |
| GET /oidc/jwks | ID Token 和 Logout Token 签名公钥 |
| GET /oidc/authorize | 授权码登录 |
| POST /oidc/token | 授权码兑换、轮换刷新、服务 Token |
| GET、POST /oidc/userinfo | 获准的基础用户资料 |
| POST /oidc/revoke | 撤销本客户端的 Token 或刷新令牌族 |
| GET、POST /oidc/logout | RP 发起退出 |

ID Token 校验签名、算法白名单、issuer、audience、有效期及 nonce，多 audience 时检查 azp。授权流程校验 state、精确回调地址和 PKCE；授权码只能消费一次。ID Token 不作为目录或文档 API 凭据。

用户 Access Token 与服务 Access Token 均采用随机 opaque token，接收方保存摘要、client_id、subject（仅用户委托）、sid、audience、scope 和到期时间。MagicChat 集成 API 只接受 audience 为 magicchat-integrations 的获批 Token，MagicDoc 集成 API 只接受 audience 为 magicdoc-integrations 的服务 Token。两方在自己的 API 内校验令牌、当前批准范围及集成状态；用户委托还须核对父登录有效，不能等待五分钟 Token 自然到期才响应撤销。

### 6.2 生命周期

| 对象 | 初始策略 |
| --- | --- |
| 授权码 | 60 秒，单次使用 |
| 原生引导码 | 30 秒，单次使用 |
| 嵌入上下文 | 60 秒，单次绑定 RP 登录事务 |
| 已有资源附加批准凭据 | 60 秒，单次消费，绑定原批准范围 |
| ID Token、用户/服务 Access Token | 5 分钟 |
| MagicDoc 会话 | 空闲 8 小时、绝对 24 小时，并受父登录限制 |
| 用户 Refresh Token | 轮换使用；上限为父登录到期、RP 会话绝对到期和首次授权后 24 小时中的最早值 |
| 账号、登录和关系有效性租约 | 最长 5 秒 |

注册策略明确允许 MagicDoc BFF 为在线文档会话获取 Refresh Token；BFF 登录时保存轮换刷新所需凭据。首期不申请 offline_access，文档会话结束后不继续保有离线用户委托。Token、刷新凭据和 PKCE verifier 仅保存在受保护的后端存储中，浏览器只持有 MagicDoc 的 HttpOnly 会话 Cookie。

BFF 在用户操作或待发送通知需要调用集成 API 时按需刷新，可提前少量时间更新即将过期的 Access Token。同一用户授权事务内串行刷新，新的 Token 与刷新凭据原子替换；多个副本共享锁和存储。请求超时导致轮换结果未知时不盲目重复旧 Refresh Token，转入重新认证状态，避免触发重放撤销。

每次刷新检查账号、父登录、集成批准范围和令牌族状态，不能延长原绝对期限。刷新令牌重放撤销整个令牌族；父登录撤销、停用或客户端批准撤销时，关联刷新与文档会话同时失效。ID Token 到期不直接销毁仍然有效的 RP 会话；Access Token 到期也不替代第 10 节的在线状态检查。

sid 表示 OP 为该客户端绑定的稳定父登录关系。MagicChat 后端为受限创建或打开入口取得当前 CurrentAccount 对应的 OP 父登录引用，并在本集成中登记检查范围；用户尚未访问 MagicDoc 时也能完成状态检查，这一步不建立 MagicDoc 登录会话。原生访问 Token 轮换及 MagicChat 临时文档浏览器会话不能生成独立、无法联动撤销的父登录；父登录有效性按设备会话及其刷新生命周期判断，不以某张一小时访问 Token 的到期作为全部登录到期。

刷新服务暂时不可用时，保留编辑视图并显示状态；仍有有效会话/关系租约的操作可继续，租约到期后停止新的受限读写。需要重新登录时保留已合法接收的修改及离开保护，展示明确的同账号认证入口，不能直接卸载编辑器或以服务 Token 代替用户委托。

OIDC 签名密钥使用 kid 轮换，旧验证公钥保留至相关 Token 过期。服务端时钟同步；记录到期时间时不得因重试或响应延迟延长有效期。

## 7. 独立访问与应用内登录

### 7.1 浏览器

1. MagicDoc 在自己的 origin 创建 RP 登录事务，保存 state、nonce、PKCE verifier，并设置事务 Cookie。
2. 顶层跳转 MagicChat 授权地址；已有有效登录且集成已获批准时，无需再次输入密码。
3. MagicDoc 后端兑换授权码，校验 ID Token，轮换并建立本地会话，再检查目标资源 ACL。
4. 无权限时显示拒绝或申请授权入口；登录本身不授予文档权限。

应用内打开前，MagicChat 后端根据 CurrentAccount 向 MagicDoc 创建嵌入上下文，绑定 integration_id、预期 issuer/sub/sid、资源和已登记返回地址；sid 由 OP 按当前父登录取得，不接受浏览器覆盖。客户端只取得不透明 context_id。MagicDoc 将其消费并绑定到同一 RP 登录事务，在显示内容前核对已有或新建会话的 issuer/sub/sid 均与预期一致，且该父登录仍有效。

上下文约束预期身份及父登录，不作为登录或资源凭据。同一用户的另一 sid 也不能直接复用或静默改绑；须通过标准 OIDC 事务取得预期 sid 的实际认证结果，再建立新的 RP 会话。已有会话依原父登录生命周期处理，不将其 Cookie 或刷新凭据转给新会话。若流程中 MagicChat 当前登录已变化，返回受信入口重新创建上下文，不用旧上下文覆盖 OP 返回的身份。

切换前停止展示旧上下文内容并保留保存保护；身份或父登录不匹配、prompt=none 失败时进入明确的认证流程，不循环跳转。MagicDoc 在服务端为每个文档视图登记 RP 会话及父 sid，页面持有不透明视图引用；受限请求及协作握手同时核对当前 Cookie 会话与该引用，不能由页面提交任意 sid 代替绑定。视图引用本身不提供登录或资源权限。轮换 Cookie 后已有视图不能自动采用另一父登录会话；不匹配时暂停并提示重新认证。退出当前 sid 只使该 sid 下的文档会话及活动连接失效，其他父登录的独立会话按各自状态处理。

### 7.2 原生端

原生宿主在当前账号隔离的 WebContentsView/WebView 中顶层进入上述嵌入登录起点，共用一套 RP 事务：

1. 导航至已登记 MagicChat authorize 端点时，宿主检查当前顶层来源和本次事务，使用原生网络层申请单次引导码。
2. `POST /api/client/auth/oidc-bootstrap` 以当前原生登录认证，绑定父登录、MagicDoc client_id、state 摘要、PKCE challenge、精确回调地址及目标视图事务，不接受页面指定 user_id。
3. 在同一视图向固定 `POST /oidc/native-session` 消费地址提交。MagicChat 原子消费引导码，检查父登录，建立仅供该 OIDC 事务使用的临时 Cookie，继续标准授权流程。
4. MagicDoc 在同一视图完成回调，校验返回的 issuer/sub/sid 与嵌入上下文及引导事务一致。宿主不读取 ID Token、Refresh Token 或 MagicDoc 会话 Cookie，正文在应用窗口内打开，主导航保留。

引导能力只响应当前受信顶层事务，外部 frame、任意链接和页面脚本不能调用。引导码优先通过 POST 提交；平台确需一次性导航 URL 时，隐藏参数日志、禁用 Referer 并立即消费、清理 URL。临时 Cookie 不签发完整 MagicChat API 会话，不跳过 RP state、nonce 或 PKCE 校验。

切换栏目、返回目录、重连、浏览器历史导航及退出均保留编辑器保存保护；文档登录与导航不卸载会议运行时。原生凭据注入仍仅限受信 MagicChat 主 frame 的明确路径。

### 7.3 域名与退出

- 推荐同站点独立 HTTPS origin，例如 chat.example.com 与 docs.example.com。各自使用 __Host-、Secure、HttpOnly、Path=/ Cookie，不共享父域 Cookie；业务 Cookie 写请求执行 CSRF 校验。
- Web 同站点 iframe 须实测 Cookie、CSP 的完整嵌套祖先链、下载和协作连接。跨站且第三方 Cookie 被阻止时改用顶层文档页或新标签；登录跳转不在被禁止嵌入的授权页内反复尝试。
- 原生使用应用窗口中的顶层文档视图。认证隔离键包含 integration_id、issuer、sub 和父 sid；同一账号重新登录取得不同 sid 时也建立独立认证存储，清理旧视图的 Cookie、缓存、下载及导航事务。文档视图引用绑定自己的 RP 会话及父 sid，不能仅按用户标识跨登录复用。
- MagicDoc 本地退出只结束本地会话并撤销对应刷新令牌族；MagicChat 当前登录退出撤销对应 sid，全设备退出和停用撤销全部关联会话。
- Back-Channel Logout 校验签名、issuer、audience、sid/sub、events、iat 和 jti 重放标识，sid/sub 的处理范围限于已登记客户端。通知触发即时失效；漏送由短租约兜底。

## 8. MagicChat 集成 API

以下均为拟议接口，由 MagicDoc BFF 调用。

| 端点 | 凭据与 scope | 边界 |
| --- | --- | --- |
| GET /integrations/v1/users?query=&cursor= | 用户；directory.users.read | 用户可见且集成获准使用的对象 |
| GET /integrations/v1/groups?query=&cursor= | 用户；directory.groups.read | 当前所属且集成已启用的群组，附 can_share/can_notify |
| POST /integrations/v1/memberships/check | 服务；directory.memberships.check | 批量检查用户/群组关系 |
| POST /integrations/v1/sessions/check | 服务；identity.sessions.check | 本客户端 OIDC 登录或受信后端已登记 subject/sid 的账号、父登录和批准范围 |
| POST /integrations/v1/project-relationships/check | 服务；directory.projects.check | purpose=create 校验创建/重新准备候选；purpose=attach 校验目标项目的待绑定记录；purpose=access 校验已登记映射 |
| POST /integrations/v1/document-notifications | 用户；messages.documents.send | 应用身份发送，执行当前发言及接收策略 |

目录只返回稳定 ID、名称、头像、状态和必要能力；邮箱/手机号需独立批准。群组列表供“共享给我”获取当前群组候选；分享选择器额外筛选 can_share，通知额外筛选 can_notify，不能以“不能发通知”推导“不能读取已授权文档”。列表使用游标分页，批量检查设定数量与速率上限。

成员及项目检查的对象须限于该集成已绑定用户、已登记资源、批准的项目关系或当前用户委托已核准的分享候选。接收者尚未登录 MagicDoc 也可被显式授权，不要求预先创建 RP 会话。请求服务身份不能任意枚举全实例。返回当前关系、关系版本及 valid_until；会话检查另返回账号状态、父登录状态和客户端批准状态，个人授权与 owner 也必须检查。

“共享给我”按已认证用户及当前有效群组 ID 查询 MagicDoc ACL 索引；项目文档继续从 MagicChat 项目目录进入。候选分页不返回未授权标题或总数，结果交付前仍核对当前权限；外部关系故障不使用过期群组缓存补全结果。

通知复用已登记应用，记录用户 actor；群组需启用集成，个人通知须符合应用及用户的接收规则。服务 Token 不发送用户通知。所有接口分别核对 Token audience、scope、集成状态及请求范围。

## 9. MagicDoc 集成及资源 API

| 端点 | 身份与职责 |
| --- | --- |
| GET /auth/oidc/start、GET /auth/oidc/callback | RP 登录事务 |
| POST /auth/oidc/backchannel-logout | 标准 Logout Token 接收 |
| POST /integrations/v1/token | MagicChat 后端用独立 Client ID / Client Secret 换取受限机器 Token |
| POST /integrations/v1/embed-contexts、GET /auth/embed/start | 后端绑定预期 issuer/sub/sid，浏览器绑定 RP 事务 |
| POST /integrations/v1/resources | 同一操作键准备及发布资源；resources.recover 仅恢复已发布收据 |
| POST /integrations/v1/resources/reprepare | resources.reprepare：终止未发布旧代并原子登记新准备代次 |
| POST /api/v1/documents/:id/project-binding-approvals | 文档 owner/can_share 按待绑定目标及 ACL 版本签发单次批准凭据 |
| POST /integrations/v1/resource-bindings | 迁移专用范围认领存量资源；bindings.attach 准备/激活项目绑定；bindings.recover 仅恢复完成收据 |
| POST /integrations/v1/access-check | 后端按 integration_id/resource_id 查询当前用户权限及最小元数据 |
| GET /api/v1/documents/mine | 当前用户作为创建者持有的文档，与项目目录无关 |
| GET /api/v1/documents/shared-with-me | 当前用户的个人及群组共享文档 |
| GET /api/v1/documents/:id/grants | owner/can_share 查看授权来源 |
| POST /api/v1/documents/:id/grants | 按主体和来源创建、更新或恢复手工授权 |
| DELETE /api/v1/documents/:id/grants/:grant_id | 显式撤销指定来源 |
| POST /api/v1/documents/:id/notifications | 为有效授权建立独立通知任务 |

用户资源接口只接受 MagicDoc 会话；集成接口按第 3 节认证及独立 scope 管理，迁移绑定权限仅在批准窗口启用。access-check 的用户来自 MagicChat 后端已验证的 CurrentAccount/sid，仅在本集成身份空间内按 MagicDoc 当前 ACL 返回权限、标题及格式等必要元数据，不签发正文读取凭据；既支持项目目录资源，也支持独立文档，不要求 MagicChat 项目映射。最小打开引用本身不作为访问许可。已有 ACL 的普通打开不触发 owner 认领、项目来源创建或首次上传。

准备或发布资源及访问检查中的 actor/sid 由受信后端声明，MagicDoc 通过对应集成的会话检查验证；创建者取已核验的原创建记录，不能由该次 actor 替换。用户批准的绑定分别核对批准者 RP 会话与目标项目操作者的 actor/sid，按 5.7 执行。管理迁移认领使用经核准清单、迁移专用范围及运维审计。已发布收据恢复使用 5.5 的机器权限，独立于原用户是否仍登录，不通过该权限执行用户业务操作。嵌入上下文绑定预期身份，最终登录身份由标准 OIDC 流程证明。不能凭服务凭据为任意 subject 签发用户会话或借 access-check 读取正文。

授权请求示例：

```json
{
  "principal": {
    "type": "group",
    "issuer": "https://chat.example.com",
    "id": "group-456"
  },
  "role": "editor",
  "can_share": false,
  "expected_acl_version": 12
}
```

服务端确定 source、source_id、created_by 及集成身份。响应返回稳定 grant_id、当前状态和 acl_version；对同一主体再次分享更新同一记录。角色只允许 viewer/editor。can_share 的授予和撤销须由 owner 执行；具备 can_share 的 editor 仅管理不含分享能力的普通手工授权。普通 ACL 请求不修改资源创建者或其所有权。

## 10. 权限检查与失效

所有列表、搜索、正文、历史版本、附件、原文件、导出、缓存、缩略图、协作连接和写操作均经过 MagicDoc 授权。旧 `/example/`、`/studio/api/`、`/cache/files/` 在正式授权模式中须统一保护或关闭公开访问。内部编辑器、保存回调及转换 worker 使用绑定资源、操作和期限的服务凭据。

MagicChat 保留的原文件、旧正文及迁移源仍受内容授权约束。普通下载统一由 MagicDoc 检查；必要的源数据管理接口同时检查 MagicDoc 对应内容权限与 MagicChat 项目管理权限。离线备份和管理迁移使用独立、受审计的运维权限，不向普通项目成员公开备份文件路径。

每次受限操作检查：本地会话及外部账号/父登录有效，资源未删除，然后合并 owner、个人、当前群组和批准项目来源，按角色及 can_share 判定具体操作。一个来源失效时重新计算其余来源。

首期通过批量 sessions/check、memberships/check 和 project-relationships/check 获取最长五秒租约。只刷新活跃会话和实际使用的关系；相同 issuer/sid、用户/群组、用户/项目映射合并查询，跨文档复用关系结果。账号检查不可由群组检查替代。

缓存按 integration_id、issuer、subject/sid 和具体关系隔离，文档判定再绑定 resource_id 与 acl_version；相同名称或外部文件 key 不能作为缓存身份。租约同时受会话、grant.expires_at 和来源状态截止限制，乱序响应不得覆盖已知的新版本或撤销结果。

- 租约从请求开始计时，不得因迟到响应或重试重新起算；同时受服务端 valid_until 限制。使用单调计时器控制本地截止，预留时钟偏差，不采用可无限续期的陈旧缓存。
- 活动连接使用截止定时器，读写前再次核对租约；续租未及时成功便停止受影响的读写。状态查询超时及延迟响应不能延长已到期权限。
- 关系服务故障时，只拒绝依赖过期关系的来源；用户为创建者或仍有有效个人授权，且账号/登录可证明有效时可继续。账号/父登录状态无法证明时整个会话停止访问。
- MagicDoc 本地 ACL 事务提交后，新的受限操作读取当前 acl_version；本地多副本不得继续使用旧授权缓存。降为 viewer 后停止写入，允许仍合法的读取。
- 外部退群、停用、父登录撤销和项目解绑，首期验收目标为十秒内停止受影响访问，计入请求排队、续租、时钟偏差和连接关闭。租约到期处理及本地 ACL 失效能力需实测。

Back-Channel Logout 加速退出，租约保证漏送时的失效边界。首期以批量查询、租约和标准退出通知完成状态收敛。规模需要时可复用既有事件机制主动清除缓存，新增机制不能延长租约或改变权限权威。

下载使用可再次鉴权的网关，不能暴露在十秒撤权边界外仍可用的公共缓存 URL。长流在租约边界停止新的交付，后台导出交付时重查权限；已经合法到达客户端的数据无法追回。协作在操作进入共享状态前鉴权；撤权前已合法接受的修改仍需可靠落盘，不能丢弃协作者数据。

## 11. 分享与独立通知

```mermaid
flowchart TD
  U["选择用户或群组"] --> A["MagicDoc 检查并提交 ACL"]
  A --> R["返回授权成功"]
  A --> O["可选通知任务"]
  O --> M["MagicChat 文档卡片"]
  M --> V["MagicDoc 检查当前 ACL"]
```

1. MagicDoc 校验操作者及目标，提交 ACL、审计和可选通知 Outbox。授权成功即可从“共享给我”访问，不依赖消息。
2. 通知记录 grant_id、入队 acl_version、目标、独立幂等键及操作者的委托引用。worker 使用仍有效的用户委托，由已登记应用发送。
3. 每次发送前重新检查该授权、授权管理能力和通知目标策略。授权已撤销、角色/主体发生变化或当前状态无法验证时取消或暂停任务；无关 ACL 变化可重新校验后发送，不据旧版本直接放行。
4. MagicChat 在保存卡片时核对集成、规范化资源引用、当前用户委托、应用发言及接收策略，并通过受限 access-check 确认发送者当前对该资源的必要权限；同一通知键重试返回原消息。同键不同摘要返回冲突，去重保留期限覆盖通知任务的整个可重试窗口。
5. 通知失败显示“授权已生效，通知发送失败”，可独立重试。用户委托不可刷新时要求重新认证，不使用服务 Token 代替用户；文档会话结束后未发送任务停止，重新登录后须用户确认才能恢复。

卡片只带资源标识、标题快照和安全打开地址；grant_id 不作为凭据，也不是卡片必需字段。消息发送与 ACL 无跨库事务；撤回、删除、归档或转发卡片均不调用授权接口。发送与撤权并发仍可能留下不可打开的旧卡片，打开时按当前 ACL 判断。

## 12. MagicChat 目录与迁移上线

### 12.1 文档入口、目录与标题

文档卡片的资源身份统一为 `(integration_id, resource_id)`。新通知由 MagicChat 根据已登记集成生成应用内入口 `/documents/external/:integration_id/:resource_id`，适用于项目文档和 MagicDoc 独立新建的文档。该入口只解析受信资源引用，不要求 project_id 或 MagicChat 文档记录；发送卡片不创建项目绑定或项目 ACL。

打开时，MagicChat 根据当前账号解析已登记集成和资源引用，需要展示的标题与格式通过 MagicDoc access-check 获取，再创建绑定当前 issuer/sub/sid 的嵌入上下文，交由 MagicDoc 登录并鉴权。无权限、未知或已停用集成均显示不可访问，不返回资源详情，不转向调用方提供的任意地址。新通知与转发只保存规范化 ID，目标 URL 从登记 origin 和固定路由模板生成；每个路径参数规范化一次并校验，不接受内嵌凭据或任意回调 URL。

原 `/documents/:type/:id` 链接继续通过既有映射解析到同一资源。个人或群组获权者即使不是项目成员，也可打开单份文档；创建者可从 MagicDoc“我的文档”访问全部自己创建的资源。项目私有目录不向这些入口披露，映射本身不授予内容权限。

MagicChat 维护项目关系、目录排序和文档在目录中的显示名；MagicDoc 管理文档内部标题，各自修改。目录菜单显示“修改目录显示名”，编辑器使用自己的标题管理。卡片标题为发送时快照，新通知可采用 MagicDoc 当时的标题，既有卡片保留原显示。

文档实际删除后，MagicDoc 拒绝访问，MagicChat 展示不可用，项目成员可移除目录入口；仅移除目录入口时，创建者所有权及独立授权继续有效。源数据访问按第 10 节执行。

### 12.2 存量导入

1. 备份数据库、文件、远端正文与现有映射。确认身份采用稳定 issuer/sub，核对用户停用、真实创建者及资源归属。
2. 确定切换水位，短时暂停相关绑定和授权变更；既有编辑先可靠保存，核对远端当前摘要。
3. 用第 5 节受限清单建立资源归属和项目来源；导入 MagicDoc 已有的有效显式 ACL，并按主体及来源去重。切换期间发生变化的项目关系在发布前重新核对。
4. 当前版本从项目关系和经核准的显式授权恢复访问范围，聊天卡片只保留链接。若从其他旧版本升级，需要恢复特有权限，使用版本明确的离线导出工具和经批准清单，核实后转换为普通个人/群组授权。仅有全群当前及未来成员的明确授权依据时才能生成群组授权；旧范围无法准确表达时暂停该资源发布，由所有者核准。无证据的访问范围须人工确认，不根据当前消息是否存在或是否撤回推断。
5. 验证 resource_id、MagicChat ID、正文摘要、个人及群组授权和项目来源；身份接入不重新转换格式、不重传正文、不改变既有资源 ID。

### 12.3 发布与回退

先补齐 MagicDoc 账号、ACL 及全部资源入口保护，再按文档集合切换认证入口。上线状态标记资源是否完成认领及保护；已切换资源始终由 MagicDoc 执行内容授权。对比核准迁移清单与实际资源/ACL。尚未核准的资源隔离并暂停公开访问；迁移期间不能保留绕过已上线资源 ACL 的匿名路径。

保留旧路由和原始数据。优先回退界面与适配器，维持已上线 ACL；不能通过重新开放匿名工作台回退。确需暂停能力时停止新授权及入口，可靠保存并导出数据和 ACL 后处理，不能使已生效授权静默丢失。

## 13. 实施顺序与验收

| 阶段 | MagicChat 工作 | MagicDoc 工作 | 完成条件 |
| --- | --- | --- | --- |
| A：契约 | 统一集成配置、稳定身份、关系范围 | 资源归属、ACL 唯一键及幂等规则 | 契约评审通过 |
| B：独立登录 | OP、PKCE、刷新及退出 | BFF、用户会话、全部资源保护 | 独立入口不能绕过 ACL |
| C：资源与授权 | 受限创建、收据恢复、关系查询及映射 | 创建者所有权、原子认领、项目来源、我的文档与共享给我 | 已有与新文档归属明确，失效有界 |
| D：应用内登录 | 原生受限引导、导航与账号隔离 | RP 共用事务及嵌入保护 | 六类客户端验收 |
| E：通知 | 应用通知、权限策略及去重 | 独立 Outbox 与委托续期 | 授权不依赖通知结果 |
| F：切换 | 核准迁移清单、目录与旧链接 | ACL 导入和资源保护发布 | 正文及有效授权保留 |

| 场景 | 预期 |
| --- | --- |
| 独立访问及应用内打开 | 同一身份、同一 ACL；不要求第二套密码 |
| MagicChat 为 A、MagicDoc Cookie 为 B | 完成预期 issuer/sub/sid 校验后才显示内容 |
| 同一用户的 sid-A 打开文档，已有 Cookie 属于 sid-B | 不复用或静默改绑 B；取得 A 的 OIDC 结果后建立对应会话，退出 A 后其文档连接按时停止，B 的独立会话仍按自身状态处理 |
| state/nonce/PKCE 错配及授权码、引导码重放 | 拒绝登录，不建立会话 |
| 切换账号、重连或导航 | 无旧账号泄漏，保留保存保护及通话 |
| 跨站浏览器阻止第三方 Cookie | 使用顶层登录与文档页，无跳转循环 |
| Access Token 到期、并发刷新及刷新响应丢失 | 有序轮换，未知结果进入重认证，不销毁编辑数据 |
| 父登录撤销、账号停用或刷新重放 | 关联刷新与会话失效，活动连接按时停止 |
| 源请求的原生凭据及同站 no-CORS 写入 | 外部 frame 不得到 MagicChat 凭据，Cookie 写请求受 CSRF 保护 |
| 创建成功但本地映射提交失败 | 恢复同一资源，不重复上传或覆盖正文 |
| active 发布响应丢失后，项目关系或策略改变、原 actor 失去创建权限或创建记录过期 | 受限后端恢复原收据并修复映射；不重做创建资格检查，不改 ACL，用户访问仍按当前权限判断 |
| 已发布后删除或撤销授权，再重试原创建操作 | 返回当前资源状态及原收据，不重新激活或恢复授权 |
| 本地目录已删除，随后收到迟到发布收据 | 仅记录原操作完成，不恢复目录、项目来源或改变创建者权限 |
| 首次创建尚无 resource_id | 通过 pending 记录完成 create 检查，准备资源不可读；映射登记并复核后才发布 |
| 准备期间项目解绑、创建记录变化、集成停用或 actor 失权 | 当前资格或版本复核失败，不发布资源；失败重试不覆盖源文件或扩权 |
| prepared 操作过期、源快照或关系版本变化后重新确认 | 新操作及代次先原子终止旧代，再重新准备；外部文档 ID 保留，旧摘要和审计可核对 |
| reprepare 与旧上传完成、旧发布并发 | 替换先提交则旧代拒绝；发布先提交则恢复原收据，不替换正文 |
| reprepare 响应丢失或两个用户并发重新准备 | 同候选键恢复同一结果，竞争候选冲突；未对齐代次时不发布 |
| 有文档 can_share 但无目标项目添加权限，或反之 | 附加失败，无有效项目来源，不更改创建者和正文 |
| 首次附加尚无项目资源映射 | attach 模式按待绑定记录核验目标，双方批准后再登记、激活并显示目录 |
| 附加批准后目标目录失效、操作者失权、批准者 can_share 被撤销或 ACL 改变 | 最终绑定复核拒绝，不激活项目来源；不消耗新目标凭据或扩大已有授权 |
| 附加准备/完成响应丢失，凭据到期或旧登录退出 | 按原操作恢复对应阶段收据；待激活时仍需有效批准，已完成时不重复授权或恢复已撤销来源 |
| 附加重新批准与旧激活并发，或迟到准备/完成收据到达 | 按槽位代次和资源锁确定唯一结果，旧结果不改写新操作或恢复删除目录 |
| 普通项目成员创建或导入后分享 | 原 created_by 成为 owner，可直接授权给用户或群组；重试者、项目所有者不替换创建者 |
| 创建者退群、离开项目、项目删除或目录入口移除 | 创建者仍可从我的文档查看、编辑、分享；普通 ACL 接口不能撤销其所有权 |
| 创建者账号停用、当前父登录撤销或文档删除 | 拒绝访问；不把业务关系变化当作身份或资源状态豁免 |
| 知道资源 key、先打开资源或伪造 owner | 不能认领资源或取得权限 |
| 重复分享、修改角色及撤销 | 同来源稳定 grant_id，单个 acl_version 控制并发 |
| can_share 撤销与授权写入并发 | 撤权先提交时，写入事务重新判权并拒绝，即使请求携带猜中的最新版本；授权先提交时保留合法结果 |
| 给个人/群组授权但不通知 | 从共享给我访问，新成员不依赖旧聊天记录 |
| MagicDoc 独立新建文档，无 project_id 或 MagicChat 文档 ID | 可授权并发送用户/群组卡片，客户端通过资源入口打开，不附加项目或扩大 ACL |
| 独立资源卡片被转发、包含未知集成或恶意 URL 参数 | 只按登记集成解析资源，未授权用户不能打开，不发生任意跳转 |
| 通知失败、重复、委托失效 | 授权仍有效；不重复发消息，不冒充用户 |
| 撤回、删除或转发消息 | 不修改 ACL，未授权对象不能打开 |
| 退群、项目解绑但另有个人授权 | 仅对应来源失效 |
| 外部状态接口超时、延迟响应或不可用 | 不延长租约，到期拒绝依赖该来源的访问 |
| viewer 写入、editor 转授 can_share | 服务端拒绝 |
| 长下载、缓存、Office 回调及协作连接 | 统一鉴权，撤权后停止新的受限交付 |
| 撤权与协作落盘并发 | 保留已合法接受的修改，拒绝新越权操作 |
| 迁移、目录显示名及独立标题 | ID/正文不变，无权限扩大，标题各自管理 |

验收覆盖真实浏览器、Electron、iOS/Android WebView，以及 Office、Markdown 和原生富文本的实际资源通路。短租约需按活跃账号、关系和连接数量测量批量大小、请求率与到期收敛，不能只以登录成功证明授权完整。

审计记录操作者、真实服务身份、资源、授权来源和前后值；通知记录另外保存消息与失败结果。监控登录/刷新失败、账号错配、租约续期失败、撤权时延、通知积压和迁移冲突；不记录密码、完整 Token、引导码或 Cookie。每次验证结果存放于 PR 或 CI 产物。

## 14. 方案适用范围与参考

MagicChat 当前是账号来源，因此首期由其提供 OIDC。未来已有企业 IdP 时两方可共同接入，聊天群组和项目关系仍由 MagicChat 提供，文档 ACL 仍由 MagicDoc 执行。

- [当前独立 MagicDoc 接入方案](integration.md)
- [客户端文档工作区](clients.md)
- [现有第三方应用开发指南](../../APPLICATION_DEVELOPMENT.md)
- [OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html)
- [OpenID Connect Discovery](https://openid.net/specs/openid-connect-discovery-1_0.html)
- [PKCE：RFC 7636](https://www.rfc-editor.org/rfc/rfc7636)
- [OAuth 2.0 Security BCP：RFC 9700](https://www.rfc-editor.org/rfc/rfc9700)
- [JWT 客户端认证：RFC 7523](https://www.rfc-editor.org/rfc/rfc7523)
- [OpenID Connect Back-Channel Logout](https://openid.net/specs/openid-connect-backchannel-1_0.html)
