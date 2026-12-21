# 文档迁移命令

当前目标是旧 Tiptap/Yjs 富文本与 Markdown 的正文、目录和项目权限迁移。富文本先转 Markdown，再通过 MagicDoc `POST /admin/v1/documents` 创建在线富文本文档；原 Markdown 通过 `/admin/v1/markdown` 保持 Markdown 类型。普通项目各创建一个知识库，项目所有者为库主，关联有效群组获得知识库 editor 授权，并对库内迁移文档设置 admin（可管理）授权；个人文档进入所属用户的“我的文档”。

适用场景：MagicDoc 全新部署，旧 MagicChat 文档尚未绑定远端资源。发现远端绑定时表示来源不符合本次迁移前提，应核对数据；接管已存在的远端文档不属于本次交付范围。

## 数据与权限映射

| 来源                                 | 目标                                               |
| ------------------------------------ | -------------------------------------------------- |
| 有效普通项目                         | 一个知识库，项目名称作为库名                       |
| 项目所有者 `OwnerUserID`             | 知识库所有者，即当前项目模型中的管理员             |
| 项目关联的有效群组                   | 知识库 `group/editor`，文档 `group/admin`；无群项目仅所有者可访问 |
| 个人项目                             | 所属用户的“我的文档”，不额外创建项目目录或知识库   |
| 原目录树                             | 目标根目录下的对应目录树                           |
| 普通项目资源创建者 `CreatedByUserID` | 保留为创建者署名，不额外获得访问权                 |

子目录继承知识库权限；库内迁移文档保持 `inherit`，并为项目关联群组添加直接 `admin`（可管理）授权，使群成员可以编辑、删除和恢复文档。MagicDoc 的群组不能设置为知识库管理员，因此不能直接把知识库 `group/editor` 改成 `group/admin`。个人资源不设置群授权。个人项目存在有效群关联或创建者与所属用户不同会阻塞，不能擅自改变归属或访问范围。用户 UUID 必须对应同一 OIDC issuer 下的 sub，群 UUID 必须对应集成目录的群 ID。群成员变化由目标实时检查，不展开成固定个人授权；后续项目所有者、项目与群关联变更不会由一次性迁移自动同步。

迁移包由 `source.json`（原始正文及来源证据）、`manifest.json`（资源清单、产物摘要、阻塞和转换警告）、`content/`（转换产物）及导入时生成的 `registry.json`（目标映射与回执）组成。历史修订、评论和原始时间不还原为目标原生记录，应随数据库及对象存储备份保留。迁移不要求旧聊天卡片、收藏或旧 UUID 链接继续可用。

## 构建

在仓库根目录执行：

```sh
pnpm --dir tools/document-migration install --frozen-lockfile
pnpm --dir tools/document-migration typecheck
pnpm --dir tools/document-migration test
pnpm --dir tools/document-migration build
cd server
go build -o /tmp/document-migrate ./cmd/document-migrate
```

需要 Node 22 以上、Go，以及服务端 POSTGRES\_\* 和对象存储环境配置。远端管理地址使用 HTTPS；私有 CA 通过 NODE_EXTRA_CA_CERTS 信任，禁止关闭 TLS 校验。HTTP 仅允许回环地址。

## 持久冻结与完成确认

先应用服务端数据库迁移 `00082_document_migration_fence.sql`。该迁移仅安装保护机制，不会自动冻结任何项目。首次冻结前仍需停止编辑器并完成刷盘。

```sh
/tmp/document-migrate freeze \
  --instance 10000000-0000-4000-8000-000000000001 \
  --package /private/migration/package \
  --converter /path/to/MagicChat/tools/document-migration/dist/migrate-cli.js \
  --maintenance-confirmed
```

可加 `--project UUID` 仅冻结一个项目。冻结状态写入数据库，在命令退出或进程崩溃后仍生效，数据库触发器拒绝正文、Yjs 状态、Office 内容与保存会话、远端绑定、项目归属和群关联变更。账号及群成员关系不冻结。冻结会阻止保存回调，所以必须先完成旧会话刷盘，不能用冻结代替刷盘。

导入和内容核验完成，并通过普通账号确认库主、群成员、非成员及退群用户权限后执行：

```sh
/tmp/document-migrate finalize \
  --instance 10000000-0000-4000-8000-000000000001 \
  --package /private/migration/package \
  --converter /path/to/MagicChat/tools/document-migration/dist/migrate-cli.js \
  --admin-url https://10.10.4.141:18085 \
  --maintenance-confirmed --target-maintenance-confirmed --permissions-confirmed
```

finalize 在源锁内重读来源，验证包处于 imported 状态、项目和文档管理授权回执完整、目标归属及正文仍正确，然后在同一数据库事务中把所有包内冻结项目标记 completed。完成结果在数据库提交后才输出。旧文档数据保持不可写，不删除原数据；完成后的项目业务名称、群关联等可继续维护，但这些变化不自动同步 MagicDoc 的独立知识库权限。此后可按维护计划开放目标服务。

尚未发布任何群权限且未完成的失败项目，可在目标副本仍隔离、旧保存任务已收敛的条件下执行 `abort`。参数与 freeze 相同，另需显式 `--project UUID` 和 `--target-maintenance-confirmed`。它只释放该项目的 frozen 状态，不删除或开放暂存副本。默认 import 先校验本地来源与已完成回执，再在任何远端调用前持久记录发布意图；记录意图后即使预检查或网络随后失败，也需恢复同一任务或人工核对，不能自动 abort。已经开始默认导入、处于 imported、留有群授权回执或 completed 的任务拒绝自动 abort，避免新旧双写。不要手动删除已完成的数据库保护记录；迁移回滚也会拒绝删除仍有保护记录的表。

## 导出、检查与导入

先停止旧编辑器及协同写入口，等待 Yjs 刷盘和 Office 保存完成。确认参数表示已执行外部维护措施，本身不会关闭编辑器或建立远端维护锁。来源实例 UUID 必须固定，输出目录必须不存在。

```sh
/tmp/document-migrate export \
  --instance 10000000-0000-4000-8000-000000000001 \
  --package /private/migration/package \
  --converter /path/to/MagicChat/tools/document-migration/dist/migrate-cli.js \
  --maintenance-confirmed

/tmp/document-migrate check \
  --package /private/migration/package \
  --converter /path/to/MagicChat/tools/document-migration/dist/migrate-cli.js

/tmp/document-migrate import \
  --instance 10000000-0000-4000-8000-000000000001 \
  --package /private/migration/package \
  --converter /path/to/MagicChat/tools/document-migration/dist/migrate-cli.js \
  --admin-url https://10.10.4.141:18085 \
  --maintenance-confirmed --target-maintenance-confirmed

/tmp/document-migrate verify \
  --package /private/migration/package \
  --converter /path/to/MagicChat/tools/document-migration/dist/migrate-cli.js \
  --admin-url https://10.10.4.141:18085
```

export 可加 `--project UUID`，import 必须使用相同筛选。import 加 `--stage` 时仅暂存，不发布群授权；默认先导入并核验正文，再对知识库 PUT 完整群组 editor 授权，对普通项目的迁移文档 PUT 群组 admin 授权并保留继承，逐项核对响应、保存授权回执后返回 `imported`。这表示导入及授权写入完成，不等于真实用户鉴权和业务切换验收完成，仍返回 `permissions_verified=false` 和 `user_acceptance_required=true`。完成后重跑不重置已记录授权。旧版已导入的迁移包可在维护窗口内，用相同来源、包目录和目标重跑 import，补齐文档管理授权；无需重新导出或创建资源。文档权限 PUT 会全量替换直接授权，维护前需核对导入后是否有人工授权变更。缺少文档管理授权回执时 finalize 会拒绝完成，提示先重跑 import。

## 内容转换与限制

富文本转换保留可表示的标题、正文、粗斜体、删除线、链接、列表、任务项、引用、代码块及普通表格；合并单元格展开为网格，单元格文字仅保留一次，转换差异记录在 manifest 的 warnings 中。颜色、对齐、尺寸等排版不保留；原始快照保存在私有迁移包。未知节点及缺失图片字节明确阻塞。旧富文本 fileId 图片从临时对象存储读取并校验，内嵌为 data 图片，不依赖旧下载链接；GIF/WebP 转 PNG，GIF 仅保留首帧并记录警告。AVIF 解码未支持时阻塞。内嵌后仍受管理接口 1 MiB 请求限制。DOCX 单文件离线导出仍可使用原 export-cli，不再作为旧富文本批量迁移的中间格式。

管道表格无法保留单元格内代码块的块结构与换行。单元格或表头中直接包含代码块，或经列表、引用等嵌套包含代码块时，导出报告 `table_code_block_not_supported`，保留原始快照并阻止整包导入，需处理该文档后重新导出。表格中的行内代码和表格外的代码块仍可正常转换。

单元格仅支持一个段落中的文本、行内格式和显式换行。标题、列表、引用、水平分隔线、嵌套表格及多个段落等无法保留的块结构报告 `table_block_structure_not_supported`，同样保留原始快照并阻止整包导入，不将块语法当作普通文字写入目标。

外部链接原样保留。已识别的旧文档链接按包内目标映射两阶段回填，支持跨项目和循环引用，不改动代码块或普通文本；旧令牌、查询参数及锚点不复制到新链接。原始 HTML 属性中的旧文档链接和私有资源引用暂不自动改写，预检查明确阻塞，需先转换为可处理的 Markdown 引用或完成资源迁移。包外引用、未识别的旧私有附件地址继续阻塞，不删掉引用后导入。意外远端绑定会作为来源异常报告；Office 原文件仅在实际存在时需单独处理。预检查在任何目标创建前拒绝有阻塞的包。标题超限、会被目标规范化的标题、身份冲突、目录环及源数据缺失同样阻塞。

原 Markdown 按字节摘要核验；富文本通过目标 Markdown 导出核验，解析后比较正文、格式结构、代码、链接和图片目标，允许等价 Markdown 语法规范化，实际内容变化仍报告冲突。

## 维护与权限边界

export/import 运行期间持有 PostgreSQL 全局排他咨询锁及源表 SHARE 锁，有在途写入则 NOWAIT 失败；锁是全库范围，会影响其他项目业务。命令退出释放命令期间的表锁；如已执行 freeze，持久保护继续生效，finalize 后永久阻止旧文档写入。账号和群成员表不锁定，撤权仍需目标实时身份检查。操作者须在整个执行和验收期间维持源及目标维护，避免新旧双写。

import 持锁重读来源并比较导出摘要，变化则拒绝。对已 completed 的项目，还会在任何远端写入前核对数据库保存的目标地址与来源摘要；更换包目录不能绕过该回执，目标或摘要不一致时拒绝导入。群组绑定和状态证据仅涵盖迁移项目关联的群组，相关授权变化会使摘要失效，无关群组变化不影响摘要。registry.json 保存目标 ID、创建请求摘要、授权回执及阶段；稳定幂等键恢复提交后响应丢失。目标正文已有新编辑时报告冲突，不覆盖。权限 PUT 超时只有在已确认目标维护仍有效时才能重试，不能并行修改授权。

迁移包包含私有正文和来源证据，目录 0700、文件 0600，不保存用户登录凭据。相同包目录锁阻止并发写入；进程崩溃留下 .migration-lock 时，先确认旧进程和在途请求结束，再人工移除锁。跨包参数变化导致 409 时停止，不换键重复创建。

尚未实现跨批次统一登记簿、多维护域切换协调、历史评论归档及独立附件迁移。权限验证目前基于 PUT 响应，缺少独立 ACL 读取和真实用户验收；正式开放前需验证群成员、非成员及退群用户，再通过 finalize 确认完成，保持旧源不可写。

目标部署需支持文档 `group/admin` 授权，例如 MagicDoc [8604ca15a29580005163148bad0d50e5727cd01e](https://github.com/chaitin/MagicDoc/tree/8604ca15a29580005163148bad0d50e5727cd01e) 或等价更新；同时需包含 [c7d949639ff7761809c78c6bffddb19ddd0f5098](https://github.com/chaitin/MagicDoc/tree/c7d949639ff7761809c78c6bffddb19ddd0f5098) 或等价更新，以保留同名 Markdown 原标题；旧版自动改名会被元数据核验拒绝。接口以对应版本的[管理员 API](https://github.com/chaitin/MagicDoc/blob/main/docs/admin-api.md)为准。

## 导出与导入失败后的恢复

导出被中断、写盘失败或生成的包不完整时，保留失败目录以便核对，释放磁盘空间或排除故障后，选择一个不存在的新目录重新执行 export；同一目录会拒绝覆盖。不要把半成品目录交给 import，也不要手工补写 manifest。

导入遇到接口超时、429/5xx、响应丢失或本地回执写入失败时，维持目标维护窗口，排除故障后使用相同来源实例、相同包目录和相同目标重新执行 import。已有 registry.json 和稳定幂等键用于找回已提交的创建操作；正文回填会检查目标版本及内容，权限写入重新核对完整授权响应。部分知识库已授权时仍需保持维护，不能提前对外开放。

导入进程崩溃后，如果报 .migration-lock 已存在，先确认旧迁移进程确已退出且远端在途操作已经结束，再只移除该锁目录并重跑。不要删除 registry.json、更换幂等键或重建包来绕过冲突。目标正文出现新编辑或来源摘要变化时应停止核对，不能用反复重试覆盖变化。

## 真实管理服务集成检查

先在隔离 PostgreSQL 数据库上启动独立 MagicDoc admin 进程，再执行以下命令。脚本会创建一次性测试资源；仅用于可整体丢弃的测试数据库，不用于现有部署。

```sh
MAGICDOC_MIGRATION_ISOLATED_ADMIN_URL=http://127.0.0.1:39185 \
  node tools/document-migration/scripts/check-admin-integration.mjs
```

覆盖富文本在线导入、图片、合并表格、个人归属、同名文档、目录层级、循环引用、知识库群组编辑与文档群组管理授权、重复执行及提交后响应丢失的恢复。

## 本地模拟数据验收

```sh
python3 tools/document-migration/scripts/check-local-acceptance.py \
  --magicdoc-source /absolute/path/to/MagicDoc
```

脚本自动创建并清理隔离 PostgreSQL，启动真实 MagicDoc 管理实现，检查迁移资源和模拟普通用户权限（包括群成员删除、恢复迁移文档），再执行完整 Go 命令链。需预先安装工具依赖。测试使用模拟身份服务，不访问现有业务数据。模拟身份服务不验证真实 OIDC 登录及部署账号目录，正式开放前仍需真实账号权限验收。
