# 会议接入部署

数据库先应用全部迁移再升级副本。迁移 70/71 属于模块设置及 OIDC 批量索引，会议通知迁移使用 72–77，会议模块配置使用 78，不复用版本号。

## 配置

进入管理后台 **设置 → 功能模块**（`/settings/modules`），填写“会议服务地址”。地址使用独立会议站的 HTTPS origin，仅包含协议、主机和端口；本机测试允许 `http://localhost` 或 `http://127.0.0.1`。客户端需能直接访问该地址。

地址留空并保存后，Web、桌面和移动端隐藏通话、发起会议、会议记录操作及来电设置入口，已有聊天记录保留。客户端启动、回到前台及每三十秒刷新配置；进行中的通话仍可离开或挂断。保存配置无需重启服务。

环境变量只提供尚未保存模块配置时的默认值。后台保存的地址（包括显式留空）优先于环境变量：

| 变量 | 用途 |
| --- | --- |
| MAGICMEET_PUBLIC_URL | 初始会议站地址，格式与后台配置一致 |
| RTC_ENABLED | 是否启用环境变量提供的初始地址；不限制后台保存的配置 |
| RTC_MAX_NOTIFICATION_DELIVERIES | 本地来电投递队列上限 |

本服务无需会议专用内部监听。会议服务调用公开 issuer 下的 OIDC 集成 API，使用独立获批的服务 Token；内部命令入口不会被反向代理成任意 URL 转发。

## OIDC 登记

在管理端登记精确的登录回调、退出回调及通知 scope。群成员检查依据操作者当前成员资格。批准以下服务范围：

- identity.sessions.check
- directory.memberships.check
- directory.relationships.check
- notifications.events.send

独立站用户登录批准 openid profile、directory.users.read、directory.groups.read 和 messages.notifications.send，以支持用户/群组选择与普通私聊打开。第三方普通消息使用 messages.notifications.send，文档卡片使用 messages.documents.send，由来源服务先检查资源授权。具体协议见[集成 API](../documents/integration-api.md)。

## 运行行为

未配置会议站地址时，各端会议相关入口隐藏。Web、桌面及移动 Web 在新窗口打开会议站，使用会议站的浏览器 OIDC 登录；原生手机端自动登录并直接访问该公开地址，不需要内部连接或客户端证书。进行中的原生会议固定其服务地址，配置变更或清空不会将凭据续期及离会请求转发到其他服务。

## 共享客户端源码

`vendor/magicmeet` 是固定提交的 Git submodule，各客户端只将其中的 `packages/client` 纳入独立 pnpm workspace，以 `workspace:*` 引入。构建不依赖 npm 发布或 SDK 压缩包。

```sh
git submodule update --init --recursive
cd client/web # 桌面和原生端分别使用 client/desktop、client/mobile
pnpm install --frozen-lockfile
node ../../scripts/verify-meet-client.mjs
```

Web 和移动端使用 pnpm 10.32.1，桌面端使用 pnpm 11.1.3。安装后自动构建共享 SDK。各 workspace 启用 `injectWorkspacePackages`、关闭 `dedupeInjectedDeps`，为各宿主保留自身的 React、React DOM 和 LiveKit 运行时，避免交叉安装后重新链接到共享源码依赖；SDK 构建后同步编译产物。更新子模块固定提交后，在每个客户端执行 `pnpm build:meet-sdk`、类型检查和测试，重新生成受影响的锁文件。

CI checkout 必须启用 `submodules: recursive`。Web Docker 构建复制子模块的客户端源码并执行同一安装/编译流程，开发、测试和发行不依赖同级仓库目录。

通知内容、原邀请 UUID、原截止和操作键在重试中保持稳定。检查接口的超时或数据库错误必须重试，明确拒绝才抑制投递。父登录退出、群成员撤销和会议结束后的连接清理由会议权威执行。
