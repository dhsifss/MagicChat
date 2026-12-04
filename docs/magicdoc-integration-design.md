# 独立 MagicDoc 文档协同方案

本文记录当前兼容接入方案。后续统一身份、独立 ACL 和授权与消息分离的设计见 [MagicChat OIDC 与独立文档服务集成设计](oidc-document-collaboration-design.md)；该设计尚未实现，不改变当前运行配置。

MagicDoc 独立部署，当前测试服务为 `http://10.10.4.141:18084/`，源码为 [chaitin/MagicDoc](https://github.com/chaitin/MagicDoc)。MagicChat 不部署编辑器或协作运行时，也不保留 MagicDoc 子模块。源码核对基线为 [`4e1fc2ce`](https://github.com/chaitin/MagicDoc/tree/4e1fc2ce678193f85f2aca70af9fe793ac67e515)。

## 职责与访问路径

```mermaid
flowchart TD
  C["Web 和原生客户端"] --> A["MagicChat API"]
  A --> M["项目目录与文档映射数据库"]
  A --> D["独立 MagicDoc"]
  C --> G["HTTPS 文档网关"]
  G --> D
  U["直接访问工作台"] --> D
  D --> S["远端文件与协作存储"]
```

MagicChat 管理项目目录、文档卡片、文档 ID 与标题、项目目录权限、原生登录。MagicDoc 管理正文、编辑器、协作同步、自动保存、格式转换、原生下载与导出。网关只代理到指定远端服务，不运行编辑器、不存储另一份协作正文。

Web 页面嵌入远端 `/studio/`。macOS、Windows、Linux 通过主窗口中的 WebContentsView 打开同一页面，iOS、Android 使用账号隔离的 WebView。切换客户端栏目保留当前文档；旧卡片继续使用 `/documents/:type/:id`。

## 当前接入协议

当前 MagicDoc 提供本机工作台兼容接口，尚未提供生产账号、租户或文档 ACL。MagicChat 接入现有服务，账号能力由 MagicDoc 后续提供；独立 MagicDoc 的源码和部署由文档服务维护。

| 能力 | 当前接口或实现 |
| --- | --- |
| Office 上传与文件列表 | `/example/upload`、`/example/files/` |
| Office 打开 | `/studio/?file=...`，由原版工作台打开编辑器 |
| Markdown 正文与协作 | `/studio/api/markdown/`、`/studio/?md=...` |
| 原生富文本 | `/studio/api/documents/` 保存结构化正文，`/studio/?doc=...` 打开；上传 Word 继续使用 Office 文件 |
| 文件下载 | 从远端编辑页面的 JSON 配置取得签名下载地址，只访问配置服务下的 `/example/download`；不执行返回的脚本 |
| 保存与格式导出 | MagicDoc 原生界面和快捷键；保存状态由远端工作台显示 |
| MagicChat 内部分享 | 卡片解析到文档服务，授权由文档服务执行 |

`server/internal/application/document/external.go` 隔离当前兼容接口。MagicChat 登录凭证不发送给 MagicDoc。内部服务地址与浏览器访问地址分开配置，HTTPS 客户端使用专用 HTTPS 文档入口，避免混合内容。当前示例宿主按请求来源选择文件区，网关不传客户端来源地址；上传、编辑和下载使用同一文件区。

## 数据权威与迁移

迁移 63 增加 `document_external_bindings`，保存 MagicChat 文档 ID、独立服务地址、远端文件 key、迁移源 SHA-256。正文引擎设为 `external`。同一文档多用户打开复用同一远端 key，不重复上传初始快照，不覆盖协作者的新内容。服务地址改变时拒绝静默重新绑定。

- 保留文档 ID、项目、目录、排序、标题、创建者、既有贡献者与群聊卡片。
- 原 Office 文档从最后持久版本迁移，仍有可编辑旧房间时拒绝迁移。只读 Visio 可直接读取持久版本。
- 原 Markdown 从已落盘 Yjs 状态导出源码；富文本由离线转换器直接映射为 MagicDoc 原生结构化 JSON；图片内嵌为 data URL，无法保真的节点/样式会中止迁移。迁移请求携带原状态摘要，数据库锁内再次比对后才切换，过期快照不会替换最新状态。
- 不删除旧 Yjs 状态、Office 版本、原文件或旧服务卷。迁移前备份数据库；旧协作实例先完成落盘再停止。
- 新建远端资源的名称包含文档 ID 和创建源指纹，指纹覆盖源状态或版本、格式及初始正文，不随目录标题变化。远端成功、本地事务失败时，仅同源重试可复用该资源，并保留远端后续编辑；源已变化或未绑定的旧副本缺少指纹时返回冲突，须先核对和恢复迁移数据。现有绑定继续按远端 key 打开。现有工作台缺少跨服务事务和幂等键，同文档首次绑定通过数据库 advisory lock 串行协调，提交前再次核对源版本。
- 原文件格式上传到远端，由其编辑器处理转换。Office、Markdown、表格、演示、PDF 和 Visio 的分类及导入清单保留。Markdown 受现有远端 2 MiB 限制；超限明确报错，保留原状态。

MagicChat 标题是项目显示名称。远端文件使用稳定 key，独立工作台中可看到该文件；当前版本尚无可靠的双向标题/删除事件接口。MagicChat 删除移除项目入口，远端文件保留，不把示例工作台的浏览器回收站当作服务端删除。

## 功能与权限边界

项目目录、新建、导入、移动、排序、重命名、文档卡片、单份分享、客户端内打开、编辑、多人协作、保存和下载继续提供。原始数据保留。当前版本不能让 MagicChat 外层页面准确确认远端的每次持久写入，正文保存以 MagicDoc 界面为准；离开前提示用户确认其保存状态。

MagicChat 校验自身登录和项目目录管理权限。文档链接解析只返回已初始化资源的最小引用；发送或转发卡片不保存授权接收者，消息生命周期不参与文档授权判断。文档内容访问权由 MagicDoc 负责，独立入口和内嵌入口采用同一权限。当前测试 MagicDoc 尚未提供账号和 ACL，局域网体验不能视为生产权限隔离；现有原文件、迁移源和目录管理 API 继续要求项目权限。

MagicDoc 后续提供账号与集成协议后，通过 OIDC 统一身份，由独立文档服务管理资源归属、文件 ACL 和编辑会话。MagicChat 提供受限用户/群组目录、当前成员与项目关系及登录有效性查询，MagicDoc 使用短租约执行授权；独立工作台与嵌入入口使用同一权限。资源创建、存量认领和迁移契约见 [OIDC 集成设计](oidc-document-collaboration-design.md)。

## 部署和验收

部署配置见 [接入说明](magicdoc.md)。`compose.yml` 仅保留 MagicChat 自身服务；镜像流水线不构建文档运行时。`document-server/` 中的旧状态解码、DOCX 转换和回归夹具保留为离线迁移工具，不加入部署。

自动化检查、各客户端人工验收步骤及当前能力限制见 [接入验证指南](magicdoc-validation.md)。

## 原生富文本文档

新建 `document` 使用 `file_type=rich` 和 `rich:` 远端 key，不经过 Office 文件转换。已有 Tiptap/Yjs 正文通过 `rich_content` 直接迁移。上传的 DOCX 等文件继续按原格式打开。原生富文本 JSON 可通过 MagicChat 下载入口保存，Word 导出使用 MagicDoc 原生菜单。

已经绑定为 DOCX 的原生文档应先关闭 Office 编辑会话并确认保存，读取远端最新 DOCX，再使用 MagicDoc 自带的 Word 导入器创建原生富文本，校验正文和格式。项目成员调用 `POST /api/client/documents/:id/native-rich`，提交最新源文件的 `source_sha256` 和新 `rich:` 远端 key。服务端再次读取最新文件核对摘要，保留原 DOCX 和目标 JSON 快照，迁移 64 记录旧/新 key、源摘要和备份位置，再原子切换绑定。旧文件、旧 Yjs 快照和文档 ID 保留；上传 Word 文件拒绝走这条修复路径。用户仍在旧编辑器输入时不能依靠已保存文件摘要覆盖未保存修改，运维迁移须先排空旧编辑会话。

当前 MagicDoc 原生富文本支持自动保存及乐观版本控制，旧版本更新返回 HTTP 409，用户可保存为副本。它尚未提供原生富文本的实时更新广播和并发合并；这个能力应由独立 MagicDoc 后续实现。Markdown 与 Office 的实时协作保持原有实现。
