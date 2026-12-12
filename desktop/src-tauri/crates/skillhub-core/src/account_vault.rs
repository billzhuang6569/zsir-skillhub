//! Native remembered business sessions. Display summaries never contain bearers.
use crate::{runtime_env::RuntimeSession, vault_crypto};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountSummary {
    pub id: String,
    pub space_id: String,
    pub user_id: String,
    pub display_name: String,
    pub email: String,
    pub last_seen_at: u64,
    pub profile: String,
    pub server_base: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct StoredSummary {
    account: AccountSummary,
    deployment: crate::spaces::Deployment,
}

pub(crate) fn directory(home: &Path) -> PathBuf {
    home.join("runtime/account-vault")
}
pub(crate) fn identity(session: &RuntimeSession) -> Result<Vec<u8>, String> {
    let instance_pin = match session.deployment() {
        crate::spaces::Deployment::Selfhost { instance, .. } => Some(instance),
        _ => None,
    };
    serde_json::to_vec(&(
        crate::official_channel::CHANNEL,
        session.space_id(),
        instance_pin,
        session.user_id(),
        "business",
    ))
    .map_err(|_| "Unable to encode account identity".into())
}
pub(crate) fn id(session: &RuntimeSession) -> Result<String, String> {
    Ok(format!("{:x}", Sha256::digest(identity(session)?)))
}
pub(crate) fn validate_id(id: &str) -> Result<(), String> {
    if id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("Invalid remembered account".into())
    }
}

pub fn remember(
    home: &Path,
    session: &RuntimeSession,
    user: &serde_json::Value,
) -> Result<(), String> {
    let Some(token) = session.auth_token() else {
        return Ok(());
    };
    let dir = directory(home);
    let id = id(session)?;
    let key = vault_crypto::data_key(&dir, "business-sessions")?;
    let plain = zeroize::Zeroizing::new(
        serde_json::to_string(session).map_err(|_| "Unable to remember account")?,
    );
    let encrypted = vault_crypto::seal(&key, &identity(session)?, &plain)?;
    let summary = AccountSummary {
        id: id.clone(),
        space_id: session.space_id().into(),
        user_id: session.user_id().into(),
        display_name: user["displayName"].as_str().unwrap_or("Account").into(),
        email: user["email"]
            .as_str()
            .or(user["handle"].as_str())
            .unwrap_or("")
            .into(),
        last_seen_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "Invalid system clock")?
            .as_secs(),
        profile: session.deployment().profile().into(),
        server_base: session
            .deployment()
            .base()?
            .map(|url| crate::spaces::canonical_base(&url)),
    };
    crate::catalog_session::reject(
        &serde_json::to_value(&summary).map_err(|_| "Invalid account summary")?,
        &[token],
    )?;
    crate::workspace::WorkspacePaths::new(home, session)?.update_meta(
        serde_json::json!({"spaceId":summary.space_id,"userId":summary.user_id,"displayName":summary.display_name,"email":summary.email,"lastSeenAt":summary.last_seen_at})
            .as_object().ok_or("Invalid account metadata")?.clone(),
    )?;
    crate::runtime_env::write_private_json(&dir.join(format!("{id}.credential.json")), &encrypted)?;
    crate::runtime_env::write_private_json(
        &dir.join(format!("{id}.summary.json")),
        &StoredSummary {
            account: summary,
            deployment: session.deployment().clone(),
        },
    )
}

pub fn list(home: &Path, session: &RuntimeSession) -> Result<Vec<AccountSummary>, String> {
    Ok(list_all(home)?
        .into_iter()
        .filter(|stored| {
            stored.account.space_id == session.space_id()
                && id(&RuntimeSession::migration_identity(
                    session.deployment().clone(),
                    &stored.account.user_id,
                ))
                .is_ok_and(|id| id == stored.account.id)
        })
        .map(|stored| stored.account)
        .collect())
}

pub fn list_selected(home: &Path, space_id: &str) -> Result<Vec<AccountSummary>, String> {
    Ok(list_all(home)?
        .into_iter()
        .filter(|stored| stored.account.space_id == space_id)
        .map(|stored| stored.account)
        .collect())
}

pub fn spaces(home: &Path) -> Result<Vec<AccountSummary>, String> {
    Ok(list_all(home)?
        .into_iter()
        .map(|stored| stored.account)
        .collect())
}

pub(crate) fn list_all(home: &Path) -> Result<Vec<StoredSummary>, String> {
    let dir = directory(home);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err("Unable to read remembered accounts".into()),
    };
    let mut summaries = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| "Unable to read remembered accounts")?;
        if !entry
            .file_name()
            .to_string_lossy()
            .ends_with(".summary.json")
        {
            continue;
        }
        let stored: StoredSummary = crate::runtime_env::read_private_json(&entry.path())?;
        let summary = &stored.account;
        validate_id(&summary.id)?;
        // Reconstruct the identity with the active instance pin, never just UUID.
        let expected =
            RuntimeSession::migration_identity(stored.deployment.clone(), &summary.user_id);
        stored.deployment.validate()?;
        if stored.deployment.verify_pin(home, false).is_ok()
            && summary.space_id == expected.space_id()
            && id(&expected)? == summary.id
        {
            summaries.push(stored);
        }
    }
    summaries.sort_by_key(|item| std::cmp::Reverse(item.account.last_seen_at));
    Ok(summaries)
}

#[cfg(test)]
pub fn restore(
    home: &Path,
    current: &RuntimeSession,
    selected: &str,
) -> Result<RuntimeSession, String> {
    if !list(home, current)?.iter().any(|s| s.id == selected) {
        return Err("REAUTH_REQUIRED".into());
    }
    restore_selected(home, selected)
}

pub fn restore_selected(home: &Path, selected: &str) -> Result<RuntimeSession, String> {
    validate_id(selected)?;
    let stored = list_all(home)?
        .into_iter()
        .find(|s| s.account.id == selected)
        .ok_or("REAUTH_REQUIRED")?;
    let target = RuntimeSession::migration_identity(stored.deployment, &stored.account.user_id);
    let dir = directory(home);
    let key = vault_crypto::data_key(&dir, "business-sessions")?;
    let encrypted: vault_crypto::Ciphertext =
        crate::runtime_env::read_private_json(&dir.join(format!("{selected}.credential.json")))?;
    let plain = vault_crypto::open(&key, &identity(&target)?, &encrypted)?;
    let restored: RuntimeSession = serde_json::from_str(&plain).map_err(|_| "REAUTH_REQUIRED")?;
    if id(&restored)? != selected || restored.auth_token().is_none() {
        return Err("REAUTH_REQUIRED".into());
    }
    Ok(restored)
}

pub fn forget(home: &Path, _current: &RuntimeSession, selected: &str) -> Result<(), String> {
    if !list_all(home)?.iter().any(|s| s.account.id == selected) {
        return Err("Unknown remembered account".into());
    }
    for suffix in ["credential", "summary"] {
        let path = directory(home).join(format!("{selected}.{suffix}.json"));
        match std::fs::remove_file(path) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err("Unable to forget account".into()),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn session(home: &Path, deployment: crate::spaces::Deployment, user: &str) -> RuntimeSession {
        crate::runtime_env::new_space_session_at(
            home,
            deployment,
            Some(("fixture-business-secret", user)),
            0,
        )
        .unwrap()
    }
    #[test]
    fn custody_is_encrypted_private_and_display_only_and_forget_is_local() {
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let current = session(
            &home,
            crate::spaces::Deployment::Official,
            &uuid::Uuid::new_v4().to_string(),
        );
        remember(
            &home,
            &current,
            &serde_json::json!({"displayName":"Alice","email":"alice@example.invalid"}),
        )
        .unwrap();
        let items = list(&home, &current).unwrap();
        assert_eq!(items.len(), 1);
        assert!(!serde_json::to_string(&items)
            .unwrap()
            .contains("fixture-business-secret"));
        let encrypted = directory(&home).join(format!("{}.credential.json", items[0].id));
        assert!(!std::fs::read_to_string(&encrypted)
            .unwrap()
            .contains("fixture-business-secret"));
        assert_eq!(
            restore(&home, &current, &items[0].id).unwrap().auth_token(),
            current.auth_token()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(encrypted).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        forget(&home, &current, &items[0].id).unwrap();
        assert!(list(&home, &current).unwrap().is_empty());
        assert_eq!(current.auth_token(), Some("fixture-business-secret"));
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn same_uuid_never_crosses_instance_or_space() {
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let user = uuid::Uuid::new_v4().to_string();
        let official = session(&home, crate::spaces::Deployment::Official, &user);
        remember(&home, &official, &serde_json::json!({})).unwrap();
        let mut deployment = serde_json::json!({"profile":"selfhost", "origin":"https://example.invalid", "instance":{"id":uuid::Uuid::new_v4().to_string(), "publicKey":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}});
        let a = session(
            &home,
            serde_json::from_value(deployment.clone()).unwrap(),
            &user,
        );
        remember(&home, &a, &serde_json::json!({})).unwrap();
        let selected = list(&home, &a).unwrap()[0].id.clone();
        let mut rebound = deployment.clone();
        rebound["initialOrigin"] = deployment["origin"].clone();
        rebound["origin"] = "https://relocated.example.invalid".into();
        let rebound = session(&home, serde_json::from_value(rebound).unwrap(), &user);
        assert_eq!(id(&a).unwrap(), id(&rebound).unwrap());
        assert_eq!(list(&home, &rebound).unwrap()[0].id, selected);
        deployment["instance"]["id"] = uuid::Uuid::new_v4().to_string().into();
        let b = session(&home, serde_json::from_value(deployment).unwrap(), &user);
        assert!(list(&home, &b).unwrap().is_empty());
        assert!(restore(&home, &b, &selected).is_err());
        assert_eq!(list(&home, &official).unwrap().len(), 1);
        std::fs::remove_dir_all(home).unwrap();
    }
}
