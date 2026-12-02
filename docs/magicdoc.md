# MagicDoc 接入、迁移与验证

业务规则见 [接入与迁移设计](magicdoc-integration-design.md)。接入默认关闭，已有文档继续使用各自记录的正文引擎。启用仅影响指定项目的新富文本；存量转换通过单独命令执行。

## 构建与启用

MagicDoc 的配套前端、服务端桥接和嵌入宿主页一起构建。构建脚本只读取子模块已提交的 HEAD：

```sh
git submodule update --init MagicDoc
cd MagicDoc
sh scripts/build-image.sh
```

在 MagicChat 的环境配置中设置：

| 配置 | 用途 |
| --- | --- |
| `MAGICDOC_ENABLED` | 是否允许指定项目新建 Office 文档，默认 `false` |
| `MAGICDOC_PROJECT_IDS` | 逗号分隔的项目 UUID；`*` 明确启用全部项目，空值不启用任何项目 |
| `MAGICDOC_HOSTNAME` | Caddy 对外编辑器域名，需要 DNS 与可用 HTTPS |
| `MAGICDOC_EDITOR_URL` | 浏览器访问的编辑器 origin，例如 `https://docs.example.com` |
| `MAGICDOC_INTERNAL_URL` | Go 访问 DocumentServer 的 origin，Compose 为 `http://magicdoc-editor` |
| `MAGICDOC_HOST_URL` | DocumentServer 读取正文及回调 Go 的 origin，Compose 为 `http://server:20080` |
| `MAGICDOC_JWT_SECRET` | 配置、命令及回调签名密钥，至少 32 字符 |
| `MAGICDOC_BRIDGE_SECRET` | 独立服务鉴权与迁移控制密钥，至少 32 字符且与 JWT 密钥不同 |
| `MAGICDOC_IMAGE` | 与构建提交一致的产品镜像；本机为 `magicdoc/editor:local` |
| `MAGICDOC_SAVE_INTERVAL_SECONDS` | Go 定时保存周期，默认 30 秒，范围 1–3600 秒 |
| `MAGICDOC_MAX_DOCUMENT_BYTES` | DOCX 文件大小上限，默认 50 MiB，最大 200 MiB；解压总量另限 200 MiB |

两个密钥由部署环境生成并保管，不放入文档链接或日志。现有 S3 配置必须可写 private bucket。Go 启动时校验配置，创建/打开 Office 文档还会检查 DocumentServer 是否已安装业务鉴权和可靠编辑事件桥接。

确认数据库迁移和所有业务实例已升级后，启用服务：

```sh
docker compose --profile magicdoc up -d server document-server magicdoc-editor caddy
```

`document-server` 保留运行，继续服务 Markdown 和尚未转换的富文本。编辑器使用独立域名，Caddy 阻断示例文件宿主与内部桥接接口；内部 URL 只在服务网络使用。生产版本应固定镜像提交，联合备份 `data/magicdoc/`、业务数据库、私有正文对象和 `magicdoc-postgresql / magicdoc-rabbitmq / magicdoc-redis` 三个命名卷。

命名卷首次创建时会复制镜像已有的内置数据库目录；不要把空主机目录覆盖到 `/var/lib/postgresql`。编辑器固定 hostname，确保队列节点在容器重建后继续使用同一份状态。Hocuspocus 用数据库所有权锁强制单实例，数据库连接失效时停止写入，恢复后需重启该服务。

## 存量转换

先构建转换器，命令在 `server/` 下执行，并加载与部署一致的环境配置。命令需要数据库、private bucket、MagicDoc 和 Hocuspocus 服务权限，单次只处理明确指定的文档。`--apply` 要求目标项目已加入启用列表。当前控制针对单个 Hocuspocus 实例，迁移期间保持该实例独占协作流量并停止滚动替换。

```sh
cd document-server
pnpm install --frozen-lockfile
pnpm build
cd ../server

# 默认检查并转换到临时目录，输出校验报告，不切换文档引擎。
go run ./cmd/migrate-documents --document-id '<文档 UUID>'

# 停止新编辑、排空、备份、校验后切换为 DOCX。
go run ./cmd/migrate-documents --document-id '<文档 UUID>' \
  --collaboration-url http://document-server:20100 --apply
```

相对转换器默认路径为 `../document-server/dist/convert-cli.js`，可用 `--converter` 指定，Node 路径可用 `--node` 指定。Hocuspocus 的 `DOCUMENT_INTERNAL_SECRET` 必须与业务的 `MAGICDOC_BRIDGE_SECRET` 一致。冻结控制不能通过公网代理开放。

报告包含转换器版本、文字、节点数量、资源引用及差异提示；输出可能包含正文，应按文档权限保管。从未打开的空文档在显式应用时初始化并捕获源状态。软删除文档保留，在恢复后再转换。

图片从既有文件存储或受限外链读取，复制到私有迁移资源区并嵌入 DOCX。转换命令将原始图片按内容哈希保留在 `documents/<id>/migration-originals/`，WebP 转换出的兼容 PNG 另行保存。缺失文件、不支持的图片、未知节点/属性和转换文字不一致均阻止该份切换。确认任务状态与校验报告后才处理下一批文档。

## 中断与恢复

应用命令有 10 分钟执行预算，迁移租约为 15 分钟。失败后原文档可能保持冻结，不能为恢复访问而直接改引擎或删任务。租约过期后重复原命令可继续 `quiescing/frozen/converting` 阶段；旧 worker 的结果受任务代次与正文 epoch 限制。

需要取消尚未完成的旧引擎迁移时，在确认租约已过期后执行：

```sh
go run ./cmd/migrate-documents --document-id '<文档 UUID>' \
  --collaboration-url http://document-server:20100 --abort
```

取消会确认已接收变更落盘或源快照一致，递增 epoch，关闭旧内存实例后恢复 Yjs 写入。控制请求绑定任务 ID、fence 和源 epoch，快照对象键包含 worker 代次；过期请求无法替代新 worker 的控制或快照。取消后恢复控制若响应丢失，可重复原 `--abort` 命令。已经切换为 MagicDoc 的文档不能用此命令恢复旧快照；可编辑配置一经签发就可能有未落盘 Office 内容，恢复按设计文档的回退边界执行。

保存回调失败保留旧正文及候选对象，后台按已认证收据重试。编辑器启动期间的命令错误保留原保存请求和序号，后台重试；Go 服务重建后继续使用数据库中的任务。回调下载地址过期但缓存仍存在时，Go 使用房间级服务凭证为同一个 DOCX 产物重新取得下载地址，文件仍须通过原有校验和事务发布；缓存缺失时保留旧版本和恢复状态。最终保存无法确认时房间进入 `recovering`，禁止创建替代房间；恢复原 DocumentServer 数据卷及可用输出后继续处理。不要清理未确认的缓存、迁移源和暂存对象。

## 验证入口

已执行的检查和目标环境待验收项见 [本地验证记录](magicdoc-validation.md)。

```sh
cd server
go test ./internal/application/document ./internal/config ./internal/api/http/client \
  ./internal/httpserver ./internal/objectstore ./internal/infrastructure/filestorage ./internal/store

# 指向隔离 PostgreSQL；测试创建独立 schema 并在结束时清理。
POSTGRES_TEST_DSN='<隔离 PostgreSQL DSN>' \
  go test ./internal/store -run MagicDoc -count=1

cd ../document-server
pnpm test
pnpm build
DOCUMENT_TEST_DSN='<隔离 PostgreSQL DSN>' pnpm test

cd ../client/web
pnpm test
pnpm typecheck
pnpm lint
```

Go 的转换集成测试需要先构建 `document-server/dist/convert-cli.js`。转换器测试检查输出 DOCX XML、编号、复选状态、合并单元格、链接和图片字节；数据库测试检查旧数据回填、活动房间唯一性、禁止破坏性降级及迟到旧引擎写入。

`TestMagicDocBrowserFixture` 是仅在 Go 测试二进制存在的本机夹具，由 `MAGICDOC_BROWSER_FIXTURE_PATH` 显式启用，使用 28080 端口、内存数据库和测试 S3 传输。需独立测试编辑器监听 28084，测试密钥见夹具源码；不要在部署服务启用这些入口。启动 Web 时设置 `TARGET=http://localhost:28080`，用输出的文档 ID 打开页面。夹具提供 alice/bob/viewer 测试身份和禁用 bob 的操作，供双客户端、贡献者与撤权验证。

发布前还应验证：双人真实输入、快捷键和菜单保存、保存期间继续输入、最终关闭与重新打开、存储失败和进程重启、旧配置重放及忽略 `drop` 后继续发编辑。健康检查和页面加载不替代这些验证；目标容量及跨端体验需在实际部署测量。

## 持久隔离环境与联合恢复

[`scripts/magicdoc-qa.py`](../scripts/magicdoc-qa.py) 提供固定名称的本机验收栈，所有入口绑定 loopback。它使用真实 PostgreSQL、MinIO、Hocuspocus 和 MagicDoc；Go 的测试宿主、身份初始化和故障注入接口仅编入测试二进制。当前脚本用于提供 `host.docker.internal` 的 Docker Desktop，本轮在 macOS 验证。需要 Python 3.12+、Go、Node、pnpm 和 Docker，先完成上述转换器及 MagicDoc 镜像构建，再在仓库根目录执行：

```sh
mkdir -p tmp/magicdoc-qa/bin
GOBIN="$PWD/tmp/magicdoc-qa/bin" go install github.com/minio/minio@RELEASE.2024-12-18T13-15-44Z
python3 scripts/magicdoc-qa.py up
```

脚本输出文档 ID；浏览器先打开 `http://localhost:28070/api/client/__magicdoc-test/bootstrap` 设置本机测试 Cookie，再打开 `/documents/document/<id>`。`legacy_id` 是保留 Yjs 正文的样本，`markdown_id` 用于兼容性回归。该 MinIO 版本的生命周期初始化需要旧式 MD5 请求头，由测试代理补齐；正文仍经过实际 S3 SDK 和 MinIO 存储。

```sh
# 在线试转换，检查报告；再冻结、备份并切换指定的旧富文本。
python3 scripts/magicdoc-qa.py migrate '<legacy_id>'
python3 scripts/magicdoc-qa.py migrate '<legacy_id>' --apply

# 完成编辑和保存后，记录身份、元数据和确切文件版本。
python3 scripts/magicdoc-qa.py capture
python3 scripts/magicdoc-qa.py backup tmp/magicdoc-qa-backup
python3 scripts/magicdoc-qa.py restore tmp/magicdoc-qa-backup
python3 scripts/magicdoc-qa.py up
python3 scripts/magicdoc-qa.py verify
python3 scripts/magicdoc-qa.py stop
```

冷备份停止本机写入，保存业务 schema、私有对象、编辑器数据、数据库/队列/Redis 卷和镜像 ID，并逐个记录 SHA-256。恢复校验清单后，只替换固定的 `magicdoc-qa` 资源，恢复原镜像并重新读取保存的确切 revision。业务 schema 整体恢复，避免对消息分区的继承主键逐条执行 `pg_restore --clean`。测试账户和密钥只用于隔离栈，不用于部署配置。

故障注入通过 `POST /api/client/__magicdoc-test/fault?storage=1` 暂停对象写入，`output=1` 暂停回调产物读取，`output=expired` 模拟已认证产物下载地址过期；不带参数恢复正常。`diagnostics` 返回任务和回调处理状态。`tmp/magicdoc-qa/` 保留日志、样本身份和恢复引用，停止栈后重开仍使用原文档。
