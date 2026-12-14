# 音视频优化结论

本文记录已采用、撤回及暂缓的方案，代替逐轮实验流水账。当前参数只维护在[媒体配置](media-config.md)，音频实现见[订阅设计](audio.md)，最新全量数据见[压测结果](results.md)，运行与统计见[压测指南](load-testing.md)。

## 已采用

| 方向 | 实现与结果 | 边界 |
| --- | --- | --- |
| 按布局订阅 | 九路分页、主画面高清、小画面低层，旧页退订优先，Dynacast按需停编 | 记录实际远端数与分层；不是全员高清同负载比较 |
| 缩略图重新订阅 | 先公开调用 `setVideoDimensions(320×180)`清除SDK缓存，再应用LOW；局部接收约0.44–0.52→0.11–0.12 Mbps | 修复翻页误恢复高清，不是会议总流量节省比例 |
| 重复界面工作 | 身份索引、发言身份／排序去重、视频区域memo、音频挂载不触发视频重算 | 10次切换额外头像渲染10→0；1000次同人音量事件名单扫描1000→0、通知1000→1，不能换算成整体CPU降幅 |
| 实时鉴权 | 按会议共享500 ms批量复核，数据库错误仍拒绝，不缓存权限 | 保留到期、撤权和旧组退出语义 |
| 活跃音频 | 房间级发言发现、稳定选择、先释放后替换、受控轮换，修复反馈循环、已移除sender及播放元素泄漏 | 最多16路；细节与回归结果只维护在音频设计 |
| SFU内存 | 统计元数据每页256槽按需分配；packetMeta字段重排128→112 B，完整容量与重传语义不变 | 75人旧分页对照峰值2252→1629 MiB；字段布局单点94.43→83.89 MiB，但总堆未降，不承诺固定比例 |
| 客户端正确性 | 摄像头切档重新发布所需编码层，失败回滚、离会取消；补齐实际编解码与呈现观测 | 正确性修复不重复计为带宽收益 |

## 未采用的音频方案

2026-12-11完成18组本地真实链路＋8组离线控制实验，含正常语音、轻声及SFU出口3%丢包；没有人工盲听。STOI、PESQ和波形延迟不能代替真实接话与听感。

| 候选 | 结果 | 决定 |
| --- | --- | --- |
| Opus20／16 kbps | 离线流量约少16%／32%，轻声指标下降；真实20 kbps静音流量不稳定 | 维持24 kbps |
| 关闭DTX | 尾部静音约0.91→40.13 kbps | 保留已有DTX及RED，不算新增收益 |
| 静默1 s退订 | 再次发言到就绪252–1047 ms，句首与轻声下降 | 不采用 |
| 四人公共混音32／48 kbps | 接收146.12→46.88／69.63 kbps；波形延迟71.6→224.4／209.2 ms，质量指标下降。五输出原型约0.35–0.38 cores、90–93 MiB | 不替换当前SFU；百人原型解码就绪不完整，未形成有效百人AB |

混音需解决时钟、抖动、限幅、排除本人、权限即时生效、故障直通、回流和音乐分轨，并需要服务端解密。相同声音可复用编码结果，公网分发仍需逐客户端SRTP上下文与反馈。独立限频、整批等待、两秒最近发言保留均未通过持续收听检查；当前受控替换不是这些失败候选。

## 未采用的视频方案

以下2026-12-11专项多数使用24 fps主源、同机少量真实浏览器和短片，不是当前15 fps百人验收。PSNR仅解释对应同帧空间质量，不能证明整体观感不变。

| 候选 | 主要结果 | 决定 |
| --- | --- | --- |
| VP9／AV1 SVC | 12组、36稳态窗口；720p双路／VP9 SVC／AV1 SVC上行954／1011／1035 kbps，人像PSNR35.71／31.15／31.88 dB；仅小窗时上行49／1017／1008 kbps | 未证实等画质节省，当前路径低层独看也不停上传高层 |
| 主SVC＋独立小轨 | 低层独看约58.67 kbps、主轨停编；高低同看上行949.41→966.49 kbps、整组CPU59.01%→77.03%。L2T1可分别提供360p／720p | 多清晰度有功能价值，未形成资源净收益 |
| 720p＋180p空间层 | L2T3_KEY低层为360p，L3T3_KEY才有180p并包含中间360p；低层独看仍上传完整SVC约1 Mbps | SDK公开路径不能任意设置仅720p／180p两层；请求5／6 fps也不是严格限速 |
| H.264 profile硬编 | Electron四组AB／BA中42001f进入OpenH264＋VideoToolbox混合编码，42e01f为双软件编码；上行少13.3%、RSS多18.8%、主呈现20.07→18.74 fps，CPU未降 | 不修改默认发布策略；兼容与恢复未验收 |
| 隐藏窗口暂停 | 原生窗口4组28场景，隐藏接收为0、音频持续；实时编码恢复先显示180p，约1167 ms才有新鲜720p | 已撤回自动暂停的默认集成 |
| 高清保活／关键帧节流 | 8 s暂停后，默认恢复1157.5 ms；200 ms节流544.8 ms，保活631.8 ms，组合335.8 ms；持续接收37.5 ms | 仍有低清过渡，保活增加发布成本，不采用 |
| 共享统一detail提示 | 初次滚动素材接收少25.2%；独立复核Chrome增加0.4%，Electron减少5.8%但编码用时增加，OCR无一致改善 | 收益依赖内容，不设全局默认 |

硬件核验确认当前M1 Pro的VP9为libvpx软件编码、VideoToolbox硬件解码；禁硬件后解码变FFmpeg。Chromium仅在上下文持续采集时暴露部分实现字段，字段缺失不能判断全部软件。相关机制见[H.264 profile判断](https://chromium.googlesource.com/chromium/src/+/150.0.7871.129/third_party/blink/renderer/platform/peerconnection/webrtc_util.cc)和[硬件统计暴露条件](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/modules/peerconnection/rtc_stats_report.cc)（读取于2026-12-11）。

Electron滚动约19 fps的19组诊断定位到测试源页面合成与WebFrameMain捕获交互：三轮只增加源文字 `will-change: transform`，输入19.25→23.99 fps、呈现19.25→24.02 fps，接收799→1146 kbps。这不是带宽优化，亦未定位Chromium内部唯一根因。产品desktopCapturer系统窗口补测未匹配指定窗口，没有进入媒体采样；不能推广到正式环境的全部屏幕共享。

## 历史定位的有效结论

早期使用30 fps、1080p、K=4或全音频订阅，工作量与当前不同。二十轮调查收敛到以下结论，旧报告与一次性实验脚本均已清理：

- 单UDP写锁与缓存告警在八端口后改善；扩端口预算或仅回环候选仍未完成75人媒体，不能归因为固定64人端口上限。
- 发生器缓冲复用、SO_RCVBUF、SSRC索引、独立子进程、固定格式、媒体时钟和GOMAXPROCS校准只降低工具开销，不是浏览器或产品性能收益。
- Go软预算、fmtp缓存、batch256／3 ms和队列唤醒没有稳定整体收益；150／200 ms视频缓冲增延迟但未解决呈现，均未推广。
- 200 ms发言发现周期改善订阅就绪但增加事件，未改变400 ms默认。
- 旧1080p550／80 kbps完整远端页媒体双向218.90 Mbps（旧媒体9.96%），网卡双向252.60 Mbps（旧网卡10.86%），观看均值23.76 fps；媒体出口与网卡总量目标不能混算。

同版本100人720p／30 fps、K=4、DUT八路远端的三次600 s冻结复核如下。所有源输入相同，但两次失败一次通过，GC／限流与呈现没有稳定跨轮因果证据，因此停止零散调参；不是产品已到极限。

| UTC运行尾号 | 最差解码P5 | 最差呈现P5 | RTP冻结 | 当时结果 |
| --- | ---: | ---: | ---: | --- |
| 093507 | 27.684 fps | 25.977 fps | 0.912% | 呈现未达标 |
| 095134 | 27.991 fps | 26.266 fps | 0.635% | 呈现与发生器余量未达标 |
| 100802 | 28.398 fps | 27.611 fps | 0.281% | 表内初筛通过 |

2026-11-30另有本机合成稳定性结果：50人语音／16人视频均持续60分钟，测试Go堆峰值322.8／143.4 MiB，结束至占用清理1.110／2.953 s；视频为160×120静态VP8，进程带race且包含全部客户端，不能当作当前百人终端容量。

## 后续值得验证的方向

按真实设备能力选择编码、版本化层需求与切换预热、服务端静默门控、成熟混音、实际单声道与噪声处理仍有研究价值。先固定素材和工作量做小规模交错AB，检查画质、接话、恢复和权限，再比较总出口、CPU及内存；收益不明确就停止扩展。

培训／旁听模式和文档／白板结构化演示属于产品功能变化，需明确授权、角色转换和回退；不能冒充百人自由讨论全媒体负载通过。全量视频MCU、对压缩媒体再gzip、用多播共享加密包、盲目去RED／RTX或加SFU节点拆单房间，均不是当前优先方向。

## 参考

- [LiveKit订阅与Adaptive Stream](https://docs.livekit.io/transport/media/subscribe/)、[Simulcast／Dynacast／SVC／RED](https://docs.livekit.io/transport/media/advanced/)、[分布式部署边界](https://docs.livekit.io/transport/self-hosting/distributed/)。
- [LiveKit2.25.0发布源码](https://github.com/livekit/client-sdk-js/blob/4c20d79195477935c0fcbd73e60e8fa64c33c23f/src/room/participant/LocalParticipant.ts#L760)。
- [WebRTC Stats](https://www.w3.org/TR/webrtc-stats/)、[WebRTC SVC](https://www.w3.org/TR/webrtc-svc/)、[Content Hints](https://www.w3.org/TR/mst-content-hint/)。
- [Opus RTP／DTX／FEC](https://www.rfc-editor.org/rfc/rfc7587.html)、[SRTP上下文](https://www.rfc-editor.org/rfc/rfc3711.txt)、[媒体拓扑](https://www.rfc-editor.org/rfc/rfc7667.txt)。
- [Janus AudioBridge](https://janus.conf.meetecho.com/docs/audiobridge)、[混音处理源码](https://github.com/meetecho/janus-gateway/blob/88f574c626ab2a48c5c468b3e7e8e360964e99d0/src/plugins/janus_audiobridge.c#L9190)。
