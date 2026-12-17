# OIDC 用户委托部署与验证

提供方已实现独立委托配置、授权码事务内快照、DPoP Token Exchange、委托用途 JWT/JWKS、五秒在线检查、群成员上下文检查和单令牌/单目标撤销。委托默认关闭。协议和授权边界见 [设计文档](oidc-service-delegation.md)。目标 API 的 DPoP、防重放、租约缓存、路由 scope、资源 ACL 和有限执行超时需要在接入部署独立完成；提供方测试通过不代表业务接入验收完成。

## 初始化与启用

执行正常 PostgreSQL 迁移至 `00080_service_delegation.sql`。迁移为存量 OIDC 客户端生成实例 UUID 和凭据版本，保留已有协议 generation 和授权记录；新登记由管理服务生成这些只读字段。

管理员通过原 OIDC 页面登记来源与目标，再配置来源 DPoP 指纹、单目标 audience、业务 scopes 和定向用户批准。用户名单默认为空；全部启用用户必须显式选择。Secret 重置或停用会退休来源旧公钥，需要批准新公钥。普通客户端编辑保留实例和凭据版本；同名重建须明确重新批准，受影响目标和策略先保存为关闭状态。全局关闭及保存关闭状态允许保留已停用用户的批准名单、空活动密钥列表和原有边开关，无需先修复启用前提；配置格式、双版本、密钥归属和退休不可恢复等约束仍有效。重新启用时重新校验用户和活动密钥，旧来源快照不会恢复。

交换与撤销只使用 PostgreSQL 防重放。在启用调用边前，运维必须验证固定主库、已确认写入的持久性、单写入方隔离与复制/选主策略。应用不会自动认可另一个主库或重建后的重放表。

设置 `MAGICCHAT_DELEGATION_REPLAY_READY_FILE` 指向运维管理的持久化 readiness 文件。相同 verifier 的所有副本必须共享此文件及其 `.fault` 标记，并验证共享文件可见性、写入和持久性。普通实例重启不得重建、删除或覆盖这些文件。原登录、刷新和普通检查无需此文件。

容器部署通过独立 Compose override 注入，预先为运行身份准备可写、持久化的共享目录；空目录不会自动批准存储：

```yaml
services:
  server:
    environment:
      MAGICCHAT_DELEGATION_REPLAY_READY_FILE: /app/data/delegation/replay.ready
    volumes:
      - /srv/magicchat-delegation:/app/data/delegation
```

多主机部署需要提供已验证的共享文件可见性和持久性；不能把每台机器的同名本地目录当作共享故障锁。

固定数据库连接和 `search_path`，通过 libpq 环境或 `PGSERVICE` 配置 `psql`。应用数据库角色需能执行 `pg_control_system()`；按部署授予该函数执行权限，无需为此给应用超级用户权限。由管理员预先创建持久化目录，在完成存储验收后运行：

```sh
PGSERVICE=magicchat python3 scripts/delegation-replay-ready.py \
  --issuer https://chat.example \
  --output /srv/magicchat-delegation/replay.ready \
  --verified-deployment
```

应用与脚本必须访问相同数据库和 schema。文件固定 issuer、数据库系统标识、主库地址/端口、启动时间、数据库、schema 和重放表 OID。应用每次证明消费均核验它，主库重启或替换需要人工恢复；脚本拒绝覆盖已有 readiness 或故障标记。文件缺失时交换与委托撤销返回可重试 503。

入口应配置可信 HTTPS origin，剥离外部 Forwarded/X-Forwarded-* 并禁止绕过代理。证明 URL 使用部署 issuer 和固定端点路径，不信任请求 Host。保留原登录/刷新与检查的连接预算，在入口部署限流。

## 配额与清理

以下环境变量提供单进程入口和已认证来源的初始保护，集群总预算仍由部署入口控制。数值是可调整的保护默认值，不构成容量承诺。

| 环境变量 | 默认 | 含义 |
| --- | --- | --- |
| `MAGICCHAT_DELEGATION_ENTRY_RATE` | 100 | 每秒进入委托认证的请求，突发为两倍 |
| `MAGICCHAT_DELEGATION_CLIENT_RATE` | 10 | 每来源实例每秒预检，突发为两倍 |
| `MAGICCHAT_DELEGATION_GRANT_RATE` | 5 | 每来源授权/目标每秒交换，突发为两倍 |
| `MAGICCHAT_DELEGATION_MAX_TOKENS` | 256 | 每目标授权的未过期、未撤销 Token 数上限 |

验证证明、nonce 挑战和失败业务均计费；防重放记录不会因后续业务事务回滚而删除。原 OIDC worker 每两秒尝试有界清理：重放记录保留至少 90 秒；来源、目标撤销和 Token 核验事实保留至来源绝对截止后十分钟，并确认不存在仍未过期的关联 Token。公钥指纹归属历史永久保留。

管理保存不推进 OIDC version；委托管理版本独立递增，提交时同时检查两个版本。正常委托密钥轮换使用原管理轮换路径，JSON 增加 `purpose: "delegation"`。省略 purpose 保持原签名用途。紧急泄露可同时提交 `compromised_kid`：撤出该委托公钥，生成新密钥并推进激活版本，历史来源绑定不再续租。两种公钥用途完全隔离，关闭功能后仍能只读获取保留的公钥。

## 存储故障与人工恢复

防重放事务异常、提交结果未知、数据库身份变化或主库进入恢复状态时，请求失败并写入持久化 `.fault`。故障锁不会随连接恢复、新 Manager 或进程重启解除。文件不可写时会尝试撤去 readiness；部署必须验证运行身份对目录和故障标记具有可靠的读写与持久化能力。

发生上述情况后，由运维统一停止该 verifier 的全部副本收请求，隔离旧写入方，并核验数据库提交历史与可靠时间。无法证明重放历史完整时，从所有验证副本停收且旧方被隔离起至少等待 90 秒。任一副本未停收、再次切换或时间不可靠，都必须继续关闭并重新计时。

恢复时保持全部副本停收，核对存储与时间，人工归档故障/readiness 文件，再重新运行上述脚本固定当前数据库。故障进程内同样保持锁定，因此在全副本停收条件下重启验证进程并统一恢复。不能只清理某一副本的本地状态或通过健康检查自动恢复。

如果授权、策略、实例、密钥登记发生历史回退，90 秒等待不足以恢复授权安全。保持委托关闭，完成数据核验后，通过委托配置先保存关闭状态、再启用来推进激活版本，并要求所有来源建立新的标准 OIDC 授权。迁移 Down 会拒绝删除委托安全历史，应保留数据库版本并只回退应用代码。保留旧表、指纹归属与安全版本；回退代码前先关闭调用边，等待原五秒租约耗尽，再按路由有限执行超时排空在途操作。

## 验证范围

仓库自动测试覆盖原 OIDC 回归、严格管理模式与双版本、实例重建及重新批准、密钥退休、签名用途隔离和轮换、快照收缩、DPoP/nonce、真实 PostgreSQL 交换与刷新、双向交换与管理保存并发、跨 Manager 重放唯一性、单令牌/单目标撤销、源授权撤销、新凭据清理过期历史、历史清理和 HTTP 检查。故障测试包括锁等待下快照局部回滚、连接终止导致原授权失败，以及重放写入失败后的持久化故障锁。

本地 PostgreSQL 测试使用隔离 schema；默认测试使用 SQLite 验证业务与协议边界。运行真实存储测试：

```sh
cd server
POSTGRES_TEST_DSN='<专用测试 PostgreSQL DSN>' go test ./internal/application/oidcprovider -run TestDelegation -count=1
```

上线前仍须用获准账号和资源完成真实目标 API、ACL、目标重放及租约缓存、超时与幂等、固定拓扑故障恢复，以及最多 100 用户/两个目标的容量验收。记录部署版本、实例、issuer/audience、负载、p95/p99、原登录/刷新影响与未测边界；不保存凭据或完整流量。
