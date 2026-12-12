use base64::Engine as _;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=SKILLHUB_CHANNEL");
    let desktop = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let channel = std::env::var("SKILLHUB_CHANNEL").unwrap_or_else(|_| "official".into());
    assert!(
        matches!(channel.as_str(), "official" | "dev"),
        "invalid SKILLHUB_CHANNEL"
    );
    let path = desktop.join(if channel == "dev" {
        "skillhub.build.json"
    } else {
        "official-channel.json"
    });
    println!("cargo:rerun-if-changed={}", path.display());
    let mut config: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).expect("read compile-time channel"))
            .expect("parse compile-time channel");
    if channel == "dev" && config.get("docsOrigin").is_none() {
        config["docsOrigin"] = format!(
            "{}/docs/",
            config["siteOrigin"].as_str().expect("siteOrigin")
        )
        .into();
    }
    for field in [
        "serverOrigin",
        "catalogOrigin",
        "supportOrigin",
        "styleOrigin",
        "siteOrigin",
        "docsOrigin",
        "updater.endpoint",
    ] {
        let value = if field == "updater.endpoint" {
            &config["updater"]["endpoint"]
        } else {
            &config[field]
        };
        let value = value.as_str().expect("channel URL must be a string");
        let url = url::Url::parse(value).expect("invalid channel URL");
        assert!(
            value == value.trim()
                && url.scheme() == "https"
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && !value.contains(|ch: char| ch.is_whitespace() || ch == '\\'),
            "invalid channel {field}"
        );
        if matches!(
            field,
            "serverOrigin" | "catalogOrigin" | "styleOrigin" | "siteOrigin"
        ) {
            assert!(
                !value.ends_with('/'),
                "channel {field} must not end with slash"
            );
        }
    }
    let key = config["updater"]["pubkey"]
        .as_str()
        .expect("updater public key");
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(key)
        .expect("base64 public key");
    let decoded = std::str::from_utf8(&decoded).expect("UTF-8 public key");
    let lines = decoded.trim().lines().collect::<Vec<_>>();
    assert!(
        lines.len() == 2
            && lines[0].starts_with("untrusted comment:")
            && base64::engine::general_purpose::STANDARD
                .decode(lines[1])
                .is_ok_and(|v| v.len() == 42),
        "invalid updater public key"
    );
    let scheme = if channel == "dev" {
        "skillhub-dev"
    } else {
        "skillhub"
    };
    let constants = [
        ("CHANNEL", channel),
        (
            "CHANNEL_JSON",
            serde_json::to_string(&config).expect("channel JSON"),
        ),
        ("DEEP_LINK_SCHEME", scheme.into()),
        ("INVITE_PREFIX", format!("{scheme}://join-team/")),
        ("APP_OPEN_LINK", format!("{scheme}://open")),
    ]
    .into_iter()
    .map(|(name, value)| format!("pub const {name}: &str = {value:?};\n"))
    .collect::<String>();
    std::fs::write(
        PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("channel.rs"),
        constants,
    )
    .expect("write channel constants");
}
