//! Optional native event delivery. The core has no window or desktop dependency.
use std::sync::Arc;
pub type EventSink = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;
#[derive(Clone)]
pub struct HostServices {
    pub registry: Arc<crate::server_request::SpaceRegistry>,
    pub jobs: Arc<crate::migration::Jobs>,
    pub events: EventSink,
}
impl HostServices {
    pub fn emit(
        &self,
        event: &str,
        payload: impl serde::Serialize,
    ) -> Result<(), serde_json::Error> {
        (self.events)(event, serde_json::to_value(payload)?);
        Ok(())
    }
}
pub fn block_on<F: std::future::Future>(future: F) -> F::Output {
    static RUNTIME: std::sync::LazyLock<tokio::runtime::Runtime> =
        std::sync::LazyLock::new(|| tokio::runtime::Runtime::new().expect("native runtime"));
    RUNTIME.block_on(future)
}
