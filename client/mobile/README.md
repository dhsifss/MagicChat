# MagicChat Mobile

共享客户端逻辑位于 `client/sdk`，开发和构建命令会先生成同版本 WASM 与 TypeScript。需安装 Rust stable 及 `wasm32-unknown-unknown` target；原生移动构建还需对应平台 Rust target。统一接口、账号与平台边界见[客户端 SDK 接入](../../docs/clients/integrations.md)。


MagicChat 的 Expo / React Native 手机客户端，包含：

- 多服务器管理与原生 Bearer 登录（1 小时访问凭据、90 天闲置过期的轮换刷新凭据；最长 365 天，安全存于 SecureStore）
- 左侧抽屉导航
- 共享页面 Header
- 消息、通讯录、项目三个底部 Tab
- 会话列表、联系人目录、项目列表和文本消息收发
- WebSocket 实时消息、断线增量同步和后台通知
- iOS 原生 APNs Token、Android JPush RegistrationID、公共 Push Gateway grant 与私有 Server 通知路由
- 官方服务器与自定义 HTTP/HTTPS 服务器
- Tamagui 2 默认组件与明暗主题

## 本地开发

```bash
pnpm install
pnpm start
```

也可以直接启动指定平台：

```bash
pnpm android
pnpm ios
pnpm web
```

### iOS 模拟器构建

使用 `pnpm ios`，或使用 `pnpm ios --configuration Release` 验证包含本地 JS Bundle 的版本。

模拟器包也需要保留 Xcode 签名和 `application-identifier` 权限。手动调用 `xcodebuild` 时不要设置 `CODE_SIGNING_ALLOWED=NO`；本地模拟器可使用 `CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=<Apple Team ID>`，由 Xcode 生成模拟器权限。关闭签名会使 SecureStore 的钥匙串访问报 `-34018`，导致验证码已验证成功后仍无法保存会话。

## 检查

```bash
pnpm test
pnpm typecheck
pnpm lint
```

原生版本号和 iOS 相册权限测试会在临时目录运行真实的 `expo prebuild --no-install`，校验生成的 Android/iOS 工程，结束后自动清理。测试复用已安装的依赖，不修改本地 `android/`、`ios/` 或应用配置，也不安装 CocoaPods。首次获取当前 Expo SDK 的原生模板需要网络连接。

`plugins/with-ios-version.js` 在 prebuild 时将应用配置的版本号和构建号同步到 iOS 主应用的 Debug/Release 设置；Info.plist 和 Android 版本继续由 Expo 生成。

## 视频预览

聊天中的视频仅显示 `background4` 占位和 `background2` 播放按钮，不提前请求视频地址或下载。普通会话和合并聊天记录均点击进入独立播放页：先检查缓存，未命中时显示真实下载进度，完整下载并校验后自动播放。

关闭预览、失焦或进入后台会取消未完成的下载并清理半成品；返回前台需手动重试，不提供后台下载或断点续传。播放中的视频进入后台会暂停，返回后不会自动出声。完整缓存可再次复用，不自动保存到相册；Android/iOS 使用应用文件缓存，网页预览使用当前网页会话的 Blob 内存缓存。

## Android 性能诊断

埋点默认关闭，现有安装包不会自动获得埋点。配置好现有的 Android Release 签名环境变量后，重新构建诊断包：

```bash
EXPO_PUBLIC_MOBILE_PERF=1 ./android/gradlew -p android :app:assembleRelease
```

与已安装包签名不同的 APK 无法直接覆盖安装，切勿为了诊断卸载已有应用。前台运行时每 10 秒通过 Android `ReactNativeJS` 日志输出一条 `[mobile-perf]` 汇总，可用 `adb logcat -s ReactNativeJS:I '*:S'` 查看。`n` 为次数，`sum` 和 `max` 为毫秒数（`commit`、`prepare`、`conversation.local_read_reused` 仅使用 `n`）；`conversation.open_to_ready_ms` 从列表按下到聊天页数据可呈现，不等同于首帧绘制；`conversation.local_read_ms` 与 `conversation.sync_elapsed_ms` 分别包含异步本地读取和网络同步的等待时间；`conversations.sqlite_list_ms`、`conversations.sqlite_upsert_ms` 和 `conversations.sqlite_upsert_queue_ms` 分别统计会话列表 SQL 执行、批量写入执行及等待写队列的时间；`contacts.profiles_read_ms`、`contacts.profiles_merge_ms` 和 `contacts.profiles_merge_queue_ms` 对应用户资料的定向读取、合并写入和写队列等待；`js.lag_ms` 表示 100 毫秒定时器晚于预期至少 50 毫秒，不等同于 JS CPU 时间。只记录汇总，不记录账号、对话 ID 或消息内容。日志和诊断包仅用于本地性能分析，普通构建不设置该变量。

诊断包还会输出 `[mobile-startup]` 阶段日志，区分数据库打开/初始化、预览 SQL、本地预览加载、列表数据提交，以及本地历史预热和网络同步；`atMs` 是计时模块加载后的相对毫秒数，`count`/`loaded` 仅为数量。列表提交表示数据已进入 React 提交阶段，不等同于屏幕首帧。日志不会输出 SQL、账号、对话 ID、消息内容或原始异常；普通构建不启用这些日志。

仅用于性能对照时，可同时设置 `EXPO_PUBLIC_MOBILE_SKIP_HISTORY_WARMUP=1`，跳过启动时逐对话预热 20 条历史消息；此开关必须与 `EXPO_PUBLIC_MOBILE_PERF=1` 一起使用，普通构建不受影响，网络同步和列表预览仍保持原逻辑。

`EXPO_PUBLIC_MOBILE_PROBE_PREVIEW_SQL=1` 与诊断模式一起使用时，会额外同步执行一次相同的只读预览 SQL，只记录耗时和行数；结果不会替换正常的异步读取，用于区分原生查询执行与 JS 回调等待。此探针会增加一次读取，仅用于定位问题，不用于正式性能验收。

`EXPO_PUBLIC_MOBILE_MINIMAL_CONVERSATION_ROWS=1` 与诊断模式一起使用时，将会话行临时替换为纯文本名称和真实消息预览；列表数据、数据库读取和网络同步不变，用于隔离头像、侧滑等复杂行组件的启动开销。该对照视图不提供完整交互，仅用于诊断。

### 首屏预览验收

会话列表在首次非空集合的本地预览读取成功或失败后挂载完整行；后续刷新不重新隐藏列表，离屏行按每批 4 行、5 屏窗口补齐。账号切换和清缓存仍按认证目标隔离。

性能对比使用相同设备、系统、签名、数据规模和冷启动条件；正式验收关闭诊断对照开关，分别测量本地预览读取、首次带缓存预览的数据提交和物理首帧。异步读取耗时包含 JS 调度等待，React 提交时间不能当作屏幕绘制时间。覆盖空缓存、已有缓存、读取失败及账号切换场景，确认预览不会串号或被迟到结果覆盖。

采样结果、分位数、构建版本和诊断日志保存到对应 PR 或 CI 产物中。

## 手机推送

iOS 使用原生 APNs Token，固定连接 `https://push.jiying.chat`，并从签名 Entitlement 读取 sandbox/production 环境。Xcode Debug 使用 `development`，Release/TestFlight 使用 `production`；`with-apns-environments` config plugin 会在 prebuild 后保持这组配置。安装凭据、grant 和通知路由映射保存在 SecureStore；需要 Development Build 或 TestFlight 真机验证，Expo Go 不作为远程推送验证环境。

Android 使用本地 Expo Module 封装 JPush Android SDK 6.2.0，不依赖 Legacy React Native bridge，也不会注册 Expo/FCM Token。官方 JPush AppKey 已作为仓库内构建默认值固定；普通构建只需按需设置渠道名：

```bash
JPUSH_CHANNEL=development pnpm android
```

如需连接独立的开发或测试 JPush 应用，可用 `JPUSH_APP_KEY` 环境变量覆盖默认值。Master Secret 只能配置在 Gateway。应用会在登录后的冷启动和每次回到前台时检查推送状态：首次未同意 JPush 时主动提示，暂缓后同版本冷却 7 天，新版本可再次提示；系统通知权限或“消息通知”渠道关闭时引导进入系统设置。“设置 → 手机通知”使用 `XGUISwitch`，开启确认后以 loading toast 展示 RegistrationID/Gateway 同步过程，关闭则立即更新界面并将授权撤销持久化到后台队列。用户明确关闭后不再自动强弹。只有同意后，应用才会首次调用极光 API、关闭非必要的地理围栏、自启动、链路合并和活跃时长统计，并初始化 JPush、申请 Android 通知权限；关闭手机通知时会停止 JPush。RegistrationID、grant 和通知路由继续使用同一套 SecureStore 生命周期。Expo Go 不支持该原生模块，且不会被视为已配置。

华为、小米、OPPO、vivo 使用与 JPush SDK 相同的 `6.2.0` 官方厂商插件，仍由 JPush 统一发送。插件按构建环境条件打包，变量名见 `.env.example`：小米和 vivo 各需要 App ID/App Key，OPPO 需要 App ID/App Key/App Secret，华为需要下载的 `agconnect-services.json` 路径。任一通道只配置部分参数时构建会直接失败；没有配置的通道不会进入 APK。厂商服务端凭据仍只配置在极光控制台，不进入移动端或仓库。

华为、小米、OPPO、vivo 通道都必须使用对应签名和真实设备执行杀进程 POC；小米、OPPO、vivo 的正式推送通常还要求应用已在对应应用市场上架。

## 会议屏幕共享

Android 支持通过系统 MediaProjection 授权发起屏幕共享；系统版本允许时可选择单个应用窗口。屏幕共享使用独立的前台服务，构建时必须启用 LiveKit 的 `enableScreenShareService` 并声明 `FOREGROUND_SERVICE_MEDIA_PROJECTION` 权限，因此此能力需要重新安装原生构建，不能仅通过更新网页启用。共享不采集设备播放音频，会议麦克风仍独立控制。

系统停止共享时会同步更新会议按钮；取消授权保持未共享状态，可再次重试。离会期间返回的授权结果会立即停止采集。授权对话框由 Android 管理，应用不能保证主动关闭系统对话框。

iOS 当前构建未配置 ReplayKit Broadcast Upload Extension 和 App Group，支持观看参会者的共享画面，暂不显示发起共享入口。移动浏览器按 `getDisplayMedia` 的实际可用性显示入口，不提供无效按钮。
