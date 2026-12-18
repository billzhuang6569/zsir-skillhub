use skillhub_core::runtime_env::RuntimeSession;
pub use skillhub_core::spaces::*;

pub fn observe_session(app: tauri::AppHandle) {
    use tauri::{Emitter, Manager};
    tauri::async_runtime::spawn(async move {
        let registry = app.state::<std::sync::Arc<skillhub_core::server_request::SpaceRegistry>>();
        let mut previous = registry.snapshot(true).await.ok().flatten();
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            let Some(current) = observed_session_change(&previous, registry.snapshot(true).await)
            else {
                continue;
            };
            let _ = registry.cancel_departed(&crate::server_request::SpaceRegistry::handle(
                previous.as_ref(),
            ));
            app.state::<crate::operation_runner::Driver>().wake();
            let _ = app.emit(
                "space-changed",
                serde_json::json!({
                    "space": crate::server_request::SpaceRegistry::handle(current.as_ref()),
                    "pending": current.as_ref().is_none_or(RuntimeSession::is_sync_pending)
                }),
            );
            previous = current;
        }
    });
}
