//! 厂商令牌来自宿主；账号绑定、续期、重试状态和服务端协议只在内核维护。
use super::*;
use store::{decode, sql};

mod routes;
mod settings;

const DAY: i64 = 86_400_000;

pub(crate) fn registrations(a: &Value) -> Result<Value> {
    let platform = text(a, "platform")?;
    if !matches!(platform.as_str(), "android" | "ios") {
        return Err("invalid_platform".into());
    }
    uuid(&text(a, "installationId")?)?;
    let client = text(a, "clientId")?;
    if client.len() > 255
        || !client
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err("invalid_clientId".into());
    }
    let mut providers = HashSet::new();
    let mut rows = array(&a["registrations"])
        .map_err(|_| "invalid_registrations")?
        .clone();
    for row in &rows {
        let provider = text(row, "provider")?;
        let token = text(row, "token")?;
        if token.len() > 4096 || token.trim() != token || !providers.insert(provider.clone()) {
            return Err("invalid_registrations".into());
        }
        if platform == "ios" {
            if provider != "apns"
                || !matches!(
                    row["environment"].as_str(),
                    Some("development" | "production")
                )
            {
                return Err("invalid_registrations".into());
            }
        } else if !matches!(
            provider.as_str(),
            "fcm"
                | "huawei_hms"
                | "honor_push"
                | "xiaomi_push"
                | "oppo_push"
                | "vivo_push"
                | "meizu_push"
        ) || !row["environment"].is_null()
        {
            return Err("invalid_registrations".into());
        }
    }
    rows.sort_by(|a, b| a["provider"].as_str().cmp(&b["provider"].as_str()));
    Ok(json!(rows))
}

impl Client {
    pub(crate) async fn push_command(&self, op: &str, a: &Value) -> Result {
        if matches!(
            op,
            "push.receive"
                | "push.nextRoute"
                | "push.acknowledge"
                | "push.localData"
                | "push.importLegacyNotifications"
        ) {
            return self.push_route_command(op, a).await;
        }
        if op.starts_with("push.preferences.") || op == "push.deliveryStatus" {
            return self.push_settings(op, a).await;
        }
        if op == "push.provideDevice" {
            let request = seq(&a["requestId"])? as u64;
            let mut pending = self.push_device_request.borrow_mut();
            let accepted =
                !self.push_released.get() && pending.as_ref().is_some_and(|(id, _)| *id == request);
            return Ok(json!(
                accepted && pending.take().unwrap().1.send(a["device"].clone()).is_ok()
            ));
        }
        let scheduled = matches!(op, "push.synchronize" | "push.revoke");
        let epoch = if scheduled {
            self.begin_push()
        } else {
            self.push_epoch.get()
        };
        let result = self.push_at(op, a, scheduled.then_some(epoch)).await;
        if scheduled {
            self.retry_push(op, a, result.clone(), epoch);
        }
        result
    }

    fn begin_push(&self) -> u64 {
        self.push_touched.set(true);
        let epoch = self.push_epoch.get() + 1;
        self.push_epoch.set(epoch);
        self.push_device_request.borrow_mut().take();
        epoch
    }

    pub(crate) async fn restore_push(&self) -> Result<()> {
        if self
            .rows(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='push_registration'",
                json!([]),
            )
            .await?
            .is_empty()
            || self.push_state().await?["status"] != "pending_revocation"
        {
            return Ok(());
        }
        let epoch = self.begin_push();
        let c = self.clone();
        self.spawn(async move {
            let result = c.push_at("push.revoke", &Value::Null, Some(epoch)).await;
            if c.push_epoch.get() == epoch && !c.push_released.get() {
                c.push_outcome(&result);
                c.retry_push("push.revoke", &Value::Null, result, epoch);
            }
        });
        Ok(())
    }

    fn push_outcome(&self, result: &Result) {
        match result {
            Ok(value) => self.emit("push.changed", public_state(value)),
            Err(code) => self.emit("push.failed", json!({"code":code})),
        }
    }

    async fn refresh_push_device(&self) -> Result {
        use futures::future::{select, Either};
        let request = self.push_device_sequence.get() + 1;
        self.push_device_sequence.set(request);
        let (send, receive) = oneshot::channel();
        *self.push_device_request.borrow_mut() = Some((request, send));
        self.emit("push.device.requested", json!({"requestId":request}));
        let result = match select(receive, Box::pin(self.io("delay", json!(15_000)))).await {
            Either::Left((Ok(device), _)) => Ok(device),
            _ => Err("push_device_token_unavailable".into()),
        };
        let mut pending = self.push_device_request.borrow_mut();
        if pending.as_ref().is_some_and(|(id, _)| *id == request) {
            pending.take();
        }
        result
    }

    fn retry_push(&self, op: &str, a: &Value, result: Result, epoch: u64) {
        if !self.push_released.get() && self.push_epoch.get() == epoch {
            let c = self.clone();
            let mut args = a.clone();
            let op = op.to_owned();
            let mut outcome = result.clone();
            self.spawn(async move {
                let mut attempt = 0usize;
                loop {
                    if c.push_epoch.get() != epoch || c.push_released.get() {
                        break;
                    }
                    let complete = outcome
                        .as_ref()
                        .is_ok_and(|v| v["tokensUnavailable"] != true);
                    if op == "push.revoke" && complete {
                        break;
                    }
                    if outcome.as_ref().err().is_some_and(|code| !retryable(code)) {
                        break;
                    }
                    let delay = if complete {
                        12 * 60 * 60 * 1000
                    } else {
                        [5000, 30000, 120000, 300000][attempt.min(3)]
                    };
                    if c.io("delay", json!(delay)).await.is_err()
                        || c.push_epoch.get() != epoch
                        || c.push_released.get()
                    {
                        break;
                    }
                    if op == "push.synchronize"
                        && (outcome
                            .as_ref()
                            .is_ok_and(|v| v["tokensUnavailable"] == true)
                            || outcome
                                .as_ref()
                                .err()
                                .is_some_and(|code| code == "push_device_token_unavailable"))
                    {
                        match c.refresh_push_device().await {
                            Ok(device) => args = device,
                            Err(code) => {
                                outcome = Err(code);
                                attempt += 1;
                                continue;
                            }
                        }
                    }
                    outcome = c.push_at(&op, &args, Some(epoch)).await;
                    if c.push_epoch.get() != epoch || c.push_released.get() {
                        break;
                    }
                    c.push_outcome(&outcome);
                    attempt += 1;
                }
            });
        }
    }

    async fn push_state(&self) -> Result {
        // 独立功能表可在旧版 SDK 数据库上打开；不修改既有数据库版本语义。
        self.db(vec![sql("CREATE TABLE IF NOT EXISTS push_registration (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)", json!([]))], true).await?;
        self.rows("SELECT data FROM push_registration WHERE id=1", json!([]))
            .await?
            .first()
            .map(decode)
            .unwrap_or(Ok(Value::Null))
    }
    async fn save_push(&self, value: &Value) -> Result<()> {
        self.db(
            vec![sql(
                "INSERT OR REPLACE INTO push_registration VALUES(1,?)",
                json!([value.to_string()]),
            )],
            true,
        )
        .await?;
        Ok(())
    }
    async fn revoke_push(&self, state: &mut Value) -> Result<()> {
        if state.is_null() {
            return Ok(());
        }
        state["status"] = json!("pending_revocation");
        self.save_push(state).await?;
        let path = format!("/push/grants/{}/revoke", text(state, "installationId")?);
        self.http("POST", &path, json!({"grant_id":state["grantId"]}), HIGH)
            .await?;
        self.db(
            vec![sql("DELETE FROM push_registration WHERE id=1", json!([]))],
            true,
        )
        .await?;
        *state = Value::Null;
        Ok(())
    }
    pub(crate) async fn push(&self, op: &str, a: &Value) -> Result {
        self.push_at(op, a, None).await
    }
    async fn push_at(&self, op: &str, a: &Value, epoch: Option<u64>) -> Result {
        let _guard = self.push_lock.lock().await;
        if epoch.is_some_and(|epoch| self.push_epoch.get() != epoch || self.push_released.get()) {
            return Err("closed".into());
        }
        let mut state = self.push_state().await?;
        match op {
            "push.current" => return Ok(public_state(&state)),
            "push.revoke" => {
                self.revoke_push(&mut state).await?;
                return Ok(Value::Null);
            }
            "push.synchronize" => {}
            _ => return Err("unknown_command".into()),
        }
        if self.push_released.get() {
            return Err("closed".into());
        }
        let rows = registrations(a)?;
        let mut tokens = a.get("handoffTokens").cloned().unwrap_or(json!([]));
        let mut handoff = if self.push_handoff_available.get() {
            self.io("push_handoff", json!({})).await?
        } else {
            json!({})
        };
        if !handoff.is_object() {
            return Err("storage".into());
        }
        let installation = text(a, "installationId")?;
        if let Some(entry) = handoff.get(&installation) {
            let token = &entry["token"];
            if !valid_handoff(token) {
                return Err("storage".into());
            }
            if let Some(list) = tokens.as_array_mut() {
                if state["grantId"] != entry["grantId"] && !list.contains(token) {
                    list.push(token.clone())
                }
            }
        }
        if array(&tokens)?.len() > 10 || array(&tokens)?.iter().any(|t| !valid_handoff(t)) {
            return Err("invalid_handoffTokens".into());
        }
        let mut device = json!({"installationId":a["installationId"],"clientId":a["clientId"],"platform":a["platform"],"registrations":rows,
            "manufacturer":a["manufacturer"].as_str().unwrap_or(""),"model":a["model"].as_str().unwrap_or("")});
        let changed = !state.is_null()
            && (state["device"]["installationId"] != device["installationId"]
                || state["device"]["platform"] != device["platform"]
                || state["device"]["clientId"] != device["clientId"]);
        if !state.is_null() && (changed || state["status"] == "pending_revocation") {
            self.revoke_push(&mut state).await?;
        }
        // 临时取不到某个已登记的 Token 时保留旧端点，并要求宿主再次读取。
        let mut incomplete = rows.as_array().unwrap().is_empty();
        if !changed && state["device"]["registrations"].is_array() {
            let configured = a["configuredProviders"].as_array();
            let unsupported = a["unsupportedProviders"].as_array();
            let mut effective = rows.as_array().unwrap().clone();
            for cached in state["device"]["registrations"].as_array().unwrap() {
                if effective
                    .iter()
                    .any(|r| r["provider"] == cached["provider"])
                {
                    continue;
                }
                if configured.is_some_and(|v| !v.contains(&cached["provider"]))
                    || unsupported.is_some_and(|v| v.contains(&cached["provider"]))
                {
                    continue;
                }
                effective.push(cached.clone());
                incomplete = true;
            }
            effective.sort_by(|a, b| a["provider"].as_str().cmp(&b["provider"].as_str()));
            device["registrations"] = json!(effective);
        }
        if device["registrations"].as_array().unwrap().is_empty() {
            if a["configuredProviders"]
                .as_array()
                .is_some_and(|providers| {
                    providers.iter().all(|v| {
                        a["unsupportedProviders"]
                            .as_array()
                            .is_some_and(|unsupported| unsupported.contains(v))
                    })
                })
            {
                self.revoke_push(&mut state).await?;
                return Err("unsupported_provider".into());
            }
            return Err("push_device_token_unavailable".into());
        }
        if state.is_null() {
            let grant = self.io("uuid", Value::Null).await?;
            state = json!({"grantId":uuid(grant.as_str().ok_or("invalid_id")?)?,"installationId":a["installationId"],"expires":0,"synced":0,"status":"pending_registration"});
        }
        let now = self.now.get();
        let renewal = state["expires"].as_i64().unwrap_or(0) <= now + 7 * DAY;
        let refresh = state["synced"].as_i64().unwrap_or(0) <= now - DAY;
        let update = incomplete
            || renewal
            || refresh
            || state["device"] != device
            || state["status"] != "registered"
            || !array(&tokens)?.is_empty();
        if renewal {
            state["expires"] = json!(now + 30 * DAY)
        }
        if update {
            state["device"] = device;
            state["status"] = json!("pending_registration");
            self.save_push(&state).await?;
            let date = self
                .rows(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ? / 1000.0, 'unixepoch') AS value",
                    json!([state["expires"]]),
                )
                .await?;
            let result = self.http("PUT", "/push/grants", json!({"client_id":state["device"]["clientId"],"expires_at":date[0]["value"],"grant_id":state["grantId"],"installation_id":state["installationId"],"platform":state["device"]["platform"],"manufacturer":state["device"]["manufacturer"],"model":state["device"]["model"],"registrations":state["device"]["registrations"],"handoff_tokens":tokens}), NORMAL).await;
            let response = match result {
                Ok(v) => v,
                Err(e) => {
                    if matches!(e.as_str(), "push_disabled" | "grant_limit_reached") {
                        state["status"] = json!("pending_revocation");
                        self.save_push(&state).await?;
                    }
                    return Err(e);
                }
            };
            if let Some(token) = response.get("handoff_token") {
                if !valid_handoff(token) {
                    return Err("bad_response".into());
                }
                if !self.push_handoff_available.get() {
                    return Err("unsupported_host".into());
                }
                {
                    handoff[&installation] = json!({"grantId":state["grantId"],"token":token});
                    self.io("push_handoff", json!({"value":handoff})).await?;
                }
            }
            state["synced"] = json!(if incomplete { 0 } else { now });
            state["status"] = json!(if incomplete {
                "pending_registration"
            } else {
                "registered"
            });
            self.save_push(&state).await?;
        }
        let mut result = public_state(&state);
        result["tokensUnavailable"] = json!(incomplete);
        Ok(result)
    }
    pub(crate) async fn release_push(&self) {
        self.push_released.set(true);
        self.push_epoch.set(self.push_epoch.get() + 1);
        self.push_device_request.borrow_mut().take();
        if !self.push_touched.get() {
            return;
        }
        // 切换等待在途注册结束后撤销。失败保留持久化状态，离线时由交接令牌收尾。
        let c = self.clone();
        use futures::future::select;
        let _ = select(
            Box::pin(c.push("push.revoke", &Value::Null)),
            Box::pin(self.io("delay", json!(1500))),
        )
        .await;
    }
}
fn valid_handoff(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.starts_with("mph_")
            && (21..=4096).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    })
}
fn public_state(s: &Value) -> Value {
    if s.is_null() {
        Value::Null
    } else {
        json!({"grantId":s["grantId"],"installationId":s["installationId"],"status":s["status"],"expiresAt":s.get("expires").unwrap_or(&s["expiresAt"])})
    }
}

fn retryable(code: &str) -> bool {
    !code.starts_with("invalid_")
        && !matches!(
            code,
            "closed"
                | "unauthorized"
                | "account_mismatch"
                | "push_disabled"
                | "grant_limit_reached"
                | "unsupported_provider"
                | "unsupported_host"
                | "bad_response"
        )
}
