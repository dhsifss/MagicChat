# LiveKit 测试与性能基线

设计规则见 [通话与会议设计](livekit-design.md)，部署和密钥要求见 [部署说明](livekit.md)。本文提供可复现入口、测量边界和带环境说明的代表性基线。每次运行结果、日志及修复对照保存在对应 PR 或 CI 产物中。

不同分辨率、参会人数下的真实客户端与服务端采集矩阵、指标口径及对比方法，见 [音视频会议压测方案](rtc-load-test-plan.md)。该方案标注了待实现的采集与编排能力，现有合成媒体基线不代替这些实测。

## 验证范围

按变更涉及的边界选择回归；下表是验证要求，实际执行结果在交付时说明。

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

## 基础检查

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

媒体集成测试要求隔离 LiveKit 使用 Key `devkey`、Secret `secretsecretsecretsecretsecretsecret`；签名切换集成测试还要求 SFU 同时配置 `rotationkey` 及环境变量中指定的 Secret，不能指向生产服务。测试会创建和删除随机房间。它验证媒体包传输，不代表目标人数、TURN、真实音视频质量或真机后台能力已验收。

客户端在各自目录执行 `pnpm test` 和 `pnpm typecheck`，Web 另执行 `pnpm lint`；Web／桌面生产构建使用 `pnpm build`。RTC 客户端专项入口为 `client/web` 下的 `pnpm exec vitest run src/features/rtc`，覆盖控制器、媒体适配器、操作和恢复。设备偏好、凭据轮换、请求幂等及权限收敛由服务端 RTC 测试覆盖。

## 真实视频、共享与 TURN 回归

`TestRTCLiveKitVideoSourcesIntegration` 使用两个真实 Go SDK 客户端，经业务准入和权限激活后，双向发布 microphone、camera、screen_share 和 screen_share_audio，检查每类 RTP 到达；移除成员后检查该成员的所有源停止。视频样本为合成 VP8 关键帧，该测试验证编码媒体传输，不评估摄像头或主观画质。`TestRTCLiveKitCallIntegration` 另覆盖私聊呼叫、邀请接听、真实音频及结束后凭据拒绝。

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

媒体测试在指定 PostgreSQL 中创建并删除随机隔离 schema，执行真实迁移；只连接专用测试数据库。未提供数据库时，群会议媒体测试可使用进程内 SQLite，私聊策略和浏览器联调要求 PostgreSQL。未提供 SFU／relay 标记时相应集成测试跳过，普通 `go test` 成功不表示真实媒体验证已执行。TURN 测试需能从测试客户端访问 SFU 广播的地址；回环地址可能被 ICE 或 TURN 的 peer 策略拒绝。在隔离机器使用实际接口地址及窄范围测试 peer 授权，生产维持现有访问限制。

隔离 PostgreSQL 数据库须使用 UTF-8 编码；自行执行 `initdb --no-locale` 时同时指定 `--encoding=UTF8`，避免创建 SQL_ASCII 库后无法执行包含中文文本的完整测试。

`TestRTCLiveKitSignalRecoveryIntegration` 使用真实 Go SDK 的信令断开模拟入口，等待重连事件和恢复后的媒体包，确认业务连接 ID、连接代次及 Participant SID 不变。这验证短暂信令恢复；完整重入和固定恢复截止仍由客户端恢复测试覆盖。

```sh
cd server
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' \
LIVEKIT_TEST_URL='http://127.0.0.1:7880' \
go test -race ./internal/httpserver -run '^TestRTCLiveKitSignalRecoveryIntegration$' -count=1 -timeout=3m
```

## 人数上限与持续媒体回归

`TestRTCLiveKitParticipantSoak` 串行建立 100 人语音会议和 100 人视频会议，经真实业务接口和信令网关入会。各端接收其他成员音频；视频每端订阅四路，每秒检查隐藏视频没有收包，并验证额外成员的入会请求被业务人数限制拒绝，在线人数不超过 100。持续阶段检查连接和媒体停滞，失败时指出媒体来源、接收者、发布者和距最后收包的时间。结束后等待账号占用清理。默认持续 60 秒，可通过 `LIVEKIT_TEST_SOAK_DURATION` 设置为 `5s` 至 `24h`，仅在显式启用时执行。百人版本的执行结果需单独记录，不能沿用下方历史基线。

`TestRTCSoakMediaHealth` 单独覆盖断流时间边界、缺失音轨、循环分页和隐藏视频泄漏的判断，无需配置 SFU 或 PostgreSQL：`go test -race ./internal/httpserver -run '^TestRTCSoakMediaHealth$' -count=1`（`server` 目录）。

```sh
cd server
# 每种会议持续 60 分钟；连同入会与清理，预留总计 150 分钟。
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' \
LIVEKIT_TEST_URL='http://127.0.0.1:7880' LIVEKIT_TEST_SOAK=true LIVEKIT_TEST_SOAK_DURATION=60m \
go test -race ./internal/httpserver -run '^TestRTCLiveKitParticipantSoak$' -count=1 -timeout=150m -v
```

也可分别选择 `-run '^TestRTCLiveKitParticipantSoak/audio$'` 和 `-run '^TestRTCLiveKitParticipantSoak/video$'`，各设 `-timeout=75m` 串行执行，每组从全部媒体就绪后独立计时。单个测试部署同时在线最多 100 人；测试使用隔离数据库 schema，其资源配额不能代表其他部署的验收结果。

此测试使用同进程 Go 客户端及合成编码媒体，输出人数、持续时间、累计及持续阶段收包数、结束请求至账号占用清理的耗时，每分钟输出进度。媒体全部就绪后，在持续阶段每秒采样测试进程的 Go 堆内存、保留堆内存、goroutine 数和业务数据库连接池占用，清理结束时再采样一次，输出采样峰值及连接池累计等待次数、等待时长的差值；失败时也输出已取得的资源摘要。峰值为采样值，不能捕捉一秒内的所有瞬时变化。

测试进程同时包含业务 worker 和全部合成客户端，上述内存不是独立业务服务的内存，也不是进程 RSS。SFU／PostgreSQL 服务端的 CPU、内存和带宽需在各自节点另行测量。此测试不测量实际终端的解码、画质、温升或耗电；短时运行也不构成生产容量基线。部署容量验收仍需按设计第 11 节补充目标节点资源、真实网络和终端测量。

### 本地 60 分钟代表性结果

2026-11-30（UTC）在 Apple M1 Pro（10 核、16 GiB）、macOS 27.2.1 上执行，Go 1.27.4、PostgreSQL 17.12（UTF-8）、LiveKit 1.13.11、Go SDK 2.20.1、Pion WebRTC 4.2.26。测量代码基于 `35e9d49462d2b80c6fc4a927eaeb588e5ca3a15b`，以以下源码摘要标识；`server` 下文件按 `rg --files server` 排序后逐个连接“路径 + NUL + 内容 + NUL”的 SHA-256 为 `4c82b1d3b52daf302587a6573167d7caccd26648450e04bcd35f1cf64b965ca6`。

两个带 `-race` 的测试进程、PostgreSQL 和单节点 SFU 同机运行，语音／视频组并行、schema 独立，使用本机接口地址直连。音频为每 20 毫秒发布一次的 3 字节合成 Opus 样本；视频为 160×120 VP8 静态关键帧，每 100 毫秒发布一次，每端接收四路视频及全部其他成员音频。表内收包数仅统计全部媒体就绪后的持续阶段。

| 指标 | 50 人语音 | 16 人视频 |
| --- | --- | --- |
| 连续媒体收发时长 | 60 分钟 | 60 分钟 |
| 持续阶段音频包 | 99,825,541 | 29,830,149 |
| 持续阶段视频包 | 0 | 2,284,097 |
| 测试进程 Go 堆采样峰值 | 322.8 MiB | 143.4 MiB |
| 业务连接池在用采样峰值 | 40 | 16 |
| 连接池累计等待次数／时长 | 12,879 次／473.734 秒 | 0／0 |
| 结束请求至账号占用清理 | 1.110 秒 | 2.953 秒 |

该基线下额外成员被拒绝，持续检查未发现超过 5 秒的媒体停滞或隐藏视频收包，结束后 SFU 参会数归零。语音组连接池累计等待时间是并发请求等待之和，仍存在池饱和，不能据此声称达到生产时延目标。

整个运行窗口另以 5 秒间隔采样 SFU Prometheus：RSS 峰值 931.7 MiB、相邻 CPU 累计时间差对应的峰值约 1.89 个核心。窗口中还执行了四项双端媒体／信令回归，因此瞬时最高为 68 人、4 个房间；这些资源值包含入会、额外回归及清理，不能作为仅两组稳态的资源预算。测试进程含竞态检测与全部客户端，其 RSS 采样峰值分别约 4,348 MiB 和 1,308 MiB，也不能当作独立业务服务内存。

该结果验证指定合成负载下的本地稳定性；真实语音／视频码率、TURN、公网弱网、生产节点、终端解码及温升耗电仍须按设计第 11 节在对应环境验收。

### 稳定巡检查询回归

会议资格检查批量读取，并跳过权限已确认的稳定连接激活。`reconcile_load_test.go` 在 SQLite 和 PostgreSQL 上检查一轮稳定巡检的读取次数与连接写入，防止成员数量增长时重复检查全会或更新无变化的连接。已移除、退群、账号禁用和登录过期仍撤销媒体身份；待确认权限、新权限版本、远端策略漂移、禁止发布来源及资格查询失败均有独立回归。

当前回归要求：2 人和 100 人稳定会议的一轮巡检均不超过 24 次读取，不更新 `rtc_connections` 或 `rtc_user_leases`，不重复下发媒体策略，业务版本保持不变。读取次数统计 GORM Query 回调，不包含事务边界及 advisory lock SQL；房间调度及成功对账时间仍正常更新。

```sh
cd server
go test -race ./internal/application/rtc -run 'TestStableMeeting|TestMeetingEligibilityQueryFailure' -count=1 -v
# 指定隔离 PostgreSQL 后复用相同场景及真实迁移：
POSTGRES_TEST_DSN='postgres://user:password@localhost:5432/test?sslmode=disable' \
go test -race ./internal/application/rtc -run 'TestStableMeeting|TestMeetingEligibilityQueryFailure' -count=1 -v
```

## 浏览器真实组件与媒体回归

`client/web/tests/browser/rtc.html` 直接运行生产通话 Provider、按钮和浏览器媒体适配器。测试专用 Go fixture 提供两个认证账号及私聊／群聊，业务 API、迁移、worker、信令网关及 SFU 均使用实际实现。fixture 仅编译进 Go 测试程序，监听回环 17490；测试登录接口不进入生产服务。此入口不包含聊天外壳、完整登录页面或业务 WebSocket：它每秒查询快照唤醒通话更新，因此不用于证明事件推送时延。

在隔离 LiveKit 和 PostgreSQL 准备好后，用三个终端运行：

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

脚本创建两个独立浏览器会话，使用 Chromium 合成麦克风／摄像头，验证拒接、接听、实际远端音轨播放、挂断、语音会议、举手、开麦请求、锁会、普通成员的音频限制提示、联席主持人、视频解码、布局切换和移除。脚本先展开成员管理，并等待按钮可见且启用后操作。管理动作遵守当前版本；其他客户端刚修改状态时先刷新快照，版本冲突后明确刷新重试。开启共享选项时还会调用真实 `getDisplayMedia`，需要系统允许捕获。合成设备不证明物理摄像头、扬声器、移动后台或桌面系统窗口可用。

Web 的 `rtc-actions.test.tsx` 通过 DOM 按钮覆盖视频／共享开关、会议管理、邀请、版本字段、结束和拒接，SDK 边界由 mock 控制；与上述真实浏览器回归互补。原生移动端和 Electron 的系统行为、弱网、平台权限、100 人语音／视频及长时间负载仍按设计第 11 节在相应环境验收。

独立会议窗口的展示夹具为 `client/web/tests/browser/rtc-window.html`，使用真实 Provider 和媒体适配器，无需业务服务或 SFU。使用上面的测试 Vite 配置启动后访问该页面，点击“加入视频会议”，检查新窗口的 360p／720p／1080p 选择、关闭和重新打开；添加 `?mode=audio` 检查语音会议，添加 `?client=desktop` 使用桌面 Provider。此夹具验证窗口与控件，实际采集和网络画质仍使用媒体联调入口验证。`rtc-window.test.ts` 覆盖弹窗拦截、主题同步和窗口清理，`rtc-media-adapter.test.ts` 覆盖摄像头参数切换、关闭摄像头时的偏好、失败和重连。端到端脚本自动在主窗口读取媒体状态、在独立会议窗口操作控件。启动测试 Vite 后可执行 `node tests/browser/rtc-window-smoke.mjs`，自动检查两种 Provider 的语音／视频独立窗口、清晰度选择和关闭后重开，以及一对一语音通话的精简界面与 Electron 380×480 窗口；使用隔离 Electron 夹具时，通过 `RTC_WINDOW_CDP=<调试端口>` 连接原生窗口执行同样场景。

## Electron 来电窗口与电源回归

桌面客户端提供独立 Electron 回归入口，需本机可运行已安装的 Electron 和 `agent-browser`，无需业务服务或 LiveKit：

```sh
cd client/desktop
pnpm test:rtc:electron
# 已授予系统麦克风权限且有真实输入设备时，额外执行物理采集回归：
RTC_ELECTRON_REAL_MICROPHONE=true pnpm test:rtc:electron
```

脚本在系统临时目录编译生产来电窗口、预加载脚本、系统通话控制器及生命周期绑定，启动独立 Electron 进程和临时用户配置目录。`agent-browser` 通过该测试进程的本地 CDP 操作真实接听、拒绝和打开按钮。测试控制接口仅监听回环地址，并校验本次随机凭据；该入口不编入生产包。结束或断言失败时退出测试进程、关闭自动化会话并删除本次临时文件。

回归验证来电窗口显示及沙箱配置、来电名称按文本渲染、按钮携带账号／控制器／邀请标识、其他窗口 IPC 不得触发操作、重复快照不重复打开已处理或手动关闭的邀请、监听器清理、绝对截止关闭、控制器替换与账号失效。电源检查使用真实 `powerSaveBlocker` 和主窗口后台节流接口，覆盖通话期间只持有一个阻止器、结束释放、超过 20 秒无心跳释放，以及主窗口实际重载和渲染器退出时的清理；计时沿用真实时钟。

默认运行窗口、电源与 CSP 回归，读取麦克风权限状态，不主动申请采集。CSP 回归复用生产 HTML 策略，从本地文件页面向回环服务执行 HTTP 校验及 WebSocket 握手；同时检查允许 HTTP(S) 和 WS(S)，以支持不同私有服务返回的 LiveKit 地址。显式设置 `RTC_ELECTRON_REAL_MICROPHONE=true` 后，测试窗口提供真实麦克风验证按钮，经生产桌面媒体适配器执行权限预检，确认预检音轨全部停止；再用 LiveKit SDK 打开默认物理麦克风，验证音轨启用、静音、恢复与停止。两个不配置 STUN／TURN 的 WebRTC peer 在同一渲染器内收发音频，接收端统计必须出现音频 RTP 包；SDK 恢复音轨后继续收包。全程不使用合成设备、不保存录音、不播放采集声音、不将音频发送至业务服务或 SFU。音轨只在内存中存活，成功、失败或测试退出均清理。

物理模式使用生产权限策略，只允许测试主窗口申请媒体；另一个真实 Electron 窗口申请麦克风必须返回拒绝。macOS 下要求授权状态已为 `granted`，否则测试明确失败；从 VS Code 或终端启动开发版 Electron 时，系统可能把授权归给启动它的应用。可在“系统设置 → 隐私与安全性 → 麦克风”中为对应启动应用授权，再重新运行。权限归属不明确时可查看系统 TCC 日志，不根据 Electron 的进程名推断归属。开发启动方式的授权不替代安装版即应的独立授权。

此入口直接使用生产模块，但不包含完整登录外壳或业务接听 API。物理模式只验证本机采集、SDK 音轨控制和本地 WebRTC 编码收包，不证明经业务准入／SFU 的跨设备音频或扬声器可听效果。打包签名后的系统行为、物理休眠／锁屏、蓝牙及 Windows／Linux 平台仍须在对应环境验收。

桌面 PR 工作流在 Windows x64、macOS、Linux x64 构建后执行同一 `pnpm test:rtc:electron` 入口；Linux ARM64 执行类型检查、单元测试、发布脚本测试与构建。Linux 窗口回归使用 Xvfb 和 Fluxbox，环境安装与回归步骤各限时 5 分钟；测试失败时输出平台、进程退出状态和最近的 Electron 日志。自动化 CLI 固定为开发依赖中的 agent-browser 版本，通过 Node 启动器调用以兼容 Windows；无需另装浏览器，直接连接独立测试 Electron 的 CDP。CI 默认不申请麦克风，不验证物理休眠、锁屏或系统音频设备；各系统支持范围以对应 runner 的实际成功结果确认。

## Electron 物理麦克风与 LiveKit 通话回归

先按“浏览器真实组件与媒体回归”启动隔离 PostgreSQL、LiveKit、Go fixture 和 Vite，再在 `client/desktop` 目录执行：

```sh
RTC_ELECTRON_CALL_URL='http://127.0.0.1:17470/tests/browser/rtc.html?user=alice&client=desktop&observeAudio=true' \
pnpm test:rtc:electron
```

该选项会使用真实麦克风，须先授予启动应用麦克风权限。Electron 加载生产桌面通话 Provider、按钮和媒体适配器；另一端使用独立 Chromium 会话及合成麦克风。双方通过真实业务 API、信令准入网关和 LiveKit 完成双向呼叫、接听、显式开麦、音频 RTP 收发、静音恢复及两端挂断。来电和入会后默认不开麦；权限预检采集随后停止。挂断后断言所有采集音轨结束、两端 WebRTC 连接关闭，并等待服务端确认房间清理和账号占用释放。

`observeAudio=true` 仅在测试页面启用音轨与 WebRTC 统计观察，不读取设备名称、音频样本或凭据。测试静音扬声器输出，不保存录音；测试完成后退出 Electron 并关闭浏览器会话，Go fixture、Vite 和隔离服务仍按前述步骤单独停止。此回归覆盖同机真实采集经 SFU 的传输，不包含完整登录外壳、业务 WebSocket 推送、跨物理设备通话或扬声器听感。

## Android 原生来电回归

准备 JDK 17、Android SDK、生成的 Android 工程和 API 33+ 专用测试设备，设置 `JAVA_HOME`、`ANDROID_HOME`。以下示例使用 ARM64 模拟器：

```sh
cd client/mobile
pnpm exec expo prebuild --platform android --no-install
cd android
ANDROID_SERIAL=emulator-5554 ./gradlew :magicchat-rtc-system:connectedDebugAndroidTest \
  -PreactNativeArchitectures=arm64-v8a \
  -Pandroid.testInstrumentationRunnerArguments.package=cloud.baizhi.rtc
```

测试执行生产接收器、通知 PendingIntent、Telecom 回调、来电恢复存储及前台服务，覆盖权限、操作隔离、截止和时钟容差；专用 APK 的 Activity 与权限不进入生产包。测试授予通知权限，前台服务用例临时采用麦克风权限，但不打开媒体设备；结束后清理独立通知、路由和服务，不修改正式应用数据。此入口不验证厂商送达、实际音频路由或完整应用冷启动。

## Android 锁屏、Doze 与模拟电话回归

锁屏来电回归覆盖系统全屏意图启动生产原生 Activity、屏幕唤醒、锁屏之上获得窗口焦点及无需解锁执行拒绝；取消后原生界面关闭，振铃不启动麦克风服务。

在已启动的 API 33+ 专用模拟器上，从 `client/mobile` 执行：

```sh
ANDROID_HOME="$HOME/Library/Android/sdk" ANDROID_SERIAL=emulator-5554 \
  pnpm test:rtc:android:runtime
```

`RTC_ANDROID_TEST_ABI` 可指定 ABI。脚本运行原生用例，验证锁屏、Keyguard、前后台和 Doze 下的服务、通知与路由，并通过 emulator GSM 控制台测试 Telecom 仲裁。结束后恢复锁屏、充电和空闲设置，清理模拟电话。

蓝牙端点用例注入平台端点及成功、拒绝、迟到和超时结果；API 33 跳过仅适用于 API 34+ 的端点测试。该入口不打开媒体设备，本地广播不证明厂商后台送达，注入端点不证明 HFP／SCO、真实蓝牙连接或听感。

## Android 进程重建与接听操作持久化

```sh
cd client/mobile
ANDROID_HOME="$HOME/Library/Android/sdk" ANDROID_SERIAL=emulator-5554 \
  pnpm test:rtc:android:cold-start
```

此入口通过通知栏真实接听 PendingIntent 持久化用户操作，强制结束测试 APK 后启动新进程，确认账号路由、邀请 UUID、原截止及消费去重保持一致。只允许模拟器，拒绝覆盖已有同 ID APK；结束后卸载本次 APK。它不启动 Expo JS 或 LiveKit，完整应用与媒体使用下一节入口。

## 移动端账号恢复与系统接听集成

```sh
cd client/mobile
node --experimental-strip-types --experimental-loader=./tests/alias-loader.mjs \
  --test tests/rtc-startup-integration.test.ts tests/push-provider-navigation.test.ts
```

生产 Provider、账号认证、通知路由和业务控制器在可控 hooks 宿主中运行，HTTP 使用本地服务；覆盖持久账号恢复、Token 续期、权限预检、幂等接听／入会，以及导航和消息初始化完成前的通知保留。原生、存储与媒体边界由测试控制，不渲染完整应用或证明真实音频传输。

## Android 完整应用冷启动接听与真实媒体

此入口需要生成的 Android 工程、JDK 17、API 33+ 专用模拟器，以及隔离 PostgreSQL／LiveKit。LiveKit 使用上述测试 Key／Secret；Android emulator 访问宿主机的地址为 `10.0.2.2`，隔离 SFU 的 `rtc.node_ip` 设为该地址，同时设置 `rtc.advertise_internal_ip=true`，使同机 Go 对端也有可达候选。`rtc.use_external_ip=false`，不要把该模拟器地址用于生产或其他物理客户端；这验证模拟器 NAT 下的媒体传输，不验证 TURN。测试签名和临时证书只用于该次回归。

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

终端二还需设置相同的 `RTC_MOBILE_TEST_NONCE`、`LIVEKIT_MOBILE_FIXTURE_PATH` 和前述 `JAVA_HOME`／`ANDROID_HOME`。测试服务监听回环 17490，写入只含地址和测试 CA 文件路径的 ready 文件；控制接口校验本次 nonce，测试账号、路由和观察接口仅存在于 Go 测试二进制。服务会创建并删除独立数据库 schema，结束时删除 ready 和证书文件。

脚本先对测试入口执行 TypeScript 检查，再通过显式 Gradle init script 增加 `rtcE2e` 构建，应用 ID 为 `cloud.baizhi.chat.rtc.e2e`；普通构建入口和清单不包含测试接收器、nonce 或证书。测试 APK 将 JS 和字体一并打包，不依赖 Metro。它仅对回环域名信任 fixture CA，业务 API 和信令均经过 HTTPS／WSS。初次启动用正式登录 API、AsyncStorage 和 SecureStore 安装测试账号及服务器；随后渲染生产 Expo Router 应用、AuthProvider、聊天外壳、通话 Provider 和通话按钮。

在已认证页面就绪后，主机强制结束进程，服务端通过生产 API 发起私聊语音呼叫。测试接收器把载荷交给生产原生来电处理器，再发送通知栏实际接听 PendingIntent；检查新 PID、通知本身不启动 React UI、原账号从持久存储恢复，以及鉴权推送路由、业务接听／入会、原生前台服务和 LiveKit SDK 的实际连接。测试保留服务端原截止；投递脚本在时钟偏差时保守等待到剩余 29 秒，原生接收支持上述 5 秒时钟容差。

Go 对端也经过业务信令准入，并等待服务端权限激活后发布合成 Opus。原生 SDK 收到至少 20 个音频 RTP 包后，测试检查生产通话 UI 仍显示“开启麦克风”、对端尚未收到手机音频，再点击实际开麦按钮，要求对端收到至少 20 个来自原生 SDK 的 RTP 包。最后点击生产挂断按钮及确认，检查 SFU 房间清理、账号占用归零和原生通知释放。只观察 SDK 统计和包计数，不保存录音；模拟器麦克风可能输入静音，该测试不评估听感、物理音频设备或厂商推送。

`RTC_ANDROID_TEST_ABI` 可指定模拟器 ABI。脚本拒绝覆盖已安装的同 ID 测试 APK；完成或失败后卸载本次 APK、清理设备上的临时 UI XML，仅删除自己创建的 adb reverse 映射，并请求停止 fixture。隔离 PostgreSQL／SFU 由启动它们的调用方停止，系统临时目录在核对结果后删除。该回归不覆盖 iOS 完整应用冷启动、APNs／JPush 送达、锁屏全屏呈现或生产签名包。

## 推送传输协议回归

```sh
cd push-gateway
go test -race ./internal/provider/... ./internal/gateway
```

本地 HTTP／TLS 服务验证 APNs、JPush 的签名、topic、TTL、来电及取消载荷、错误分类和重试标识。测试不使用真实推送凭据，不证明厂商接收或终端送达。

## iOS 来电桥接原生回归

在安装 Xcode 和 iOS Simulator runtime 的 macOS 上，从 `client/mobile` 执行：

```sh
pnpm test:rtc:ios
# 也可选择本机已安装的 runtime，脚本创建独立临时模拟器：
RTC_IOS_TEST_RUNTIME=com.apple.CoreSimulator.SimRuntime.iOS-18-0 pnpm test:rtc:ios
# 复用已经启动的测试模拟器时指定 UDID：
RTC_IOS_TEST_DEVICE='<booted-simulator-udid>' pnpm test:rtc:ios
```

脚本将生产桥接和通知处理器编译为独立模拟器应用，执行真实 Swift 定时器、CallKit action 类型、主线程回调及 UserDefaults；平台报告、事务结果和音频转交由测试对象控制。覆盖接听、静音、结束、取消乱序、截止与时钟容差、重复载荷及通话替换后的迟到回调隔离。它不调用真实 PushKit、不采集媒体，不证明 CallKit 系统呈现、APNs 送达、电话中断、蓝牙或后台音频。

脚本卸载本次应用并删除编译文件，自动创建的模拟器会关闭并删除，指定的现有设备保留。启动迁移失败、安装失败或缺少成功的 `RTC_IOS_RESULT` 均视为测试失败。

新增 Swift 源文件后执行 `pod install --no-repo-update`。生产 Expo／WebRTC 原生集成可在 `client/mobile/ios` 验证：

```sh
xcodebuild -project Pods/Pods.xcodeproj -scheme MagicChatRTCSystem \
  -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

测试临时目录、测试账号及服务由创建方在结束后清理。仓库只保留可复现方法和代表性性能基线，不保存单次运行日志、截图、设备标识、个人目录或真实凭据。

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

群聊与用户混选由 `rtc-actions.test.tsx` 覆盖分类搜索下拉、多选移除、分栏展示、混选保留、滚动自动分页、单用户直呼和群聊／用户通知参数；`rtc-meeting-pages.test.ts` 验证并发滚动合并、旧搜索响应丢弃与失败重试；`rtc-meeting-targets.test.ts` 验证通知对象去重、用户人数上限与私聊入口解析失败。服务端 contact 的 `TestMeeting*` 验证候选与群成员的真实分页、通讯录范围和群权限，HTTP 的 `TestMeetingTargetRoutesPreservePagingAndRequireAccount` 验证分页参数透传、鉴权与禁止缓存。服务端 `TestMeetingCreateInitialInvitationsAreAtomicAndIdempotent` 和 `TestMeetingCreateRejectsUnauthorizedInitialInviteWithoutPartialSession` 验证同一场会议的初始邀请幂等、邀请配额和权限失败回滚。

会议对象选择的大量数据夹具为 `client/web/tests/browser/rtc-picker.html`。使用测试 Vite 配置启动后，执行 `RTC_BROWSER_URL=http://127.0.0.1:17472 pnpm exec node tests/browser/rtc-picker-smoke.mjs`，验证两种 Provider 首批 20 条、滚动自动加载下一页、群聊和用户各选 45 项后分栏滚动及弹窗尺寸不变。此夹具不创建会话或发起邀请。

共享会议由服务端 `TestTargetedMeeting*` 覆盖多个已有对话共用同一会议、各目标消息幂等、明确选择用户的邀请去重、跨群加入与退群撤权、群管理员权限隔离、忙线／免打扰单独跳过，以及伪造通知目标的事务回滚。

`TestTargetedMeetingSupportsMaximumInitialInvitationBatch` 验证语音／视频默认限额下 99 人初始邀请、100 名用户超额拒绝、重试计费幂等和自定义较低限额的原子回滚；`TestMeetingUserInvitationCapacity` 覆盖群内 `user_ids` 初始与追加邀请的对应边界。`TestConcurrentLastMeetingSeat` 验证百人最后席位并发竞争、满员后已有连接凭据获取及 SFU 建房上限，`TestDirectCallRoomLimit` 验证一对一房间容量。`TestExpandedMeetingReconcileHasBoundedQueries` 对群授权和私聊授权分别验证 2／100 人扩展会议、共享会议的巡检读取不超过 24 次；`TestExpandedMeetingBatchRechecksDirectGuestAuthority` 验证拉黑、好友移除、授权人失效、退群、登录过期和成员移除实时撤权，以及策略查询失败时保留有效连接。

`TestMeetingSurvivesCreatorDisablementWithIndependentSuccessorGrants` 验证扩展会议和共享会议在原创建者停用前后交接主持权，保留接任者的群／用户授权、会议入口和媒体连接，并撤销失效授权。`TestInitialInvitationDeadlineStartsAtRoomReadiness` 模拟房间准备耗时，验证通话、群会议和共享会议的初始邀请在就绪后拥有完整 30 秒，通知使用相同截止，后续巡检及重试不续期。

`rtc-roster-smoke.mjs` 使用会议窗口夹具验证两种 Provider 的语音成员名称和头像、关闭摄像头的视频占位、窗口内分类多选邀请、滚动分页和尺寸稳定；运行 `RTC_BROWSER_URL=http://127.0.0.1:17472 pnpm exec node tests/browser/rtc-roster-smoke.mjs`。通过 `RTC_WINDOW_CDP` 可连接隔离 Electron 夹具，额外断言语音会议 560×600、视频会议 960×720。`TestInviteDestinations*` 验证群会议和共享会议的追加通知入口、联席主持人从自己有权限的群聊／私聊邀请、消息与邀请幂等、头像字段和撤权。
