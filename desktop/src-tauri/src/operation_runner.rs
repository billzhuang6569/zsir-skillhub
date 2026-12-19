use serde::Deserialize;
use skillhub_core::operation_outbox::{Intent, Job, Outbox, ShareAdmission, SharePreparation};
use skillhub_core::operation_runner::{run_lane_pass, Lane};
use skillhub_core::runtime_env::RuntimeSession;
use skillhub_core::server_request::{SpaceHandle, SpaceRegistry};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::watch;
use uuid::Uuid;

pub struct Driver(watch::Sender<()>);

impl Default for Driver {
    fn default() -> Self {
        Self(watch::channel(()).0)
    }
}

impl Driver {
    pub fn wake(&self) {
        self.0.send_replace(());
    }

    fn changed(&self, app: &AppHandle, space: SpaceHandle) {
        let _ = app.emit("operations-changed", space);
        self.wake();
    }
}

pub fn start(app: AppHandle) {
    for lane in [Lane::Share, Lane::Avatar, Lane::Preparation] {
        let app = app.clone();
        let mut wake = app.state::<Driver>().0.subscribe();
        tauri::async_runtime::spawn(async move {
            let home = skillhub_core::skillhub_dir();
            let registry = app.state::<Arc<SpaceRegistry>>();
            loop {
                let mut delay = Duration::from_secs(20);
                if let Ok(Some(session)) = registry.snapshot(false).await {
                    if session.auth_token().is_some() {
                        if let Ok(pass) = run_lane_pass(&home, &session, lane).await {
                            delay = pass.check_after;
                            if pass.changed
                                && registry.snapshot(false).await.ok().flatten().as_ref()
                                    == Some(&session)
                            {
                                // Dependencies may now be ready in a different lane.
                                app.state::<Driver>()
                                    .changed(&app, SpaceRegistry::handle(Some(&session)));
                            }
                        }
                    }
                }
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {},
                    _ = wake.changed() => {},
                }
            }
        });
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Payload {
    Avatar {
        image_base64: String,
    },
    Frozen {
        snapshot_id: String,
    },
    SavedVersion {
        expected_receipt_id: Option<Uuid>,
        expected_git_hash: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SharePreparationInput {
    id: Uuid,
    intent: Intent,
    payload: Payload,
}

async fn with_queue<T: Send + 'static>(
    registry: &SpaceRegistry,
    space: SpaceHandle,
    execute: impl FnOnce(&Outbox) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let session = registry.snapshot(false).await?.ok_or("请先登录 SkillHub")?;
    skillhub_core::spaces::require_handle(&session, &space)?;
    let captured: RuntimeSession = session.clone();
    let result = tokio::task::spawn_blocking(move || {
        execute(&Outbox::open_with_wait(
            &skillhub_core::skillhub_dir(),
            &captured,
        )?)
    })
    .await
    .map_err(|_| "无法访问本机后台任务")??;
    if registry.snapshot(false).await?.as_ref() != Some(&session) {
        return Err(skillhub_core::spaces::STALE.into());
    }
    Ok(result)
}

#[tauri::command]
pub async fn operation_enqueue(
    app: AppHandle,
    registry: State<'_, Arc<SpaceRegistry>>,
    driver: State<'_, Driver>,
    space: SpaceHandle,
    client_operation_id: Uuid,
    intent: Intent,
    payload: Option<Payload>,
) -> Result<Job, String> {
    let job = with_queue(&registry, space.clone(), move |outbox| match payload {
        None => outbox.enqueue(client_operation_id, intent),
        Some(Payload::Avatar { image_base64 }) => {
            use base64::{engine::general_purpose::STANDARD, Engine};
            const MAX_ENCODED_IMAGE: usize = (2_usize * 1024 * 1024).div_ceil(3) * 4;
            if image_base64.len() > MAX_ENCODED_IMAGE {
                return Err("请上传 2 MB 以内的头像图片".into());
            }
            let image = STANDARD
                .decode(image_base64)
                .map_err(|_| "头像图片格式无效")?;
            outbox.enqueue_avatar(client_operation_id, intent, &image)
        }
        Some(Payload::Frozen { snapshot_id }) => {
            outbox.enqueue_saved_snapshot(client_operation_id, intent, &snapshot_id)
        }
        Some(Payload::SavedVersion {
            expected_receipt_id,
            expected_git_hash,
        }) => outbox.enqueue_saved(
            client_operation_id,
            intent,
            expected_receipt_id,
            expected_git_hash.as_deref(),
        ),
    })
    .await?;
    driver.changed(&app, space);
    Ok(job)
}

#[tauri::command]
pub async fn operation_enqueue_share(
    app: AppHandle,
    registry: State<'_, Arc<SpaceRegistry>>,
    space: SpaceHandle,
    client_operation_id: Uuid,
    intent: Intent,
    preparation: Option<SharePreparationInput>,
    additional_shares: Option<Vec<ShareAdmission>>,
) -> Result<Job, String> {
    let preparation = preparation
        .map(|input| {
            let Payload::SavedVersion {
                expected_receipt_id,
                expected_git_hash,
            } = input.payload
            else {
                return Err("团队共享需要已保存的版本快照");
            };
            Ok(SharePreparation {
                id: input.id,
                intent: input.intent,
                receipt: expected_receipt_id,
                git_hash: expected_git_hash,
            })
        })
        .transpose()?;
    let job = with_queue(&registry, space.clone(), move |outbox| {
        outbox.enqueue_share(
            ShareAdmission {
                id: client_operation_id,
                intent,
            },
            additional_shares.unwrap_or_default(),
            preparation,
        )
    })
    .await?;
    app.state::<Driver>().changed(&app, space);
    Ok(job)
}

#[tauri::command]
pub async fn operation_avatar_identity(
    registry: State<'_, Arc<SpaceRegistry>>,
    space: SpaceHandle,
    skill_id: String,
    expected_avatar_local_id: Option<Uuid>,
) -> Result<Uuid, String> {
    with_queue(&registry, space, move |queue| {
        queue.ensure_avatar_identity(&skill_id, expected_avatar_local_id)
    })
    .await
}

#[tauri::command]
pub async fn operation_jobs(
    registry: State<'_, Arc<SpaceRegistry>>,
    space: SpaceHandle,
) -> Result<Vec<Job>, String> {
    with_queue(&registry, space, Outbox::jobs).await
}

#[tauri::command]
pub async fn operation_cancel(
    app: AppHandle,
    registry: State<'_, Arc<SpaceRegistry>>,
    driver: State<'_, Driver>,
    space: SpaceHandle,
    client_operation_id: Uuid,
) -> Result<(), String> {
    with_queue(&registry, space.clone(), move |outbox| {
        outbox.cancel(client_operation_id)
    })
    .await?;
    driver.changed(&app, space);
    Ok(())
}

#[tauri::command]
pub async fn operation_retry(
    app: AppHandle,
    registry: State<'_, Arc<SpaceRegistry>>,
    driver: State<'_, Driver>,
    space: SpaceHandle,
    client_operation_id: Uuid,
) -> Result<Job, String> {
    let job = with_queue(&registry, space.clone(), move |outbox| {
        outbox.retry(client_operation_id)
    })
    .await?;
    driver.changed(&app, space);
    Ok(job)
}

#[tauri::command]
pub async fn operation_share_state(
    registry: State<'_, Arc<SpaceRegistry>>,
    space: SpaceHandle,
    skill_id: Uuid,
    team_id: Uuid,
) -> Result<skillhub_core::operation_runner::ShareState, String> {
    let session = registry.snapshot(false).await?.ok_or("请先登录 SkillHub")?;
    skillhub_core::spaces::require_handle(&session, &space)?;
    skillhub_core::operation_runner::read_share_state(
        &skillhub_core::skillhub_dir(),
        &session,
        skill_id,
        team_id,
    )
    .await
}

#[tauri::command]
pub async fn operation_avatar_preview(
    registry: State<'_, Arc<SpaceRegistry>>,
    space: SpaceHandle,
    client_operation_id: Uuid,
) -> Result<Option<skillhub_core::operation_runner::AvatarPreview>, String> {
    with_queue(&registry, space, move |outbox| {
        skillhub_core::operation_runner::avatar_preview(outbox, client_operation_id)
    })
    .await
}

#[tauri::command]
pub async fn operation_wake(
    registry: State<'_, Arc<SpaceRegistry>>,
    driver: State<'_, Driver>,
    space: SpaceHandle,
) -> Result<(), String> {
    let session = registry.snapshot(false).await?.ok_or("请先登录 SkillHub")?;
    skillhub_core::spaces::require_handle(&session, &space)?;
    driver.wake();
    Ok(())
}
