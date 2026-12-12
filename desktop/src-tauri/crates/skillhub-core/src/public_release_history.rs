//! Fixed public source, deliberately independent of the instance HTTP/session clients.
use reqwest::{redirect::Policy, Url};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

pub(crate) const MAX_BYTES: usize = 2 * 1024 * 1024;
pub type Caches = Mutex<HashMap<String, Arc<SourceCache>>>;
pub(crate) static CACHE: LazyLock<Caches> = LazyLock::new(|| Mutex::new(HashMap::new()));
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    history: Option<Value>,
    checked_at: Option<u64>,
    stale: bool,
    retry_at: Option<u64>,
}
#[derive(Default)]
pub struct Cache {
    snapshot: Snapshot,
    next: Option<Instant>,
    failures: u32,
}
#[derive(Default)]
pub struct SourceCache {
    state: Mutex<Cache>,
    flight: Mutex<()>,
}
pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(crate) fn source_url(origin: &str) -> Result<Url, String> {
    let mut url = Url::parse(origin).map_err(|_| "发布来源无效")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("发布来源无效".into());
    }
    url.path_segments_mut()
        .map_err(|_| "发布来源无效")?
        .pop_if_empty()
        .push("releases.json");
    Ok(url)
}
pub(crate) fn compiled_source() -> Result<Url, String> {
    source_url(&crate::official_channel::COMPILED.site_origin)
}
pub(crate) fn same_origin(left: &Url, right: &Url) -> bool {
    left.origin() == right.origin() && right.username().is_empty() && right.password().is_none()
}
pub(crate) async fn download(url: Url) -> Result<Value, String> {
    let origin = url.clone();
    let builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 || !same_origin(&origin, attempt.url()) {
                attempt.error("发布来源重定向被拒绝")
            } else {
                attempt.follow()
            }
        }));
    #[cfg(test)]
    let builder = builder.no_proxy();
    let client = builder.build().map_err(|_| "无法检查公开发布记录")?;
    let mut response = client
        .get(url)
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|_| "无法检查公开发布记录")?
        .error_for_status()
        .map_err(|_| "无法检查公开发布记录")?;
    // shortcut: reject compressed bodies; add bounded decoding if the release host requires compression.
    if response
        .headers()
        .get(reqwest::header::CONTENT_ENCODING)
        .is_some_and(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return Err("不支持压缩的发布记录".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "无法检查公开发布记录")? {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Err("HISTORY_LIMIT_EXCEEDED".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    parse_history(&bytes)
}
impl Cache {
    fn record(&mut self, result: Result<Value, String>, now: Instant, wall: u64) {
        let delay = match result {
            Ok(history) => {
                self.snapshot.history = Some(history);
                self.snapshot.checked_at = Some(wall);
                self.snapshot.stale = false;
                self.failures = 0;
                60
            }
            Err(_) => {
                self.snapshot.stale = true;
                self.failures = self.failures.saturating_add(1);
                (60u64 << self.failures.saturating_sub(1).min(6)).min(3600)
            }
        };
        self.next = Some(now + Duration::from_secs(delay));
        self.snapshot.retry_at = Some(wall + delay * 1000);
    }
}
pub async fn public_release_history_status() -> Result<Snapshot, String> {
    let url = compiled_source()?;
    Ok(cached_status(&CACHE, url.as_str()).await)
}
pub async fn fetch_public_release_history() -> Result<Snapshot, String> {
    let url = compiled_source()?;
    Ok(cached_fetch(&CACHE, url.as_str(), download(url.clone())).await)
}
pub(crate) async fn cached_fetch(
    caches: &Caches,
    source: &str,
    fetch: impl std::future::Future<Output = Result<Value, String>>,
) -> Snapshot {
    let source = source_cache(caches, source).await;
    // Only fetchers hold the per-source guard; status readers use the short state lock.
    let _flight = source.flight.lock().await;
    {
        let cache = source.state.lock().await;
        if cache.next.is_some_and(|next| Instant::now() < next) {
            return cache.snapshot.clone();
        }
    }
    let result = fetch.await;
    let mut cache = source.state.lock().await;
    cache.record(result, Instant::now(), now_ms());
    cache.snapshot.clone()
}
pub(crate) async fn source_cache(caches: &Caches, source: &str) -> Arc<SourceCache> {
    caches
        .lock()
        .await
        .entry(source.to_string())
        .or_default()
        .clone()
}
pub(crate) async fn cached_status(caches: &Caches, source: &str) -> Snapshot {
    source_cache(caches, source)
        .await
        .state
        .lock()
        .await
        .snapshot
        .clone()
}

pub(crate) fn stable(value: &Value) -> bool {
    value.as_str().is_some_and(stable_str)
}
pub(crate) fn stable_str(value: &str) -> bool {
    value.len() <= 64
        && value.split('.').count() == 3
        && value.split('.').all(|part| {
            !part.is_empty()
                && (part == "0" || !part.starts_with('0'))
                && part.bytes().all(|b| b.is_ascii_digit())
        })
}
pub(crate) fn compare(a: &str, b: &str) -> std::cmp::Ordering {
    for (a, b) in a.split('.').zip(b.split('.')) {
        let order = a.len().cmp(&b.len()).then_with(|| a.cmp(b));
        if !order.is_eq() {
            return order;
        }
    }
    std::cmp::Ordering::Equal
}
pub(crate) fn text(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        // ECMAScript whitespace includes BOM but excludes NEXT LINE (U+0085).
        !s.trim_matches(|c| {
            matches!(
                c,
                '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
                    | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
                    | '\u{205f}' | '\u{3000}' | '\u{feff}'
            )
        })
        .is_empty()
            && s.len() <= 2000
            && !s
                .chars()
                .any(|c| c.is_ascii_control() || c == '<' || c == '>')
    })
}
pub(crate) fn texts(value: &Value, nonempty: bool) -> bool {
    value
        .as_array()
        .is_some_and(|v| (!nonempty || !v.is_empty()) && v.len() <= 32 && v.iter().all(text))
}
pub(crate) fn hex(value: &Value, length: usize) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == length
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
pub(crate) fn known_server(value: &Value) -> bool {
    value["schemaVersion"] == 1 && value["kind"] == "server"
}
pub(crate) fn known_non_server(release: &Value) -> bool {
    !release["selfhost"].is_object()
        || (release["selfhost"]["schemaVersion"] == 1
            && release["selfhost"]["kind"] == "not_applicable")
}
pub fn parse_history(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() > MAX_BYTES {
        return Err("HISTORY_LIMIT_EXCEEDED".into());
    }
    let history: Value = serde_json::from_slice(bytes).map_err(|_| "HISTORY_SCHEMA_INVALID")?;
    validate(&history)?;
    Ok(history)
}
pub(crate) fn validate(history: &Value) -> Result<(), String> {
    macro_rules! require {
        ($condition:expr, $code:literal) => {
            if !$condition {
                return Err($code.into());
            }
        };
    }
    require!(
        history.is_object() && history["schemaVersion"] == 1 && history["releases"].is_array(),
        "HISTORY_SCHEMA_INVALID"
    );
    let releases = history["releases"].as_array().unwrap();
    require!(releases.len() <= 500, "HISTORY_LIMIT_EXCEEDED");
    let mut versions = HashMap::new();
    for r in releases {
        require!(
            r.is_object() && stable(&r["version"]),
            "RELEASE_VERSION_INVALID"
        );
        let version = r["version"].as_str().unwrap();
        require!(
            versions.insert(version, r).is_none(),
            "RELEASE_VERSION_DUPLICATE"
        );
        require!(r["status"] == "published", "RELEASE_STATUS_INVALID");
        require!(
            text(&r["title"]) && texts(&r["highlights"], true) && texts(&r["platforms"], false),
            "RELEASE_TEXT_INVALID"
        );
        require!(
            r.get("releasedAt").is_some_and(|v| v.is_null()
                || v.as_str().is_some_and(|s| s.len() == 10
                    && s.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 {
                        b == b'-'
                    } else {
                        b.is_ascii_digit()
                    }))),
            "RELEASE_DATE_INVALID"
        );
        let Some(sh) = r.get("selfhost") else {
            require!(compare(version, "0.35.0").is_lt(), "SELFHOST_BLOCK_MISSING");
            continue;
        };
        require!(sh.is_object(), "SELFHOST_BLOCK_INVALID");
        if sh["schemaVersion"] != 1 || (sh["kind"] != "server" && sh["kind"] != "not_applicable") {
            continue;
        }
        let fields: &[&str] = if sh["kind"] == "server" {
            &[
                "schemaVersion",
                "kind",
                "withdrawn",
                "tag",
                "commit",
                "expectedBuildId",
                "serverHighlights",
                "minUpgradeFrom",
                "requiredIntermediateVersions",
                "migrationRequired",
                "manualSteps",
            ]
        } else {
            &["schemaVersion", "kind"]
        };
        require!(
            fields.iter().all(|f| sh.get(f).is_some()),
            "SELFHOST_FIELD_MISSING"
        );
        require!(
            sh.as_object()
                .unwrap()
                .keys()
                .all(|f| fields.contains(&f.as_str())),
            "SELFHOST_FIELD_UNKNOWN"
        );
        if sh["kind"] == "not_applicable" {
            continue;
        }
        require!(sh["withdrawn"].is_boolean(), "SELFHOST_WITHDRAWN_INVALID");
        require!(sh["tag"] == format!("v{version}"), "SELFHOST_TAG_INVALID");
        require!(hex(&sh["commit"], 40), "SELFHOST_COMMIT_INVALID");
        require!(
            sh["expectedBuildId"].is_null() || hex(&sh["expectedBuildId"], 64),
            "SELFHOST_BUILD_ID_INVALID"
        );
        require!(
            texts(&sh["serverHighlights"], true)
                && (sh["manualSteps"].is_null() || texts(&sh["manualSteps"], false)),
            "SELFHOST_TEXT_INVALID"
        );
        require!(
            sh["migrationRequired"].is_null() || sh["migrationRequired"].is_boolean(),
            "SELFHOST_MIGRATION_INVALID"
        );
        require!(
            sh["minUpgradeFrom"].is_null()
                || (stable(&sh["minUpgradeFrom"])
                    && compare(sh["minUpgradeFrom"].as_str().unwrap(), version).is_lt()),
            "SELFHOST_MIN_UPGRADE_INVALID"
        );
        if !sh["requiredIntermediateVersions"].is_null() {
            require!(
                sh["requiredIntermediateVersions"]
                    .as_array()
                    .is_some_and(|v| v.len() <= 32 && v.iter().all(stable)),
                "SELFHOST_INTERMEDIATE_INVALID"
            );
            let via: Vec<&str> = sh["requiredIntermediateVersions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect();
            require!(
                via.iter().collect::<HashSet<_>>().len() == via.len(),
                "SELFHOST_INTERMEDIATE_DUPLICATE"
            );
            require!(
                via.iter().all(|v| compare(v, version).is_lt()),
                "SELFHOST_INTERMEDIATE_OUT_OF_RANGE"
            );
            require!(
                via.windows(2).all(|v| compare(v[0], v[1]).is_lt()),
                "SELFHOST_INTERMEDIATE_ORDER_INVALID"
            );
            if let (Some(minimum), Some(last)) = (sh["minUpgradeFrom"].as_str(), via.last()) {
                require!(
                    !compare(last, minimum).is_lt(),
                    "SELFHOST_PATH_INCONSISTENT"
                );
            }
        }
    }
    for r in releases {
        let sh = &r["selfhost"];
        if !known_server(sh) {
            continue;
        }
        if let Some(minimum) = sh["minUpgradeFrom"].as_str() {
            if !compare(r["version"].as_str().unwrap(), "0.35.0").is_lt() {
                let baseline = versions.get(minimum);
                require!(
                    baseline.is_some() || minimum == "0.32.1",
                    "SELFHOST_MIN_UPGRADE_MISSING"
                );
                require!(
                    !baseline.is_some_and(|v| known_non_server(v)),
                    "SELFHOST_MIN_UPGRADE_NOT_SERVER"
                );
            }
        }
        if let Some(via) = sh["requiredIntermediateVersions"].as_array() {
            for v in via {
                let next = versions.get(v.as_str().unwrap());
                require!(next.is_some(), "SELFHOST_INTERMEDIATE_MISSING");
                require!(
                    !known_non_server(next.unwrap()),
                    "SELFHOST_INTERMEDIATE_NOT_SERVER"
                );
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    fn fixture(name: &str) -> Vec<u8> {
        std::fs::read(
            std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
                .join("../../landing-page/tests/fixtures/selfhost-update")
                .join(name),
        )
        .unwrap()
    }
    #[test]
    fn shared_consumer_fixtures() {
        let cases: Value = serde_json::from_slice(&fixture("cases.json")).unwrap();
        for case in cases["validationCases"].as_array().unwrap() {
            let expected = case["expected"].as_str().unwrap();
            let result = parse_history(&fixture(case["file"].as_str().unwrap()));
            if ["valid", "SELFHOST_UNKNOWN_SCHEMA", "SELFHOST_KIND_INVALID"].contains(&expected) {
                assert!(result.is_ok(), "{case}: {result:?}");
            } else {
                assert_eq!(result.unwrap_err(), expected, "{case}");
            }
        }
        for group in ["scenarioCases", "consumerScenarioCases"] {
            for case in cases[group].as_array().unwrap() {
                let scenario: Value =
                    serde_json::from_slice(&fixture(case["file"].as_str().unwrap())).unwrap();
                assert!(
                    parse_history(&serde_json::to_vec(&scenario["history"]).unwrap()).is_ok(),
                    "{case}"
                );
            }
        }
    }
    #[test]
    fn raw_boundaries_and_source() {
        assert!(parse_history(&vec![b' '; MAX_BYTES + 1])
            .unwrap_err()
            .contains("LIMIT"));
        assert!(parse_history(b"{").is_err());
        assert!(parse_history(br#"{"schemaVersion":2,"releases":[]}"#).is_err());
        assert_eq!(
            source_url("https://example.test/prefix").unwrap().as_str(),
            "https://example.test/prefix/releases.json"
        );
        assert!(source_url("http://example.test").is_err());
        assert!(!same_origin(
            &source_url("https://a.test").unwrap(),
            &source_url("https://b.test").unwrap()
        ));
        assert!(same_origin(
            &source_url("https://a.test").unwrap(),
            &source_url("https://a.test/path").unwrap()
        ));
        let large = serde_json::json!({"schemaVersion":1,"releases": vec![Value::Null;501]});
        assert_eq!(validate(&large).unwrap_err(), "HISTORY_LIMIT_EXCEEDED");
    }
    #[test]
    fn success_cooldown_and_failure_backoff_preserve_verified_data() {
        let mut cache = Cache::default();
        assert!(cache.snapshot.checked_at.is_none());
        let now = Instant::now();
        cache.record(
            Ok(serde_json::json!({"schemaVersion":1,"releases":[]})),
            now,
            100,
        );
        assert_eq!(cache.next, Some(now + Duration::from_secs(60)));
        for _ in 0..10 {
            cache.record(Err("offline".into()), now, 200);
        }
        assert_eq!(cache.next, Some(now + Duration::from_secs(3600)));
        assert!(cache.snapshot.stale);
        assert_eq!(cache.snapshot.checked_at, Some(100));
        assert!(cache.snapshot.history.is_some());
        cache.record(Ok(Value::Null), now, 300);
        assert!(!cache.snapshot.stale);
        assert_eq!(cache.failures, 0);
    }
    #[tokio::test]
    async fn concurrent_windows_share_one_request_and_channels_are_isolated() {
        let caches = Mutex::new(HashMap::new());
        let requests = std::sync::atomic::AtomicUsize::new(0);
        let fetch = || async {
            requests.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            tokio::task::yield_now().await;
            Ok(serde_json::json!({"schemaVersion":1,"releases":[]}))
        };
        let (a, b) = tokio::join!(
            cached_fetch(&caches, "official", fetch()),
            cached_fetch(&caches, "official", fetch())
        );
        assert_eq!(a.checked_at, b.checked_at);
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);
        cached_fetch(&caches, "dev", fetch()).await;
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 2);
    }
    #[tokio::test]
    async fn status_reads_verified_snapshot_while_fetch_is_pending() {
        let caches = Arc::new(Caches::default());
        let original = cached_fetch(&caches, "official", async {
            Ok(serde_json::json!({"schemaVersion":1,"releases":[]}))
        })
        .await;
        source_cache(&caches, "official")
            .await
            .state
            .lock()
            .await
            .next = None;
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (finish_tx, finish_rx) = tokio::sync::oneshot::channel();
        let background = Arc::clone(&caches);
        let task = tokio::spawn(async move {
            cached_fetch(&background, "official", async {
                started_tx.send(()).unwrap();
                finish_rx.await.unwrap();
                Err("offline".into())
            })
            .await
        });
        started_rx.await.unwrap();
        let during = tokio::time::timeout(
            Duration::from_millis(100),
            cached_status(&caches, "official"),
        )
        .await
        .expect("status must not wait for the download");
        assert_eq!(during.checked_at, original.checked_at);
        assert_eq!(during.history, original.history);
        assert!(!during.stale);
        tokio::time::timeout(
            Duration::from_millis(100),
            cached_fetch(&caches, "dev", async { Ok(Value::Null) }),
        )
        .await
        .expect("other channels must not wait for the download");
        finish_tx.send(()).unwrap();
        assert!(task.await.unwrap().stale);
    }
    #[test]
    fn text_whitespace_matches_javascript_including_bom() {
        for whitespace in ["\u{feff}", " \u{feff}\u{00a0}", "\u{2000}\u{3000}"] {
            assert!(!text(&Value::from(whitespace)));
        }
        assert!(text(&Value::from("\u{feff}说明\u{feff}")));
        assert!(text(&Value::from("\u{0085}"))); // JavaScript trim does not remove NEXT LINE.
        let mut history: Value = serde_json::from_slice(&fixture("valid-server.json")).unwrap();
        history["releases"][0]["selfhost"]["serverHighlights"] = serde_json::json!(["\u{feff}"]);
        assert_eq!(validate(&history).unwrap_err(), "SELFHOST_TEXT_INVALID");
    }
    async fn http_fixture(response: Vec<u8>) -> (Url, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("HTTP fixture requires unsandboxed Rust gate");
        let url = Url::parse(&format!(
            "http://{}/releases.json",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut bytes = [0; 1024];
            while !request.windows(4).any(|v| v == b"\r\n\r\n") {
                let count = socket.read(&mut bytes).await.unwrap();
                assert!(count > 0 && request.len() + count <= 8192);
                request.extend_from_slice(&bytes[..count]);
            }
            let headers = String::from_utf8(request).unwrap().to_ascii_lowercase();
            assert!(headers.contains("accept-encoding: identity\r\n"));
            assert!(!headers.contains("authorization:") && !headers.contains("cookie:"));
            // An oversized response may be closed by the client before the final bytes are written.
            let _ = socket.write_all(&response).await;
        });
        (url, task)
    }
    #[tokio::test]
    async fn download_rejects_chunked_oversize_without_content_length() {
        let mut response = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n",
            MAX_BYTES + 1
        )
        .into_bytes();
        response.resize(response.len() + MAX_BYTES + 1, b' ');
        response.extend_from_slice(b"\r\n0\r\n\r\n");
        let (url, task) = http_fixture(response).await;
        assert_eq!(download(url).await.unwrap_err(), "HISTORY_LIMIT_EXCEEDED");
        task.await.unwrap();
    }
    #[tokio::test]
    async fn download_rejects_cross_origin_redirect_without_contacting_destination() {
        let destination = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("HTTP fixture requires unsandboxed Rust gate");
        let response = format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{}/releases.json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", destination.local_addr().unwrap());
        let (url, task) = http_fixture(response.into_bytes()).await;
        assert!(download(url).await.is_err());
        task.await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(100), destination.accept())
                .await
                .is_err()
        );
    }
    #[tokio::test]
    async fn download_rejects_gzip_and_accepts_mixed_case_identity() {
        let body = r#"{"schemaVersion":1,"releases":[]}"#;
        for encoding in ["gzip", "gZiP", "IdEnTiTy"] {
            let response = format!("HTTP/1.1 200 OK\r\nContent-Encoding: {encoding}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            let (url, task) = http_fixture(response.into_bytes()).await;
            let result = download(url).await;
            if encoding == "IdEnTiTy" {
                assert_eq!(result.unwrap()["schemaVersion"], 1);
            } else {
                assert_eq!(result.unwrap_err(), "不支持压缩的发布记录");
            }
            task.await.unwrap();
        }
    }
}
