//! Network transport is outside every local account-key transaction.
use super::*;
use std::future::Future;

pub(super) struct CreatePlan {
    pub operation_id: String,
    pub metadata: KeyMetadata,
    pub value: Zeroizing<String>,
}
pub(super) trait SyncService: Sync {
    fn authorize(
        &self,
        _id: &str,
        _body: &serde_json::Value,
    ) -> impl Future<Output = Result<u64, String>> + Send {
        async { Err("KEY_NETWORK_ERROR".into()) }
    }
    fn health(&self) -> impl Future<Output = Result<Health, String>> + Send;
    fn snapshot(&self) -> impl Future<Output = Result<Snapshot, String>> + Send;
    fn values(&self, keys: &[KeyMetadata]) -> impl Future<Output = Result<Values, String>> + Send;
    fn create(&self, plan: &CreatePlan)
        -> impl Future<Output = Result<KeyMetadata, String>> + Send;
    fn list(&self) -> impl Future<Output = Result<Vec<KeyMetadata>, String>> + Send {
        async { Err("list unavailable".into()) }
    }
    fn update(
        &self,
        _metadata: &KeyMetadata,
        _value: &str,
    ) -> impl Future<Output = Result<KeyMetadata, String>> + Send {
        async { Err("update unavailable".into()) }
    }
    fn grant(
        &self,
        _id: &str,
        _team: &str,
    ) -> impl Future<Output = Result<KeyMetadata, String>> + Send {
        async { Err("grant unavailable".into()) }
    }
    fn ack(&self, ids: &[String]) -> impl Future<Output = Result<(), String>> + Send;
}
pub(super) enum SessionService {
    Http(HttpService),
    #[cfg(test)]
    Fixture(super::test_server::Server),
}
impl SessionService {
    pub(super) async fn for_session(home: &Path, session: &RuntimeSession) -> Result<Self, String> {
        #[cfg(test)]
        if let Some(scenario) = super::test_server::Scenario::load(home)? {
            return Ok(Self::Fixture(super::test_server::Server {
                home: home.into(),
                session: session.clone(),
                scenario,
            }));
        }
        let _ = home;
        Ok(Self::Http(HttpService {
            api: RuntimeApi::for_session(session).await?,
            token: session.auth_token().ok_or("请先登录")?.into(),
        }))
    }
}
impl SyncService for SessionService {
    async fn health(&self) -> Result<Health, String> {
        match self {
            Self::Http(service) => service.health().await,
            #[cfg(test)]
            Self::Fixture(service) => service.health().await,
        }
    }
    async fn snapshot(&self) -> Result<Snapshot, String> {
        match self {
            Self::Http(service) => service.snapshot().await,
            #[cfg(test)]
            Self::Fixture(service) => service.snapshot().await,
        }
    }
    async fn authorize(&self, id: &str, body: &serde_json::Value) -> Result<u64, String> {
        match self {
            Self::Http(service) => service.authorize(id, body).await,
            #[cfg(test)]
            Self::Fixture(service) => service.authorize(id, body).await,
        }
    }
    async fn values(&self, keys: &[KeyMetadata]) -> Result<Values, String> {
        match self {
            Self::Http(service) => service.values(keys).await,
            #[cfg(test)]
            Self::Fixture(service) => service.values(keys).await,
        }
    }
    async fn create(&self, plan: &CreatePlan) -> Result<KeyMetadata, String> {
        match self {
            Self::Http(service) => service.create(plan).await,
            #[cfg(test)]
            Self::Fixture(service) => service.create(plan).await,
        }
    }
    async fn list(&self) -> Result<Vec<KeyMetadata>, String> {
        match self {
            Self::Http(service) => service.list().await,
            #[cfg(test)]
            Self::Fixture(service) => service.list().await,
        }
    }
    async fn update(&self, metadata: &KeyMetadata, value: &str) -> Result<KeyMetadata, String> {
        match self {
            Self::Http(service) => service.update(metadata, value).await,
            #[cfg(test)]
            Self::Fixture(service) => service.update(metadata, value).await,
        }
    }
    async fn grant(&self, id: &str, team: &str) -> Result<KeyMetadata, String> {
        match self {
            Self::Http(service) => service.grant(id, team).await,
            #[cfg(test)]
            Self::Fixture(service) => service.grant(id, team).await,
        }
    }
    async fn ack(&self, ids: &[String]) -> Result<(), String> {
        match self {
            Self::Http(service) => service.ack(ids).await,
            #[cfg(test)]
            Self::Fixture(service) => service.ack(ids).await,
        }
    }
}

pub(super) struct HttpService {
    pub api: RuntimeApi,
    pub token: String,
}
impl SyncService for HttpService {
    async fn authorize(&self, id: &str, body: &serde_json::Value) -> Result<u64, String> {
        #[derive(Deserialize)]
        struct Authorized {
            ok: bool,
            revision: u64,
        }
        let reply: Authorized = response(
            self.api
                .client
                .post(self.api.url(&format!("/api/keys/{id}/authorize-run"))?)
                .bearer_auth(&self.token)
                .json(body),
        )
        .await?;
        if !reply.ok {
            return Err("KEY_AUTHORIZATION_INVALID".into());
        }
        Ok(reply.revision)
    }
    async fn health(&self) -> Result<Health, String> {
        response(self.api.client.get(self.api.url("/health")?)).await
    }
    async fn snapshot(&self) -> Result<Snapshot, String> {
        response(
            self.api
                .client
                .get(self.api.url("/api/keys/sync")?)
                .bearer_auth(&self.token),
        )
        .await
    }
    async fn values(&self, keys: &[KeyMetadata]) -> Result<Values, String> {
        let body: Vec<_> = keys
            .iter()
            .map(|m| serde_json::json!({"keyId": m.key_id, "revision": m.revision}))
            .collect();
        response(
            self.api
                .client
                .post(self.api.url("/api/keys/values")?)
                .bearer_auth(&self.token)
                .json(&body),
        )
        .await
    }
    async fn create(&self, plan: &CreatePlan) -> Result<KeyMetadata, String> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            operation_id: &'a str,
            env_name: &'a str,
            note: &'a str,
            value: &'a str,
        }
        let body = Zeroizing::new(
            serde_json::to_string(&Body {
                operation_id: &plan.operation_id,
                env_name: &plan.metadata.env_name,
                note: &plan.metadata.note,
                value: &plan.value,
            })
            .map_err(|_| "钥匙请求无效")?,
        );
        response(
            self.api
                .client
                .post(self.api.url("/api/keys")?)
                .bearer_auth(&self.token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body.to_string()),
        )
        .await
    }
    async fn list(&self) -> Result<Vec<KeyMetadata>, String> {
        let list: RemoteList = response(
            self.api
                .client
                .get(self.api.url("/api/keys")?)
                .bearer_auth(&self.token),
        )
        .await?;
        Ok(list.keys)
    }
    async fn update(&self, metadata: &KeyMetadata, value: &str) -> Result<KeyMetadata, String> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            expected_revision: u64,
            value: &'a str,
        }
        let body = Zeroizing::new(
            serde_json::to_string(&Body {
                expected_revision: metadata.revision,
                value,
            })
            .map_err(|_| "钥匙请求无效")?,
        );
        response(
            self.api
                .client
                .patch(self.api.url(&format!("/api/keys/{}", metadata.key_id))?)
                .bearer_auth(&self.token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body.to_string()),
        )
        .await
    }
    async fn grant(&self, id: &str, team: &str) -> Result<KeyMetadata, String> {
        let grant: GrantResponse = response(
            self.api
                .client
                .post(self.api.url(&format!("/api/keys/{id}/grants"))?)
                .bearer_auth(&self.token)
                .json(&serde_json::json!({"teamId":team})),
        )
        .await?;
        if grant.grant.key_id != id {
            return Err("钥匙共享确认不符".into());
        }
        self.list()
            .await?
            .into_iter()
            .find(|m| m.key_id == id)
            .ok_or_else(|| "共享已确认，请重新同步".into())
    }
    async fn ack(&self, ids: &[String]) -> Result<(), String> {
        let _: serde_json::Value = response(
            self.api
                .client
                .post(self.api.url("/api/keys/notices/ack")?)
                .bearer_auth(&self.token)
                .json(&serde_json::json!({"noticeIds": ids})),
        )
        .await?;
        Ok(())
    }
}
