//! The actual SKILL.md is the only authority for secret injection.
use crate::skill_document::{parse_skill_document, EnvDeclaration};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarationState {
    Declared,
    DeclaredEmpty,
    Undeclared,
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvDeclarationSnapshot {
    pub state: DeclarationState,
    pub entries: Vec<EnvDeclaration>,
    pub content_sha256: String,
    pub reason_code: Option<&'static str>,
    pub reason: Option<String>,
}

pub(crate) fn parse(content: &str) -> EnvDeclarationSnapshot {
    let parsed = parse_skill_document(content).env_declaration_entries();
    let reason = parsed.as_ref().err().cloned();
    let (state, entries, reason_code) = match parsed {
        Ok(Some(entries)) if entries.is_empty() => (DeclarationState::DeclaredEmpty, entries, None),
        Ok(Some(entries)) => (DeclarationState::Declared, entries, None),
        Ok(None) => (DeclarationState::Undeclared, vec![], Some("ENV_UNDECLARED")),
        // Parser diagnostics can contain author-supplied text. Expose only a safe code.
        Err(_) => (
            DeclarationState::Invalid,
            vec![],
            Some("ENV_DECLARATION_INVALID"),
        ),
    };
    EnvDeclarationSnapshot {
        state,
        entries,
        content_sha256: format!("{:x}", Sha256::digest(content.as_bytes())),
        reason_code,
        reason,
    }
}

pub(crate) fn read(skill_root: &Path) -> Result<EnvDeclarationSnapshot, String> {
    let path = skill_root.join("SKILL.md");
    if !fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
        return Err("ENV_DECLARATION_UNREADABLE: SKILL.md 不是普通文件".into());
    }
    let mut content = String::new();
    fs::File::open(path)
        .and_then(|file| file.take(1024 * 1024 + 1).read_to_string(&mut content))
        .map_err(|_| "ENV_DECLARATION_UNREADABLE: 无法读取 SKILL.md".to_string())?;
    if content.len() > 1024 * 1024 {
        return Err("ENV_DECLARATION_UNREADABLE: SKILL.md 超过读取上限".into());
    }
    Ok(parse(&content))
}

impl EnvDeclarationSnapshot {
    pub(crate) fn require_valid(&self) -> Result<(), String> {
        if self.state == DeclarationState::Invalid {
            return Err(format!(
                "ENV_DECLARATION_INVALID: {}",
                self.reason
                    .as_deref()
                    .unwrap_or("请修正 SKILL.md 的钥匙声明")
            ));
        }
        Ok(())
    }

    pub(crate) fn dependencies(&self) -> Vec<crate::EnvDepRaw> {
        self.entries
            .iter()
            .map(|entry| crate::env_detect::declared_dependency(entry, None))
            .collect()
    }

    /// Display suggestions without treating a local confirmation/old declaration as authority.
    pub(crate) fn display_dependencies(
        &self,
        previous: &[crate::EnvDepRaw],
    ) -> Vec<crate::EnvDepRaw> {
        let mut dependencies = self
            .entries
            .iter()
            .map(|entry| {
                crate::env_detect::declared_dependency(
                    entry,
                    previous.iter().find(|old| old.key == entry.key),
                )
            })
            .collect::<Vec<_>>();
        for entry in previous {
            if entry.origin.as_deref() == Some("declared") {
                continue;
            }
            if !dependencies
                .iter()
                .any(|declared| declared.key == entry.key)
            {
                let mut suggestion = entry.clone();
                suggestion.pending = Some(true);
                dependencies.push(suggestion);
            }
        }
        dependencies
    }
}

pub(crate) fn require_source(root: &Path, profile: &crate::SkillHubProfile) -> Result<(), String> {
    if read(root)?.entries.is_empty() {
        return Ok(());
    }
    let teams = profile
        .team_ids
        .iter()
        .chain(&profile.teams)
        .chain(profile.team_shared_from.iter())
        .collect::<std::collections::BTreeSet<_>>();
    if !editable(profile)
        && crate::commands::profile_acquisition_source(profile) == crate::AcquisitionSource::Team
        && (profile.team_shared_from.is_none() || profile.source_version_id.is_none())
        && teams.len() != 1
    {
        return Err("SOURCE_AMBIGUOUS: 请在 SkillHub APP 确定此 Skill 的来源版本".into());
    }
    if !editable(profile) {
        match crate::commands::source_edits::changed_files(root, profile) {
            Ok(0) => {}
            Ok(_) => return Err(
                "SOURCE_AMBIGUOUS: 运行内容与取得版本不一致，请请求作者补充或创建个人副本并补充"
                    .into(),
            ),
            Err(_) => {
                return Err(
                    "SOURCE_BASELINE_UNVERIFIED: 来源内容尚未核验，请联网后打开该 Skill 详情页一次"
                        .into(),
                )
            }
        }
    }
    Ok(())
}

pub(crate) fn editable(profile: &crate::SkillHubProfile) -> bool {
    !profile.is_system
        && profile.catalog_origin.is_none()
        && (profile.is_own == Some(true)
            || crate::commands::profile_acquisition_source(profile)
                == crate::AcquisitionSource::Local)
}

pub(crate) fn runtime_source_version(profile: &crate::SkillHubProfile) -> Option<&str> {
    profile
        .source_version_id
        .as_deref()
        .filter(|_| !editable(profile))
}

pub(crate) fn undeclared_hint(
    snapshot: &EnvDeclarationSnapshot,
    profile: &crate::SkillHubProfile,
) -> Option<String> {
    if snapshot.state != DeclarationState::Undeclared {
        return None;
    }
    let names = snapshot
        .display_dependencies(&profile.env_dependencies)
        .into_iter()
        .filter(|entry| crate::skill_document::valid_env_key(&entry.key))
        .map(|entry| entry.key)
        .collect::<Vec<_>>();
    (!names.is_empty()).then(|| {
        format!(
            "ENV_UNDECLARED: {}；在 SkillHub APP 该 Skill 的钥匙页确认",
            names.join("、")
        )
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarationError {
    pub code: &'static str,
    pub message: String,
    pub next_actions: Vec<&'static str>,
    pub skill_id: String,
    pub tab: &'static str,
}

impl DeclarationError {
    pub(crate) fn new(skill_id: &str, error: String) -> Self {
        let needs_author = error.starts_with("NEEDS_AUTHOR_OR_PERSONAL_COPY");
        let content_changed = error.starts_with("ENV_CONTENT_CHANGED");
        Self {
            code: if needs_author {
                "NEEDS_AUTHOR_OR_PERSONAL_COPY"
            } else if content_changed {
                "ENV_CONTENT_CHANGED"
            } else {
                "ENV_DECLARATION_WRITE_FAILED"
            },
            message: if needs_author {
                "此 Skill 需要作者补充声明，或创建独立维护的个人副本；副本不会自动跟随原版更新"
                    .into()
            } else if content_changed {
                "内容在确认后发生变化，请重新查看需求并确认".into()
            } else {
                error
                    .split_once(": ")
                    .map_or(error.clone(), |(_, message)| message.to_string())
            },
            next_actions: if needs_author {
                vec![
                    "请求作者补充",
                    "在 SkillHub APP 该 Skill 的钥匙页点击「另存为我的 Skill 并补充」并确认",
                ]
            } else {
                vec!["打开此 Skill 的钥匙页签检查并重试"]
            },
            skill_id: skill_id.into(),
            tab: "keys",
        }
    }
}

#[cfg(test)]
pub(crate) fn write_fixture(root: &Path, keys: &[&str]) -> String {
    let entries = keys
        .iter()
        .map(|key| EnvDeclaration {
            key: (*key).into(),
            required: true,
            description: Some("fal.ai".into()),
            obtain: None,
        })
        .collect::<Vec<_>>();
    let content = crate::skill_document::write_env_declarations("# Fixture\n", &entries).unwrap();
    fs::write(root.join("SKILL.md"), content).unwrap();
    let repo = git2::Repository::init(root).unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("SKILL.md")).unwrap();
    index.write().unwrap();
    let oid = index.write_tree().unwrap();
    let sha = "a".repeat(64);
    repo.reference(
        &format!("refs/skillhub/acquired/{sha}"),
        oid,
        true,
        "fixture source",
    )
    .unwrap();
    sha
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_shapes_never_produce_entries() {
        for block in [
            "env:",
            "env: {}",
            "env: []\n    env: []",
            "env:\n      - key: FAL_KEY\n        key: OTHER_KEY",
        ] {
            let snapshot = parse(&format!("---\nmetadata:\n  skillhub:\n    {block}\n---\n"));
            assert_eq!(snapshot.state, DeclarationState::Invalid, "{block}");
            assert!(snapshot.entries.is_empty());
            assert_eq!(snapshot.reason_code, Some("ENV_DECLARATION_INVALID"));
        }
    }

    #[test]
    fn multiline_flow_maps_preserve_declaration_states_and_fail_closed() {
        for scalar in [
            "'{skillhub: {env: [{key: FAKE_KEY}]}}'",
            "\"{skillhub: {env: [{key: FAKE_KEY}]}}\"",
            "|\n  {skillhub: {env: [{key: FAKE_KEY}]}}",
            ">\n  {skillhub: {env: [{key: FAKE_KEY}]}}",
        ] {
            assert_eq!(
                parse(&format!("---\nmetadata: {scalar}\n---\n")).state,
                DeclarationState::Undeclared
            );
        }
        for content in [
            "---\nmetadata:\n  skillhub: {\n    env: [\n      {key: ACTUAL_KEY, required: false, description: 'purpose # quoted'}\n    ]\n  }\n---\n",
            "---\nmetadata:\n  skillhub:\n    env: [\n      {key: ACTUAL_KEY, required: false, description: 'purpose # quoted'}\n    ]\n---\n",
        ] {
            let snapshot = parse(content);
            assert_eq!(snapshot.state, DeclarationState::Declared, "{snapshot:?}");
            assert_eq!(snapshot.entries[0].key, "ACTUAL_KEY");
            assert!(!snapshot.entries[0].required);
            assert_eq!(snapshot.entries[0].description.as_deref(), Some("purpose # quoted"));
        }
        assert_eq!(
            parse("---\nmetadata: {\n  skillhub: {env: []}\n}\n---\n").state,
            DeclarationState::DeclaredEmpty
        );
        assert_eq!(
            parse(
                "---\nmetadata: {\n  author: x # , skillhub: {env: [{key: COMMENT_KEY}]}\n}\n---\n"
            )
            .state,
            DeclarationState::Undeclared
        );
        for flow in [
            "{skillhub: {env: [{key: lower}]}}",
            "{skillhub: {env: [], env: [{key: KEY}]}}",
            "{skillhub: {env: []}, skillhub: {env: []}}",
            "{skillhub: {env: [{key: KEY}]}",
            "{skillhub: {env: [}}",
        ] {
            assert_eq!(
                parse(&format!("---\nmetadata: {flow}\n---\n")).state,
                DeclarationState::Invalid,
                "{flow}"
            );
        }
    }

    #[test]
    fn unrelated_inline_metadata_and_removed_declarations_are_not_suggestions() {
        for metadata in [
            "{}",
            "{author: x}",
            "{author: 'skillhub', nested: {skillhub: x}}",
            "{author: 'x, # y'} # keep as unrelated metadata",
        ] {
            assert_eq!(
                parse(&format!("---\nmetadata: {metadata}\n---\n")).state,
                DeclarationState::Undeclared
            );
        }
        let invalid = parse("---\nmetadata: {skillhub: broken}\n---\n");
        assert_eq!(invalid.state, DeclarationState::Invalid);
        assert!(invalid.reason.unwrap().contains("metadata"));
        let written = crate::skill_document::write_env_declarations(
            "---\nmetadata: {author: 'x, # y'}\n---\nBody",
            &[EnvDeclaration {
                key: "FAL_KEY".into(),
                required: false,
                description: None,
                obtain: None,
            }],
        )
        .unwrap();
        assert!(written.contains("author: 'x, # y'"));
        assert_eq!(parse(&written).state, DeclarationState::Declared);
        let previous = crate::env_detect::declared_dependency(
            &EnvDeclaration {
                key: "REMOVED_KEY".into(),
                required: true,
                description: None,
                obtain: None,
            },
            None,
        );
        assert!(parse("# Empty")
            .display_dependencies(&[previous])
            .is_empty());
        let local = crate::SkillHubProfile {
            is_own: Some(false),
            acquisition_source: Some(crate::AcquisitionSource::Local),
            ..Default::default()
        };
        assert!(editable(&local));
        let error = DeclarationError::new("fixture", "变量名不合法".into());
        assert_eq!(error.message, "变量名不合法");
    }

    #[test]
    fn write_preserves_content_and_history_and_refuses_third_party() {
        let root = std::env::temp_dir().join(format!("env-write-{}", uuid::Uuid::new_v4()));
        let managed = root.join("skills");
        let skill = managed.join("fixture");
        fs::create_dir_all(&skill).unwrap();
        fs::write(
            skill.join("SKILL.md"),
            "---\r\nname: fixture\r\nmetadata:\r\n  author: me\r\n---\r\n# Body\r\n",
        )
        .unwrap();
        let mut profile = crate::SkillHubProfile {
            id: Some("fixture".into()),
            name: Some("fixture".into()),
            is_own: Some(true),
            ..Default::default()
        };
        let sidecar = |profile: &crate::SkillHubProfile| {
            serde_json::to_vec(&crate::SkillHubJson {
                version: "1".into(),
                skillhub: Some(profile.clone()),
            })
            .unwrap()
        };
        fs::write(skill.join(".skillhub.json"), sidecar(&profile)).unwrap();
        crate::commands::write_env_declarations_at(&root, &managed, "fixture", vec![]).unwrap();
        let updated = fs::read_to_string(skill.join("SKILL.md")).unwrap();
        assert!(updated.contains("  author: me\r\n"));
        assert!(updated.ends_with("# Body\r\n"));
        assert_eq!(parse(&updated).state, DeclarationState::DeclaredEmpty);
        let repo = git2::Repository::open(&skill).unwrap();
        assert_eq!(
            repo.head()
                .unwrap()
                .peel_to_commit()
                .unwrap()
                .message()
                .unwrap()
                .lines()
                .next(),
            Some("补充钥匙声明")
        );
        profile.is_own = Some(false);
        fs::write(skill.join(".skillhub.json"), sidecar(&profile)).unwrap();
        let error = crate::commands::write_env_declarations_at(
            &root,
            &managed,
            "fixture",
            vec![EnvDeclaration {
                key: "FAL_KEY".into(),
                required: true,
                description: None,
                obtain: None,
            }],
        )
        .unwrap_err();
        assert!(error.starts_with("NEEDS_AUTHOR_OR_PERSONAL_COPY"));
        assert_eq!(fs::read_to_string(skill.join("SKILL.md")).unwrap(), updated);
        drop(repo);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn team_versions_need_exact_source_and_owners_use_actual_drafts() {
        let root = std::env::temp_dir().join(format!("env-source-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let sha = write_fixture(&root, &["FAL_KEY"]);
        let mut profile = crate::SkillHubProfile {
            is_own: Some(false),
            acquisition_source: Some(crate::AcquisitionSource::Team),
            team_ids: vec!["A".into(), "B".into()],
            acquisition_package_sha256: Some(sha),
            ..Default::default()
        };
        assert!(require_source(&root, &profile)
            .unwrap_err()
            .starts_with("SOURCE_AMBIGUOUS"));
        profile.team_shared_from = Some("A".into());
        profile.source_version_id = Some("version-A".into());
        assert!(require_source(&root, &profile).is_ok());
        assert_eq!(runtime_source_version(&profile), Some("version-A"));
        fs::write(
            root.join("SKILL.md"),
            "---\nmetadata:\n  skillhub:\n    env:\n      - key: NEW_KEY\n---\n# Changed draft",
        )
        .unwrap();
        assert!(require_source(&root, &profile).is_err());
        profile.is_own = Some(true);
        assert!(require_source(&root, &profile).is_ok());
        assert_eq!(runtime_source_version(&profile), None);
        assert_eq!(read(&root).unwrap().entries[0].key, "NEW_KEY");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn shared_fixtures() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/env-declaration");
        for fixture in fs::read_dir(root).unwrap() {
            let path = fixture.unwrap().path();
            if path.extension().and_then(|value| value.to_str()) != Some("md") {
                continue;
            }
            let content = fs::read_to_string(&path).unwrap();
            let expected: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(path.with_extension("json")).unwrap())
                    .unwrap();
            let actual = serde_json::to_value(parse(&content)).unwrap();
            for (key, value) in expected.as_object().unwrap() {
                assert_eq!(&actual[key], value, "{}: {key}", path.display());
            }
        }
    }

    #[test]
    fn identity_covers_body_and_empty_declaration_is_written() {
        let empty = crate::skill_document::write_env_declarations("# Skill\r\n", &[]).unwrap();
        assert_eq!(parse(&empty).state, DeclarationState::DeclaredEmpty);
        assert_ne!(
            parse(&empty).content_sha256,
            parse(&(empty + "changed")).content_sha256
        );
    }

    #[test]
    fn suggestions_and_stale_declarations_are_never_dependencies() {
        let old = crate::env_detect::detected_dependency(
            "FAL_KEY".into(),
            crate::env_detect::EnvConfidence::High,
        );
        for content in ["# Skill", "---\nmetadata:\n  skillhub:\n    env: []\n---\n"] {
            let snapshot = parse(content);
            assert!(snapshot.dependencies().is_empty());
            assert_eq!(
                snapshot.display_dependencies(std::slice::from_ref(&old))[0].pending,
                Some(true)
            );
        }
    }
}
