# LiveKit 部署与运维

本文面向部署和维护人员，说明 RTC 启用、网络配置、密钥轮换、升级关闭与故障恢复。业务模型和协议见 [语音通话与音视频会议设计](design.md)，验证命令与性能基线见 [测试说明](testing.md)。

## 启用条件

- 使用 PostgreSQL，保留既有推送迁移版本 47–49，并顺序执行 RTC 迁移 50–58。
- 业务服务和 push-gateway 支持同一系统来电协议；移动端使用包含原生模块的 Development Build 或发行包，Expo Go 不支持。
- 在目标环境验证房间、席位、准入、邀请和投递容量，再设置部署配额与 `RTC_CAPACITY_VERIFIED=true`。各业务副本保持一致配置。
- 先部署兼容文本记录的服务端和客户端，再开放 RTC。普通聊天 WebSocket 和 LiveKit 信令分别连接。

## 服务端配置

默认关闭 RTC，通过环境变量注入配置。`/api/client/rtc/capabilities` 的 `enabled` 控制新建入口，`available` 表示服务仍可处理现存通话；关闭创建后仍需保留清理能力。变量示例见 [环境配置](../../.env.example)，校验规则见 [服务端配置](../../server/internal/config/config.go)。

| 变量 | 内容 |
| --- | --- |
| `RTC_ENABLED` | `true` 启用创建与参会入口 |
| `RTC_RECONCILE_WORKERS` | 每业务实例的媒体对账并发，默认 `4`，范围 `1–64`；发布容量需计入最大副本数 |
| `RTC_CAPACITY_VERIFIED` | 在部署环境完成容量验收后显式设为 `true`，默认 `false` |
| `RTC_MAX_ROOMS` | 部署内受管媒体房间总额度，包含准备中、待清理和结果未知的房间；须显式指定正整数 |
| `RTC_MAX_SEATS` | 部署内账号占用总额度，包含待接预留、入会、恢复及隔离占用；须显式指定正整数 |
| `RTC_MAX_ADMISSIONS` | 部署内首次信令准入总额度，未确认完成或清理的尝试继续占额；须显式指定正整数 |
| `RTC_MAX_INVITATIONS` | 部署内有效待接邀请额度；须显式指定正整数 |
| `RTC_MAX_NOTIFICATION_DELIVERIES` | 部署内待发送／重试／发送中的新来电设备投递总额度；须显式指定正整数，取消通知单独推进 |
| `RTC_ADMISSION_MAX_QUEUE_DELAY_MS` | 新建、指定邀请及新席位入会允许的最长对账排队时间，默认 `1000` 毫秒 |
| `RTC_ADMISSION_MAX_RECONCILE_AGE_MS` | 受管就绪房间最近成功对账的最长年龄，默认 `6000` 毫秒；超出后暂停新增受理 |
| `RTC_CREATE_PER_MINUTE` / `RTC_CREATE_BURST` | 每账号滚动 60 秒／10 秒创建操作上限，默认 `30` / `6` |
| `RTC_INVITE_PER_MINUTE` / `RTC_INVITE_BURST` | 每账号滚动 60 秒／10 秒新增会议邀请目标上限，默认 `120` / `100`，可容纳一批最多 99 名用户的语音／视频会议邀请；已有显式配置继续生效 |
| `RTC_JOIN_PER_MINUTE` / `RTC_JOIN_BURST` | 每账号滚动 60 秒／10 秒新入会、完整重连及接管操作上限，默认 `60` / `12` |
| `LIVEKIT_URL` | 公网业务准入网关，例如 `wss://chat.example.com/api/client/rtc/livekit` |
| `LIVEKIT_INTERNAL_URL` | SFU 的内部 HTTP 管理／信令地址，如 `http://livekit:7880` |
| `LIVEKIT_API_KEY` | LiveKit API Key，Compose 模板为 `magicchat` |
| `LIVEKIT_API_SECRET` | 当前签名及管理 RPC 的 Secret；仅存于服务端与 SFU |
| `LIVEKIT_PREVIOUS_API_KEYS` | JSON 对象 `{"旧APIKey":"旧Secret"}`，最多 8 项，仅用于信令 Token 与 Webhook 验签；默认空集合，不能重复当前 API Key |
| `RTC_CREDENTIAL_KEY` | 32 个随机字节的十六进制值，用于 AES-GCM 加密短效初始 Token |
| `RTC_CREDENTIAL_KEY_ID` | 当前加密密钥标识，默认 `legacy`；1–64 个字母、数字或 `._-` |
| `RTC_CREDENTIAL_PREVIOUS_KEYS` | 只用于解密的密钥集合，JSON 对象 `{"密钥标识":"64位十六进制密钥"}`，最多 8 项；默认空集合，标识不能与当前项重复 |

PostgreSQL 连接池还须满足 `最大连接数 ≥ 2 × RTC_RECONCILE_WORKERS + 4`，服务端启动时校验，避免房间锁占满连接池后业务事务无法推进。当前默认连接池为 40，允许最多 18 个对账 worker，建议从默认 4 开始按实际负载调整。

使用 `openssl rand -hex 32` 分别生成独立的 Secret 和凭据密钥，通过部署 Secret 注入。所有业务副本共享有效密钥集合，同一标识对应的密钥材料保持不变。Go／SDK 版本以 [服务端依赖](../../server/go.mod)、各客户端包清单和锁文件为准，SFU 版本以 [Compose 配置](../../compose.yml) 为准。

## 升级与关闭

1. 备份数据库、部署密钥和推送授权数据，先应用兼容扩展迁移，再滚动更新业务服务和 push-gateway。
2. 校验公网准入、Webhook、媒体端口及 TURN，确认目标客户端权限和签名可用，再开启 `RTC_ENABLED`。
3. 关闭时设置 `RTC_ENABLED=false`，保留密钥、准入、Webhook、对账、推送取消和清理 worker，直到活跃连接、在途授权和隔离占用处置完成。
4. 回滚前确认旧版本能处理现存任务并解密有效凭据；不满足时先排空通话，保留扩展列及所需密钥。不要将未完成的新协议任务交给旧 worker。

## 密钥轮换

### 初始凭据密钥轮换

此密钥用于加密数据库中的短效初始 RTC Token；加密和连接绑定规则见 [凭据设计](design.md#102-凭据与密钥)。LiveKit 签名 Secret 与推送凭据分别管理。

1. 升级所有业务副本和迁移，先保持 `RTC_CREDENTIAL_KEY_ID=legacy` 及原 `RTC_CREDENTIAL_KEY`。将未来密钥用新标识加入各副本的 `RTC_CREDENTIAL_PREVIOUS_KEYS`，完成滚动更新，让所有读者提前认识新密钥。
2. 将 `RTC_CREDENTIAL_KEY_ID` 与 `RTC_CREDENTIAL_KEY` 切为新标识及新材料，同时从解密集合移除与当前标识相同的预分发项，并加入原密钥。滚动切换期间各副本都必须能读取新旧两种凭据；重试返回原 Token，不重新签发或延长有效期。
3. 所有写者切换后，确认对应标识没有未到期且尚未退出连接的密文，再从所有副本移除旧解密密钥。启动会检查数据库中这类凭据引用，缺少密钥时拒绝启动；已经运行的旧写者仍可能写入，因此须先完成写者切换。`legacy` 对应数据库空标识。
4. 回滚写入配置时仍保留新密钥用于解密，直到其有效凭据消退。首次命名密钥写入后，软件回滚须使用支持密钥集合的版本，或先排空凭据与活跃业务；仅恢复旧单密钥程序无法读取新密文。

密钥通过部署 Secret 注入，不写入仓库或日志。同一个标识不能用于另一份密钥材料；新旧密钥集合配置错误时，启动引用检查不能证明材料正确，需在隔离环境验证原凭据的幂等恢复。

### LiveKit 签名密钥轮换

新 Token 和管理 RPC 使用 `LIVEKIT_API_KEY`／`LIVEKIT_API_SECRET`，`LIVEKIT_PREVIOUS_API_KEYS` 保留兼容窗口内的验签项。每个保留 API Key 使用 1–128 个字母、数字或 `._-`；Secret 非空、最多 1024 字节，生产使用至少 32 个随机字节。轮换分配新 API Key，同一 Key 的 Secret 保持固定；不改变数据库凭据加密密钥。

1. 先将新 Key／Secret 放入所有业务副本的 `LIVEKIT_PREVIOUS_API_KEYS`，完成读者滚动升级；此时仍用旧 Key 签发。业务准入和 Webhook 接收都必须提前认识新 Key。
2. 在所有 SFU 的密钥文件中同时保留新旧项。SFU 配置在进程启动时读取，通过 drain／滚动发布更新。LiveKit 1.13.11 的 SDK 刷新 Token 和 TURN 凭据可能使用密钥集合中的任意一项，不能依赖 YAML 排序选择当前 Key。
3. 将业务当前 Key／Secret 切为新项，从保留集合移除新项并加入旧项；SFU 的 `webhook.api_key` 同步切到新 Key。全部业务和 SFU 在过渡期间继续接受两套签名，管理 RPC 只使用业务当前项。
4. 退役旧 Key 前先停止全部旧签发者，包括仍带旧密钥集合的 SFU；通过 drain 将 SFU 更新到新集合。业务读者继续保留旧项，直到相关有效 Token、TURN 凭据和待重试 Webhook 的兼容窗口结束，或确认受影响业务均已结束且媒体已清理，再移除旧验签项。SDK 刷新凭据可能比初始入会凭据有效得更久，不能仅等待初始 20 秒截止。当前实现不自动判定签名密钥可退役。
5. 回滚业务当前项时保留新 Key 的验签能力，SFU 也保留回滚所需密钥。单节点 SFU 更新需要安排通话排空；零中断滚动依赖已部署并验收的多节点协调能力。

开发用基础 Compose 的 `--keys` 只配置一项。生产轮换使用下述密钥文件模板，文件内容为 API Key 到 Secret 的 YAML 映射，所有 SFU 与业务验签集合须协调更新。密钥和 TURN 证书更新后按 drain 流程重新创建 SFU 进程及文件挂载，不依赖热加载。

## 网络与部署

新建语音／视频会议人数上限均为 100，包含主持人；一对一通话为 2 人。部署席位与其他资源配额仍须依据目标节点实测设置，人数上限本身不代表已验收容量。升级前已创建的 SFU 房间保留原人数配置，百人验收使用新建会议。一次邀请 99 名用户需确保账号剩余分钟／突发预算及部署邀请、通知投递配额充足。

仓库提供可选 `rtc` profile 和 [LiveKit 配置](../../deploy/livekit/livekit.yaml)。配置以上变量后运行：

```sh
docker compose --profile rtc up -d
```

模板固定 Webhook Key 为 `magicchat`；修改 `LIVEKIT_API_KEY` 时同步调整 `webhook.api_key`。LiveKit Webhook 指向内部业务服务，签名和原始请求体摘要都由官方 SDK 验证。Webhook 用于唤醒对账，成员授权及占用释放仍以 RoomService 查询结果为准。

公网 HTTPS/WSS 入口将 `/api/client/rtc/livekit` 前缀下的 `/rtc`、`/rtc/validate`、`/rtc/v1`、`/rtc/v1/validate` 转发给业务服务。SDK 地址只填写到 `/livekit`，SDK 自动追加信令路径。浏览器优先使用与聊天相同的公网域名。`LIVEKIT_URL` 指向业务准入网关，`LIVEKIT_INTERNAL_URL` 指向 SFU 内网地址。

SFU 7880 端口只在内网开放，所有公网信令必须经过业务网关。媒体 TCP 7881、UDP 7882–7889 直接开放到媒体节点；配置可达的公网 ICE 地址。UDP 使用八端口范围，LiveKit 按 CPU 数量与可用端口分散媒体连接，减少单个复用 socket 的写锁争用。修改范围须同步更新 Compose 映射和防火墙；本地对照改善不代替目标部署验收。Compose 模板适合具有可达公网候选地址的单节点环境；NAT、云负载均衡、Kubernetes 和受限网络须配置并验证媒体路由及 TURN/TLS。普通 HTTP Ingress 无法代替这些网络配置。模板没有预置 TURN 证书。

### 独立媒体节点与 TURN TLS

[生产 SFU 配置](../../deploy/livekit/livekit.production.yaml)和[独立 Compose](../../deploy/livekit/compose.production.yml)部署到专用媒体主机，TURN 直接终止 TLS 并占用该机 TCP 443。业务 HTTPS/WSS 使用另一主机／公网 IP，经 MagicChat 准入后访问 SFU 私网 7880；该模板独立运行，不与根 Compose 的服务网络合并。

将 SFU 配置复制到仓库外并设置 TURN 域名、Webhook URL 和 `webhook.api_key`。TURN 域名解析到媒体公网 IP，证书完整链覆盖该域名；使用独立私钥文件。密钥映射文件包含当前及兼容窗口所需的 API Key／Secret，权限设为 `0600`。在仓库外的环境文件配置绝对路径，例如：

```dotenv
LIVEKIT_PRODUCTION_CONFIG=/etc/magicchat/livekit/livekit.yaml
LIVEKIT_KEYS_FILE=/etc/magicchat/livekit/keys.yaml
TURN_CERT_FILE=/etc/magicchat/livekit/fullchain.pem
TURN_KEY_FILE=/etc/magicchat/livekit/privkey.pem
LIVEKIT_PRIVATE_IP=10.0.0.10
```

业务设置 `LIVEKIT_INTERNAL_URL=http://10.0.0.10:7880`，`LIVEKIT_URL` 保持指向业务公网准入地址。部署前校验并启动媒体节点：

```sh
docker compose --env-file /etc/magicchat/livekit.env -f deploy/livekit/compose.production.yml config --quiet
docker compose --env-file /etc/magicchat/livekit.env -f deploy/livekit/compose.production.yml up -d
```

模板开放媒体 TCP 7881、UDP 7882–7889、TURN UDP 3478、TURN TLS TCP 443，以及 UDP 中继端口 30000–30100。中继范围是模板配置，实际范围按目标并发确定，修改时同时更新 SFU 配置、Compose 映射和防火墙；它不是已验收的生产容量。私网 7880 只允许业务节点访问，公网防火墙也必须禁止旁路访问。HTTP Ingress 不能替代 TURN TCP 或媒体 UDP 的四层路由。NAT 环境验证 `use_external_ip` 发现的候选地址及端口映射。

用 `openssl s_client -connect turn.example.com:443 -servername turn.example.com -verify_hostname turn.example.com -verify_return_error` 检查公网证书链和域名，再通过限制 UDP／强制 relay 的真实客户端验证媒体双向收发。进程启动、TLS 握手及 STUN 绑定探测分别只证明对应层可用，发布验收仍须覆盖公网中继、受限网络、证书续期、长通话及容量。

## 监控与故障处理

信令连接的实时权限检查在同一业务实例内按会议合批，每 500 ms 从数据库读取当前权限、每批最多 100 个唯一连接；最后一条连接退出后停止检查。`magicchat_rtc_control_*{operation="admission_check"}` 表示批次耗时与结果，不能当作逐连接计数。数据库检查失败仍会关闭该批信令，媒体状态由既有恢复／清理流程处理。批量读取不缓存旧权限，不替代真实控制面容量与故障测试。

通过 `--profile monitoring` 启用 Prometheus，并加载 [RTC 告警规则](../../deploy/monitoring/rtc-alerts.yml)。监控包含以下组：

| 指标组 | 关注内容 |
| --- | --- |
| `magicchat_rtc_sessions`、`magicchat_rtc_room_cleanup`、`magicchat_rtc_user_leases` | 业务状态、残留房间、隔离占用及其持续时间 |
| `magicchat_rtc_notifications` | 来电与取消通知的待发送、重试和失败 |
| `magicchat_rtc_control_*` | 管理 API 的请求量、并发、结果及延迟 |
| `magicchat_rtc_queue_delay_seconds`、`magicchat_rtc_reconcile_backlog`、`magicchat_rtc_oldest_queued_seconds` | 清理、激活和稳定巡检的队列压力 |
| `magicchat_rtc_resources`、`magicchat_rtc_resource_limit`、`magicchat_rtc_capacity_rejections_total` | 部署资源及准入拒绝 |
| `magicchat_rtc_pending_permissions`、`magicchat_rtc_oldest_permission_seconds` | 权限期望与实际状态的收敛情况 |

数据库 gauges 跨实例使用 `max`，进程 counters／histograms 按实例汇总；`reconcile` 包含数据库和 RPC，不能与 `inspect` 相加作为 RPC 次数。指标只用固定状态与类别标签，不携带用户、设备、房间或凭据。

排队超过 1 秒持续 30 秒、最近成功对账超过 6 秒、权限等待超过 5 秒或资源超过 90% 时检查控制面负载。权限等待超过阈值会暂停相关房间的新授权；挂断、撤权和清理继续推进。隔离超过 60 秒必须告警。

资源不足返回 `503 deployment_capacity_reached`，控制面积压返回 `503 control_plane_overloaded`，账号请求窗口超限返回 `429 rate_limited`，均提供 `Retry-After`。先处理积压或调整经验证的容量，不以延长连接截止或直接删租约恢复服务。

清理不确定时保留房间和连接目标。只有远端退出得到确认，或旧媒体节点已经完成可核验的网络／进程隔离，才能按部署授权的恢复流程释放占用。业务 `ended`、Token 过期和一次 RPC 应答不能代替媒体停止证明。

## 移动端构建与推送

原生模块位于 `client/mobile/modules/rtc-system`。原生依赖变化后重新生成并编译工程：

```sh
cd client/mobile
pnpm exec expo prebuild --no-install
```

iOS 随后在生成的 `ios` 目录执行 `pod install`，再重新构建应用。各平台构建方法见 [移动端说明](../../client/mobile/README.md)。

iOS 普通 APNs 与 PushKit Token 分别登记，配置匹配签名环境的 VoIP topic。首次来电报告 CallKit；取消使用 `content-available=1`、`apns-push-type=background`、优先级 5 的普通 APNs 后台通知，送达仍受系统调度限制。

Android 配置厂商通道、通知权限及系统允许的全屏来电权限。Android 14+ 麦克风／摄像头前台服务只能在可见 Activity 已取得对应权限后启动；振铃不能启动麦克风服务。厂商通道接入见 [JPush 说明](../push/jpush.md)。

生产环境分别验证通知、锁屏、后台、电话中断和真实音频设备。原生编译、模拟器测试和厂商受理成功只证明各自边界，不能替代终端送达验收。

## 活跃麦克风订阅

客户端统一接收最多 16 路活跃麦克风，优先当前发言人并保留最近的选择，屏幕共享声音单独接收。未在当前视频页面显示的成员也可发言；发言人数量超过 16 时按 SFU 活跃顺序选择。

部署使用仓库构建的 `magicchat/rtc-sfu:speaker-discovery`。`deploy/livekit/Dockerfile` 固定 LiveKit 源码版本与校验和，包含元数据分页及可见成员发言发现补丁，根 Compose 与独立媒体 Compose 已引用。更新客户端与该 SFU 镜像需配套执行，原版 LiveKit 仅通知已订阅成员，无法支撑完整活跃麦克风发现。构建命令为 `docker build -f deploy/livekit/Dockerfile -t magicchat/rtc-sfu:speaker-discovery .`，从仓库根目录执行。


补丁维护：`deploy/livekit/patches/`只保留Dockerfile实际应用的5项修改，包含发言发现、订阅反馈修复、已移除sender处理、统计元数据分页和字段布局压缩。源码固定到commit并校验归档SHA-256，应用前执行 `git apply --check`，不匹配即构建失败。补丁属于定制镜像的一部分，运行官方原版镜像不会生效。

少量、边界明确的上游修改采用patch便于审查和升级对比，当前无需另维护整份fork。升级LiveKit或Pion时逐项检查上游是否已包含修复；已包含则移除补丁，剩余修改重新核验应用、对应回归、真实订阅轮换与媒体清理。fmtp缓存和UDP队列唤醒候选因未证实稳定整体收益已删除，仅保留实验结论。
