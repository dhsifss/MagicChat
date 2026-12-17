# 接入独立 MagicDoc

MagicChat 的文档模块打开独立部署的 MagicDoc 工作台。文档的创建、目录、正文、归属和权限由 MagicDoc 管理；MagicChat 提供入口、OIDC 身份、用户及群关系和聊天通知。项目内已移除文档入口，不再通过打开工作台自动创建项目或绑定文档。

MagicDoc 源码位于 [chaitin/MagicDoc](https://github.com/chaitin/MagicDoc)。局域网测试地址为 `http://10.10.4.141:18084/`；这只是测试部署地址，不代表接口版本或已完成权限验收。本仓库不部署 MagicDoc、不保留其子模块。

## 配置文档模块

进入管理后台 **设置 → 功能模块**（`/settings/modules`）：

| 字段 | 配置 |
| --- | --- |
| 文档服务地址 | MagicDoc 的 HTTP/HTTPS origin，包含协议、主机及可选端口，不带路径、查询或片段 |

保存后立即生效，无需重启。客户端约每 30 秒更新模块状态；Web 和桌面切回窗口时也会更新。清空文档服务地址会关闭入口，保留数据库及既有文档数据。重新打开桌面工作台时会读取最新提供方配置；更换服务前保留保存确认。

当前工作台入口为客户端可访问 origin 下的 `/studio/`，文档卡片定位为 `/studio/docs/{resource_id}`。只配置一个文档访问地址；使用网关时填写网关地址，服务端与客户端均使用此地址。

### 环境配置与网关

后台从未保存模块配置时，才使用启用的 `MAGICDOC_*` 环境默认值。后台保存后，以数据库配置为准，包括显式留空关闭。

```dotenv
MAGICDOC_ENABLED=true
MAGICDOC_URL=http://10.10.4.141:18084
```

`MAGICDOC_URL` 是唯一的文档服务地址，无需再配置单独的客户端地址。

MagicChat 网关只承载主站，不代理独立文档服务。后台填写 MagicDoc 自身可访问的地址；自备文档网关时须保留 MagicDoc 会话，并验证登录回调、Cookie 及 WebSocket。不要把 MagicChat 凭据转给文档服务。

浏览器客户端通常嵌入工作台列表，具体文档在新窗口打开；HTTPS 页面访问 HTTP 文档服务时，列表也提供新窗口入口。原生客户端通过独立页面进入工作台，支持局域网 HTTP 地址。MagicChat 的 OIDC issuer 必须是 HTTPS origin，文档服务地址和登录回调不必与 issuer 同源。

正式部署采用同一可注册主域名下的 HTTPS 子域名，例如 `chat.example.com` 和 `docs.example.com`，OIDC issuer 也位于同一站点。默认保持普通 `user_session` 的 `SameSite=Lax` 策略，不签发或接受跨站测试 Cookie，不增加 iframe Storage Access 权限。

本地双 IP 的 Chrome 联调可以显式设置 `MAGICDOC_TEST_CROSS_SITE_LOGIN=true`，默认关闭；生产 Compose 不传递该开关。测试兼容只对私网或回环 HTTPS IP origin 生效，域名及公网 IP 即使误配置该开关也不能使用。开关同时控制以下行为：

- 已认证、HTTPS、同源的工作台配置请求为当前父登录补发浏览器有效期五分钟的 `__Host-magicchat-oidc-session` Cookie，属性为 `Secure; HttpOnly; SameSite=None`。仅 OIDC authorize/resume 路由识别，仍按原会话权威状态验证；不向文档站传递主站凭据。
- Web 根据服务端的 `test_cross_site_login=true` 响应，为 iframe 增加 `allow-storage-access-by-user-activation`。默认响应为 false，前端不因未知字段、字符串或本地存储值而启用。
- 关闭测试开关后不再接受该 Cookie，并在下一次工作台配置请求中删除旧测试 Cookie。登录切换及退出仍会清除它，普通聊天 Cookie 策略不变。

MagicDoc 自身的跨站测试会话和 OIDC 事务 Cookie 也需配合，但仅使用 `SameSite=None` 不能绕过 Safari 默认的第三方 Cookie 限制。Safari 跨站适配是单独的测试部署备选，尚未通过真实 Safari 验收；同站正式方案不依赖它。配合事项见 [Safari 嵌入登录接入要求](safari-embedded-login.md)。

`MAGICDOC_MAX_DOCUMENT_BYTES` 默认 50 MiB，允许 1–200 MiB，限制旧服务端文档适配器的导入和响应读取，不控制独立工作台自身的上传配额。MagicDoc 的大小及格式限制由其部署决定；移动端生成文件的导出桥上限为 50 MiB。

## 身份与通知接入

1. 按 [OIDC 配置](oidc-provider.md) 登记 MagicDoc 客户端，设置精确登录、退出回调和批准范围，将 Client ID / Secret 交给 MagicDoc 后端。
2. 确认独立浏览器与原生文档视图都能完成 OIDC 登录；密码、验证码和受控第三方重新认证均走当前身份源。
3. 接入 [集成 API](integration-api.md) 的目录、会话及群成员批量检查。MagicDoc 根据这些关系事实计算文档权限。
4. 需要聊天通知时，为 OIDC 客户端批准通知 scope。来源服务完成授权后提交标题、格式和目标，按[集成 API](integration-api.md)发送。

`integration_id` 直接复用 OIDC Client ID。新卡片使用 `/documents/external/{client_id}/{resource_id}`，三端核对当前文档模块与登记来源后打开对应资源。发送、转发、撤回或删除卡片均不改变文档授权。

MagicChat 已实现核心集成接口、批量通知。部署的 MagicDoc 是否已支持所需 ACL 及持续撤权，必须以对应部署的联调结果确认，不能用登录成功代替资源鉴权验收。

## 旧文档迁移

迁移目标是把文档及附件交由 MagicDoc 独立管理，保留真实创建者和原有查看/编辑权限。旧 Tiptap/Yjs 富文本转为 DOCX；Markdown 保留 UTF-8 Markdown；已有 Office 等文件读取当前有效版本。已绑定 MagicDoc 的文档须保留远端最新内容，不能用本地旧快照覆盖。

不要求历史聊天卡片、收藏或旧 UUID 链接继续定位文档。来源映射仅用于迁移幂等、重试及审计；正文中的图片、附件和必要引用仍须迁移。

当前升级启动只执行数据库结构迁移，尚未交付完整的独立文档迁移命令或自动迁移任务。所需接收端能力、权限转换、可恢复任务及发布条件见 [迁移可行性与实施方案](upgrade-migration-feasibility.md)。迁移前备份数据库、私有文件和旧编辑器状态，完成旧会话保存并冻结源数据。

现有 `/documents/:id/external-session` 属于旧项目绑定方案，不能作为当前独立迁移的入口，也不负责当前 MagicDoc 的受限迁移认证及 ACL 导入。`native-rich` 修复接口同样不属于当前 DOCX 迁移方向。

[离线转换工具](../../tools/document-migration/README.md) 校验本地源快照摘要并导出 Markdown 或 DOCX，不进行账号登录、远端写入或项目绑定，也未包含在 Go 发行镜像中。

## 验证与发布

具体客户端行为见 [文档工作区](clients.md)，接口符合性、实测数据及复测命令见 [契约与性能验证](magicdoc-contract-verification.md)。本机主要检查：

```sh
(cd server && go test ./internal/application/oidcprovider ./internal/api/http/oidc ./internal/application/message ./internal/application/settings ./internal/api/http/client ./internal/config ./internal/store)
(cd client/web && pnpm typecheck && pnpm test)
(cd client/desktop && pnpm typecheck && pnpm test && pnpm test:documents:electron)
(cd client/mobile && pnpm typecheck && pnpm test)
```

发布前核对：

| 场景 | 验收要点 |
| --- | --- |
| 配置与入口 | 未配置时隐藏入口；配置后打开正确工作台；服务地址变更后不沿用旧提供方 |
| 登录 | 独立与原生入口的授权、刷新、密码/验证码/第三方重认证、退出；同源部署保留 issuer Cookie，编辑器不接收 MagicChat 凭据 |
| 文档操作 | 在 MagicDoc 中创建、导入、保存和重开；按目标服务支持核对格式、协作、下载和导出 |
| 权限与撤权 | 用户/群组授权、退群、停用、退出、断网，以及已打开协作、下载和导出的持续鉴权 |
| 通知 | 私聊、群禁言、部分失败、同键重试、回调不可用、卡片转发和打开；失败不丢失已授予的文档权限 |
| 原生视图 | 保守保存确认、重连取消、账号隔离、主题、会议浮层与移动端导出清理 |
| 迁移 | 正文/附件/归属/权限核对、重复执行、断点恢复、已编辑远端资源保护；不以旧链接兼容作为成功条件 |

本机采用 Electron、浏览器及移动端模拟测试，未完成 iOS/Android 真机文件面板验收。真实编辑器十秒撤权目标仍需共同联调；测试通过的范围和部署限制应一并记录。
