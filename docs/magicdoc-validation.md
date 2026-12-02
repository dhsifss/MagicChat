# MagicDoc 本地验证记录

本记录对应首版接入代码及后续本地验收补齐，操作说明见 [部署与迁移](magicdoc.md)，验收要求见 [设计文档](magicdoc-integration-design.md)。本轮按用户确认的范围完成本地及隔离环境验收：使用真实 PostgreSQL、MinIO、独立 DocumentServer、Hocuspocus 和仅在 Go 测试二进制存在的持久宿主。未切换生产项目或迁移生产文档。

## 自动检查

| 检查 | 结果与覆盖范围 |
| --- | --- |
| Go `go test ./...` | 全部通过；接入新增的创建、配置、权限、回调、存储失败、幂等、最终保存及迁移测试包含在内 |
| Go 保存恢复回归 | 模拟编辑器重启期间命令错误，重建 Go 服务对象后重试原请求，保持 request ID、房间和 save_seq |
| Go 迁移取消回归 | 恢复控制响应失败后重复取消，验证同一任务代次及正文 epoch 只推进一次 |
| PostgreSQL migration 59 | 从旧版本回填、目录引擎约束、同文档活动房间唯一性、已有 Office 正文时拒绝破坏性降级 |
| Hocuspocus / 转换器 | 28 项通过，包含四个实际 PostgreSQL 测试；类型检查与构建通过 |
| Web | 134 个测试文件、828 项测试通过，其中 5 项嵌入交互回归；TypeScript 与 ESLint 通过 |
| MagicDoc 镜像 | 服务端桥接、宿主页和五类编辑器一起构建成功；工具栏依赖检查和 4 项保存／缓存恢复测试通过 |
| Compose / diff | `docker compose --profile magicdoc config --quiet`、`git diff --check` 通过 |

新增 Web 测试覆盖 origin/source 校验、旧房间事件隔离、保存期间继续输入、恢复中离开保护、卸载取消及标题条件更新。转换测试直接解包 DOCX，检查中文和 emoji、标题、颜色、链接、编号起点、任务勾选、表格合并、代码空白/换行/制表符及图片原字节；未知节点、mark、属性和缺失图片会阻止转换。

PostgreSQL 协作测试确认：`quiescing` 拒绝新编辑但允许排空已接受变更；冻结后及切换到 Office 后，旧实例不能覆盖已持久化 Yjs。HTTP 控制测试确认过期 fence 无法冻结或恢复新任务。

## 真实浏览器场景

MagicDoc 产品源码及本机派生镜像版本为 `f923b2fea74731dfc92a1f722c363da4a052cc6e`，配套 DocumentServer 9.3.8 / build 37。双浏览器使用不同账号 Cookie，通过真实 Go API 创建文档、签发配置和私有对象读写；Office 正文和编辑事件使用真实 DocumentServer。持久验收栈通过 [`scripts/magicdoc-qa.py`](../scripts/magicdoc-qa.py) 重跑。

| 场景 | 已观察结果 |
| --- | --- |
| 双人编辑 | Alice 输入中文正文，Bob 在同一 key 下追加文字，协作可见 |
| 保存与文件 | Bob 的 Cmd+S 进入宿主保存流程；下载确切 revision 并解包，正文包含两人的输入 |
| 贡献者 | 保存后的文档保留创建者并记录 Bob；身份来自 DocumentServer 持久编辑事件 |
| 最终关闭与重开 | 最后一人离开后完成最终保存，房间封存；重开 generation 从 1 增至 2，正文与已下载 DOCX 一致 |
| 业务撤权 | 禁用 Bob 后业务请求返回 401，正常页面结束编辑 |
| 绕过页面退出 | 独立嵌入测试页不轮询业务状态，并忽略 SDK 断线通知；服务端仍执行 socket disconnect，原会话重连与编辑消息重放再次被断开 |
| 编辑器重启 | 保存正文后重启 DocumentServer；临时标记从持久变更日志恢复，原请求最终持久化；继续输入并再次保存，下载新 revision 核对重启前后正文 |
| PDF 下载 | 从内置菜单触发 SDK 导出，转换与 PDF 文件下载均返回 200 |
| 私有存储故障与 Go 全进程重启 | MinIO 写入被阻断时保持旧 revision；结束 Go 测试进程后重新启动，原 request ID / save_seq 继续执行并完成持久化 |
| 正式迁移命令 | `migrate` 检查后执行 `--apply`，保留原 ID 和 Yjs 字节；打开转换后的文档继续编辑，下载 DOCX 保留中文和 emoji |
| 回调地址过期 | 代理拒绝原签名地址，记录 3 次过期读取；房间级服务凭证续期后提交新文件，重复产物隔离，DOCX 包含新增文字 |
| 业务数据库短暂不可用 | 暂停隔离 PostgreSQL 8 秒后恢复，已接收编辑最终保存；连接失效后页面提供重新连接操作 |
| 联合冷备份恢复 | 两轮停止写入、备份、替换业务 schema / 私有对象 / 编辑器数据及三个命名卷，再按备份镜像启动；两份文档的 ID、标题、创建时间、贡献者和确切 revision 字节 SHA-256 均一致，迁移源 hash 仍与冻结 Yjs 一致 |

重启检查发现保存任务在命令错误后不会自动重试，且上游临时保存标记丢失会阻止再次生成文件；两处均已修复并添加回归测试。恢复任务复用原保存身份，重建标记后仍要求新的文件回调确认。编辑器完整启动可能超过客户端 90 秒等待窗口，此时原任务继续恢复，客户端可重新查询或再次保存。

## 目标环境验收

本地联合恢复、存储失败、进程重启、数据库暂停和产物签名过期已按上表验证。上线前仍按设计第 11 节验证生产域名、Cookie/CSP、目标对象存储、真实存量样本、故障输出保留期及实际部署容量。完整移动端和桌面原生入口属于设计中的后续交付范围；本轮没有把浏览器结果表述为原生入口验收。

当前迁移控制针对 Compose 中单个 Hocuspocus 实例，现已用 PostgreSQL advisory lock 强制唯一所有权，并验证连接丢失后旧实例拒绝写入、替代实例可接管。多实例实时广播仍需独立实现，不能仅增加副本。单份转换成功不等于已完成全部存量文档的排版与资源验收。

默认项目开关关闭；以上本地记录不触发项目启用或存量切换。

## 源码交付状态

MagicChat 工作区包含接入改动及 MagicDoc 子模块的新 HEAD。子模块当前分支为 `feat/magicchat-integration`；向 `chaitin/MagicDoc` 推送时，当前 GitHub 凭据收到 403 权限拒绝，SSH 亦未取得授权，因此这些子模块提交目前仅在本地。发布前应由有仓库写权限的账号推送并确认新 HEAD 可从远端获取。

本机另保留 `tmp/magicdoc-validation/magicdoc-integration-current.bundle`，包含从原产品基线到新 HEAD 的提交，并已通过 `git bundle verify`；该文件依赖已有基线提交，不进入业务仓库提交。联合恢复校验清单位于 `tmp/magicdoc-qa-backup-2/manifest.json`，所需参考版本随备份保存。
