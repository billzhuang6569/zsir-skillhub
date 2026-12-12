//! RFC 8628 credentials stay in this future; dropping it cancels polling and zeroizes codes.
use crate::portal_auth::{self, PortalTokens, SecretString};
use reqwest::{Client, Url};
use serde::Deserialize;
use std::time::Duration;
use zeroize::{Zeroize, Zeroizing};

const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

pub(crate) fn cli_client_id(device: bool) -> Result<String, String> {
    // The dedicated device client must not change the existing PKCE client's
    // nonce/audience contract when both login methods run on the same host.
    let client = if device {
        std::env::var("SKILLHUB_PORTAL_CLI_CLIENT_ID").unwrap_or_else(|_| "skillhub-cli".into())
    } else {
        portal_auth::CLIENT_ID.into()
    };
    if client.is_empty()
        || client.len() > 255
        || !client
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || (device && matches!(client.as_str(), "skillhub-desktop" | "skillhub-web"))
    {
        return Err("独立 CLI client ID 配置无效".into());
    }
    Ok(client)
}

fn trusted_portal_url(value: &str) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|_| "门户地址无效")?;
    let issuer = Url::parse(portal_auth::PORTAL_ISSUER).map_err(|_| "门户配置无效")?;
    if url.origin() != issuer.origin()
        || !url.path().starts_with("/realms/yitan/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || value.chars().any(char::is_control)
    {
        return Err("设备确认地址不属于可信一探门户".into());
    }
    Ok(url)
}

#[derive(Deserialize)]
struct DeviceAuthorization {
    device_code: String,
    user_code: String,
    verification_uri: String,
    verification_uri_complete: Option<String>,
    expires_in: u64,
    interval: Option<u64>,
}
impl Drop for DeviceAuthorization {
    fn drop(&mut self) {
        self.device_code.zeroize();
        self.user_code.zeroize();
    }
}
impl DeviceAuthorization {
    fn validate(&self) -> Result<(), String> {
        if self.device_code.is_empty()
            || self.device_code.len() > 16_384
            || self.user_code.is_empty()
            || self.user_code.len() > 64
            || !self
                .user_code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || self.expires_in == 0
            || self.expires_in > 86_400
            || self.interval == Some(0)
        {
            return Err("设备授权响应无效".into());
        }
        for value in
            std::iter::once(&self.verification_uri).chain(self.verification_uri_complete.iter())
        {
            trusted_portal_url(value)?;
            if value.contains(&self.device_code) {
                return Err("设备授权响应包含私密代码".into());
            }
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct PollError {
    error: String,
}

fn next_interval(error: &str, interval: Duration) -> Result<Duration, String> {
    match error {
        "authorization_pending" => Ok(interval),
        "slow_down" => Ok(interval.saturating_add(Duration::from_secs(5))),
        "access_denied" => Err("设备授权已被拒绝".into()),
        "expired_token" => Err("设备授权已过期，请重新登录".into()),
        _ => Err("门户未接受设备授权；请核对 CLI client 的 Device Flow 配置".into()),
    }
}

async fn poll(
    client: &Client,
    token_url: &Url,
    client_id: &str,
    authorization: &DeviceAuthorization,
) -> Result<PortalTokens, String> {
    let expires = tokio::time::Instant::now() + Duration::from_secs(authorization.expires_in);
    let mut interval = Duration::from_secs(authorization.interval.unwrap_or(5));
    let code = SecretString::new(authorization.device_code.clone());
    let polling = async {
        loop {
            // The first poll also waits; pending/slow_down never cause an immediate retry.
            // Untrusted intervals/backoff must never overflow the runtime's
            // Instant arithmetic. Reaching expiry cannot trigger another poll.
            tokio::time::sleep(
                interval.min(expires.saturating_duration_since(tokio::time::Instant::now())),
            )
            .await;
            if tokio::time::Instant::now() >= expires {
                return Err("设备授权已过期，请重新登录".into());
            }
            let body = Zeroizing::new(portal_auth::form_body(&[
                ("grant_type", DEVICE_GRANT),
                ("client_id", client_id),
                ("device_code", code.as_str()),
            ])?);
            let response = match client
                .post(token_url.clone())
                .header(
                    reqwest::header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded",
                )
                .header(reqwest::header::CACHE_CONTROL, "no-store")
                .body(body.to_string())
                .send()
                .await
            {
                Ok(response) => response,
                Err(error) if error.is_timeout() => {
                    interval = interval.saturating_mul(2);
                    continue;
                }
                Err(_) => return Err("设备授权连接中断，请重新登录".into()),
            };
            let status = response.status();
            let bytes = Zeroizing::new(
                portal_auth::response_bytes(
                    response,
                    portal_auth::MAX_PORTAL_RESPONSE_BYTES,
                    "设备授权响应无效",
                )
                .await?,
            );
            if status.is_success() {
                return PortalTokens::validate(
                    serde_json::from_slice(&bytes).map_err(|_| "设备令牌响应无效")?,
                );
            }
            if status != reqwest::StatusCode::BAD_REQUEST {
                return Err("门户设备授权服务不可用，请稍后重试".into());
            }
            let error: PollError =
                serde_json::from_slice(&bytes).map_err(|_| "设备授权响应无效")?;
            interval = next_interval(&error.error, interval)?;
        }
    };
    tokio::time::timeout_at(expires, polling)
        .await
        .map_err(|_| "设备授权已过期，请重新登录")?
}

pub(crate) async fn credentials(
    publish: impl FnOnce(&str, Option<&str>, &str, u64) -> Result<(), String>,
) -> Result<PortalTokens, String> {
    let client_id = cli_client_id(true)?;
    let endpoint =
        std::env::var("SKILLHUB_PORTAL_DEVICE_AUTHORIZATION_ENDPOINT").unwrap_or_else(|_| {
            format!(
                "{}/protocol/openid-connect/auth/device",
                portal_auth::PORTAL_ISSUER
            )
        });
    let endpoint = trusted_portal_url(&endpoint)?;
    let client = portal_auth::portal_http_client(&endpoint)?;
    let response = client
        .post(endpoint)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(portal_auth::form_body(&[
            ("client_id", client_id.as_str()),
            ("scope", portal_auth::SCOPES),
        ])?)
        .send()
        .await
        .map_err(|_| "无法连接设备授权服务")?;
    let status = response.status();
    let bytes = Zeroizing::new(
        portal_auth::response_bytes(
            response,
            portal_auth::MAX_PORTAL_RESPONSE_BYTES,
            "设备授权响应无效",
        )
        .await?,
    );
    if !status.is_success() {
        return Err(
            "门户未启用此 CLI client 的 Device Flow，请联系管理员或使用 --no-browser".into(),
        );
    }
    let authorization: DeviceAuthorization =
        serde_json::from_slice(&bytes).map_err(|_| "设备授权响应无效")?;
    authorization.validate()?;
    publish(
        &authorization.verification_uri,
        authorization.verification_uri_complete.as_deref(),
        &authorization.user_code,
        authorization.expires_in,
    )?;
    poll(
        &client,
        &Url::parse(portal_auth::PORTAL_TOKEN_URL).map_err(|_| "门户配置无效")?,
        &client_id,
        &authorization,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn authorization(expires_in: u64) -> DeviceAuthorization {
        DeviceAuthorization {
            device_code: "device.fixture.secret".into(),
            user_code: "ABCD-EFGH".into(),
            verification_uri: format!("{}/device", portal_auth::PORTAL_ISSUER),
            verification_uri_complete: None,
            expires_in,
            interval: Some(1),
        }
    }

    #[tokio::test]
    async fn polling_waits_for_first_interval_and_persists_slow_down_until_success() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endpoint =
            Url::parse(&format!("http://{}/token", listener.local_addr().unwrap())).unwrap();
        let start = tokio::time::Instant::now();
        let server = tokio::spawn(async move {
            let mut arrivals = Vec::new();
            for (status, body) in [
                ("400 Bad Request", r#"{"error":"authorization_pending"}"#),
                ("400 Bad Request", r#"{"error":"slow_down"}"#),
                (
                    "200 OK",
                    r#"{"access_token":"fixture-access","id_token":"fixture-id"}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                arrivals.push(start.elapsed());
                let mut bytes = vec![0; 4096];
                let size = stream.read(&mut bytes).await.unwrap();
                assert!(std::str::from_utf8(&bytes[..size])
                    .unwrap()
                    .starts_with("POST /token "));
                stream.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            }
            arrivals
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let tokens = poll(&client, &endpoint, "skillhub-cli", &authorization(20))
            .await
            .unwrap();
        assert_eq!(tokens.access_token, "fixture-access");
        let arrivals = server.await.unwrap();
        assert!(arrivals[0] >= Duration::from_secs(1));
        assert!(arrivals[1] - arrivals[0] >= Duration::from_secs(1));
        assert!(arrivals[2] - arrivals[1] >= Duration::from_secs(6));
    }

    #[tokio::test]
    async fn expiry_stops_before_the_next_poll_and_dropping_the_future_cancels() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endpoint =
            Url::parse(&format!("http://{}/token", listener.local_addr().unwrap())).unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let mut auth = authorization(1);
        auth.interval = Some(u64::MAX);
        assert!(poll(&client, &endpoint, "skillhub-cli", &auth)
            .await
            .err()
            .unwrap()
            .contains("过期"));
        let pending = poll(&client, &endpoint, "skillhub-cli", &auth);
        tokio::pin!(pending);
        tokio::select! { result = &mut pending => panic!("unexpected result: {}", result.is_ok()), _ = tokio::time::sleep(Duration::from_millis(20)) => () }
        assert!(
            tokio::time::timeout(Duration::from_millis(30), listener.accept())
                .await
                .is_err()
        );
    }
    #[test]
    fn rfc_backoff_and_terminal_errors() {
        let d = Duration::from_secs(5);
        assert_eq!(next_interval("authorization_pending", d).unwrap(), d);
        assert_eq!(
            next_interval("slow_down", d).unwrap(),
            Duration::from_secs(10)
        );
        for error in [
            "access_denied",
            "expired_token",
            "invalid_client",
            "secret-from-server",
        ] {
            let message = next_interval(error, d).unwrap_err();
            assert!(!message.contains(error));
        }
    }
    #[test]
    fn verification_links_must_stay_at_trusted_realm() {
        for url in [
            "https://evil.test/realms/yitan/device",
            "https://account.whatonearth.work/realms/evil/device",
            "https://evil@account.whatonearth.work/realms/yitan/device",
            "http://account.whatonearth.work/realms/yitan/device",
        ] {
            assert!(trusted_portal_url(url).is_err());
        }
        assert!(trusted_portal_url(
            "https://account.whatonearth.work/realms/yitan/device?user_code=ABCD"
        )
        .is_ok());
    }
}
