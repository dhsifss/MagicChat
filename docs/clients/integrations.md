# 客户端文档、会议与推送接入

客户端通过 `client/sdk` 的 Rust/WASM Core、纯 TypeScript Interface 和平台 Host 接入文档及会议能力。三个平台使用同一份 WASM；页面只发出意图并消费类型化结果，窗口、WebView、媒体设备及系统来电由各端实现。

## 分层与账号边界

| 层 | 代码 | 职责 |
| --- | --- | --- |
| Core | `client/sdk/core/src/integrations` | 配置、资源和入口校验，OIDC/PKCE 事务，会议设备会话、通话状态机、刷新调度、恢复期限、请求白名单、幂等键、快照版本与偏好竞态，推送注册及通知路由 |
| Interface | `client/sdk/typescript/integrations.ts` | `modules`、`documents`、`meetings`、`identity`、`push` 的异步 API、类型和订阅；消息扩展由统一读取接口投影 |
| Host | `client/sdk/hosts`、移动端 `modules/client-sdk` | 字节传递、后台执行、网络与加密原语；媒体执行器执行 Core 指令，连接权限、轨道和设备生命周期；既有实时连接只向 Core 提交失效信号，对外发布类型化事件 |
| UI | Web、Electron Renderer、移动端 `features` | 文档和会议容器、卡片、最小化、布局、错误展示、保存确认和平台交互 |

一个实例绑定不可变的服务器 ID、地址和用户 ID，外部请求还绑定创建实例时的登录代次，同一用户重新登录也不能接收旧结果。账号或登录代次变化时，宿主关闭旧实例及原生资源；旧请求不得交付给新账号。关闭会拒绝等待者并使 Core 的旧代次失效，会议登录晚到时尽力清理对应会话；父登录撤销仍是权威边界。

现有客户端使用 `createIntegrations` 接入共享内核，Host 继续复用现有账号认证边界。此模式不打开 IM 数据库、不创建第二条聊天 WebSocket，也不建立第二个刷新凭据持有者。既有聊天数据、草稿和待发队列保留原生命周期。完整 `Client` 也提供同一套接入 API，后续移交整个 IM 账号时应整体切换认证与数据所有权。

## 配置、文档和身份

`modules.watch()` 在前台约每 30 秒刷新模块配置，发布 `integrations.changed`；宿主在前后台或窗口焦点变化时调用 `setForeground()`。配置读取失败与模块停用相互区分，模块停用不删除数据，也不代替文档或会议服务的权限判断。

`documents.open()` 校验登记的集成及资源标识，返回工作台或 `/studio/docs/{resource_id}`。浏览器保留列表嵌入、具体文档新标签打开；桌面保留账号隔离的视图与资源窗口；原生手机保留 WebView、文件导出和系统分享。

原生文档视图直接打开提供方，不接收账号 Token。遇到受信身份源的授权跳转时，宿主通过 `identity.bootstrap()` 请求绑定授权 URL 和视图事务的一次性码，再将其 POST 到已核准身份源的 `/oidc/native-session`。MagicChat 长期凭据仅用于当前账号认证传输。文档提供方会话、Cookie、导航来源和未保存保护仍由平台隔离执行。

正文、文档授权和协作由文档服务管理；聊天卡片的转发与撤回不改变文档权限。卡片中的会议引用及文档格式通过 SDK 的统一类型读取，保留原始消息与未知扩展字段；图标、颜色和文案属于 UI。

## 原生会议与系统来电

原生会议通过 `meetings.configureNative()` 绑定运行时与振铃设备。Core 完成 PKCE 登录事务、验证身份、保管会议会话并构造受限请求。账号凭据不发送到会议服务，会议 Token 不进入页面状态订阅。HTTP 错误向调用者保留稳定错误码和状态，通知路由失效与账号失效分别处理。

Core 为会议业务写操作生成并保留 UUIDv7 幂等键。响应丢失后重试相同意图复用原键；未确认前禁止用同一路径提交不同正文。普通查询不会清除未确认写入，并发相同意图在键分配时合并身份。快照按服务端版本合并；旧偏好读取不能覆盖较晚确认的设备设置。

`core/src/integrations/controller.rs` 是会议业务状态的唯一写入者，负责接听、加入、挂断、快照刷新、恢复期限、重试和配置重新绑定。实时事件只使 Core 失效，Core 自行调度刷新；显式刷新等待当前结果，事件合并后仍会重新校准。模块配置只在启动或失效时读取，不随每次会议快照刷新重复获取。

`meetings.control` 提供类型化的 `accept`、`join`、`leave`、`takeover`、偏好与设备命令。命令使用会话 ID，由 Core 读取已观察的会话，页面快照不能授权操作。`typescript/meeting-controller.ts` 只投影 Core 快照、转发命令及维护最小化等展示状态，Provider 只连接订阅、前后台和系统来电。

`hosts/meeting-media.ts` 执行 Core 发出的权限、连接和轨道指令，并将媒体回调连同连接 ID 和代次交还 Core。媒体连接凭据只经过此私有 I/O 通道，不进入公共订阅。LiveKit/WebRTC、CallKit、Telecom、推送通道和原生视频视图保留在平台。会议页面重载或最小化不销毁正在运行的通话；服务配置变化不迁移已建立的会话，离开后由 Core 重新绑定。

推送注册、撤销和路由解析调用 SDK 专用 API。后台清理可使用明确绑定的已保存账号传输，不借用当前活动账号。旧服务器仅在明确拒绝 RTC 注册字段时重试普通推送载荷；通知取消、过期及系统接听继续受安装授权、账号代次和原有截止约束。

## 构建和数据库升级

从仓库根目录运行：

```sh
rustup target add wasm32-unknown-unknown
node scripts/build-client-sdk.mjs
```

构建生成匹配版本的 WASM、Interface、Host 和移动 Web Worker。Web、桌面和移动开发命令自动执行共享构建；Android/iOS 还需对应 Rust target、NDK 或 Xcode。移动端原生模块在专用后台执行器中解释 WASM，不依赖 Hermes 的 WebAssembly 支持。生成文件和测试原始产物不入库。

两条分支曾独立使用服务端迁移编号 `00047`。合并保留旧推送迁移历史，`00048` 在必要时补齐推送撤销结构，`00081` 补齐会话事件结构；从 main 升级时已有事件及分区保留。空库、main 的 47、分支的 49 和 80 均覆盖真实 PostgreSQL 升级及重复启动检查。

## 验证范围

Web、桌面、移动端的既有自动测试分别为 719、853、1083 项；共享 SDK 的 145 项自动测试通过，覆盖配置、登录、幂等、关闭、消息扩展以及无 UI 控制器参与的通话和媒体凭据隔离。Chromium Worker 与 Electron ASAR 包内的真实 WASM 调用通过。新增原生模块已完成 Android Kotlin/JNI 和 iOS Simulator 目标编译，Android API 35 模拟器执行嵌入 WASM 的文档解析、会议控制及关闭句柄检查。服务端全量 Go 测试与 PostgreSQL 升级检查通过。

iOS 本机 CoreSimulator 与 Xcode 组件版本不匹配，本次完成模拟器目标编译，未完成 iOS 模拟器运行验收；不将模拟验证等同于真机测试。实际服务的完整编辑、协作、会议媒体及系统来电联调仍应按各模块验收文档执行。

SDK 接口与运行环境见[接入指南](../../client/sdk/README.md)，设计基线见[客户端 SDK 设计](../client-sdk-design.md)。
