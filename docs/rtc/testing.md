# LiveKit 功能与发布验收

设计规则见[会议设计](design.md)，部署见[运维说明](deployment.md)。本文维护可重复执行的功能与跨端验证；人数／分辨率、资源指标及统计统一见[压测指南](load-testing.md)，最新数值见[全量结果](results.md)。

## 环境与基础检查

各Node项目先安装锁定依赖。数据库／SFU使用专用测试环境：集成测试创建并删除随机schema和房间，PostgreSQL需UTF-8；未配置环境变量的用例会跳过，普通测试通过不代表已执行真实媒体。测试SFU Key为devkey、Secret为 `secretsecretsecretsecretsecretsecret`；签名轮换另配置rotationkey及对应Secret。

```sh
cd server
go test ./internal/application/rtc ./internal/infrastructure/livekit ./internal/httpserver ./internal/config ./internal/store
# 在隔离 PostgreSQL 上执行真实迁移、业务并发与约束验证：
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' go test ./internal/application/rtc
# 在隔离 LiveKit 上执行生产信令网关、双端 Opus RTP 和终态 Token 拒绝：
LIVEKIT_TEST_URL='http://127.0.0.1:7880' go test ./internal/httpserver -run TestRTCLiveKitMediaIntegration -count=1
# 同一隔离 SFU 另含 rotationkey 时，验证当前签名切换后的管理、准入和媒体：
LIVEKIT_TEST_URL='http://127.0.0.1:7880' LIVEKIT_TEST_ROTATION_SECRET='<rotationkey对应Secret>' go test ./internal/httpserver -run TestRTCLiveKitSigningRotationIntegration -count=1
```

Web／桌面／移动端在各自目录执行 `pnpm test`、`pnpm typecheck`；Web另执行 `pnpm lint`，Web／桌面用 `pnpm build`检查生产构建。RTC专项在 `client/web`执行 `pnpm exec vitest run src/features/rtc`。

macOS无Docker时可用 `python3 scripts/rtc-p0.py --livekit /absolute/path/livekit-server --soak-seconds 60` 做本地媒体校准；需要PostgreSQL17、Go、FFmpeg、Node、pnpm、agent-browser和安装好的浏览器。结果用 `scripts/rtc-report.py <run-dir>`汇总。P0静态VP8＋合成Opus只验证传输与清理。

## 必测边界

| 边界 | 关键场景 |
| --- | --- |
| 并发与幂等 | 互拨、抢接、接听／取消、最后席位、同键不同载荷；响应丢失恢复原业务和 Token，旧 UUIDv7 创建键不重新振铃 |
| 截止与预留 | 接听后不调用 join、未连接预留独立到期、准入／激活与到期竞争、worker 重启补扫；已完成阶段不再使用历史截止 |
| 恢复与接管 | 完整重连先于断线通知、连续替换继承截止、恢复保持原开始时间、替代连接仅由请求设备领取、旧端立即停止采集 |
| 媒体授权 | 振铃和待复核阶段无媒体；仅匹配房间、identity、SID、代次的 ACTIVE 推进传输就绪；麦克风和全部音频限制叠加，实际被禁轨道停止 |
| 故障与清理 | 建房超时后远端成功、旧授权迟到、移除失败、Webhook 重复／丢失、房间丢失、SFU 停止；隔离占用不被 TTL 释放 |
| 调度与容量 | 查询合并、多实例互斥、慢 RPC、集中入会与批量撤权；撤权／到期不被稳定巡检阻塞，聊天积压不阻塞 RTC 投递 |
| 客户端同步 | 快照与写操作乱序、失权选择清除、单会话失权不阻塞列表、新邀请优先展示、能力发现重试、所有待确认写入恢复原载荷与键 |
| 媒体生命周期 | 自动播放恢复、录音准备取消／停止屏障、录音预览与发送、视频静音保持、屏幕外部停止、选择器期间撤权、后台及账号切换 |
| 通知与系统动作 | 重复／乱序／过期、取消先于来电、设备偏好、租约续期、冷启动导航就绪、时钟偏差、CallKit 应用内接听、其他设备接听 |
| 密钥与保留 | 混合副本密钥兼容、原 Token 恢复、提前退役拒绝、issuer／摘要篡改；终态分层清理保留未知结果和在途依赖，历史聊天文本可读 |
| 真实媒体与终端 | 双向 Opus、摄像头／共享 RTP、权限撤销后的实际停止、强制 TURN；目标人数持续媒体与真机系统场景按下文边界分别验证 |

业务规则、邀请与权限约束以设计和确定性测试为准，不在本文逐个列出测试函数。回归须覆盖百人最后席位、99名初始用户邀请、超额原子拒绝、共享会议权限、创建者失效后的主持交接、房间就绪后的完整邀请截止，以及稳定巡检≤24次读取且不改无变化的连接／租约。

## 真实视频、共享与 TURN 回归

双端Go SDK经业务准入后分别验证音频、摄像头、共享及共享声音RTP，撤权后实际停止；信令恢复须保持连接代次与Participant SID并恢复收包。合成视频只证明传输，不评估画质。

```sh
cd server
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' \
LIVEKIT_TEST_URL='http://127.0.0.1:7880' \
go test -race ./internal/httpserver -run '^TestRTCLiveKit(Media|Call|VideoSources)Integration$' -count=1 -timeout=3m
# 隔离 SFU 已配置可达 TURN 时，强制两端 relay 并核对发布/订阅 ICE 候选：
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' \
LIVEKIT_TEST_URL='http://127.0.0.1:7880' LIVEKIT_TEST_RELAY=true \
go test -race ./internal/httpserver -run '^TestRTCLiveKitRelaySourcesIntegration$' -count=1 -timeout=3m
```

```sh
cd server
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' \
LIVEKIT_TEST_URL='http://127.0.0.1:7880' \
go test -race ./internal/httpserver -run '^TestRTCLiveKitSignalRecoveryIntegration$' -count=1 -timeout=3m
```

私聊及浏览器联调要求PostgreSQL；群会议部分测试可用SQLite。relay测试需显式启用并核验ICE选中路径、可达SFU广播地址和窄范围peer授权，不能把回环测试当作TURN通过。

## 人数上限与持续媒体回归

`TestRTCLiveKitParticipantSoak`串行建立100人语音／视频，视频每端接收4路，检查每条期望媒体、隐藏视频无收包、额外成员拒绝和结束占用归零。默认60 s，`LIVEKIT_TEST_SOAK_DURATION`支持5 s～24 h。健康判断单测：`go test -race ./internal/httpserver -run '^TestRTCSoakMediaHealth$' -count=1`。

```sh
cd server
# 每种会议持续 60 分钟；连同入会与清理，预留总计 150 分钟。
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' \
LIVEKIT_TEST_URL='http://127.0.0.1:7880' LIVEKIT_TEST_SOAK=true LIVEKIT_TEST_SOAK_DURATION=60m \
go test -race ./internal/httpserver -run '^TestRTCLiveKitParticipantSoak$' -count=1 -timeout=150m -v
```

可分别用 `-run '^TestRTCLiveKitParticipantSoak/audio$'`／`video$`及 `-timeout=75m`，单部署在线始终≤100。每秒采Go堆、协程与连接池，每分钟进度；它们包含同进程业务worker和全部合成客户端，不是独立服务RSS。SFU／数据库资源另采，不能代替真实终端画质、温升和听感。

稳定巡检专项在server目录执行：

```sh
go test -race ./internal/application/rtc -run 'TestStableMeeting|TestMeetingEligibilityQueryFailure' -count=1 -v
```

配置隔离 `POSTGRES_TEST_DSN`可复用同一用例验证真实数据库；读取计数不包含事务边界与advisory lock。

## 浏览器真实组件与媒体回归

`client/web/tests/browser/rtc.html`使用生产Provider、控件与媒体适配器，Go fixture仅编入测试二进制、监听回环17490。它通过真实API、准入、迁移和worker联调，但使用每秒快照轮询，不证明业务WebSocket通知时延。

准备隔离PostgreSQL／SFU后按三个终端运行：

```sh
# 终端 1，server 目录；先创建本次独立临时目录，结束后删除。
mkdir -p /tmp/rtc-browser-test
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' \
LIVEKIT_TEST_URL='http://127.0.0.1:7880' LIVEKIT_BROWSER_FIXTURE_PATH='/tmp/rtc-browser-test/ready.json' \
go test ./internal/httpserver -run '^TestRTCBrowserFixture$' -count=1 -timeout=14m
# 终端 2，client/web 目录；先确认 ready.json 已生成。
RTC_TEST_TARGET='http://127.0.0.1:17490' pnpm exec vite --config tests/browser/vite.config.ts --port 17470 --strictPort
# 终端 3，client/web 目录；需安装 agent-browser 及其 Chromium。
node tests/browser/rtc-smoke.mjs
# 使用同一真实媒体流程验证桌面 Provider；前一次流程结束后运行。
RTC_BROWSER_CLIENT=desktop node tests/browser/rtc-smoke.mjs
# 当前浏览器及系统具备屏幕捕获能力时，额外启用：
RTC_BROWSER_SHARE=true node tests/browser/rtc-smoke.mjs
# 结束测试夹具，停止 Vite 并删除本次临时目录。
curl -X POST http://127.0.0.1:17490/__rtc-test/stop
```

合成麦克风／摄像头覆盖呼叫、会议、管理、权限、RTP播放、静音、视频及清理；`RTC_BROWSER_SHARE=true`需要系统真实捕获授权。它不证明物理设备或扬声器听感。停止fixture后还需停止Vite并删除自建临时目录。

无需SFU的窗口／邀请／名单夹具使用同一Vite配置；在client/web串行执行：

```sh
RTC_BROWSER_URL=http://127.0.0.1:17470 node tests/browser/rtc-window-smoke.mjs
RTC_BROWSER_URL=http://127.0.0.1:17470 node tests/browser/rtc-picker-smoke.mjs
RTC_BROWSER_URL=http://127.0.0.1:17470 node tests/browser/rtc-roster-smoke.mjs
```

它们检查两种Provider的独立窗口、360p／720p选择、分页多选、名称头像、尺寸及退出回收，不发真实会议邀请。`RTC_WINDOW_CDP`可连接隔离Electron，`rtc-window.html?mode=audio`／`?client=desktop`分别切换语音与桌面Provider。

## Electron 来电窗口与电源回归

需要已安装Electron和agent-browser，在client/desktop执行：

```sh
cd client/desktop
pnpm test:rtc:electron
# 已授予系统麦克风权限且有真实输入设备时，额外执行物理采集回归：
RTC_ELECTRON_REAL_MICROPHONE=true pnpm test:rtc:electron
```

使用生产来电窗口、预加载和系统控制器，隔离进程／配置目录与回环测试接口。覆盖窗口沙箱／CSP、身份与邀请隔离、真实按钮、乱序／截止、监听回收，以及powerSaveBlocker去重、结束／20 s无心跳／重载／渲染器退出释放。

默认不申请麦克风。物理模式要求已有权限和输入设备，经生产适配器预检及SDK开麦、静音、恢复、停止，用本地peer核验RTP；不录音、不播放、不连SFU。macOS权限可能归属启动应用，开发授权不能替代安装版授权。其他窗口必须被拒绝采集。

CI在Windows、macOS和Linux x64运行该入口；Linux用Xvfb／Fluxbox，ARM64仅构建及基础检查。CI不证明真实休眠、锁屏、蓝牙或物理音频。测试退出清理自建Electron、自动化会话及临时文件。

## Electron 物理麦克风与 LiveKit 通话回归

先启动前述浏览器fixture和Vite，再从client/desktop执行：

```sh
RTC_ELECTRON_CALL_URL='http://127.0.0.1:17470/tests/browser/rtc.html?user=alice&client=desktop&observeAudio=true' \
pnpm test:rtc:electron
```

使用真实麦克风和生产桌面媒体适配器，另一端为合成输入Chrome；经业务准入与SFU完成双向呼叫、显式开麦、RTP、静音恢复及挂断，断言轨道结束、peer关闭、房间／租约清理。来电与入会不自动开麦，预检轨道及时停止。

`observeAudio=true`仅观测统计，不存音频、设备名称或凭据。测试静音输出，不代表扬声器听感、跨物理设备或完整登录／推送链路；调用方单独停止fixture、Vite及隔离服务。

## Android 原生与启动回归

准备JDK17、Android SDK、生成的工程及API33+专用测试设备，设置JAVA_HOME／ANDROID_HOME。原生测试不打开媒体设备；模拟器端点注入不证明真实蓝牙HFP／SCO或厂商推送。

```sh
cd client/mobile
pnpm exec expo prebuild --platform android --no-install
cd android
ANDROID_SERIAL=emulator-5554 ./gradlew :magicchat-rtc-system:connectedDebugAndroidTest \
  -PreactNativeArchitectures=arm64-v8a \
  -Pandroid.testInstrumentationRunnerArguments.package=cloud.baizhi.rtc
```

锁屏、Keyguard、Doze与模拟电话使用以下入口；脚本结束恢复锁屏／充电／空闲设置并清理模拟电话。`RTC_ANDROID_TEST_ABI`可选ABI，API33跳过API34+端点用例。

```sh
ANDROID_HOME="$HOME/Library/Android/sdk" ANDROID_SERIAL=emulator-5554 \
  pnpm test:rtc:android:runtime
```

进程重建测试用真实PendingIntent持久化接听操作，核验账号、邀请、原截止和去重；仅允许模拟器，拒绝覆盖已有同ID APK，结束卸载。本入口不启动Expo JS或LiveKit。

```sh
cd client/mobile
ANDROID_HOME="$HOME/Library/Android/sdk" ANDROID_SERIAL=emulator-5554 \
  pnpm test:rtc:android:cold-start
```

移动账号恢复与导航集成使用生产Provider及控制器，存储／原生／媒体为可控边界，不代表完整应用媒体传输：

```sh
cd client/mobile
node --experimental-strip-types --experimental-loader=./tests/alias-loader.mjs \
  --test tests/rtc-startup-integration.test.ts tests/push-provider-navigation.test.ts
```

## Android 完整应用冷启动接听与真实媒体

需要专用模拟器、隔离PostgreSQL／SFU及上述工具链。模拟器访问宿主用10.0.2.2；测试SFU设 `rtc.node_ip=10.0.2.2`、`rtc.advertise_internal_ip=true`、`rtc.use_external_ip=false`，不用于生产或其他物理客户端。临时签名及CA仅用于本次回归。

```sh
# 准备一个系统临时目录，并生成本次测试 nonce；两个终端使用相同值。
RTC_APP_DIR=$(mktemp -d)
RTC_MOBILE_TEST_NONCE=$(uuidgen | tr '[:upper:]' '[:lower:]')
export RTC_MOBILE_TEST_NONCE
export LIVEKIT_MOBILE_FIXTURE_PATH="$RTC_APP_DIR/ready.json"

# 终端一，从 server 运行测试专用 HTTPS 服务；使用隔离 PostgreSQL。
POSTGRES_TEST_DSN='postgres://test:test@127.0.0.1:5432/rtc_test?sslmode=disable' \
LIVEKIT_TEST_URL='http://127.0.0.1:7880' \
  go test -race ./internal/httpserver -run '^TestRTCMobileAppFixture$' -count=1 -timeout=35m

# ready.json 出现后，终端二从 client/mobile 执行：
ANDROID_SERIAL=emulator-5554 pnpm test:rtc:android:app
```

两个终端需相同nonce、fixture路径及JAVA_HOME／ANDROID_HOME。测试HTTPS接口仅监听回环、校验nonce，创建隔离schema；测试APK ID为 `cloud.baizhi.chat.rtc.e2e`，独立rtcE2e构建，内嵌JS／字体且无需Metro，普通包不包含测试接收器和CA。

测试先用正式API和安全存储安装账号，进入生产应用后强制结束进程，再通过真实PendingIntent接听；核验新PID、账号恢复、原截止、前台服务和LiveKit连接。入会后先收到≥20个对端RTP包且未自动开麦，再点击开麦要求对端收到≥20包，最后验证挂断、房间／占用及通知释放。

只看包和SDK统计，不录音；模拟器静音输入不代表听感。脚本拒绝覆盖同ID APK，退出卸载自建包、移除临时XML及自建adb reverse并停止fixture。隔离服务由启动方清理。不覆盖厂商推送、锁屏全屏、真实蓝牙、iOS完整冷启动或生产签名包。

## 推送传输协议回归

```sh
cd push-gateway
go test -race ./internal/provider/... ./internal/gateway
```

本地HTTP／TLS核验APNs／JPush签名、topic、TTL、来电／取消载荷及重试错误分类；不用真实凭据，不证明厂商接收或终端送达。

## iOS 来电桥接原生回归

在安装Xcode及iOS Simulator runtime的Mac上，从client/mobile执行：

```sh
pnpm test:rtc:ios
# 也可选择本机已安装的 runtime，脚本创建独立临时模拟器：
RTC_IOS_TEST_RUNTIME=com.apple.CoreSimulator.SimRuntime.iOS-18-0 pnpm test:rtc:ios
# 复用已经启动的测试模拟器时指定 UDID：
RTC_IOS_TEST_DEVICE='<booted-simulator-udid>' pnpm test:rtc:ios
```

```sh
xcodebuild -project Pods/Pods.xcodeproj -scheme MagicChatRTCSystem \
  -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

独立模拟器应用运行生产桥接／通知处理、Swift定时器及UserDefaults，控制平台事务和音频边界；覆盖乱序、重复、截止、接听／静音／结束及迟到回调隔离。不采集媒体，不证明PushKit／APNs、CallKit系统呈现、后台音频或蓝牙。

缺成功的 `RTC_IOS_RESULT`、安装失败或迁移失败均判失败。脚本删除自建应用、编译文件及自动创建的模拟器，显式指定的设备保留。新增Swift文件后执行 `pod install --no-repo-update`；测试临时服务和账号由创建方清理。

## 发布测量目标

以下为首期验收目标，须在真实部署上验证，不作为已达到的性能基线。健康条件定义为：单地域，客户端至 SFU RTT 不超过 100 ms、抖动不超过 30 ms、丢包不超过 1%；视频客户端可用上行至少 3 Mbps、下行至少 8 Mbps；服务端运行在经容量验收确认的负载范围内。测试固定服务端、SDK 和客户端版本、节点规格、媒体内容及订阅策略。

| 指标 | 测量起止点 | 首期目标 |
| --- | --- | --- |
| 在线来电事件到达 | 房间就绪且邀请事务提交，到前台客户端应用该事件 | p95 ≤ 1 秒 |
| 系统来电呈现 | 同上，到受支持真机的系统来电 UI 出现 | p95 ≤ 5 秒，按系统、厂商和网络分别统计 |
| 接听后媒体就绪 | 接听事务成功，到双方权限已应用且测试音频可到达 | p95 ≤ 3 秒、p99 ≤ 8 秒 |
| 有效连接权限撤销 | 撤销事务提交，到旧连接移除或被禁止的媒体实际停止 | 健康控制面下 p95 ≤ 2 秒、p99 ≤ 5 秒 |
| 无通知时状态收敛 | 结束事务提交且主动丢弃所有结束通知，到前台客户端刷新到终态 | 当前通话 p95 ≤ 15 秒，可见群入口 p95 ≤ 40 秒 |
| 业务结束发布 | 已认证结束请求到达，到业务 `ended` 提交并释放群槽位 | p95 ≤ 1 秒，媒体清理独立进行 |
| 正常媒体清理与用户释放 | 结束事务提交，到远端关闭得到确认且用户占用释放 | 健康控制面下 p95 ≤ 5 秒；超过 60 秒隔离未解必须告警 |
| 入会成功率 | 权限有效、席位可用、用户已授予设备权限的首次入会请求 | 健康条件下 ≥ 99%，按平台及直连／TURN 分层 |

时延测试每个平台和网络路径至少 100 次有效尝试，报告完整样本、分位数和失败数，不能只保留成功样本。入会成功率验收每个声明支持的组合至少 1,000 次尝试，失败仍保留在分母；合法的用户拒绝、主动取消和明确容量拒绝另列统计。设备授权弹窗等待不计入媒体就绪时延，但授权拒绝必须独立报告。自动化重复入会使用隔离测试账号，按真实限流节奏执行，或在隔离环境显式配置测试配额并记录；生产限额本身另行验收，不通过隐藏绕过方式完成容量测试。

服务端时间使用统一时钟；跨设备时间差需校准并记录误差。媒体就绪和撤销通过测试音频／视频收发证据确认，不能只读取 HTTP 成功或 SDK 的连接状态。容量用目标人数及预计并发负载持续至少 60 分钟测量，报告温升、耗电、内存和资源峰值，并验证弱网降级。

移动推送和系统 UI 指标只针对通知与通话权限已授予、设备可联网且处于声明支持状态的真机；强制停止、禁止通知和系统限制单独记录可用性，不能纳入成功样本来证明后台唤起能力。系统取消在没有业务连接时按 30 秒振铃截止验收，不套用在线状态收敛时延。

数据库、LiveKit 管理 API、准入服务或网络不可用时，单独执行故障场景并报告检测、隔离、降级及恢复耗时。故障注入时间、检测时间、连接恢复开始时间、连接代次及原绝对截止分别报告，不能通过晚建记录隐藏检测耗时；SDK 恢复升级完整重连时截止不增加，各成员恢复互不改变预算。健康时延目标不能作为网络分区下的媒体强制终止保证；权限撤销超过 5 秒即告警并冻结相关新激活，不得将告警阈值解释成已经停止媒体。
