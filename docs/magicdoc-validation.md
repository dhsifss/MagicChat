# MagicDoc 接入验证指南

本文用于验证当前独立 MagicDoc 接入。配置和迁移步骤见 [接入说明](magicdoc.md)，客户端行为见 [客户端文档工作区](document-clients.md)。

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

- 当前测试 MagicDoc 尚未提供正式账号与文件 ACL。文档授权由文档服务负责；独立入口和内嵌入口的统一身份与权限验收，需待其接口落地后完成，设计见 [OIDC 集成方案](oidc-document-collaboration-design.md)。
- 原生富文本使用乐观版本冲突保护，尚无实时合并；Markdown 和 Office 的多人协作需分别验收。
- 外层客户端无法准确读取远端保存状态，离开保护要求用户先确认已保存或同步。
- Markdown 当前远端接口限制为 2 MiB；MagicChat 导入及远端响应限制由 `MAGICDOC_MAX_DOCUMENT_BYTES` 控制；移动端生成文件的分块导出上限为 50 MiB。分别验证对应边界。
