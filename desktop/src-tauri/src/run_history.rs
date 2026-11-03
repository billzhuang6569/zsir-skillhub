use crate::last_run::{read_last_run_at, LastRunRecord};
#[cfg(windows)]
use crate::platform_fs::PermissionsExt;
use crate::runtime_env::{
    acquire_run_history_lock_at, ensure_private_directory, read_private_json, validate_skill_id,
    validate_user_id, write_private_json,
};
use serde::{Deserialize, Serialize};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

const MAX_AGE_MS: u64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunHistoryRecord {
    #[serde(flatten)]
    pub(crate) run: LastRunRecord,
    pub(crate) started_at: u64,
    pub(crate) duration_ms: u64,
    pub(crate) stderr_tail: Option<String>,
}

fn path(root: &Path, user: &str, skill: &str) -> PathBuf {
    root.join("runtime")
        .join("last-run")
        .join(user)
        .join("history")
        .join(format!("{skill}.json"))
}

fn read_history(root: &Path, user: &str, skill: &str) -> Result<Vec<RunHistoryRecord>, String> {
    let file = path(root, user, skill);
    if !file.exists() {
        return Ok(Vec::new());
    }
    read_private_json(&file)
}

fn ensure_history_directory(root: &Path, user: &str) -> Result<(), String> {
    let base = root.join("runtime").join("last-run");
    ensure_private_directory(&base)?;
    let account = base.join(user);
    ensure_private_directory(&account)?;
    ensure_private_directory(&account.join("history"))
}

fn prune(records: &mut Vec<RunHistoryRecord>, now: u64) {
    records.retain(|record| record.run.at >= now.saturating_sub(MAX_AGE_MS));
    records.sort_by_key(|record| std::cmp::Reverse(record.run.at));
    records.truncate(20);
}

pub(crate) fn append_at(root: &Path, user: &str, record: &RunHistoryRecord) -> Result<(), String> {
    validate_user_id(user)?;
    validate_skill_id(&record.run.skill_id)?;
    let _lock = acquire_run_history_lock_at(root)?;
    let file = path(root, user, &record.run.skill_id);
    ensure_history_directory(root, user)?;
    let mut records = match read_history(root, user, &record.run.skill_id) {
        Ok(records) => records,
        Err(_) => {
            let prefix = format!("{}.json.corrupt-", record.run.skill_id);
            let backup = file.with_file_name(format!(
                "{prefix}{}-{}",
                crate::key_vault::now_ms(),
                uuid::Uuid::new_v4()
            ));
            fs::rename(&file, &backup)
                .map_err(|error| format!("无法保留损坏的运行记录: {error}"))?;
            fs::set_permissions(&backup, fs::Permissions::from_mode(0o600))
                .map_err(|error| error.to_string())?;
            for entry in fs::read_dir(file.parent().ok_or("无效的运行记录目录")?)
                .map_err(|error| error.to_string())?
                .flatten()
            {
                if entry.path() != backup
                    && entry.file_name().to_string_lossy().starts_with(&prefix)
                {
                    fs::remove_file(entry.path()).map_err(|error| error.to_string())?;
                }
            }
            Vec::new()
        }
    };
    records.push(record.clone());
    prune(&mut records, crate::key_vault::now_ms());
    write_private_json(&file, &records)
}

pub(crate) fn list_at(
    root: &Path,
    user: &str,
    skill: &str,
) -> Result<Vec<RunHistoryRecord>, String> {
    validate_user_id(user)?;
    validate_skill_id(skill)?;
    let history = read_history(root, user, skill);
    let recover_last = history.is_err();
    let mut records = history.unwrap_or_default();
    if recover_last || !path(root, user, skill).exists() || !records.is_empty() {
        if let Some(last) = read_last_run_at(root, user, skill) {
            if !records.iter().any(|r| {
                r.run.outcome == last.outcome
                    && r.run.exit_code == last.exit_code
                    && r.run.reason_code == last.reason_code
                    && r.run.at == last.at
            }) {
                records.push(RunHistoryRecord {
                    started_at: last.at,
                    duration_ms: 0,
                    stderr_tail: None,
                    run: last,
                });
            }
        }
    }
    prune(&mut records, crate::key_vault::now_ms());
    Ok(records)
}

pub(crate) fn clear_at(root: &Path, user: &str, skill: &str) -> Result<(), String> {
    validate_user_id(user)?;
    validate_skill_id(skill)?;
    let _lock = acquire_run_history_lock_at(root)?;
    let file = path(root, user, skill);
    ensure_history_directory(root, user)?;
    write_private_json(&file, &Vec::<RunHistoryRecord>::new())
}

pub(crate) fn redact_tail(
    bytes: &[u8],
    secrets: &[String],
    truncated: bool,
    timed_out: bool,
) -> String {
    let mut values: Vec<&str> = secrets
        .iter()
        .map(String::as_str)
        .filter(|s| s.len() >= 4)
        .collect();
    values.sort_by_key(|s| std::cmp::Reverse(s.len()));
    let mut start = bytes.len().saturating_sub(8192);
    if truncated {
        start = start.max(
            values
                .iter()
                .map(|value| value.len())
                .max()
                .unwrap_or(0)
                .min(bytes.len()),
        );
    }
    // Do not cut through a complete secret when discarding a partial leading value.
    if start > 0 {
        loop {
            let before = start;
            for value in &values {
                let secret = value.as_bytes();
                let first = start.saturating_sub(secret.len().saturating_sub(1));
                let boundary = start;
                for index in first..boundary {
                    if bytes.get(index..index.saturating_add(secret.len())) == Some(secret) {
                        start = start.max(index + secret.len());
                    }
                }
            }
            if before == start {
                break;
            }
        }
    }
    let mut text = Zeroizing::new(String::from_utf8_lossy(&bytes[start..]).into_owned());
    // A snapshot can end while the child is still writing a secret.
    let partial = if timed_out {
        values
            .iter()
            .flat_map(|value| {
                value
                    .char_indices()
                    .map(|(index, _)| index)
                    .filter(|index| *index >= 4)
                    .map(|index| &value[..index])
            })
            .filter(|prefix| text.ends_with(prefix))
            .map(str::len)
            .max()
            .unwrap_or(0)
    } else {
        0
    };
    if partial > 0 {
        text = Zeroizing::new(format!("{}[已隐藏]", &text[..text.len() - partial]));
    }
    for value in values {
        text = Zeroizing::new(text.replace(value, "[已隐藏]"));
    }
    let token = regex::Regex::new(
        r#"(?i)\b(bearer\s+|(?:api[_-]?key|token|secret)["']?\s*[:=]\s*["']?)([^\s,;"']+)"#,
    )
    .expect("token regex");
    text = Zeroizing::new(token.replace_all(&text, "${1}[已隐藏]").into_owned());
    let token_shape = regex::Regex::new(r"\b(?:sk-|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{12,}\b")
        .expect("token shape regex");
    text = Zeroizing::new(token_shape.replace_all(&text, "[已隐藏]").into_owned());
    let lines: Vec<&str> = text.lines().rev().take(40).collect();
    let mut result = Zeroizing::new(lines.into_iter().rev().collect::<Vec<_>>().join("\n"));
    if result.len() > 8192 {
        let mut start = result.len() - 8192;
        while !result.is_char_boundary(start) {
            start += 1;
        }
        result = Zeroizing::new(result[start..].to_string());
    }
    std::mem::take(&mut *result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::last_run::{build_record, RunObservation};
    #[test]
    fn corrupt_history_falls_back_and_is_quarantined_on_append() {
        let root =
            std::env::temp_dir().join(format!("run-history-corrupt-{}", uuid::Uuid::new_v4()));
        let user = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let now = crate::key_vault::now_ms();
        let run = build_record("alpha", &RunObservation::Exited(2), None, now);
        crate::last_run::write_last_run_at(&root, user, &run).unwrap();
        ensure_history_directory(&root, user).unwrap();
        let file = path(&root, user, "alpha");
        for _ in 0..2 {
            fs::write(&file, b"broken").unwrap();
            assert_eq!(list_at(&root, user, "alpha").unwrap()[0].run.at, now);
            append_at(
                &root,
                user,
                &RunHistoryRecord {
                    run: run.clone(),
                    started_at: now,
                    duration_ms: 1,
                    stderr_tail: None,
                },
            )
            .unwrap();
            assert_eq!(
                fs::read_dir(file.parent().unwrap())
                    .unwrap()
                    .flatten()
                    .filter(|entry| entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("alpha.json.corrupt-"))
                    .count(),
                1
            );
            assert_eq!(list_at(&root, user, "alpha").unwrap().len(), 1);
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn history_rotates_and_isolates_accounts_without_changing_last_run() {
        let root = std::env::temp_dir().join(format!("run-history-{}", uuid::Uuid::new_v4()));
        let a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        let now = crate::key_vault::now_ms();
        let legacy = build_record("legacy", &RunObservation::Exited(2), None, now);
        crate::last_run::write_last_run_at(&root, a, &legacy).unwrap();
        assert_eq!(list_at(&root, a, "legacy").unwrap().len(), 1);
        let earlier = build_record(
            "legacy",
            &RunObservation::Exited(2),
            None,
            now.saturating_sub(1),
        );
        append_at(
            &root,
            a,
            &RunHistoryRecord {
                run: earlier,
                started_at: now.saturating_sub(1),
                duration_ms: 0,
                stderr_tail: None,
            },
        )
        .unwrap();
        assert_eq!(list_at(&root, a, "legacy").unwrap().len(), 2);
        clear_at(&root, a, "legacy").unwrap();
        assert!(list_at(&root, a, "legacy").unwrap().is_empty());
        assert!(read_last_run_at(&root, a, "legacy").is_some());
        for i in 0..22 {
            let run = build_record(
                "alpha",
                &RunObservation::Exited(if i == 21 { 0 } else { 2 }),
                None,
                now + i,
            );
            append_at(
                &root,
                a,
                &RunHistoryRecord {
                    run,
                    started_at: now + i,
                    duration_ms: 1,
                    stderr_tail: None,
                },
            )
            .unwrap();
        }
        let records = list_at(&root, a, "alpha").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path(&root, a, "alpha"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(path(&root, a, "alpha").parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
        assert_eq!(records.len(), 20);
        assert_eq!(records[0].run.outcome, crate::last_run::RunOutcome::Ok);
        assert_eq!(records[1].run.outcome, crate::last_run::RunOutcome::Failed);
        assert!(list_at(&root, b, "alpha").unwrap().is_empty());
        let mut old = records.clone();
        old[0].run.at = now.saturating_sub(MAX_AGE_MS + 1);
        prune(&mut old, now);
        assert_eq!(old.len(), 19);
        clear_at(&root, a, "alpha").unwrap();
        assert!(list_at(&root, a, "alpha").unwrap().is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn redacts_and_bounds_tail() {
        let secrets = vec![
            "abcd1234".to_string(),
            "abcd".to_string(),
            "multiline\nsecret".to_string(),
        ];
        let data = [b"abcd".as_slice(), b"1234 multiline\n", b"secret token=xyz"].concat();
        let result = redact_tail(&data, &secrets, false, false);
        assert!(!result.contains("abcd"));
        assert!(!result.contains("secret"));
        assert!(!result.contains("xyz"));
        assert!(
            redact_tail(&"x\n".repeat(100).into_bytes(), &[], false, false)
                .lines()
                .count()
                <= 40
        );
        assert!(redact_tail(&vec![b'x'; 10000], &[], false, false).len() <= 8192);
        assert!(!redact_tail(b"1234 tail", &["abcd1234".into()], true, false).contains("1234"));
        assert_eq!(
            redact_tail(b"prefix abcd", &["abcd1234".into()], false, true),
            "prefix [已隐藏]"
        );
        assert_eq!(
            redact_tail(b"abc", &["abcd1234".into()], false, true),
            "abc"
        );
        assert_eq!(
            redact_tail(b"abcd", &["abcd1234".into()], false, false),
            "abcd"
        );
        let secret = "密钥abc";
        let data = format!("截断尾{}终", secret);
        assert!(!redact_tail(data.as_bytes(), &[secret.into()], true, false).contains("钥abc"));
        let data = format!("abc{secret}{}", "z".repeat(8190));
        let result = redact_tail(data.as_bytes(), &[secret.into()], false, false);
        assert!(!result.contains("钥abc"));
        assert!(result.ends_with('z'));
    }
}
