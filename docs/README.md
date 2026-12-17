# 项目文档目录

从[项目总览](../README.md)了解产品；开发与运维按下面的主题进入。当前配置、执行方法、已测结果分别维护；只持久保留结果与结论，避免把历史实验当成默认行为。

## 客户端（clients/）

- [共享 SDK 设计](client-sdk-design.md)：Rust/WASM、Interface、Host、同步和可靠发送边界。
- [文档、会议与推送接入](clients/integrations.md)：共享内核、现有账号接入、平台承载、构建及迁移兼容。

## 音视频宿主接入（rtc/）

| 文档 | 查什么 |
| --- | --- |
| [宿主接入设计](rtc/design.md) | 会议页面容器、原生桥接、聊天关系与通知边界 |
| [部署与切换](rtc/deployment.md) | 模块地址、会议页面部署、OIDC 登记与源码构建 |
| [宿主验收](rtc/testing.md) | 本仓库服务端和 Web／Electron／移动端验证 |

## 文档协作（documents/）

| 文档 | 查什么 |
| --- | --- |
| [MagicDoc接入、迁移与验收](documents/integration.md) | 当前模块配置、身份接入、迁移方向与发布边界 |
| [客户端文档工作区](documents/clients.md) | 各客户端打开、分享、导出与账号隔离行为 |
| [OIDC身份服务配置](documents/oidc-provider.md) | 已实现的 Provider、Client ID / Secret 配置及接口 |
| [MagicDoc业务权限与委托接入](documents/magicdoc-delegation.md) | 19 项业务 scope、组合权限及认证契约对齐边界 |
| [OIDC与文档授权设计](documents/oidc-design.md) | 身份、文档权限、关系租约、通知与迁移的职责边界 |
| [集成 API](documents/integration-api.md) | 目录、批量会话/群关系、通知及错误契约 |
| [契约与性能验证](documents/magicdoc-contract-verification.md) | 实现范围、本机压测、复测方法与未测边界 |
| [升级迁移方案](documents/upgrade-migration-feasibility.md) | 来源盘点、DOCX/Markdown 转换、归属与权限恢复及接收端前提 |
| [离线迁移工具](../tools/document-migration/README.md) | 旧协作状态解码和格式转换工具 |

## 服务端（server/）

- [OIDC跨服务用户委托设计](server/oidc-service-delegation.md)：独立委托模块的协议与安全边界，采用预登记 DPoP、Token Exchange 与独立检查撤销。
- [用户委托部署与验证](server/oidc-service-delegation-operations.md)：默认关闭、PostgreSQL 防重放固定、人工恢复与验收范围。
- [会议业务委托 Scope](server/meeting-delegation-scopes.md)：15 项会议控制权限、组合请求和媒体/设备边界。
- [对话状态设计](server/conversation-status.md)
- [用户资料缓存与活动时间合并](server/account-cache.md)
- [消息分区设计](server/message-partitions.md)

## 推送（push/）

- [手机推送运行监控](push/operations.md)
- [JPush Android真机验证](push/jpush.md)
- [公共Push Gateway](../push-gateway/README.md)与[管理前端](../push-gateway-web/README.md)

## 开发入口

- [第三方应用接入指南](../APPLICATION_DEVELOPMENT.md)与[OpenAPI](../api-docs/swagger.json)
- [Web客户端](../client/web/README.md)、[桌面客户端](../client/desktop/README.md)、[移动客户端](../client/mobile/README.md)
- [移动端多账号安全设计](../client/mobile/MULTI_ACCOUNT_SECURITY.md)
- [官网开发与部署](../homepage/README.md)

## 维护约定

同类文档按主题集中到 `rtc/`、`documents/`、`push/`、`server/`，本目录只保留总索引；各模块README仍放模块内。新增文档优先补充现有主题文件，跨主题内容使用相对链接。

当前媒体参数只改“媒体配置”，矩阵／统计规则只改“压测指南”，最新结果只更新“性能基线”；新增实验优先补充“优化结论”的采用决定和关键数据，不再按轮次创建流水账。设计草案标明实现状态，性能结论注明环境、版本、工作量及限制。

测试期间的原始数据、日志和生成报告放 `artifacts/`，脚本缓存放 `tmp/`，均不持久化。确认后只将必要结果、测试条件、关键限制和优化结论写入Markdown，不把HTML、完整JSON或历史流水账搬入文档；完成整理后可清理本地产物。许可证、第三方声明、API定义、模块开发说明和有效设计保留。
