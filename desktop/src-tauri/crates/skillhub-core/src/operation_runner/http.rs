use super::receipt;
use crate::runtime_env::{self, RuntimeSession};
use crate::server_request::{read_response, route_url, ResponseBody};
use crate::spaces::{self, Deployment, InstanceIdentity};
use reqwest::{Client, Method, Url};
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

pub enum Failure {
    Departed,
    Wait(Duration),
    CheckFormalVersion,
    Retry(Duration),
    Uncertain(Duration),
    Stop,
}

pub struct Reply {
    pub status: u16,
    pub retry_after: Duration,
    pub body: Value,
}

pub struct Transport<'a> {
    home: &'a Path,
    session: &'a RuntimeSession,
    base: Url,
    client: Client,
}

impl<'a> Transport<'a> {
    pub fn new(home: &'a Path, session: &'a RuntimeSession) -> Result<Self, Failure> {
        let base = session.server_origin().map_err(|_| Failure::Stop)?;
        let client = crate::net::client_builder(&base)
            .and_then(|builder| builder.build().map_err(|_| "无法初始化连接".into()))
            .map_err(|_| Failure::Stop)?;
        Ok(Self {
            home,
            session,
            base,
            client,
        })
    }

    pub fn require_current(&self) -> Result<(), Failure> {
        match runtime_env::runtime_session_is_current_at(self.home, self.session) {
            Ok(true) => Ok(()),
            _ => Err(Failure::Departed),
        }
    }

    pub async fn require_capabilities(&self, capabilities: &[&str]) -> Result<(), Failure> {
        self.require_current()?;
        // Identity and capabilities are read together, without credentials.
        let info = spaces::public_json(&self.client, &self.base, "/health")
            .await
            .map_err(|error| match error.code {
                "invalid_server_info" => Failure::Stop,
                _ => Failure::Retry(Duration::ZERO),
            })?;
        self.require_current()?;
        if !supports(self.session.deployment(), &info, capabilities) {
            return Err(Failure::Stop);
        }
        Ok(())
    }

    pub async fn request(
        &self,
        method: Method,
        segments: &[&str],
        body: Option<Value>,
    ) -> Result<Reply, Failure> {
        self.require_current()?;
        let write = method != Method::GET;
        let transport_failure = || {
            if write {
                Failure::Uncertain(Duration::ZERO)
            } else {
                Failure::Retry(Duration::ZERO)
            }
        };
        let token = self.session.auth_token().ok_or(Failure::Departed)?;
        let url = route_url(&self.base, segments).map_err(|_| Failure::Stop)?;
        let mut request = self
            .client
            .request(method, url)
            .bearer_auth(token)
            .header(reqwest::header::CACHE_CONTROL, "no-store");
        if let Some(body) = body {
            request = request.json(&body);
        }
        let mut outgoing = std::pin::pin!(request.send());
        let mut dispatch = true;
        let response = std::future::poll_fn(|context| {
            // Match the native library transport: the initial dispatch is
            // ordered with session switches, and waiting I/O holds no lease.
            let _lease = if std::mem::take(&mut dispatch) {
                match runtime_env::acquire_current_session_lease_at(self.home, self.session) {
                    Ok(Some(lease)) => Some(lease),
                    _ => return std::task::Poll::Ready(Err(Failure::Departed)),
                }
            } else {
                None
            };
            std::future::Future::poll(outgoing.as_mut(), context).map(|result| {
                result.map_err(|error| {
                    if error.is_connect() {
                        Failure::Retry(Duration::ZERO)
                    } else {
                        transport_failure()
                    }
                })
            })
        })
        .await?;
        self.require_current()?;
        let response = read_response(response, Some(token))
            .await
            .map_err(|_| transport_failure())?;
        self.require_current()?;
        Ok(Reply {
            status: response.status,
            retry_after: receipt::retry_after(
                response.headers.get("retry-after").map(String::as_str),
                super::now_ms(),
            ),
            body: match response.body {
                ResponseBody::Json(value) => value,
                _ => Value::Null,
            },
        })
    }
}

fn supports(deployment: &Deployment, info: &Value, required: &[&str]) -> bool {
    let identity_valid = match deployment {
        Deployment::Official => info["profile"] == "yitan-official",
        Deployment::Selfhost { instance, .. } => {
            info["profile"] == "selfhost"
                && serde_json::from_value::<InstanceIdentity>(info["instance"].clone())
                    .as_ref()
                    .ok()
                    == Some(instance)
        }
        Deployment::Local => false,
    };
    identity_valid
        && info["capabilities"].as_array().is_some_and(|caps| {
            required
                .iter()
                .all(|required| caps.iter().any(|cap| cap.as_str() == Some(*required)))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn refuses_missing_capabilities_and_wrong_instance_before_credentials() {
        let required = [receipt::CAPABILITY];
        let caps = json!([receipt::CAPABILITY]);
        assert!(supports(
            &Deployment::Official,
            &json!({"profile":"yitan-official", "capabilities":caps}),
            &required
        ));
        assert!(!supports(
            &Deployment::Official,
            &json!({"profile":"yitan-official"}),
            &required
        ));
        let instance = InstanceIdentity {
            id: "test".into(),
            public_key: "fixture".into(),
        };
        let deployment = Deployment::Selfhost {
            origin: "https://test.invalid".into(),
            initial_origin: "https://test.invalid".into(),
            instance: instance.clone(),
        };
        assert!(supports(
            &deployment,
            &json!({"profile":"selfhost", "instance":instance, "capabilities":caps}),
            &required
        ));
        assert!(!supports(
            &deployment,
            &json!({"profile":"selfhost", "capabilities":caps}),
            &required
        ));
        assert!(!supports(
            &deployment,
            &json!({"profile":"selfhost", "instance":instance, "capabilities":[]}),
            &required
        ));
    }
}
