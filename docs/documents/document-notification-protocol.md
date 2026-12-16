# 文档通知反向权限校验

这是 MagicChat 已实现的通知校验协议。MagicDoc 的公开交付清单只要求反查，没有定义具体认证和响应；其部署需实现本协议或双方约定适配后，才能配置启用。MagicChat 不修改 MagicDoc 服务。

## 配置与身份

在 OIDC 客户端配置 `document_access_check_uri`，值为 MagicDoc 后端受限接口的精确 HTTP/HTTPS URL，例如 `https://docs.example/integrations/magicchat/document-access/check`。路径是示例，不表示 MagicDoc 已部署该路由。该地址由管理员登记并与此客户端绑定，可使用独立的内网服务端 origin；不必为后端接口增加浏览器登录回调。地址无凭据、通配符、查询或片段；HTTP 客户端超时 2 秒，不跟随任何重定向，响应最多 16 KiB。

`integration_id` 等于 OIDC Client ID。MagicChat 继续只保存 Client Secret 摘要；反向认证复用当前 OIDC RSA 签名密钥，不需要恢复 Client Secret 或配置第二份共享密钥。

## 请求认证

主站 POST JSON，`Authorization: Bearer <assertion>` 为专用 RS256 JWT：

| 字段 | 值与校验 |
| --- | --- |
| 头 typ | 精确为 `magicchat-document-check+jwt` |
| 头 alg / kid | RS256；按已绑定 issuer 的 JWKS 选择当前有效公钥 |
| iss | 已绑定 MagicChat issuer，禁止根据任意请求动态发现 issuer |
| sub | 已登记的 OIDC Client ID，与请求 integration_id 相同 |
| aud | 精确为已配置的反查接口 URL |
| iat / exp | 当前时间 / 30 秒后；检查有效期及合理时钟偏差 |
| jti | 随机唯一 ID；接入方保留至 exp 的重放记录 |
| scope | 精确为 `documents.notifications.check` |
| request_hash | 原始 HTTP JSON 正文字节的 SHA-256 小写十六进制摘要 |
| request_digest | 下述规范化操作摘要，与正文同名值一致 |

不能用 ID Token、用户 Access Token 或客户端自己签名的 JWT 代替该断言。不要记录断言或 Authorization。原始正文 hash 绑定主体、sid 和完整目标集，不能只校验资源 ID。

## 请求与响应

```json
{
  "integration_id": "magicdoc",
  "subject": "用户UUID",
  "sid": "该客户端的OIDC-sid",
  "resource_id": "d1",
  "operation_key": "share-01",
  "targets": [{"type":"group","id":"群聊UUID"}],
  "request_digest": "规范化操作的SHA-256摘要"
}
```

操作者来自已验证的用户委托。`request_digest` 由 MagicChat 对客户端、资源、操作键和排序去重后的完整目标集计算并签名；MagicDoc 无需复现主站 JSON 编码，只需原样回显并校验整个正文的 `request_hash`。

MagicDoc 应在自己的权威状态下确认：文档存在、属于此集成；操作者有通知/分享资格；完整目标集的文档授权已经提交且仍有效。不能因收到此请求新增 ACL，不接受通知卡片作为正文访问依据。

允许时返回 HTTP 200：

```json
{
  "allowed": true,
  "title": "需求说明",
  "format": "document",
  "valid_until": "2026-12-16T10:00:04Z",
  "request_digest": "请求中的摘要"
}
```

`format` 可取 `document`、`markdown`、`spreadsheet`、`presentation`、`pdf`、`diagram`。标题须为非空 UTF-8，最多 500 字符，无控制字符。响应不增加任意打开 URL。

无权时返回 HTTP 200、`allowed:false` 并回显摘要。故障使用 5xx。拒绝、超时、非 200、未知/缺失格式、摘要不符或过期均不能发送。主站对响应严格解析，不接受未知字段或尾随 JSON。

`valid_until` 来自 MagicDoc 权限检查的截止时间，采用 UTC RFC3339；主站再收紧到本次反查开始后最多 5 秒，在发送前及结果提交前检查。缓存命中不得重新延长旧许可。反查结果只用于这次消息发送，不给收件人授予读写权限。

主站 HTTP 路由先在短事务中验证委托并预留操作，提交后释放数据库连接，再执行反查；接着在新的事务中重新验证当前委托与配置、加锁去重并写入消息。反查期间可回调 sessions/check 或 memberships/check，不会因持有主站连接而争用同一连接池。单连接池回归同时覆盖新旧请求及反查中途退出，配额只计算一次。

## 重试和打开

MagicDoc 的通知任务在 ACL 提交后使用同一 operation_key 调用批量通知，按 results 展示发送与失败状态。永久失败要重新发起用户操作才能使用新键；临时失败等待 retry_after 后原样重试。委托失效暂停任务，不能切成服务 Token 冒充用户。

主站只对临时失败目标重发，之前成功的目标复用原消息 ID；完整目标集改变返回 409。回执保存至少 30 天，跨实例和重启有效。

卡片 URL 为主站相对路径 `/documents/external/{client_id}/{resource_id}`。三端先验证该客户端的登记回调仍对应当前文档模块，再进入其 `/studio/docs/{resource_id}`。正文、协作、历史、下载和导出由 MagicDoc 重新鉴权。转发、撤回或删除卡片均不改变 ACL。

会话及群关系的短租约不能延长此通知许可，通知许可也不能代替 `sessions/check`、`memberships/check` 或编辑器持续撤权。当前以单 issuer 的单实例组织为边界，不提供跨企业或访客文档授权。
