use crate::{net, official_channel};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub(crate) const DONATION_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DonationOrderDto {
    pub id: String,
    pub amount_yuan: u32,
    pub status: String,
    pub pay_url: Option<String>,
    pub qr_url: Option<String>,
}

#[derive(Deserialize)]
pub struct RawDonationOrder {
    id: String,
    #[serde(rename = "amountYuan")]
    amount_yuan: u32,
    status: String,
    #[serde(rename = "payUrl")]
    pay_url: Option<String>,
    #[serde(rename = "qrUrl")]
    qr_url: Option<String>,
}

#[derive(Deserialize)]
pub struct ErrorBody {
    error: Option<String>,
}

pub(crate) fn validate_session_id(session_id: &str) -> Result<(), String> {
    if session_id.len() == 32
        && session_id
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(())
    } else {
        Err("Invalid donation session identifier".into())
    }
}

pub(crate) fn validate_uuid(value: &str, label: &str) -> Result<(), String> {
    uuid::Uuid::parse_str(value)
        .map(|_| ())
        .map_err(|_| format!("Invalid {label}"))
}

pub fn safe_https_url(value: Option<String>) -> Option<String> {
    let raw = value?;
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() == "https" && parsed.username().is_empty() && parsed.password().is_none() {
        Some(parsed.into())
    } else {
        None
    }
}

pub(crate) fn support_base_url(origin: &str) -> Result<Url, String> {
    let trimmed = origin.trim().trim_end_matches('/');
    let url = Url::parse(&format!("{trimmed}/")).map_err(|_| "Invalid support origin URL")?;
    net::validate_base_url(&url)?;
    Ok(url)
}

pub(crate) fn order_endpoint(base: &Url, suffix: &str) -> Result<Url, String> {
    base.join(suffix)
        .map_err(|_| "Could not build donation endpoint URL".into())
}

pub(crate) fn parse_order_response(
    status: reqwest::StatusCode,
    text: &str,
) -> Result<DonationOrderDto, String> {
    if !status.is_success() {
        let message = serde_json::from_str::<ErrorBody>(text)
            .ok()
            .and_then(|body| body.error)
            .filter(|msg| !msg.trim().is_empty())
            .unwrap_or_else(|| format!("Support service returned HTTP {}", status.as_u16()));
        return Err(format!("{} {}", status.as_u16(), message));
    }
    let raw: RawDonationOrder =
        serde_json::from_str(text).map_err(|_| "Unexpected response from support service")?;
    Ok(DonationOrderDto {
        id: raw.id,
        amount_yuan: raw.amount_yuan,
        status: raw.status,
        pay_url: safe_https_url(raw.pay_url),
        qr_url: safe_https_url(raw.qr_url),
    })
}

pub(crate) async fn create_order_at(
    origin: &str,
    session_id: &str,
    amount_yuan: u32,
    client_operation_id: &str,
) -> Result<DonationOrderDto, String> {
    validate_session_id(session_id)?;
    if !(1..=10_000).contains(&amount_yuan) {
        return Err("Amount must be an integer between 1 and 10,000 CNY".into());
    }
    validate_uuid(client_operation_id, "operation id")?;
    let base = support_base_url(origin)?;
    let endpoint = order_endpoint(&base, "api/orders")?;
    let client = net::client_builder_with_timeout(&base, Some(DONATION_TIMEOUT))?
        .build()
        .map_err(|_| "Failed to initialize HTTP client")?;
    let response = client
        .post(endpoint)
        .header("X-Donation-Session", session_id)
        .json(&serde_json::json!({
            "amountYuan": amount_yuan,
            "clientOperationId": client_operation_id,
        }))
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                "Request timed out while creating support order".into()
            } else {
                net::connection_error(&error).message.to_string()
            }
        })?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|_| "Could not read support service response")?;
    parse_order_response(status, &text)
}

pub(crate) async fn get_order_at(
    origin: &str,
    session_id: &str,
    order_id: &str,
) -> Result<DonationOrderDto, String> {
    validate_session_id(session_id)?;
    validate_uuid(order_id, "order id")?;
    let base = support_base_url(origin)?;
    let endpoint = order_endpoint(&base, &format!("api/orders/{order_id}"))?;
    let client = net::client_builder_with_timeout(&base, Some(DONATION_TIMEOUT))?
        .build()
        .map_err(|_| "Failed to initialize HTTP client")?;
    let response = client
        .get(endpoint)
        .header("X-Donation-Session", session_id)
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                "Request timed out while checking support order".into()
            } else {
                net::connection_error(&error).message.to_string()
            }
        })?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|_| "Could not read support service response")?;
    parse_order_response(status, &text)
}

pub async fn donation_create_order(
    session_id: String,
    amount_yuan: u32,
    client_operation_id: String,
) -> Result<DonationOrderDto, String> {
    create_order_at(
        &official_channel::COMPILED.support_origin,
        &session_id,
        amount_yuan,
        &client_operation_id,
    )
    .await
}

pub async fn donation_get_order(
    session_id: String,
    order_id: String,
) -> Result<DonationOrderDto, String> {
    get_order_at(
        &official_channel::COMPILED.support_origin,
        &session_id,
        &order_id,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const VALID_SESSION: &str = "0123456789abcdef0123456789abcdef";

    async fn spawn_mock(response: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = socket.read(&mut buf).await.unwrap();
            socket.write_all(response.as_bytes()).await.unwrap();
            let _ = socket.shutdown().await;
            String::from_utf8_lossy(&buf[..n]).to_string()
        });
        (
            format!("http://127.0.0.1:{}/skillhub/donate/", addr.port()),
            handle,
        )
    }

    #[test]
    fn validates_session_amount_and_https_urls() {
        assert!(validate_session_id(VALID_SESSION).is_ok());
        assert!(validate_session_id("too-short").is_err());
        assert!(validate_session_id("0123456789ABCDEF0123456789abcdef").is_err());
        assert_eq!(
            safe_https_url(Some("https://pay.example.com/qr.png".into())),
            Some("https://pay.example.com/qr.png".into())
        );
        assert_eq!(
            safe_https_url(Some("http://pay.example.com/qr.png".into())),
            None
        );
        let mut url_with_userinfo = Url::parse("https://pay.example.com/qr.png").unwrap();
        url_with_userinfo.set_username("user").unwrap();
        url_with_userinfo.set_password(Some("pass")).unwrap();
        assert_eq!(safe_https_url(Some(url_with_userinfo.into())), None);
        assert_eq!(safe_https_url(Some("javascript:alert(1)".into())), None);
    }

    #[tokio::test]
    async fn create_and_get_order_proxy_headers_and_sanitize_urls() {
        let order_id = uuid::Uuid::new_v4().to_string();
        let op_id = uuid::Uuid::new_v4().to_string();
        let body = format!(
            r#"{{"id":"{order_id}","amountYuan":20,"status":"pending","payUrl":"https://zpay.example/pay","qrUrl":"http://insecure.example/qr"}}"#
        );
        let raw = Box::leak(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_boxed_str(),
        );
        let (origin, handle) = spawn_mock(raw).await;
        let created = create_order_at(&origin, VALID_SESSION, 20, &op_id)
            .await
            .unwrap();
        let req = handle.await.unwrap();
        assert!(req.contains("POST /skillhub/donate/api/orders HTTP/1.1"));
        assert!(req
            .to_ascii_lowercase()
            .contains(&format!("x-donation-session: {VALID_SESSION}")));
        assert_eq!(created.id, order_id);
        assert_eq!(created.amount_yuan, 20);
        assert_eq!(created.status, "pending");
        assert_eq!(created.pay_url.as_deref(), Some("https://zpay.example/pay"));
        assert_eq!(created.qr_url, None);

        let err_body = r#"{"error":"赞助支付暂未开放"}"#;
        let err_raw = Box::leak(
            format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                err_body.len(),
                err_body
            )
            .into_boxed_str(),
        );
        let (origin2, handle2) = spawn_mock(err_raw).await;
        let err = get_order_at(&origin2, VALID_SESSION, &order_id)
            .await
            .unwrap_err();
        let req2 = handle2.await.unwrap();
        assert!(req2.contains(&format!(
            "GET /skillhub/donate/api/orders/{order_id} HTTP/1.1"
        )));
        assert!(err.contains("503"));
    }

    #[tokio::test]
    async fn rejects_out_of_range_amounts_before_network() {
        let op_id = uuid::Uuid::new_v4().to_string();
        assert!(
            create_order_at("https://example.com/donate/", VALID_SESSION, 0, &op_id)
                .await
                .is_err()
        );
        assert!(
            create_order_at("https://example.com/donate/", VALID_SESSION, 10_001, &op_id)
                .await
                .is_err()
        );
    }
}
