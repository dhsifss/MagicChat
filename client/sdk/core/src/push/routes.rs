//! 按账号持久化通知点击。原生宿主只传原始载荷，界面只确认导航结果。
use super::*;
use store::blob;

const RETENTION: i64 = 7 * DAY;
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS push_notifications (
    id TEXT PRIMARY KEY, notification_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL, grant_id TEXT, received_at INTEGER NOT NULL,
    status TEXT NOT NULL, data TEXT NOT NULL
); CREATE INDEX IF NOT EXISTS push_notifications_pending ON push_notifications(status,received_at)";

fn payload(raw: &Value, depth: usize) -> Option<Value> {
    if depth > 4 {
        return None;
    }
    if raw["event"].is_string() {
        return Some(raw.clone());
    }
    if let Some(text) = raw.as_str() {
        if text.len() > 8192 {
            return None;
        }
        return payload(&serde_json::from_str::<Value>(text).ok()?, depth + 1);
    }
    [
        "payload",
        "data",
        "params",
        "action_parameters",
        "selfDefineContentString",
    ]
    .iter()
    .find_map(|key| raw.get(*key).and_then(|value| payload(value, depth + 1)))
}

fn remote(data: &Value) -> Option<(String, String)> {
    if !matches!(
        data["event"].as_str(),
        Some("message.created" | "message_created")
    ) {
        return None;
    }
    let grant = uuid(data["grant_id"].as_str()?.trim()).ok()?;
    let token = data["route_token"].as_str()?.trim();
    if !(32..=4096).contains(&token.len())
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    {
        return None;
    }
    Some((grant, token.into()))
}

impl Client {
    async fn init_push_routes(&self) -> Result<()> {
        if !self.push_routes_initialized.get() {
            // 宿主统一执行内核 SQL；功能表兼容已有 SQLite v5。
            for query in SCHEMA.split(';').filter(|s| !s.trim().is_empty()) {
                self.db(vec![sql(query, json!([]))], true).await?;
            }
            self.push_routes_initialized.set(true);
        }
        self.db(vec![
            sql("DELETE FROM push_notifications WHERE received_at<=?",json!([self.now.get()-RETENTION])),
            sql("DELETE FROM push_notifications WHERE id IN (SELECT id FROM push_notifications WHERE status='pending' ORDER BY received_at DESC,rowid DESC LIMIT -1 OFFSET 20)",json!([])),
            sql("DELETE FROM push_notifications WHERE id IN (SELECT id FROM push_notifications WHERE status!='pending' ORDER BY received_at DESC,rowid DESC LIMIT -1 OFFSET 128)",json!([])),
        ],true).await?;
        Ok(())
    }
    async fn receive_push_notification(&self, data: &Value, received: i64) -> Result<bool> {
        let Some(parsed) = payload(data, 0) else {
            return Ok(false);
        };
        let data = &parsed;
        if let Some((grant, token)) = remote(data) {
            let state = self.push_state().await?;
            if state.is_null()
                || state["grantId"] != grant
                || state["status"] == "pending_revocation"
            {
                return Ok(false);
            }
            if received <= self.now.get() - RETENTION {
                return Ok(true);
            }
            if received > self.now.get() + 300_000 {
                return Err("invalid_notification_time".into());
            }
            let key = format!("remote:{grant}:{token}");
            if !self
                .rows(
                    "SELECT id FROM push_notifications WHERE notification_key=?",
                    json!([key]),
                )
                .await?
                .is_empty()
            {
                return Ok(true);
            }
            let generated = self.io("uuid", Value::Null).await?;
            let uid = uuid(generated.as_str().ok_or("invalid_id")?)?;
            self.db(
                vec![sql(
                    "INSERT INTO push_notifications VALUES(?,?,?,?,?,'pending',?)",
                    json!([
                        uid,
                        key,
                        "remote",
                        grant,
                        received,
                        json!({"grantId":grant,"routeToken":token}).to_string()
                    ]),
                )],
                true,
            )
            .await?;
            self.emit("push.routes.changed", Value::Null);
            return Ok(true);
        }
        if data["event"] != "magicchat.local.message" {
            return Ok(false);
        }
        let Ok(uid) = id(data, "notification_id") else {
            return Ok(false);
        };
        let rows = self
            .rows(
                "SELECT status FROM push_notifications WHERE id=? AND kind='local'",
                json!([uid]),
            )
            .await?;
        let Some(row) = rows.first() else {
            return Ok(false);
        };
        if row["status"] == "issued" {
            self.db(
                vec![sql(
                    "UPDATE push_notifications SET status='pending' WHERE id=?",
                    json!([uid]),
                )],
                true,
            )
            .await?;
            self.emit("push.routes.changed", Value::Null);
        }
        Ok(true)
    }
    async fn consume_push_route(&self, uid: &str) -> Result<()> {
        self.db(
            vec![sql(
                "UPDATE push_notifications SET status='consumed' WHERE id=?",
                json!([uid]),
            )],
            true,
        )
        .await?;
        self.emit("push.routes.changed", Value::Null);
        Ok(())
    }
    async fn resolve_push_route(&self, a: &Value) -> Result {
        let _guard = self.push_lock.lock().await;
        let state = self.push_state().await?;
        if state.is_null()
            || state["status"] == "pending_revocation"
            || a["grantId"] != state["grantId"]
        {
            return Err("push_grant_mismatch".into());
        }
        let token = text(a, "routeToken")?;
        let route = self
            .http(
                "POST",
                "/push/routes/resolve",
                json!({"route_token":token}),
                HIGH,
            )
            .await?;
        Ok(
            json!({"conversationId":id(&route,"conversation_id")?,"messageId":id(&route,"message_id")?}),
        )
    }
    async fn next_push_route(&self) -> Result {
        loop {
            let rows = self.rows("SELECT id,kind,grant_id,data,received_at FROM push_notifications WHERE status='pending' ORDER BY received_at,rowid LIMIT 1",json!([])).await?;
            let Some(row) = rows.first() else {
                return Ok(Value::Null);
            };
            let uid = text(row, "id")?;
            let data = decode(row)?;
            let route = if row["kind"] == "local" {
                // 本地通知只能指向本账号已经发出的不透明引用，且交付时再次检查本地可见性。
                let cid = id(&data, "conversationId")?;
                let _permit = self.writer().await;
                let valid = if let Ok(state) = self.state(&cid) {
                    let floor = seq(&state["history_visible_from_seq"])?;
                    let mid = id(&data, "messageId")?;
                    state["hidden"] != true && !self.rows("SELECT local_id FROM messages WHERE id=? AND conversation_id=? AND revoked=0 AND seq>=?",json!([blob(&mid),blob(&cid),floor])).await?.is_empty()
                } else {
                    false
                };
                if !valid {
                    self.consume_push_route(&uid).await?;
                    continue;
                }
                data
            } else {
                let state = self.push_state().await?;
                if state.is_null()
                    || state["grantId"] != row["grant_id"]
                    || state["status"] == "pending_revocation"
                {
                    self.consume_push_route(&uid).await?;
                    continue;
                }
                match self.resolve_push_route(&data).await {
                    Ok(route) => route,
                    Err(code)
                        if matches!(
                            code.as_str(),
                            "route_not_found"
                                | "not_found"
                                | "push_grant_mismatch"
                                | "forbidden"
                                | "access_denied"
                        ) =>
                    {
                        self.consume_push_route(&uid).await?;
                        continue;
                    }
                    Err(code) => return Err(code),
                }
            };
            // HTTP 等待期间可能换过授权；最终交付仍绑定原来的账号和授权。
            if !self.ready.get() || self.push_released.get() {
                return Err("closed".into());
            }
            if row["received_at"].as_i64().unwrap_or(0) <= self.now.get() - RETENTION {
                self.consume_push_route(&uid).await?;
                continue;
            }
            if row["kind"] == "remote" {
                let state = self.push_state().await?;
                if state["grantId"] != row["grant_id"] || state["status"] == "pending_revocation" {
                    self.consume_push_route(&uid).await?;
                    continue;
                }
            }
            return Ok(
                json!({"id":uid,"conversationId":id(&route,"conversationId")?,"messageId":id(&route,"messageId")?}),
            );
        }
    }
    fn retry_push_routes(&self) {
        if self.push_route_retry_scheduled.replace(true) {
            return;
        }
        let attempt = self.push_route_retry_attempt.get();
        self.push_route_retry_attempt.set(attempt.saturating_add(1));
        let c = self.clone();
        self.spawn(async move {
            let result = c
                .io(
                    "delay",
                    json!([5000, 30000, 120000, 300000][attempt.min(3)]),
                )
                .await;
            c.push_route_retry_scheduled.set(false);
            if result.is_ok() && c.ready.get() && !c.push_released.get() {
                c.emit("push.routes.changed", Value::Null)
            }
        });
    }
    pub(super) async fn push_route_command(&self, op: &str, a: &Value) -> Result {
        let _guard = self.push_routes_lock.lock().await;
        if self.push_released.get() {
            return Err("closed".into());
        }
        self.init_push_routes().await?;
        let result = match op {
            "push.receive" => {
                if a["data"].to_string().len() > 128 * 1024 {
                    return Err("invalid_notification".into());
                }
                let received = a
                    .get("receivedAt")
                    .map(seq)
                    .transpose()?
                    .unwrap_or(self.now.get());
                let handled = self.receive_push_notification(&a["data"], received).await?;
                self.init_push_routes().await?;
                Ok(json!({"handled":handled}))
            }
            "push.nextRoute" => {
                let result = self.next_push_route().await;
                // 结果交付并不代表界面已完成导航；未确认的记录由 core 定时唤醒。
                if result.as_ref().err().is_some_and(|code| retryable(code))
                    || result.as_ref().is_ok_and(|value| !value.is_null())
                {
                    self.retry_push_routes()
                } else {
                    self.push_route_retry_attempt.set(0)
                }
                result
            }
            "push.acknowledge" => {
                self.consume_push_route(&id(a, "id")?).await?;
                self.push_route_retry_attempt.set(0);
                Ok(Value::Null)
            }
            "push.localData" => {
                let cid = id(a, "conversationId")?;
                let mid = id(a, "messageId")?;
                let generated = self.io("uuid", Value::Null).await?;
                let uid = uuid(generated.as_str().ok_or("invalid_id")?)?;
                let _permit = self.writer().await;
                let state = self.state(&cid)?;
                if state["muted"] == true || state["hidden"] == true || state["archived"] == true {
                    return Err("notification_unavailable".into());
                }
                let floor = seq(&state["history_visible_from_seq"])?;
                if self.rows("SELECT local_id FROM messages WHERE id=? AND conversation_id=? AND revoked=0 AND seq>=?",json!([blob(&mid),blob(&cid),floor])).await?.is_empty() { return Err("message_unavailable".into()) }
                self.db(
                    vec![sql(
                        "INSERT INTO push_notifications VALUES(?,?,'local',NULL,?,'issued',?)",
                        json!([
                            uid,
                            format!("local:{uid}"),
                            self.now.get(),
                            json!({"conversationId":cid,"messageId":mid}).to_string()
                        ]),
                    )],
                    true,
                )
                .await?;
                self.init_push_routes().await?;
                Ok(json!({"event":"magicchat.local.message","notification_id":uid}))
            }
            "push.importLegacyNotifications" => {
                let raw = a["json"].as_str().ok_or("invalid_notifications")?;
                if raw.len() > 128 * 1024 {
                    return Err("invalid_notifications".into());
                }
                let legacy: Value =
                    serde_json::from_str(raw).map_err(|_| "invalid_notifications")?;
                let entries = if let Some(v) = legacy.as_array() {
                    v.clone()
                } else if legacy.is_object() {
                    vec![legacy]
                } else {
                    return Err("invalid_notifications".into());
                };
                let mut remaining = Vec::new();
                for entry in entries {
                    let date = self
                        .rows(
                            "SELECT CAST(strftime('%s',?) AS INTEGER)*1000 AS value",
                            json!([entry["receivedAt"]]),
                        )
                        .await?;
                    let received = date.first().and_then(|v| v["value"].as_i64()).unwrap_or(0);
                    if received <= self.now.get() - RETENTION {
                        continue;
                    }
                    let data = json!({"event":"message.created","grant_id":entry["grantId"],"route_token":entry["routeToken"]});
                    if !self.receive_push_notification(&data, received).await? {
                        remaining.push(entry)
                    }
                }
                self.init_push_routes().await?;
                Ok(
                    json!({"remainingJson": if remaining.is_empty() { Value::Null } else { json!(json!(remaining).to_string()) }}),
                )
            }
            _ => Err("unknown_command".into()),
        };
        result
    }
}
