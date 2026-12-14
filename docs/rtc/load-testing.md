# 语音与视频会议压测指南

当前媒体参数见[媒体配置](media-config.md)，实测数值见[全量结果](results.md)，业务、真机及发布验收见[功能测试](testing.md)。本文只维护运行方法与判定口径。

## 矩阵与时长

| 类型 | 条件 | 组数 |
| --- | --- | --- |
| 视频 | 2、9、16、25、50、75、100人 × 360p／720p，四人轮换发言 | 14 |
| 语音梯度 | 同七档人数，最多四人、每4 s轮换 | 7 |
| 百人语音专项 | 单人、约四分之一、全员、四人轮换＋SFU出口3%丢包 | 4 |

每组独立运行1次：空闲基线15 s、媒体就绪预算120 s、预热30 s、稳态120 s；离会连续2 s确认清理完成即结束，最长30 s。同时在线最多100人。语音矩阵会强制添加 `--audio-only` 并显式覆盖这四个阶段时长，保存的基础命令、逐组实际命令和报告使用同一份计划。版本对比或边界失败另做配对重复，发布长稳另测；秒级采样不能当成独立重复。

视频使用产品九路分页、主15 fps和小180p／5 fps；2人只接收一路远端视频，人数较少时页内含本地预览，大房间测完整9路远端页。发生器经真实业务身份、准入与信令收发预编码媒体，不执行解码；Chrome观察端使用产品组件。语音选择规则见[音频设计](audio.md)。

## 环境与预检

当前在一台Mac上运行Linux容器和有界面Chrome，入口支持macOS＋arm64 Docker。容器共用物理机、VM和内核；配额是上限，无法代替分机、公网或百台真实终端。

| 角色 | 测试配额与设置 |
| --- | --- |
| SFU | 5 cores、2560 MiB，8个UDP socket，batch128／2 ms，发言检测400 ms |
| 业务／发生器 | 合计4.5 cores、2560 MiB，独立媒体子进程，Go软预算1792 MiB、GOMAXPROCS=4 |
| 数据库 | PostgreSQL17，0.5 cores、512 MiB，隔离schema |
| Chrome | 独立进程／配置目录，会议窗口保持可见；禁用Vite热更新 |

先安装Docker、Go、FFmpeg、Node、pnpm、agent-browser和项目锁定依赖，图表环境需matplotlib及中文字体。使用Mac实际IPv4（`ipconfig getifaddr en0`），至少15 GiB空闲空间，核对Docker VM资源并暂停其他性能实验。

测试端口：页面17470、业务17490、SFU信令17880、metrics17898绑定回环；17881 TCP和17882～17889 UDP媒体绑定指定宿主IPv4，需空闲并可由容器访问。以实际manifest为准。先验证最小人数的双向媒体；源停帧、OOM或持续不可用时停止加压，保留失败原因并清理自建服务。

## 构建与执行

从仓库根目录执行。SFU构建直接复用生产Dockerfile及当前补丁，不再依赖旧实验镜像：

```sh
docker build -t magicchat/rtc-simulation-tools:local -f deploy/rtc-simulation/Dockerfile .
go -C server mod download
python3 scripts/rtc-build-sfu.py \
  --output artifacts/rtc-load/sfu-build \
  --image magicchat/rtc-sfu:speaker-feedback-fix
python3 scripts/rtc-build-generator.py \
  --fixture-codecs --output artifacts/rtc-load/generator-build
```

发生器构建会测试固定依赖，并在 `build.json` 的 `ssrc-index.binary` 中记录可用二进制；相邻 `.sources.json`／`.build.json` 必须保留到测试结束。源码变化需重建。SFU的部署和补丁要求见[运维说明](deployment.md)。

创建新批次基础命令（主机地址自动读取，Chrome路径按实际安装调整）：

```sh
python3 - <<'PY'
import json, subprocess, sys
from pathlib import Path
binary = json.loads(Path('artifacts/rtc-load/generator-build/build.json').read_text())['ssrc-index']['binary']
command = [sys.executable, 'scripts/rtc-simulate.py',
    '--host-ip', subprocess.check_output(['ipconfig', 'getifaddr', 'en0'], text=True).strip(),
    '--test-binary', binary, '--sfu-image', 'magicchat/rtc-sfu:speaker-feedback-fix',
    '--headed', '--browser-executable', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '--video-profile', 'layout', '--robot-process', 'separate', '--robot-codec-profile', 'fixture',
    '--robot-audio-subscriptions', 'active', '--robot-audio-scene', 'rotating-four',
    '--robot-join-concurrency', '2', '--sfu-batch-size', '128', '--sfu-batch-flush-ms', '2',
    '--sfu-cpus', '5', '--sfu-memory-mib', '2560',
    '--generator-cpus', '4.5', '--generator-memory-mib', '2560',
    '--generator-go-memory-limit-mib', '1792', '--generator-go-maxprocs', '4',
    '--db-cpus', '0.5', '--db-memory-mib', '512']
Path('tmp').mkdir(exist_ok=True)
Path('tmp/rtc-base-command.json').write_text(json.dumps(command, indent=2))
PY

# 视频14组；先通过最小人数媒体校准，再加压。
caffeinate -dims uv run --with matplotlib python scripts/rtc-simulation-matrix.py \
  --base-command tmp/rtc-base-command.json \
  --output artifacts/rtc-load/<new-video-batch> \
  --participants 2,9,16,25,50,75,100 --qualities 360p,720p \
  --repetitions 1 --warmup 30 --seconds 120 --baseline 15 --post-leave 30 \
  --fps-policy configured-15

# 语音11组；脚本设置audio-only及各发言场景。
python3 scripts/rtc-audio-matrix.py \
  --base-command tmp/rtc-base-command.json \
  --output artifacts/rtc-load/<new-audio-batch>
```

这是新批次模板，先校准素材、逐路收包与供帧，再按实际manifest解释工作量；不声称与已清理历史批次完全相同。`caffeinate`防止宿主空闲休眠，不能代替定位采集源停帧。

同一宿主串行运行，矩阵用同一锁防止端口冲突。中断后确认子进程与临时服务已结束，再恢复：视频用 `--resume <batch-dir>`；语音沿用原 `--output`／`--base-command` 并加 `--resume`。

语音恢复前必须与保存的命令、源码摘要、镜像ID、浏览器版本及二进制／媒体输入摘要一致；任一变化或冻结记录缺失均拒绝恢复，需新建批次。校验通过只继续pending条件，已完成与失败记录、冻结清单及源码快照不改写；仍标记running的批次／子运行需先检查现场。批次阻塞、超时或任一组失败返回1，中断返回130，全部完成且成功才返回0。

## 单组与网络诊断

单组入口为 `scripts/rtc-simulate.py`，基础命令的各项参数仍需传入。流程为：空闲采样→入会→逐路媒体就绪→预热→固定截止时间稳态→断言→离会清理。

网络注入参数 `--delay-ms`、`--loss-percent`、`--netem-seed` 作用于SFU的 `eth0` 全部出口，包含媒体和信令响应；50 ms不代表双向各50 ms，3%丢包不代表客户端上下行各3%。记录qdisc、方向和实测RTT；固定种子不保证并发包顺序重现。当前不提供逐端双向整形、带宽上限、抖动／乱序或真实TURN。

HTTP成功、人数到齐不等于媒体可用。掉线、降层和零帧仍进入统计；发生器供帧不足或写错误不能算产品节省。缺少布局验证时保留已测资源并将尺寸检查判失败。业务清理不确定时保留占用，不强行释放。

## 指标与统计

| 对象 | 指标 |
| --- | --- |
| 客户端 | 主／小画面采集、编码、解码和呈现fps；实际尺寸、codec／层／实现；RTP上下行、丢包、抖动、缓冲、NACK／PLI／FIR／重传；编解码耗时、进程CPU／RSS、JS heap和长任务 |
| 音频 | 活跃名单、期望／实际订阅、包、能量、concealment、源时钟覆盖和就绪延迟；真实出声与听感另测 |
| SFU | 媒体出入口、CPU／RSS／FD、Go堆／对象／协程／GC、在线数；容器配额／限流／OOM、网卡、UDP错误、I/O及pressure |
| 业务／发生器 | 业务控制指标、独立进程资源、逐机器人供帧／码率／发送等待／错误及实际订阅 |
| 数据库／宿主 | 连接、事务、缓存、冲突／死锁和I/O；宿主CPU分类、压缩与swap，不记录其他应用名称／命令 |

客户端约1 s、容器／SFU约5 s、数据库约10 s采样，保留实际时间间隔。读取不到的可选字段省略，真实零值保留；缺核心指标时收窄结论。按稳态分别计算均值、最低、P5／P95和采样峰值，入会与清理另列；独立重复不由秒级样本代替。

速率由累计量差分：`fps=Δframes/Δseconds`，`Mbps=8×Δbytes/Δseconds/10^6`，`cores=ΔCPU秒/Δ墙钟秒`。计数复位不产生负速率；音频新订阅首间隔已收字节纳入总量，避免轮换漏算。

RSS、Go堆和容器内存各自解释；不同时间的峰值不相加。RTP不等于网卡流量，逐帧编解码用时不等于CPU，SFU转发没有观看fps。配置、能力声明和缺少硬件字段不能证明实际编解码路径。

## 自动检查与适用范围

| 项目 | 门槛 |
| --- | --- |
| 配置／源 | `configured-15`检查主15／小5 fps源码配置，发生器主层≥14.5 fps、DUT编码持续增长 |
| 布局 | 主画面达到所选尺寸、小窗口320×180采样占比≥95%，期望媒体存在 |
| 体验／采样 | RTP冻结≤1%、覆盖≥99%、媒体就绪≤120 s；观看均值、P5与最长间隔原样记录 |
| 资源 | SFU／发生器／数据库CPU P95≤配额70%、内存峰值≤配额80% |
| 错误／清理 | 发生器写错误为0，租约／未确认房间归零、本地轨道结束、peer关闭 |
| 语音 | 稳定接收覆盖≥90%、无视频、播放元素有界、实际解码能量和轮换订阅有效 |

`screened`仅表示自动初筛。`configured-15`不要求每路呈现P5严格≥15；语音覆盖的定义与限制见[音频设计](audio.md#验证口径)。公网／TURN、实际摄像头／共享、跨端兼容、弱网、交互切换和60分钟以上长稳按[发布验收](testing.md#发布测量目标)另测。

## 产物与脚本职责

| 入口／模块 | 职责 |
| --- | --- |
| `rtc-build-sfu.py`、`rtc-build-generator.py` | 当前SFU与发生器构建 |
| `rtc-simulate.py` | 单组容器、媒体与采集编排 |
| `rtc-simulation-matrix.py`、`rtc-audio-matrix.py` | 视频／语音全量矩阵与恢复 |
| `rtc-report.py`、`rtc-simulation-report.py`、`rtc-matrix-report.py` | 端侧统计、单组资源对比、视频矩阵交互报告 |
| `rtc-p0.py` | 不依赖Docker的本地基础媒体校准 |
| `rtc_*.py` | 音频质量、遥测、宿主采样、按需profile、中文标签及HTML公共模块；由上述入口调用 |

文件在 `scripts/` 下。Python测试文件验证统计、失败保留、布局及清理边界；浏览器夹具负责真实产品媒体与界面回归。已结束的一次性SVC、硬件、共享与混音实验只保留[结论](optimizations.md)。

新运行临时输出到 `artifacts/rtc-load/<batch>/`：计划、命令、冻结、逐组日志／采样、结果JSON／CSV和HTML；测试完成后只把必要结果写入Markdown，再清理本地产物。当前历史数据已清理，不能继续重建旧报告。

有新运行数据时，可单独重建视频报告：

```sh
uv run --with matplotlib python scripts/rtc-matrix-report.py artifacts/rtc-load/<video-batch>
```

单组对比用 `rtc-simulation-report.py <run-1> <run-2> --output <summary> --plots`；语音调用 `rtc-audio-matrix.py` 的 `report(batch, plan)`。报告指标名称中文、单位用常见英文，客户端／SFU分组，均值附最低～峰值；不另设峰值表或全量验收区块。HTML可单独阅读，外置素材及原始审计文件需另附。
