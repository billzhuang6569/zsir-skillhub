use reqwest::Url;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_deep_link::DeepLinkExt;

pub(crate) use crate::official_channel::APP_OPEN_LINK;
use crate::official_channel::{DEEP_LINK_SCHEME, INVITE_PREFIX};
use crate::spaces::{canonical_base, normalize_base};
const MAX_LINK_LENGTH: usize = 4096;
const MAX_CLIPBOARD_LENGTH: usize = 64 * 1024;
/// The invite poll waits at most this long; a slower read keeps running in the background and
/// its result is handed to a later poll.
const CLIPBOARD_READ_TIMEOUT: Duration = Duration::from_secs(3);
/// After a failed read the same clipboard sequence waits before it is read again: 2 s, then
/// doubling up to 60 s. A broken clipboard owner therefore cannot keep a background thread
/// blocked back to back, yet the sequence is never given up — once the owner recovers, the
/// next retry delivers it (#224 review).
const CLIPBOARD_RETRY_BASE: Duration = Duration::from_secs(2);
const CLIPBOARD_RETRY_MAX: Duration = Duration::from_secs(60);

/// Backoff before retrying a sequence whose read failed `failures` times in a row.
fn clipboard_retry_delay(failures: u32) -> Duration {
    let doublings = failures.saturating_sub(1).min(16);
    CLIPBOARD_RETRY_BASE
        .saturating_mul(1u32 << doublings)
        .min(CLIPBOARD_RETRY_MAX)
}

/// State of the team-invite clipboard poll (#223).
///
/// Windows can block a clipboard read for up to 30 s when the owner uses delayed rendering and
/// stops answering WM_RENDERFORMAT (seen with the Parallels clipboard agent). Reads therefore run
/// on a worker, at most one at a time, and a clipboard sequence is only marked as handled once
/// its text has actually been delivered to the page.
struct ClipboardPoll {
    /// Sequence whose text was delivered. Only a successful delivery moves it.
    handled: Option<u32>,
    /// The latest failed sequence, how many reads of it failed in a row, and when it may be
    /// read again.
    failures: Option<Failure>,
    /// A finished read nobody has consumed yet, e.g. one that outlived the caller's timeout.
    pending: Option<(u32, Result<String, String>)>,
    #[cfg(test)]
    before_claim: Option<Box<dyn FnOnce() + Send>>,
}

#[derive(Clone, Copy)]
struct Failure {
    sequence: u32,
    count: u32,
    retry_at: Instant,
}

impl ClipboardPoll {
    const fn new() -> Self {
        Self {
            handled: None,
            failures: None,
            pending: None,
            #[cfg(test)]
            before_claim: None,
        }
    }

    /// Records the outcome of a finished read and returns what the page should receive.
    /// Sequence 0 means the platform cannot tell clipboard changes apart; nothing is recorded.
    fn settle(
        &mut self,
        sequence: u32,
        result: Result<String, String>,
        now: Instant,
    ) -> Result<String, String> {
        if sequence == 0 {
            return result;
        }
        match &result {
            Ok(_) => {
                self.handled = Some(sequence);
                self.failures = None;
            }
            Err(_) => {
                let count = match self.failures {
                    Some(failure) if failure.sequence == sequence => {
                        failure.count.saturating_add(1)
                    }
                    _ => 1,
                };
                self.failures = Some(Failure {
                    sequence,
                    count,
                    retry_at: now + clipboard_retry_delay(count),
                });
            }
        }
        result
    }

    /// Whether `sequence` is still cooling down after a failed read at `now`.
    fn cooling(&self, sequence: u32, now: Instant) -> bool {
        matches!(self.failures, Some(failure) if failure.sequence == sequence && now < failure.retry_at)
    }
}

static CLIPBOARD_POLL: Mutex<ClipboardPoll> = Mutex::new(ClipboardPoll::new());
/// Set while a worker is reading; mutations also hold CLIPBOARD_POLL's lock so a
/// new reader cannot overtake an unconsumed result.
static CLIPBOARD_READING: AtomicBool = AtomicBool::new(false);
#[derive(Default)]
pub struct PendingDeepLinks(Mutex<Vec<QueuedDeepLink>>, Mutex<Vec<DeepLinkClaim>>);

struct DeepLinkClaim {
    space: crate::server_request::SpaceHandle,
    request_id: String,
    links: Option<Vec<String>>,
}

struct QueuedDeepLink {
    url: String,
    space: Option<crate::server_request::SpaceHandle>,
}

fn normalized_invite_link(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.len() > MAX_LINK_LENGTH || !trimmed.starts_with(INVITE_PREFIX) {
        return None;
    }
    let url = Url::parse(trimmed).ok()?;
    if url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.host_str() != Some("join-team")
    {
        return None;
    }
    let raw_token = trimmed.strip_prefix(INVITE_PREFIX)?.split('?').next()?;
    if raw_token.contains(['&', '=', '+', '#']) {
        return None;
    }
    let mut token_url = url.clone();
    token_url.set_query(Some(raw_token));
    let token = token_url.query_pairs().next()?.0.into_owned();
    let parts: Vec<_> = token.split('.').collect();
    if parts.len() != 3
        || parts[0] != "shti1"
        || parts[1].len() != 54
        || parts[2].len() != 27
        || !parts[1..].iter().all(|part| {
            part.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    {
        return None;
    }
    let queries: Vec<_> = url.query_pairs().collect();
    if queries.is_empty() {
        return Some(format!("{INVITE_PREFIX}{token}"));
    }
    if queries.len() != 1 || queries[0].0 != "server" {
        return None;
    }
    let server = normalize_invite_server(queries[0].1.to_string()).ok()?;
    let mut normalized = Url::parse(&format!("{INVITE_PREFIX}{token}")).ok()?;
    normalized.query_pairs_mut().append_pair("server", &server);
    Some(normalized.to_string())
}

#[tauri::command]
pub fn normalize_invite_server(value: String) -> Result<String, String> {
    normalize_base(&value).map(|base| canonical_base(&base))
}

fn is_app_open_link(value: &str) -> bool {
    value.trim() == APP_OPEN_LINK || value.trim().strip_suffix('/') == Some(APP_OPEN_LINK)
}

fn normalized_team_skill_link(value: &str) -> Option<String> {
    if value.len() > MAX_LINK_LENGTH
        || !value.starts_with(&format!("{DEEP_LINK_SCHEME}://team-skill/"))
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    if value.split('?').next()? != format!("{DEEP_LINK_SCHEME}://team-skill{}", url.path()) {
        return None;
    }
    if url.host_str() != Some("team-skill")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let parts: Vec<_> = url.path().split('/').collect();
    if parts.len() != 3
        || !parts[1..].iter().all(|part| {
            part.len() == 36
                && uuid::Uuid::parse_str(part).is_ok()
                && matches!(part.as_bytes()[14], b'1'..=b'8')
                && matches!(part.as_bytes()[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
        })
    {
        return None;
    }
    let query = url.query()?;
    if !query.starts_with("server=") || query.contains('&') {
        return None;
    }
    let params: Vec<_> = url.query_pairs().collect();
    if params.len() != 1 || params[0].0 != "server" {
        return None;
    }
    let server = normalize_invite_server(params[0].1.to_string()).ok()?;
    let mut normalized = url.clone();
    normalized.set_query(None);
    normalized.query_pairs_mut().append_pair("server", &server);
    Some(normalized.to_string())
}

fn standard_uuid(value: &str) -> bool {
    value.len() == 36
        && uuid::Uuid::parse_str(value).is_ok()
        && matches!(value.as_bytes()[14], b'1'..=b'8')
        && matches!(
            value.as_bytes()[19],
            b'8' | b'9' | b'a' | b'b' | b'A' | b'B'
        )
}

fn normalized_marketplace_link(value: &str) -> Option<String> {
    let prefix = format!("{DEEP_LINK_SCHEME}://marketplace/");
    if value.len() > MAX_LINK_LENGTH || !value.starts_with(&prefix) {
        return None;
    }
    // Check the original path before Url can collapse dot segments.
    if !standard_uuid(value.strip_prefix(&prefix)?.split('?').next()?) {
        return None;
    }
    let url = Url::parse(value).ok()?;
    if url.scheme() != DEEP_LINK_SCHEME || url.host_str() != Some("marketplace")
        || !url.username().is_empty() || url.password().is_some()
        || url.port().is_some() || url.fragment().is_some()
        // Reject raw paths that URL parsing would silently repair (e.g. ../).
        || value.split('?').next()? != format!("{DEEP_LINK_SCHEME}://marketplace{}", url.path())
    {
        return None;
    }
    let listing = url.path().strip_prefix('/')?;
    if !standard_uuid(listing) {
        return None;
    }
    let mut parameters = std::collections::BTreeMap::new();
    for (key, value) in url.query_pairs() {
        let valid = match key.as_ref() {
            "action" => matches!(value.as_ref(), "install" | "discuss"),
            "intentId" | "versionId" => standard_uuid(&value),
            "intentKey" => {
                (16..=128).contains(&value.len())
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
            }
            _ => false,
        };
        if !valid
            || parameters
                .insert(key.into_owned(), value.into_owned())
                .is_some()
        {
            return None;
        }
    }
    if !parameters.contains_key("action") {
        return None;
    }
    let mut normalized = url.clone();
    normalized.set_query(None);
    normalized.query_pairs_mut().extend_pairs(parameters);
    Some(normalized.to_string())
}

fn unique_invite_links<I>(values: I) -> Vec<String>
where
    I: IntoIterator,
    I::Item: AsRef<str>,
{
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter_map(|value| normalized_invite_link(value.as_ref()))
        .filter(|value| seen.insert(value.clone()))
        .collect()
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn enqueue_deep_links<I>(app: &AppHandle, values: I)
where
    I: IntoIterator,
    I::Item: AsRef<str>,
{
    let state = app.try_state::<PendingDeepLinks>();
    let space = match skillhub_core::runtime_env::optional_session_snapshot_at(
        &skillhub_core::skillhub_dir(),
    ) {
        Ok(session) => session
            .as_ref()
            .map(|session| crate::server_request::SpaceRegistry::handle(Some(session))),
        // Only genuine cold-start absence is unbound. A busy or unreadable
        // session must never turn an existing account's click into new work.
        Err(_) => {
            focus_main_window(app);
            return;
        }
    };
    dispatch_deep_links_in_space(
        state.as_deref(),
        values,
        space,
        || {
            let _ = app.emit("skillhub-deep-link", ());
        },
        || focus_main_window(app),
    );
}

fn dispatch_deep_links_in_space<I>(
    state: Option<&PendingDeepLinks>,
    values: I,
    space: Option<crate::server_request::SpaceHandle>,
    emit: impl FnOnce(),
    focus: impl FnOnce(),
) where
    I: IntoIterator,
    I::Item: AsRef<str>,
{
    let values = values
        .into_iter()
        .map(|value| value.as_ref().trim().to_string())
        .collect::<Vec<_>>();
    let open_requested = values.iter().any(|value| is_app_open_link(value));
    let mut links = unique_invite_links(&values);
    for link in values.iter().filter_map(|value| {
        normalized_team_skill_link(value).or_else(|| normalized_marketplace_link(value))
    }) {
        if !links.contains(&link) {
            links.push(link);
        }
    }
    if links.is_empty() && !open_requested {
        return;
    }
    if !links.is_empty() {
        if let Some(state) = state {
            if let Ok(mut pending) = state.0.lock() {
                for link in &links {
                    if !pending
                        .iter()
                        .any(|item| item.url == *link && item.space == space)
                    {
                        pending.push(QueuedDeepLink {
                            url: link.clone(),
                            space: space.clone(),
                        });
                    }
                }
            }
        }
        // This is a wakeup only. Both live and startup consumers must atomically
        // take the queue; emitting the payload as work caused replay on re-listen.
        emit();
    }
    focus();
}

fn plugin_link_strings(urls: &[Url]) -> impl Iterator<Item = String> + '_ {
    // tauri-plugin-deep-link 2.4.9 exposes Url, not the original string: RFC
    // dot-segment normalization has already happened and cannot be undone here.
    // Reapply the full scheme/host/path/UUID/query whitelist to that normalized
    // value. Raw argv/string ingress above additionally rejects original dots.
    urls.iter().map(ToString::to_string)
}

pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(urls) = app.deep_link().get_current()? {
        enqueue_deep_links(app.handle(), plugin_link_strings(&urls));
    }
    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        enqueue_deep_links(&handle, plugin_link_strings(&event.urls()));
    });
    Ok(())
}

#[tauri::command]
pub fn take_pending_deep_links(
    state: State<'_, PendingDeepLinks>,
    space: crate::server_request::SpaceHandle,
    allow_unbound: bool,
    request_id: Option<String>,
) -> Result<Vec<String>, String> {
    skillhub_core::spaces::require_current_handle(&space)?;
    state.claim_for(&space, allow_unbound, request_id.as_deref())
}

impl PendingDeepLinks {
    fn claim_for(
        &self,
        space: &crate::server_request::SpaceHandle,
        allow_unbound: bool,
        request_id: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let Some(request_id) = request_id else {
            return Ok(self.take_for(space, allow_unbound));
        };
        if uuid::Uuid::parse_str(request_id).is_err() {
            return Err("Invalid deep link claim".into());
        }
        let mut claims = self
            .1
            .lock()
            .map_err(|_| "Deep link claim lock unavailable")?;
        claims.retain(|claim| claim.space.generation >= space.generation);
        if let Some(claim) = claims
            .iter()
            .find(|claim| claim.space == *space && claim.request_id == request_id)
        {
            return claim
                .links
                .clone()
                .ok_or_else(|| "Deep link claim already retired".into());
        }
        let links = self.take_for(space, allow_unbound);
        // The consumer advances the ID only after receiving the prior claim.
        // Bound retained payloads. Keep retired IDs until the session changes:
        // an old IPC arriving after eviction must never dequeue a newer click.
        if claims.len() >= 32 {
            let retired = claims.len() - 32;
            claims[retired].links = None;
        }
        claims.push(DeepLinkClaim {
            space: space.clone(),
            request_id: request_id.into(),
            links: Some(links.clone()),
        });
        Ok(links)
    }
    fn take_for(
        &self,
        space: &crate::server_request::SpaceHandle,
        allow_unbound: bool,
    ) -> Vec<String> {
        match self.0.lock() {
            Ok(mut pending) => {
                let mut links = Vec::new();
                pending.retain(|item| {
                    if item.space.as_ref() == Some(space) || (allow_unbound && item.space.is_none())
                    {
                        links.push(item.url.clone());
                        false
                    } else {
                        // A checked take can reach this mutex after the native
                        // session advanced. Never remove a newer session's click.
                        item.space
                            .as_ref()
                            .is_some_and(|owner| owner.generation >= space.generation)
                    }
                });
                links
            }
            Err(_) => Vec::new(),
        }
    }

    #[cfg(test)]
    fn take(&self) -> Vec<String> {
        match self.0.lock() {
            Ok(mut pending) => std::mem::take(&mut *pending)
                .into_iter()
                .map(|item| item.url)
                .collect(),
            Err(_) => Vec::new(),
        }
    }
}

#[cfg(test)]
fn dispatch_deep_links<I>(
    state: Option<&PendingDeepLinks>,
    values: I,
    emit: impl FnOnce(),
    focus: impl FnOnce(),
) where
    I: IntoIterator,
    I::Item: AsRef<str>,
{
    dispatch_deep_links_in_space(state, values, None, emit, focus);
}

#[cfg(windows)]
fn clipboard_sequence() -> u32 {
    // SAFETY: GetClipboardSequenceNumber takes no arguments and only reads a counter.
    unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() }
}

#[cfg(not(windows))]
fn clipboard_sequence() -> u32 {
    0
}

fn lock_poll(state: &Mutex<ClipboardPoll>) -> std::sync::MutexGuard<'_, ClipboardPoll> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Releases the reader on panic too. Normal completion disarms this under the state lock
/// after parking the result, so this guard cannot clear a later worker's claim.
struct ReadingGuard {
    state: &'static Mutex<ClipboardPoll>,
    reading: &'static AtomicBool,
    armed: bool,
}

impl Drop for ReadingGuard {
    fn drop(&mut self) {
        if self.armed {
            let _poll = lock_poll(self.state);
            self.reading.store(false, Ordering::SeqCst);
        }
    }
}

/// One poll of the clipboard for clipboard sequence `sequence`.
///
/// - A result parked by an earlier, slower read is delivered first.
/// - A sequence that was already delivered is not read again; one whose read failed waits
///   for its backoff and is then read again.
/// - While another read is in flight nothing is recorded, so a sequence that changes meanwhile
///   is read once that worker finishes.
/// - Otherwise `read` runs on a blocking worker; the caller waits at most `timeout`, and a later
///   result is parked for the next poll instead of being dropped.
///
/// `None` means there is nothing to deliver this time.
async fn poll_clipboard<R>(
    state: &'static Mutex<ClipboardPoll>,
    reading: &'static AtomicBool,
    sequence: u32,
    now: Instant,
    timeout: Duration,
    read: R,
) -> Option<Result<String, String>>
where
    R: FnOnce() -> Result<String, String> + Send + 'static,
{
    {
        let mut poll = lock_poll(state);
        if let Some((parked, result)) = poll.pending.take() {
            return Some(poll.settle(parked, result, now));
        }
        if sequence != 0 && (poll.handled == Some(sequence) || poll.cooling(sequence, now)) {
            return None;
        }
        #[cfg(test)]
        if let Some(hook) = poll.before_claim.take() {
            hook();
        }
        if reading.swap(true, Ordering::SeqCst) {
            return None;
        }
    }
    let (done, finished) = tokio::sync::oneshot::channel::<()>();
    let worker = tauri::async_runtime::spawn_blocking(move || {
        let mut guard = ReadingGuard {
            state,
            reading,
            armed: true,
        };
        let result = read();
        {
            let mut poll = lock_poll(state);
            poll.pending = Some((sequence, result));
            // Publish and release atomically, before waking the caller (#376, #378).
            reading.store(false, Ordering::SeqCst);
            guard.armed = false;
        }
        let _ = done.send(());
    });
    drop(worker);
    let _ = tokio::time::timeout(timeout, finished).await;
    let mut poll = lock_poll(state);
    let (parked, result) = poll.pending.take()?;
    Some(poll.settle(parked, result, now))
}

/// Reads clipboard text for the team-invite poll without ever blocking the main thread.
/// Async commands run on the async runtime instead of the Windows UI thread (#223).
/// Returns `None` when there is nothing new to deliver: the clipboard was already handled,
/// a read is still in flight, or the read is slower than [`CLIPBOARD_READ_TIMEOUT`] (its
/// result is then delivered by a later poll).
#[tauri::command]
pub async fn read_clipboard_text(app: AppHandle) -> Result<Option<String>, String> {
    let read = move || {
        app.clipboard()
            .read_text()
            .map_err(|error| error.to_string())
    };
    match poll_clipboard(
        &CLIPBOARD_POLL,
        &CLIPBOARD_READING,
        clipboard_sequence(),
        Instant::now(),
        CLIPBOARD_READ_TIMEOUT,
        read,
    )
    .await
    {
        None => Ok(None),
        Some(Err(error)) => Err(error),
        Some(Ok(value)) if value.len() > MAX_CLIPBOARD_LENGTH => Ok(Some(String::new())),
        Some(Ok(value)) => Ok(Some(value)),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn retrying_a_claim_replays_old_batch_before_new_clicks_and_preserves_other_sessions() {
        let state = super::PendingDeepLinks::default();
        let a = crate::server_request::SpaceHandle {
            space_id: "official".into(),
            generation: 1,
        };
        let b = crate::server_request::SpaceHandle {
            space_id: "official".into(),
            generation: 2,
        };
        let old = marketplace("action=install");
        let new = marketplace("action=discuss");
        super::dispatch_deep_links_in_space(Some(&state), [&old], None, || {}, || {});
        let id = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            state.claim_for(&a, true, Some(&id)).unwrap(),
            std::slice::from_ref(&old)
        );
        super::dispatch_deep_links_in_space(Some(&state), [&new], Some(a.clone()), || {}, || {});
        super::dispatch_deep_links_in_space(Some(&state), [&old], Some(b.clone()), || {}, || {});
        assert_eq!(
            state.claim_for(&a, false, Some(&id)).unwrap(),
            std::slice::from_ref(&old)
        );
        assert_eq!(
            state
                .claim_for(&a, false, Some(&uuid::Uuid::new_v4().to_string()))
                .unwrap(),
            std::slice::from_ref(&new)
        );
        for _ in 0..33 {
            state
                .claim_for(&a, false, Some(&uuid::Uuid::new_v4().to_string()))
                .unwrap();
        }
        super::dispatch_deep_links_in_space(Some(&state), [&new], Some(a.clone()), || {}, || {});
        assert!(state.claim_for(&a, false, Some(&id)).is_err());
        assert_eq!(
            state
                .claim_for(&a, false, Some(&uuid::Uuid::new_v4().to_string()))
                .unwrap(),
            [new]
        );
        assert_eq!(
            state
                .claim_for(&b, false, Some(&uuid::Uuid::new_v4().to_string()))
                .unwrap(),
            [old]
        );
        assert!(state.1.lock().unwrap().iter().all(|claim| claim.space == b));
    }

    #[test]
    fn session_owned_take_never_discards_newer_clicks() {
        let state = super::PendingDeepLinks::default();
        let a = crate::server_request::SpaceHandle {
            space_id: "official".into(),
            generation: 1,
        };
        let b = crate::server_request::SpaceHandle {
            space_id: "official".into(),
            generation: 2,
        };
        let link = marketplace("action=install");
        for space in [&a, &b] {
            super::dispatch_deep_links_in_space(
                Some(&state),
                [&link],
                Some(space.clone()),
                || {},
                || {},
            );
        }
        assert_eq!(state.take_for(&a, false), vec![link.clone()]);
        assert_eq!(state.take_for(&b, false), vec![link.clone()]);
        super::dispatch_deep_links_in_space(Some(&state), [&link], Some(a), || {}, || {});
        super::dispatch_deep_links_in_space(Some(&state), [&link], Some(b.clone()), || {}, || {});
        assert_eq!(state.take_for(&b, false), vec![link]);
        assert!(state.take().is_empty());
    }
    const LISTING: &str = "22222222-2222-4222-8222-222222222222";
    const INTENT: &str = "33333333-3333-4333-8333-333333333333";

    fn marketplace(query: &str) -> String {
        format!(
            "{}://marketplace/{LISTING}?{query}",
            crate::official_channel::DEEP_LINK_SCHEME
        )
    }

    #[test]
    fn marketplace_contract_crosses_web_native_and_frontend() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let output = std::process::Command::new("node")
            .current_dir(&root)
            .args(["--experimental-strip-types", "--input-type=module", "-e", &format!(r#"
                import {{ buildMarketplaceDeepLink as build }} from './landing-page/src/shared/contracts.ts';
                const id = '{LISTING}', intent = '{INTENT}';
                console.log(JSON.stringify([build(id, 'install'), build(id, 'install', intent),
                  build(id, 'install', undefined, 'web:lost-response-1234'),
                  build(id, 'install', undefined, '1765000000000-abc-skillhub'),
                  build(id, 'discuss'), build(id, 'install') + '&versionId=' + intent]));
            "#)])
            .output().expect("Node is required for the shared deep-link contract");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let inputs: Vec<String> = serde_json::from_slice(&output.stdout).unwrap();
        let links: Vec<String> = inputs
            .iter()
            .map(|value| {
                let value = value.replacen(
                    "skillhub:",
                    &format!("{}:", crate::official_channel::DEEP_LINK_SCHEME),
                    1,
                );
                super::normalized_marketplace_link(&value)
                    .expect("Web link must survive the native whitelist")
            })
            .collect();
        let output = std::process::Command::new("node").current_dir(&root)
            .args(["--experimental-strip-types", "--input-type=module", "-e", &format!(r#"
                globalThis.__SKILLHUB_DEV__ = {};
                const {{ parseMarketplaceDeepLink: parse }} = await import('./desktop/src/lib/marketplace-deep-link.ts');
                const links = {};
                for (const link of links) if (!parse(link)) throw Error(link);
                console.log(links.length);
            "#, crate::official_channel::CHANNEL == "dev", serde_json::to_string(&links).unwrap())])
            .output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "6");
        let state = super::PendingDeepLinks::default();
        let mut events = Vec::new();
        let mut focuses = 0;
        super::dispatch_deep_links(
            Some(&state),
            links.iter().chain(links.iter()),
            || events.push(()),
            || focuses += 1,
        );
        assert_eq!(events, vec![()]);
        assert_eq!(focuses, 1);
        // A notification contains no work; the queue is the sole consumer path.
        assert_eq!(state.take(), links);
        assert!(state.take().is_empty());
    }

    #[test]
    fn live_notifications_take_once_and_a_later_explicit_click_is_new_work() {
        let state = super::PendingDeepLinks::default();
        let link = marketplace("action=install");
        for _ in 0..2 {
            let mut received = Vec::new();
            super::dispatch_deep_links(Some(&state), [&link], || received = state.take(), || {});
            assert_eq!(received, vec![link.clone()]);
            assert!(
                state.take().is_empty(),
                "refresh must not replay the live delivery"
            );
        }
    }

    #[test]
    fn plugin_url_boundary_enforces_normalized_whitelist_without_claiming_raw_paths() {
        let valid = marketplace("action=install");
        for path in [format!("old/../{LISTING}"), format!("old/%2e%2e/{LISTING}")] {
            let raw = valid.replace(LISTING, &path);
            assert!(super::normalized_marketplace_link(&raw).is_none());
            let urls = [super::Url::parse(&raw).unwrap()];
            let normalized = super::plugin_link_strings(&urls).next().unwrap();
            assert_eq!(
                super::normalized_marketplace_link(&normalized),
                Some(valid.clone())
            );
        }
        for raw in [
            valid.replace(LISTING, &format!("old/{LISTING}")),
            valid.replace(LISTING, &format!("%2f{LISTING}")),
            valid.replace(LISTING, &format!("%2e%2e%2f{LISTING}")),
            valid.replace("marketplace", "user@marketplace"),
            valid.replace("marketplace", "marketplace:80"),
            format!("{valid}&extra=x"),
            format!("{valid}#fragment"),
        ] {
            let state = super::PendingDeepLinks::default();
            let urls = [super::Url::parse(&raw).unwrap()];
            super::dispatch_deep_links(
                Some(&state),
                super::plugin_link_strings(&urls),
                || panic!("unsafe normalized URL notified"),
                || panic!("unsafe URL focused"),
            );
            assert!(state.take().is_empty(), "{raw}");
        }
    }

    #[test]
    fn marketplace_invalid_links_never_queue_emit_or_focus() {
        let valid = marketplace("action=install");
        let mut invalid = vec![
            marketplace("action=run"), marketplace("action=install&command=exec"),
            marketplace("action=install&action=discuss"), marketplace("action=install&intentId="),
            marketplace("action=install&intentId=bad"), marketplace("action=install&versionId=bad"),
            marketplace("action=install&intentKey=short"), marketplace("action=install&intentKey=unsafe%3Bcommand-long"),
            marketplace("action=install&intentKey=1765000000000-abc-skillhub&intentKey=1765000000000-abc-skillhub"),
            marketplace(&format!("action=install&versionId={INTENT}&versionId={INTENT}")),
            marketplace(&format!("action=install&intentId={INTENT}&intentId={INTENT}")),
            marketplace(&format!("action=install&intentKey={}", "a".repeat(129))),
            marketplace(&format!("action=install&intentKey={}", "a".repeat(4096))),
            valid.replace(LISTING, "bad"), valid.replace(LISTING, &format!("x/../{LISTING}")),
            valid.replace(LISTING, &format!("{LISTING}/")), valid.replace(LISTING, &format!("/{LISTING}")),
            valid.replace("marketplace", "user:pass@marketplace"), valid.replace("marketplace", "marketplace:80"),
            valid.replace("marketplace", "other"), format!("{valid}#fragment"), format!("{valid}#"),
            marketplace("intentKey=1765000000000-abc-skillhub"),
        ];
        let other = if crate::official_channel::CHANNEL == "dev" {
            "skillhub"
        } else {
            "skillhub-dev"
        };
        invalid.push(format!("{other}://marketplace/{LISTING}?action=install"));
        for value in invalid {
            assert!(
                super::normalized_marketplace_link(&value).is_none(),
                "{value}"
            );
            let state = super::PendingDeepLinks::default();
            super::dispatch_deep_links(
                Some(&state),
                [&value],
                || panic!("invalid event"),
                || panic!("invalid focus"),
            );
            assert!(state.take().is_empty());
        }
    }

    #[test]
    fn marketplace_queue_coexists_with_team_links_and_deduplicates_pending() {
        let install = marketplace("action=install");
        let invite = format!(
            "{}shti1.{}.{}",
            crate::official_channel::INVITE_PREFIX,
            "a".repeat(54),
            "b".repeat(27)
        );
        let team = format!(
            "{}://team-skill/{LISTING}/{INTENT}?server=https%3A%2F%2Fexample.test",
            crate::official_channel::DEEP_LINK_SCHEME
        );
        let state = super::PendingDeepLinks::default();
        let mut events = Vec::new();
        let mut focuses = 0;
        for _ in 0..2 {
            super::dispatch_deep_links(
                Some(&state),
                [&install, &invite, &team, &install],
                || events.push(()),
                || focuses += 1,
            );
        }
        assert_eq!(focuses, 2);
        assert_eq!(events.len(), 2);
        assert_eq!(state.take().len(), 3);
        assert!(state.take().is_empty());
    }
    #[test]
    fn team_skill_links_validate_identity_and_server() {
        let base = format!("{}://team-skill/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", super::DEEP_LINK_SCHEME);
        let valid = format!("{base}?server=https%3A%2F%2Fexample.test%2Fbase");
        assert_eq!(
            super::normalized_team_skill_link(&valid),
            Some(valid.clone())
        );
        for invalid in [
            base.to_string(),
            format!("{valid}&extra=1"),
            format!("{valid}&"),
            valid.replace("?server=", "?&server="),
            format!("{valid}&server=https://other.test"),
            format!("{valid}#fragment"),
            format!("{base}/?server=https://example.test"),
            valid.replace("team-skill/", "other/"),
            valid.replace("team-skill/", "user@team-skill/"),
            valid.replace("team-skill/", "team-skill:99/"),
            valid.replace("11111111-1111-4111-8111-111111111111", "bad"),
            format!("{base}?server=http://evil.test"),
            format!("{valid}{}", "a".repeat(4096)),
        ] {
            assert!(
                super::normalized_team_skill_link(&invalid).is_none(),
                "{invalid}"
            );
        }
    }

    use super::{
        clipboard_retry_delay, is_app_open_link, poll_clipboard, unique_invite_links,
        ClipboardPoll, APP_OPEN_LINK, CLIPBOARD_RETRY_BASE, CLIPBOARD_RETRY_MAX,
    };
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc, Barrier, Mutex};
    use std::time::{Duration, Instant};

    type Poll = &'static Mutex<ClipboardPoll>;
    type Flag = &'static AtomicBool;

    fn fresh() -> (Poll, Flag) {
        (
            Box::leak(Box::new(Mutex::new(ClipboardPoll::new()))),
            Box::leak(Box::new(AtomicBool::new(false))),
        )
    }

    const FAST: Duration = Duration::from_secs(1);
    const SHORT: Duration = Duration::from_millis(50);

    /// A fixed poll time; backoff tests add explicit offsets to it.
    fn t0() -> Instant {
        use std::sync::OnceLock;
        static T0: OnceLock<Instant> = OnceLock::new();
        *T0.get_or_init(Instant::now)
    }

    fn text(value: &str) -> Option<Result<String, String>> {
        Some(Ok(value.to_string()))
    }

    async fn wait_until_idle(reading: Flag) {
        for _ in 0..200 {
            if !reading.load(Ordering::SeqCst) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the worker never finished");
    }

    /// Starts a read of `sequence` that blocks until the returned sender fires.
    async fn blocked_read(
        poll: Poll,
        reading: Flag,
        sequence: u32,
        value: &'static str,
    ) -> mpsc::Sender<()> {
        let (release, wait) = mpsc::channel::<()>();
        let first = poll_clipboard(poll, reading, sequence, t0(), SHORT, move || {
            let _ = wait.recv();
            Ok(value.to_string())
        })
        .await;
        assert_eq!(first, None, "the caller stops waiting after the timeout");
        assert!(
            reading.load(Ordering::SeqCst),
            "the worker still holds the slot"
        );
        release
    }

    #[tokio::test]
    async fn a_delivered_sequence_is_not_read_again() {
        let (poll, reading) = fresh();
        assert_eq!(
            poll_clipboard(poll, reading, 33, t0(), FAST, || Ok("a".into())).await,
            text("a")
        );
        let reread =
            poll_clipboard(poll, reading, 33, t0(), FAST, || panic!("must not read")).await;
        assert_eq!(reread, None);
        assert_eq!(
            poll_clipboard(poll, reading, 34, t0(), FAST, || Ok("b".into())).await,
            text("b")
        );
    }

    #[tokio::test]
    async fn without_a_sequence_every_poll_reads() {
        let (poll, reading) = fresh();
        assert_eq!(
            poll_clipboard(poll, reading, 0, t0(), FAST, || Ok("a".into())).await,
            text("a")
        );
        assert_eq!(
            poll_clipboard(poll, reading, 0, t0(), FAST, || Ok("a".into())).await,
            text("a")
        );
    }

    #[tokio::test]
    async fn a_slow_read_is_delivered_by_a_later_poll() {
        let (poll, reading) = fresh();
        let release = blocked_read(poll, reading, 33, "invite").await;
        release.send(()).expect("release the slow read");
        wait_until_idle(reading).await;

        let late = poll_clipboard(poll, reading, 33, t0(), FAST, || panic!("must not read")).await;
        assert_eq!(late, text("invite"), "the late result is not dropped");
        let again = poll_clipboard(poll, reading, 33, t0(), FAST, || panic!("must not read")).await;
        assert_eq!(again, None, "and it is delivered once");
    }

    #[tokio::test]
    async fn a_new_copy_during_a_blocked_read_is_read_afterwards() {
        let (poll, reading) = fresh();
        let release = blocked_read(poll, reading, 33, "old").await;

        // The user copies an invite (sequence 34) while sequence 33 is still blocked.
        let busy =
            poll_clipboard(poll, reading, 34, t0(), FAST, || panic!("must not overlap")).await;
        assert_eq!(busy, None, "a busy poll skips without recording anything");

        release.send(()).expect("release the blocked read");
        wait_until_idle(reading).await;
        let parked = poll_clipboard(poll, reading, 34, t0(), FAST, || panic!("parked first")).await;
        assert_eq!(parked, text("old"), "the parked result of 33 comes first");

        let fresh_copy =
            poll_clipboard(poll, reading, 34, t0(), FAST, || Ok("invite".into())).await;
        assert_eq!(fresh_copy, text("invite"), "sequence 34 is still read");
    }

    /// Pause B immediately after it found no pending result. On the old implementation A
    /// can publish before B claims reading, so B overwrites A. With an atomic claim B still
    /// holds the state lock here, and A can only publish after B observes the busy reader.
    async fn publication_during_claim(sequence: u32, result: Result<String, String>) {
        let (poll, reading) = fresh();
        let (release_a, wait_a) = mpsc::channel();
        let active = Arc::new(AtomicUsize::new(0));
        let active_a = active.clone();
        let first_result = result.clone();
        assert_eq!(
            poll_clipboard(poll, reading, sequence, t0(), SHORT, move || {
                assert_eq!(active_a.fetch_add(1, Ordering::SeqCst), 0);
                wait_a.recv_timeout(FAST).expect("release A");
                active_a.fetch_sub(1, Ordering::SeqCst);
                first_result
            })
            .await,
            None,
            "A times out while its worker is still reading"
        );
        assert_eq!(
            poll_clipboard(poll, reading, sequence + 1, t0(), FAST, || {
                panic!("a second native reader ran while A was blocked")
            })
            .await,
            None
        );
        let checked = Arc::new(Barrier::new(2));
        let resume = Arc::new(Barrier::new(2));
        let checked_b = checked.clone();
        let resume_b = resume.clone();
        super::lock_poll(poll).before_claim = Some(Box::new(move || {
            checked_b.wait();
            resume_b.wait();
        }));
        let controller = std::thread::spawn(move || {
            checked.wait();
            // B has checked pending. If it released the lock (the old code), park A's
            // result before allowing B to claim reading. Otherwise A must wait for B.
            let lock_released = poll.try_lock().is_ok();
            release_a.send(()).expect("finish A's native read");
            if lock_released {
                let deadline = Instant::now() + FAST;
                while reading.load(Ordering::SeqCst) {
                    if Instant::now() >= deadline {
                        resume.wait();
                        panic!("A did not publish");
                    }
                    std::thread::yield_now();
                }
            }
            resume.wait();
        });
        let active_b = active.clone();
        let b = poll_clipboard(poll, reading, sequence + 1, t0(), FAST, move || {
            assert_eq!(
                active_b.fetch_add(1, Ordering::SeqCst),
                0,
                "native reads overlap"
            );
            active_b.fetch_sub(1, Ordering::SeqCst);
            Ok("B".into())
        })
        .await;
        controller.join().expect("interleaving controller");
        assert_eq!(b, None, "B must observe A's in-flight claim");
        wait_until_idle(reading).await;
        assert_eq!(
            poll_clipboard(poll, reading, sequence + 1, t0(), FAST, || {
                panic!("deliver A before another native read")
            })
            .await,
            Some(result.clone()),
            "A's result is delivered exactly once"
        );
        if sequence == 0 {
            let state = super::lock_poll(poll);
            assert!(state.handled.is_none());
            assert!(state.failures.is_none());
        }
        if sequence != 0 && result.is_err() {
            assert_eq!(
                poll_clipboard(poll, reading, sequence, t0(), FAST, || panic!("cooling")).await,
                None
            );
        }
        let active_b = active.clone();
        assert_eq!(
            poll_clipboard(poll, reading, sequence + 1, t0(), FAST, move || {
                assert_eq!(active_b.fetch_add(1, Ordering::SeqCst), 0);
                active_b.fetch_sub(1, Ordering::SeqCst);
                Ok("B".into())
            })
            .await,
            text("B")
        );
        assert_eq!(
            poll_clipboard(poll, reading, sequence + 1, t0(), FAST, || panic!(
                "B delivered"
            ))
            .await,
            None
        );
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn pending_publication_cannot_be_overtaken_by_a_new_claim() {
        publication_during_claim(33, Ok("A".into())).await;
        publication_during_claim(0, Ok("A without sequence".into())).await;
        publication_during_claim(33, Err("clipboard busy".into())).await;
        publication_during_claim(0, Err("clipboard busy without sequence".into())).await;
    }

    #[tokio::test]
    async fn a_panicking_reader_releases_its_claim() {
        let (poll, reading) = fresh();
        assert_eq!(
            poll_clipboard(poll, reading, 33, t0(), FAST, || panic!(
                "native read panic"
            ))
            .await,
            None
        );
        assert!(!reading.load(Ordering::SeqCst));
        assert_eq!(
            poll_clipboard(poll, reading, 33, t0(), FAST, || Ok("recovered".into())).await,
            text("recovered")
        );
    }

    #[tokio::test]
    async fn a_failed_read_is_retried_for_the_same_sequence() {
        let (poll, reading) = fresh();
        let failed = poll_clipboard(poll, reading, 33, t0(), FAST, || Err("busy".into())).await;
        assert_eq!(failed, Some(Err("busy".to_string())));
        let cooling =
            poll_clipboard(poll, reading, 33, t0(), FAST, || panic!("still cooling")).await;
        assert_eq!(cooling, None, "the same sequence waits for its backoff");
        let retried = poll_clipboard(poll, reading, 33, t0() + CLIPBOARD_RETRY_BASE, FAST, || {
            Ok("invite".into())
        })
        .await;
        assert_eq!(
            retried,
            text("invite"),
            "a temporary error does not consume the sequence"
        );
    }

    #[tokio::test]
    async fn the_same_sequence_succeeds_after_repeated_failures_and_cooldown() {
        let (poll, reading) = fresh();
        let mut now = t0();
        // Four failures in a row: 2 s, 4 s, 8 s, 16 s of backoff.
        for attempt in 1..=4u32 {
            let failed = poll_clipboard(poll, reading, 33, now, FAST, || Err("busy".into())).await;
            assert_eq!(failed, Some(Err("busy".to_string())), "attempt {attempt}");
            let delay = clipboard_retry_delay(attempt);
            let early = poll_clipboard(
                poll,
                reading,
                33,
                now + delay - Duration::from_millis(1),
                FAST,
                || panic!("read during backoff"),
            )
            .await;
            assert_eq!(early, None, "no read before the backoff ends");
            now += delay;
        }
        // The owner has recovered: the very same sequence is still read and delivered.
        let delivered = poll_clipboard(poll, reading, 33, now, FAST, || Ok("invite".into())).await;
        assert_eq!(delivered, text("invite"));
        let again = poll_clipboard(poll, reading, 33, now, FAST, || panic!("delivered")).await;
        assert_eq!(again, None, "only a successful delivery marks it handled");
        // A new copy is not slowed down by the old sequence's backoff.
        let next = poll_clipboard(poll, reading, 34, now, FAST, || Ok("next".into())).await;
        assert_eq!(next, text("next"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_delivered_read_has_already_released_the_in_flight_flag() {
        // #376: the worker used to wake the caller before clearing the flag, so a poll that
        // started right away could see the finished worker as busy and return nothing.
        let (poll, reading) = fresh();
        for sequence in 1..=200u32 {
            let delivered = poll_clipboard(poll, reading, sequence, t0(), FAST, move || {
                Ok(format!("v{sequence}"))
            })
            .await;
            assert_eq!(delivered, text(&format!("v{sequence}")));
            assert!(
                !reading.load(Ordering::SeqCst),
                "flag still set after delivery {sequence}"
            );
        }
    }

    #[test]
    fn retry_backoff_doubles_and_is_capped() {
        assert_eq!(clipboard_retry_delay(1), CLIPBOARD_RETRY_BASE);
        assert_eq!(clipboard_retry_delay(2), CLIPBOARD_RETRY_BASE * 2);
        assert_eq!(clipboard_retry_delay(3), CLIPBOARD_RETRY_BASE * 4);
        assert_eq!(clipboard_retry_delay(6), CLIPBOARD_RETRY_MAX);
        assert_eq!(clipboard_retry_delay(u32::MAX), CLIPBOARD_RETRY_MAX);
    }

    #[test]
    fn invitation_servers_use_the_space_normalizer() {
        let token = format!("shti1.{}.{}", "a".repeat(54), "b".repeat(27));
        let prefix = crate::official_channel::INVITE_PREFIX;
        let legacy = format!("{prefix}{token}");
        assert_eq!(super::normalized_invite_link(&legacy), Some(legacy.clone()));
        let encoded_token = legacy.replace("shti1.", "shti1%2E");
        assert_eq!(super::normalized_invite_link(&encoded_token), Some(legacy));
        let link = format!("{prefix}{token}?server=https%3A%2F%2FEXAMPLE.test%3A443%2Fbase%2F");
        let normalized = super::normalized_invite_link(&link).unwrap();
        let url = reqwest::Url::parse(&normalized).unwrap();
        assert_eq!(
            url.query_pairs().next().unwrap().1,
            "https://example.test/base"
        );
        for base in [
            "http://evil.test",
            "https://u:p@example.test",
            "https://example.test/a/../b",
            "https://example.test/%61",
            "https://example.test?q=1",
            "https://example.test#fragment",
        ] {
            let mut url = reqwest::Url::parse(&format!("{prefix}{token}")).unwrap();
            url.query_pairs_mut().append_pair("server", base);
            assert!(super::normalized_invite_link(url.as_str()).is_none());
        }
        for query in [
            "server=",
            "server=https://one.test&server=https://two.test",
            "other=https://example.test",
        ] {
            assert!(super::normalized_invite_link(&format!("{prefix}{token}?{query}")).is_none());
        }
        assert!(super::normalized_invite_link(&format!("{prefix}bad-token")).is_none());
        assert!(super::normalized_invite_link(&format!("{prefix}x/../{token}")).is_none());
        assert!(super::normalize_invite_server("http://127.0.0.1:3001/".into()).is_ok());
    }

    #[test]
    fn only_skillhub_invites_are_forwarded_once() {
        let invite = format!(
            "{}shti1.{}.{}",
            crate::official_channel::INVITE_PREFIX,
            "a".repeat(54),
            "b".repeat(27)
        );
        assert_eq!(
            unique_invite_links([invite.as_str(), "https://example.com", invite.as_str()]),
            vec![invite.to_string()]
        );
    }

    #[test]
    fn fixed_open_link_is_not_forwarded_as_an_invite() {
        assert!(unique_invite_links([APP_OPEN_LINK]).is_empty());
        assert!(is_app_open_link(APP_OPEN_LINK));
        assert!(is_app_open_link(&format!("{APP_OPEN_LINK}/")));
        assert!(!is_app_open_link(&format!("{APP_OPEN_LINK}/anything")));
        assert!(!is_app_open_link(&format!("{APP_OPEN_LINK}//")));
        let other = if crate::official_channel::CHANNEL == "dev" {
            "skillhub"
        } else {
            "skillhub-dev"
        };
        assert!(!is_app_open_link(&format!("{other}://open")));
        assert!(
            unique_invite_links([format!("{other}://join-team/shti1.payload.signature")])
                .is_empty()
        );
    }
}
