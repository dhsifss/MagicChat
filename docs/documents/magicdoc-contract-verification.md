# MagicDoc 接入契约核对

基线：[MagicDoc 交付清单 926910f](https://github.com/chaitin/MagicDoc/blob/926910f546c8996985d12a9db881cd6b508aadb1/docs/magicchat-integration.md)。MagicChat 侧核心接口、批量通知和三端资源卡片已实现。本机性能验证通过；部署的 MagicDoc 仍需对接反向校验及资源持续鉴权，才能完成双方端到端验收。

| 要求 | 实现与边界 |
| --- | --- |
| 用户/服务 Token | 授权码、刷新和 client_credentials 均核对 audience、scope、当前客户端批准；两类 Token 不互换。用户委托继续检查父登录和账号。 |
| 用户及群组 | items、重复 ids、精确过滤、签名游标、稳定 ID 排序、groups fields=id,member；每页重查可见性。完整登录账号精确匹配，不返回邮箱或电话。群组须启用集成，禁言不取消成员事实。 |
| 会话及群关系 | 1–100 项合并读取，未知及越权项统一不放行；按 subject/sid 或 subject/sid/group_id 匹配。无需先列群或拉全员。五秒租约不因响应延迟延长。 |
| 批量通知 | targets/results/sent、规范化摘要、跨实例操作互斥、逐目标结果、仅重试临时失败、至少 30 天回执。反查失败保留操作绑定，新旧请求格式不能绕过去重。消息与回执原子提交，提交后推送不依赖 HTTP 写回成功。 |
| 反向校验 | 管理员登记独立 HTTP/HTTPS 后端地址；短期专用签名请求复用 JWKS，绑定完整正文。在两段短事务之间执行网络反查，释放数据库连接，发送前重新验证委托；严格校验响应及许可截止时间；未配置、不可用或拒绝时不发送。MagicDoc 尚需实现/适配该协议。 |
| 资源卡片 | integration_id 直接复用 Client ID。主站生成 /documents/external/{client_id}/{resource_id}，三端验证当前登记后打开指定资源。沿用普通卡片转发；发送、转发及撤回不改变文档 ACL。 |
| 错误及审计 | code/request_id、429 与 Retry-After；存储故障使用 5xx，避免误报凭据撤销。关系校验按批记录请求 ID、客户端、条目数、允许数及耗时，不记录令牌或 SID。 |
| 组织边界 | 当前为单 issuer 的单实例组织，无多企业或访客授权模型。文档归属按绑定 issuer 区分，无需新增部门树。 |

通知和反向协议见[集成 API](integration-api.md)、[反向权限校验](document-notification-protocol.md)。项目候选/项目检查保留为附加兼容能力，独立工作台无需调用。

## 查询与限流

SQLite 与 PostgreSQL 的 1、10、100 项测试分别核对有效、未登记及不同父登录的结果：

| 接口 | 1 项 SQL | 10 项 SQL | 100 项 SQL |
| --- | ---: | ---: | ---: |
| sessions/check | 3 | 3 | 3 |
| memberships/check | 4 | 4 | 4 |

计数含 Access Token 读取，不含管理路由的配置读取与事务语句。空数组和 101 项均返回 400 invalid_request。

PostgreSQL 使用批量键连接查询与 00071 覆盖索引，避免准备语句的长 IN 参数列表在新导入、未分析的数据上逐行匹配。批内重复 SID、父登录及成员对先去重，不缓存有效权限。查询计划和延迟会受缓存、统计信息及同机负载影响，性能判断采用下表注明的实际工作量和环境。

续期独立使用每客户端、每进程每秒 200 批、突发 200 批的限流，无共享数据库写锁。目录和通知的数据库分钟预算改为每客户端/操作者 120 次；一个用户的搜索或分享不再消耗其他用户的全部配额。已有应用消息配额与接收策略继续生效。

## 本机持续负载

2026-12-16，PostgreSQL 17 Docker、本机回环 HTTP、管理版 Provider、连接池 40。创建 1 万个独立父登录，分属两个账号，每会话三对群关系，共 3 万关系；含一个未登记会话，按每项期望核对拒绝结果。物理账号数不代表万人并发在线编辑。

混合 25/75 满批请求每秒，持续 10 分钟；服务 Token 每四分钟重新签发，覆盖五分钟 Token 到期边界：

| 接口 | 请求数 | P95 | P99 | 请求错误 / 错误放行 |
| --- | ---: | ---: | ---: | ---: |
| sessions/check | 15,000 | 11.82 ms | 20.32 ms | 0 / 0 |
| memberships/check | 45,000 | 9.79 ms | 17.15 ms | 0 / 0 |

本阶段连接池等待次数和时间均为 0。100 批集中续期覆盖 1 万会话/关系，末批完成分别约 144 ms、89 ms，均无未完成批次。

另以 100 个分散群执行每档五秒短测，与主混合负载同机并行：

| 场景 | 请求数 | P95 | P99 |
| --- | ---: | ---: | ---: |
| sessions 20 批/秒 | 100 | 24.77 ms | 29.48 ms |
| sessions 75 批/秒 | 375 | 23.90 ms | 30.71 ms |
| memberships 20 批/秒 | 100 | 40.80 ms | 47.33 ms |
| memberships 75 批/秒 | 375 | 41.26 ms | 48.49 ms |
| 混合 sessions 25 批/秒 | 125 | 25.36 ms | 26.50 ms |
| 混合 memberships 75 批/秒 | 375 | 43.67 ms | 52.61 ms |

均无请求错误或错误放行，分散群的 100 批集中续期分别约 242 ms、446 ms。以上不代表独立机器的内网部署压测；20/75 各单接口档仅做短测，尚未逐档持续十分钟。

## 复测

以下命令在 server 目录执行。POSTGRES_TEST_DSN 指向允许创建临时 schema 的测试库；不会向真实账号或群聊发送测试消息。负载测试支持全矩阵、单阶段、热群或分散群、严格 SLO 断言，并输出 SQL 次数/累计耗时及连接池等待。

```sh
# 1/10/100 项边界、SQL 次数
go test ./internal/application/oidcprovider -run '^TestIntegrationBatchQueryCount$' -count=1 -v

# 十分钟混合负载及集中续期
OIDC_CAPACITY=1 OIDC_CAPACITY_PHASE=mixed OIDC_CAPACITY_ASSERT_SLO=1 \
   go test ./internal/application/oidcprovider -run '^TestIntegrationCapacity$' -count=1 -v -timeout=15m

# 完整五档，每档十分钟；分散到 100 个群
OIDC_CAPACITY=1 OIDC_CAPACITY_GROUPS=dispersed OIDC_CAPACITY_ASSERT_SLO=1 \
   go test ./internal/application/oidcprovider -run '^TestIntegrationCapacity$' -count=1 -v -timeout=1h
```

设置 OIDC_CAPACITY_DURATION=10s 可短测；OIDC_CAPACITY_PROFILE=1 追加查询分段耗时和去参数的查询计划。升级时需应用迁移 00071，不能只替换前端。

## 功能验证

| 范围 | 已验证行为 |
| --- | --- |
| 身份与配置 | 账号/客户端隔离、授权码和刷新轮换、父登录失效、Secret 管理、配置切换与提供方重建 |
| 会话与关系 | 空批/超限拒绝、有效与未登记项混批、退群/停用/退出后的实时结果、存储故障返回可重试错误 |
| 通知 | 部分失败、100 个不同目标、规范化摘要、跨格式冲突、重启及跨实例去重、回滚不发布、HTTP 写回失败仍发布 |
| 反向校验 | 专用签名、拒绝/过期/异常/重定向、两段短事务、单连接池下回调不死锁、反查期间退出不发送、配额只扣一次 |
| 私聊策略 | 真实的拉黑/非好友拒绝保持永久失败；操作者、拉黑、好友及通讯录设置的查询故障保留临时失败，恢复后同键可重试 |
| 原生登录 | 密码/验证码及受控第三方往返；第三方会话 Cookie 保留；同源 issuer 的顶层身份路由保留浏览器 Cookie，编辑器仍剥离 MagicChat 凭据 |
| 原生操作 | 保存确认、提供方替换、重连取消保留现场；确认重连清理导出；页面/账号边界与 DOCX/Markdown 分块导出 |

2026-12-16 的验证包括相关 Go 模块测试及 race/vet、桌面全量 823 项、移动端全量 1,043 项、Web 文档页 4 项、客户端类型检查和 Electron 原生视图场景。测试计数是该次验证的工作量，代码后续变化时应以实际执行结果为准。

原生第三方重新认证只允许从有效 OIDC 登录页选择已启用身份源，临时访问其配置来源并返回对应回调；往返最长十分钟，完成或超时后收回导航许可。桌面已实测完整重定向及 Cookie 往返，移动端共用导航策略并使用已提交的页面上下文。该验证不代表任意多级联邦身份源都已接入。

## 待联调与迁移边界

- 部署的 MagicDoc 需适配反向协议，并验证真实协作、历史、下载和导出的持续鉴权。
- 撤权提交后十秒内停止新操作、断网不延长旧许可，须在实际文档服务上验收，不能由本机 API 测试代替。
- 移动端使用模拟环境；未完成 iOS/Android 真机文件面板验收。
- 迁移以完整文档、附件、真实归属和原有权限为准，不要求历史聊天卡片或收藏的旧链接继续定位。完整迁移命令和自动任务仍未交付，见[迁移方案](upgrade-migration-feasibility.md)。
