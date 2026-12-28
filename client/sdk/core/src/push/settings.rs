use super::*;

impl Client {
    pub(super) async fn push_settings(&self, op: &str, a: &Value) -> Result {
        let value = match op {
            "push.preferences.get" => {
                self.http("GET", "/push/preferences", Value::Null, self.priority)
                    .await?
            }
            "push.preferences.set" => {
                let pause = a["pauseWhenDesktopActive"]
                    .as_bool()
                    .ok_or("invalid_preferences")?;
                self.http(
                    "PUT",
                    "/push/preferences",
                    json!({"pause_when_desktop_active":pause}),
                    self.priority,
                )
                .await?
            }
            "push.deliveryStatus" => {
                let v = self
                    .http("GET", "/push/status", Value::Null, self.priority)
                    .await?;
                let flag = |key: &str| v[key].as_bool().ok_or("bad_response");
                let last = if v["last_job"].is_null() {
                    Value::Null
                } else {
                    json!({"status":text(&v["last_job"],"status")?,"reason":v["last_job"]["reason"].as_str().ok_or("bad_response")?,"updatedAt":text(&v["last_job"],"updated_at")?})
                };
                return Ok(
                    json!({"enabled":flag("enabled")?,"registered":flag("registered")?,"foreground":flag("foreground")?,"desktopActive":flag("desktop_active")?,"delaySeconds":seq(&v["delay_seconds"])?,"lastJob":last}),
                );
            }
            _ => return Err("unknown_command".into()),
        };
        Ok(
            json!({"pauseWhenDesktopActive":value["pause_when_desktop_active"].as_bool().ok_or("bad_response")?}),
        )
    }
}
