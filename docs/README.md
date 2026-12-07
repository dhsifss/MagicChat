# 文档目录

维护文档描述当前行为、配置、迁移步骤和可重复执行的验证方法。单次测试数量、运行日志、临时路径及修复过程放在对应 PR 或 CI 产物中。性能基线须注明测量环境、版本和适用范围，设计草案须标明实现状态。

## 接入与使用

- [第三方应用接入开发指南](../APPLICATION_DEVELOPMENT.md)
- [旧文档数据迁移工具](../document-server/README.md)
- [OpenAPI 文件](../api-docs/swagger.json)

## 架构与设计

- [MagicChat OIDC 与独立文档服务集成设计](oidc-document-collaboration-design.md)
- [独立 MagicDoc 协同方案](magicdoc-integration-design.md)
- [语音通话与音视频会议设计](livekit-design.md)
- [对话状态功能设计](conversation-status-design.md)
- [用户资料缓存与活动时间合并写入](server-account-cache.md)
- [消息分区设计](../server/docs/message-partitions.md)

## 部署、运维与测试

- [MagicDoc 接入、迁移与验证](magicdoc.md)
- [MagicDoc 接入验证指南](magicdoc-validation.md)
- [LiveKit 部署与运维](livekit.md)
- [LiveKit 测试与性能基线](livekit-testing.md)
- [音视频会议分辨率与人数压测方案](rtc-load-test-plan.md)
- [手机推送运行监控](mobile-push-operations.md)
- [JPush Android 真机 POC](jpush-poc.md)

- [客户端文档工作区](document-clients.md)
