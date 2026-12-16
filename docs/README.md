# 项目文档目录

从[项目总览](../README.md)了解产品；开发与运维按下面的主题进入。当前配置、执行方法、已测结果分别维护；只持久保留结果与结论，避免把历史实验当成默认行为。

## 音视频会议（rtc/）

| 文档 | 查什么 |
| --- | --- |
| [媒体配置](rtc/media-config.md) | 当前360p／720p、主15 fps、小180p／5 fps、码率与编码选择、画质依据 |
| [音频订阅与生命周期](rtc/audio.md) | 16路活跃麦克风、轮换策略、播放资源、SFU配套补丁和修复证据 |
| [压测指南](rtc/load-testing.md) | 视频14组／语音11组矩阵、构建执行、采集、统计及报告生成 |
| [最新全量压测结果](rtc/results.md) | 完整人数／分辨率结果、均值与采样范围、测试条件及本地测试边界 |
| [优化结论与后续方向](rtc/optimizations.md) | 已采用／撤回的方案、关键历史结果及后续方向 |
| [功能与发布验收](rtc/testing.md) | 准入、恢复、真实媒体、Web／Electron／移动真机及发布时延检查 |
| [部署与运维](rtc/deployment.md) | 配置、密钥轮换、网络、监控、SFU镜像部署 |
| [通话与会议设计](rtc/design.md) | 状态机、权限、协议、数据一致性与生命周期 |

## 文档协作（documents/）

| 文档 | 查什么 |
| --- | --- |
| [MagicDoc接入、迁移与验收](documents/integration.md) | 当前模块配置、身份接入、迁移方向与发布边界 |
| [客户端文档工作区](documents/clients.md) | 各客户端打开、分享、导出与账号隔离行为 |
| [OIDC身份服务配置](documents/oidc-provider.md) | 已实现的 Provider、Client ID / Secret 配置及接口 |
| [OIDC与文档授权设计](documents/oidc-design.md) | 身份、文档权限、关系租约、通知与迁移的职责边界 |
| [集成 API](documents/integration-api.md) | 目录、批量会话/群关系、通知及错误契约 |
| [通知反向权限校验](documents/document-notification-protocol.md) | 专用签名请求、权限反查及接入要求 |
| [契约与性能验证](documents/magicdoc-contract-verification.md) | 实现范围、本机压测、复测方法与未测边界 |
| [升级迁移方案](documents/upgrade-migration-feasibility.md) | 来源盘点、DOCX/Markdown 转换、归属与权限恢复及接收端前提 |
| [离线迁移工具](../document-server/README.md) | 旧协作状态解码和格式转换工具 |

## 服务端（server/）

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
