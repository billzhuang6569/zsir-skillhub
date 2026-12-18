//! Shared by the standalone and bundled binaries, using real Git and isolated homes.
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

struct Fixture {
    home: PathBuf,
    root: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let home = std::env::temp_dir().join(format!(
            "restore-boundaries-{}-{}-{}",
            NEXT.fetch_add(1, Ordering::Relaxed),
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let channel =
            skillhub_core::spaces::channel_root(&home, skillhub_core::official_channel::CHANNEL);
        skillhub_core::runtime_env::ensure_runtime_session_at(&channel).unwrap();
        let root = skillhub_core::workspace::WorkspacePaths::current_skills(&channel).join("demo");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "# Safe\n").unwrap();
        let session = skillhub_core::runtime_env::runtime_session_snapshot_at(&channel).unwrap();
        skillhub_core::commands::library_write_profile(
            &root,
            &skillhub_core::SkillHubProfile {
                scope: Some(skillhub_core::spaces::SidecarScope::for_session(&session)),
                name: Some("demo".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let fixture = Self { home, root };
        fixture.git(&["init"]);
        fixture.git(&["config", "user.name", "Fixture"]);
        fixture.git(&["config", "user.email", "fixture@local"]);
        fixture
    }
    fn git(&self, args: &[&str]) -> Vec<u8> {
        let output = Command::new("git")
            .args(args)
            .current_dir(&self.root)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }
    fn cli(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_skillhub"))
            .args(args)
            .env("HOME", &self.home)
            .env("USERPROFILE", &self.home)
            .output()
            .unwrap()
    }
    fn snapshot(&self, label: &str) {
        skillhub_core::commands::library_snapshot_at(&self.root, label).unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.home).unwrap();
    }
}

#[test]
fn generated_history_preflight_and_apply_preserve_head_index_profile_and_ignored_bytes() {
    for local in [false, true] {
        let f = Fixture::new();
        f.snapshot("base");
        fs::create_dir(f.root.join("dist")).unwrap();
        fs::write(f.root.join("dist/lib.js"), "historical generated").unwrap();
        f.git(&["add", "-f", "dist/lib.js"]);
        f.git(&["commit", "-m", "historical generated"]);
        let hash = String::from_utf8(f.git(&["rev-parse", "HEAD"]))
            .unwrap()
            .trim()
            .to_string();
        fs::remove_dir_all(f.root.join("dist")).unwrap();
        f.snapshot("current");
        if local {
            fs::create_dir(f.root.join("dist")).unwrap();
            fs::write(f.root.join("dist/lib.js"), "precious ignored").unwrap();
        }
        let head = f.git(&["rev-parse", "HEAD"]);
        let index = fs::read(f.root.join(".git/index")).unwrap();
        let profile = fs::read(f.root.join(".skillhub.json")).unwrap();
        let error =
            skillhub_core::commands::restore_skill_version_identity_at_path(&f.root, &hash, None)
                .unwrap_err();
        assert!(error.contains("构建或生成目录"), "{error}");
        for phase in ["preflight", "apply"] {
            let mut args = vec![
                "skill",
                "restore-version",
                phase,
                "--skill-id",
                "demo",
                "--hash",
                &hash,
                "--json",
            ];
            if phase == "apply" {
                args.extend([
                    "--plan-digest",
                    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ]);
            }
            let result = f.cli(&args);
            assert!(!result.status.success());
            let output = String::from_utf8_lossy(&result.stdout);
            assert!(
                output.contains("构建或生成目录"),
                "{phase}: {output} {}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
        assert_eq!(f.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(fs::read(f.root.join(".git/index")).unwrap(), index);
        assert_eq!(fs::read(f.root.join(".skillhub.json")).unwrap(), profile);
        if local {
            assert_eq!(
                fs::read(f.root.join("dist/lib.js")).unwrap(),
                b"precious ignored"
            );
        } else {
            assert!(!f.root.join("dist/lib.js").exists());
        }
    }
}

#[test]
fn ordinary_hardlinks_to_private_history_never_enter_snapshot_index_or_head() {
    let f = Fixture::new();
    f.snapshot("base");
    let private = f.root.join(".skillhub");
    fs::create_dir_all(&private).unwrap();
    for (name, alias) in [
        ("version-history-test.json", "ordinary-history.txt"),
        ("sentinel", "ordinary-sentinel.txt"),
    ] {
        fs::write(private.join(name), name).unwrap();
        fs::hard_link(private.join(name), f.root.join(alias)).unwrap();
        f.git(&["add", "-f", alias]);
    }
    f.snapshot("safe");
    let listed = f.git(&["ls-tree", "-r", "--name-only", "HEAD"]);
    let indexed = f.git(&["ls-files"]);
    for (name, alias) in [
        ("version-history-test.json", "ordinary-history.txt"),
        ("sentinel", "ordinary-sentinel.txt"),
    ] {
        assert!(!String::from_utf8_lossy(&listed).contains(alias));
        assert!(!String::from_utf8_lossy(&indexed).contains(alias));
        assert_eq!(fs::read(private.join(name)).unwrap(), name.as_bytes());
        assert_eq!(fs::read(f.root.join(alias)).unwrap(), name.as_bytes());
    }
    assert_eq!(
        fs::read(f.root.join(Path::new("SKILL.md"))).unwrap(),
        b"# Safe\n"
    );
}

// Each public command resolves HOME internally. Keep that state in a child,
// including when this suite is included by the bundled binary.
fn isolated(f: &Fixture, case: &str, mode: &str) -> bool {
    Command::new(std::env::current_exe().unwrap())
        .args([case, "--nocapture"])
        .env("HOME", &f.home)
        .env("USERPROFILE", &f.home)
        .env("SKILLHUB_BOUNDARY_ROOT", &f.root)
        .env("SKILLHUB_BOUNDARY_MODE", mode)
        .status()
        .unwrap()
        .success()
}

#[test]
fn private_aliases_stay_out_of_packages_and_two_numbered_saves() {
    use skillhub_core::commands::*;
    use skillhub_core::host::block_on;
    let Ok(mode) = std::env::var("SKILLHUB_BOUNDARY_MODE") else {
        let mut failed = Vec::new();
        for mode in ["local-core", "acquired-core", "local-cli", "acquired-cli"] {
            let f = Fixture::new();
            if !isolated(&f, "private_aliases_stay_out", mode) {
                failed.push(mode);
            }
        }
        assert!(failed.is_empty(), "{failed:?}");
        return;
    };
    let f = std::mem::ManuallyDrop::new(Fixture {
        root: PathBuf::from(std::env::var_os("SKILLHUB_BOUNDARY_ROOT").unwrap()),
        home: PathBuf::from(std::env::var_os("HOME").unwrap()),
    });
    let root = &f.root;
    let mut profile = library_read_profile(root).unwrap();
    if mode.starts_with("acquired") {
        profile.acquisition_source = Some(skillhub_core::AcquisitionSource::Marketplace);
    }
    profile
        .version_metadata
        .source_cards
        .insert("test".into(), "fixture".into());
    library_write_profile(root, &profile).unwrap();
    fs::write(root.join("runner.txt"), "normal").unwrap();
    fs::hard_link(root.join("runner.txt"), root.join("ordinary.txt")).unwrap();
    let clean = library_package_bytes(root, None).unwrap();
    let public = || {
        block_on(create_skill_package("demo".into()))
            .unwrap()
            .base64
    };
    let clean_public = public();
    let history = || {
        let raw: serde_json::Value =
            serde_json::from_slice(&fs::read(root.join(".skillhub.json")).unwrap()).unwrap();
        let digest = raw["skillhub"]["versionMetadata"]["historySha256"]
            .as_str()
            .unwrap();
        root.join(format!(".skillhub/version-history-{digest}.json"))
    };
    let mut aliases = Vec::new();
    fs::write(root.join(".git/private"), "git fixture").unwrap();
    fs::write(root.join(".skillhub/note"), "note fixture").unwrap();
    for private in [
        root.join(".git/config"),
        root.join(".skillhub.json"),
        history(),
        root.join(".git/private"),
        root.join(".skillhub/note"),
    ] {
        let name = format!("alias-{}.txt", aliases.len());
        fs::hard_link(&private, root.join(&name)).unwrap();
        aliases.push((name, fs::read(private).unwrap()));
    }
    let mut leaks = Vec::new();
    if clean != library_package_bytes(root, None).unwrap() {
        leaks.push("package".into());
    }
    if clean_public != public() {
        leaks.push("public-package".into());
    }
    for round in 1..=3 {
        if round == 2 {
            let object = history();
            fs::hard_link(&object, root.join("retired.txt")).unwrap();
            aliases.push(("retired.txt".into(), fs::read(object).unwrap()));
        }
        fs::write(root.join("change"), round.to_string()).unwrap();
        if mode.ends_with("cli") {
            let output = f.cli(&[
                "skill",
                "snapshot",
                "--skill-id",
                "demo",
                "--message",
                "save",
                "--json",
            ]);
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
        } else {
            create_skill_snapshot("demo".into(), "save".into()).unwrap();
        }
        for listing in [
            f.git(&["ls-files"]),
            f.git(&["ls-tree", "-r", "--name-only", "HEAD"]),
        ] {
            let names = String::from_utf8(listing).unwrap();
            assert!(
                names.contains("runner.txt")
                    && names.contains("ordinary.txt")
                    && names.contains("change")
            );
            for (alias, bytes) in &aliases {
                assert_eq!(&fs::read(root.join(alias)).unwrap(), bytes);
                if names.contains(alias) {
                    leaks.push(format!("round {round}: {alias}"));
                }
            }
        }
    }
    // Compare exactly the same payload again after two history rotations.
    fs::remove_file(root.join("change")).unwrap();
    assert_eq!(clean, library_package_bytes(root, None).unwrap());
    assert_eq!(clean_public, public());
    assert!(leaks.is_empty(), "{mode}: {leaks:?}");
}

#[test]
fn detached_aliases_stay_private_after_rename() {
    use skillhub_core::commands::{frozen_version::*, *};
    use skillhub_core::host::block_on;
    let Ok(mode) = std::env::var("SKILLHUB_BOUNDARY_MODE") else {
        let mut failures = Vec::new();
        for source in ["local", "acquired"] {
            for entry in ["core", "cli"] {
                for kind in [
                    "historycase",
                    "historyrename",
                    "refrename",
                    "nfd",
                    "nfc",
                    "paused",
                ] {
                    let mode = format!("{source}-{entry}-{kind}");
                    if !isolated(&Fixture::new(), "detached_aliases_stay_private", &mode) {
                        failures.push(mode);
                    }
                }
            }
        }
        assert!(failures.is_empty(), "{failures:?}");
        return;
    };
    let f = std::mem::ManuallyDrop::new(Fixture {
        root: PathBuf::from(std::env::var_os("SKILLHUB_BOUNDARY_ROOT").unwrap()),
        home: PathBuf::from(std::env::var_os("HOME").unwrap()),
    });
    if mode.starts_with("acquired") {
        let mut profile = library_read_profile(&f.root).unwrap();
        profile.acquisition_source = Some(skillhub_core::AcquisitionSource::Marketplace);
        library_write_profile(&f.root, &profile).unwrap();
    }
    let save = |label: &str| {
        fs::write(f.root.join("edit"), label).unwrap();
        if mode.contains("-cli-") {
            assert!(f
                .cli(&[
                    "skill",
                    "snapshot",
                    "--skill-id",
                    "demo",
                    "--message",
                    label,
                    "--json"
                ])
                .status
                .success());
        } else {
            create_skill_snapshot("demo".into(), label.into()).unwrap();
        }
    };
    save("base");
    let private = if mode.ends_with("refrename") {
        let branch = String::from_utf8(f.git(&["symbolic-ref", "HEAD"])).unwrap();
        f.root.join(".git").join(branch.trim())
    } else {
        let raw: serde_json::Value =
            serde_json::from_slice(&fs::read(f.root.join(".skillhub.json")).unwrap()).unwrap();
        let digest = raw["skillhub"]["versionMetadata"]["historySha256"]
            .as_str()
            .unwrap();
        f.root
            .join(format!(".skillhub/version-history-{digest}.json"))
    };
    let old = f.root.join("manual.txt");
    let bytes = fs::read(&private).unwrap();
    fs::hard_link(private, &old).unwrap();
    let second = f.root.join("second.txt");
    let paused = mode.ends_with("paused");
    if paused {
        fs::hard_link(f.root.join(".git/HEAD"), &second).unwrap();
    }
    save("detach");
    if paused {
        let draft = f.root.join(".restore-notes");
        fs::rename(&old, &draft).unwrap();
        save("intermediate");
        assert_eq!(fs::read(&draft).unwrap(), bytes);
    }
    let packages = || {
        let direct = library_package_bytes(&f.root, None).unwrap();
        let public = block_on(create_skill_package("demo".into()))
            .unwrap()
            .base64;
        let id = block_on(freeze_skill_version(
            "demo".into(),
            "check".into(),
            "0.3.0".into(),
            None,
        ))
        .unwrap();
        let tree = f.git(&[
            "rev-parse",
            &format!("{}^{{tree}}", checked(&id, "demo").unwrap().hash),
        ]);
        let frozen = block_on(package_frozen_skill_version(
            "demo".into(),
            id.clone(),
            None,
        ))
        .unwrap();
        block_on(release_frozen_skill_version(id, None)).unwrap();
        (direct, public, tree, serde_json::to_value(frozen).unwrap())
    };
    let clean = packages();
    let name = if mode.ends_with("historycase") {
        "MANUAL.txt"
    } else if mode.ends_with("nfd") {
        "e\u{301}.txt"
    } else if mode.ends_with("nfc") {
        "é.txt"
    } else {
        "renamed.txt"
    };
    let new = f.root.join(name);
    if paused {
        fs::rename(f.root.join(".restore-notes"), &new).unwrap();
    } else {
        fs::rename(&old, &new).unwrap();
    }
    let after = packages();
    if name != "MANUAL.txt" {
        fs::write(&old, "ordinary").unwrap();
    }
    save("next");
    assert_eq!(fs::read(&new).unwrap(), bytes);
    assert_eq!(f.git(&["show", "HEAD:edit"]), b"next");
    if name != "MANUAL.txt" {
        assert_eq!(f.git(&["show", "HEAD:manual.txt"]), b"ordinary");
    }
    let absent = |listing: Vec<u8>| {
        let paths = String::from_utf8_lossy(&listing);
        ![name, "é.txt", "e\u{301}.txt", "second.txt"]
            .iter()
            .any(|n| paths.contains(n))
    };
    assert_eq!(
        [
            clean.0 == after.0,
            clean.1 == after.1,
            clean.2 == after.2,
            clean.3 == after.3,
            absent(f.git(&["ls-files", "-z"])),
            absent(f.git(&["ls-tree", "-rz", "--name-only", "HEAD"])),
        ],
        [true; 6],
        "{mode}: library/public/tree/frozen/index/HEAD"
    );
    if paused {
        fs::write(new, vec![b'x'; bytes.len()]).unwrap();
        save("reuse");
        assert_eq!(
            f.git(&["show", "HEAD:renamed.txt"]),
            vec![b'x'; bytes.len()]
        );
    }
}

#[test]
fn git_ref_and_reflog_aliases_remain_private_and_unchanged() {
    use skillhub_core::commands::*;
    let Ok(mode) = std::env::var("SKILLHUB_BOUNDARY_MODE") else {
        let mut failures = Vec::new();
        for source in ["local", "acquired"] {
            for entry in ["core", "cli"] {
                for kind in ["ref", "logref", "loghead"] {
                    let mode = format!("{source}-{entry}-{kind}");
                    if !isolated(&Fixture::new(), "git_ref_and_reflog", &mode) {
                        failures.push(mode);
                    }
                }
            }
        }
        assert!(failures.is_empty(), "{failures:?}");
        return;
    };
    let f = std::mem::ManuallyDrop::new(Fixture {
        root: PathBuf::from(std::env::var_os("SKILLHUB_BOUNDARY_ROOT").unwrap()),
        home: PathBuf::from(std::env::var_os("HOME").unwrap()),
    });
    if mode.starts_with("acquired") {
        let mut profile = library_read_profile(&f.root).unwrap();
        profile.acquisition_source = Some(skillhub_core::AcquisitionSource::Marketplace);
        library_write_profile(&f.root, &profile).unwrap();
    }
    fs::write(f.root.join("change"), "base").unwrap();
    f.snapshot("base");
    let branch = String::from_utf8(f.git(&["symbolic-ref", "HEAD"])).unwrap();
    let private = f
        .root
        .join(".git")
        .join(match mode.rsplit('-').next().unwrap() {
            "ref" => branch.trim().to_owned(),
            "logref" => format!("logs/{}", branch.trim()),
            _ => "logs/HEAD".into(),
        });
    let alias = f.root.join("manual.txt");
    let original = fs::read(&private).unwrap();
    fs::hard_link(&private, &alias).unwrap();
    let mut results = Vec::new();
    for round in ["one", "two"] {
        fs::write(f.root.join("change"), round).unwrap();
        let clean = library_package_bytes(&f.root, None).unwrap();
        if mode.contains("-cli-") {
            let out = f.cli(&[
                "skill",
                "snapshot",
                "--skill-id",
                "demo",
                "--message",
                round,
                "--json",
            ]);
            assert!(out.status.success());
        } else {
            create_skill_snapshot("demo".into(), round.into()).unwrap();
        }
        assert_eq!(f.git(&["show", "HEAD:change"]), round.as_bytes());
        let absent = |listing: Vec<u8>| !String::from_utf8_lossy(&listing).contains("manual.txt");
        results.push((
            fs::read(&alias).unwrap() == original,
            absent(f.git(&["ls-files"])),
            absent(f.git(&["ls-tree", "-r", "--name-only", "HEAD"])),
            library_package_bytes(&f.root, None).unwrap() == clean,
        ));
    }
    assert_eq!(
        results,
        [(true, true, true, true); 2],
        "{mode}: intact/index/head/zip"
    );
}

#[test]
fn stale_freeze_cannot_capture_or_save_another_spaces_demo() {
    use skillhub_core::{
        commands::{self, frozen_version::*},
        host::block_on,
        runtime_env,
        server_request::SpaceRegistry,
        spaces,
        workspace::WorkspacePaths,
    };
    let Some(original) = std::env::var_os("SKILLHUB_BOUNDARY_ROOT") else {
        assert!(isolated(&Fixture::new(), "stale_freeze_cannot", "freeze"));
        return;
    };
    let channel = skillhub_core::skillhub_dir();
    let a = runtime_env::runtime_session_snapshot().unwrap();
    let expected = SpaceRegistry::handle(Some(&a));
    let frozen_a = block_on(freeze_skill_version(
        "demo".into(),
        "first".into(),
        "0.1.0".into(),
        Some(expected.clone()),
    ))
    .unwrap();
    let b = runtime_env::new_space_session_at(
        &channel,
        spaces::Deployment::Local,
        None,
        a.generation(),
    )
    .unwrap();
    runtime_env::write_space_session_at(&channel, &b).unwrap();
    let root = WorkspacePaths::current_skills(&channel).join("demo");
    assert_ne!(root, PathBuf::from(original));
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("SKILL.md"), "# B").unwrap();
    commands::library_write_profile(
        &root,
        &skillhub_core::SkillHubProfile {
            name: Some("demo".into()),
            scope: Some(spaces::SidecarScope::for_session(&b)),
            ..Default::default()
        },
    )
    .unwrap();
    commands::create_skill_snapshot("demo".into(), "base".into()).unwrap();
    fs::write(root.join("SKILL.md"), "# Edited B").unwrap();
    let state = || {
        let mut history: Vec<_> = fs::read_dir(root.join(".skillhub"))
            .unwrap()
            .map(|p| {
                let p = p.unwrap();
                (p.file_name(), fs::read(p.path()).unwrap())
            })
            .collect();
        history.sort();
        (
            skillhub_core::version_policy::head(&root),
            fs::read(root.join(".git/index")).unwrap(),
            fs::read(root.join(".skillhub.json")).unwrap(),
            history,
            fs::read_dir(root.join(".git/objects")).unwrap().count(),
        )
    };
    let before = state();
    let result = block_on(async {
        let old = Some(expected.clone());
        let current = Some(SpaceRegistry::handle(Some(&b)));
        for space in [old.clone(), current] {
            assert_eq!(
                package_frozen_skill_version("demo".into(), frozen_a.clone(), space.clone())
                    .await
                    .err()
                    .as_deref(),
                Some(spaces::STALE)
            );
            assert_eq!(
                save_frozen_skill_version(
                    "demo".into(),
                    frozen_a.clone(),
                    "0.2.0".into(),
                    "manual".into(),
                    space.clone()
                )
                .await
                .unwrap_err(),
                spaces::STALE
            );
            assert_eq!(
                release_frozen_skill_version(frozen_a.clone(), space)
                    .await
                    .unwrap_err(),
                spaces::STALE
            );
        }
        assert_eq!(
            skillhub_core::library_sync::record_skill_formal_version(
                "demo".into(),
                "11111111-1111-4111-8111-111111111111".into(),
                None,
                None,
                old.clone()
            )
            .await
            .unwrap_err(),
            spaces::STALE
        );
        let token =
            freeze_skill_version("demo".into(), "from A".into(), "0.2.0".into(), old.clone())
                .await?;
        save_frozen_skill_version("demo".into(), token, "0.2.0".into(), "manual".into(), old).await
    });
    assert_ne!(expected, SpaceRegistry::handle(Some(&b)));
    assert!(
        before == state(),
        "B changed after stale freeze/save: {result:?}"
    );
    assert_eq!(result.unwrap_err(), spaces::STALE);
}

#[test]
fn same_generation_lock_io_is_not_stale() {
    use skillhub_core::{
        commands, host::block_on, runtime_env, server_request::SpaceRegistry, spaces,
    };
    if std::env::var_os("SKILLHUB_BOUNDARY_ROOT").is_none() {
        assert!(isolated(&Fixture::new(), "same_generation_lock_io", "io"));
        return;
    }
    let handle = || SpaceRegistry::handle(Some(&runtime_env::runtime_session_snapshot().unwrap()));
    let expected = handle();
    let lock = skillhub_core::skillhub_dir().join("runtime/session.lock");
    fs::remove_file(&lock).unwrap();
    fs::create_dir(&lock).unwrap();
    let io = runtime_env::runtime_session_snapshot().unwrap_err();
    assert_eq!(
        runtime_env::ImportAttribution::begin_expected(&expected)
            .err()
            .as_deref(),
        Some(io.as_str())
    );
    let error = block_on(commands::get_skill_versions_in_space(
        "demo".into(),
        Some(expected.clone()),
    ))
    .err()
    .unwrap();
    fs::remove_dir(&lock).unwrap();
    assert_eq!(handle(), expected);
    assert_ne!(error, spaces::STALE);
    assert_eq!(error, io);
}

#[test]
fn stale_restore_preserves_current_head_index_and_files() {
    use skillhub_core::{commands, runtime_env, server_request::SpaceRegistry};
    let Some(root) = std::env::var_os("SKILLHUB_BOUNDARY_ROOT") else {
        let f = Fixture::new();
        assert!(isolated(&f, "stale_restore_preserves_current", "restore"));
        return;
    };
    let root = PathBuf::from(root);
    let session = runtime_env::runtime_session_snapshot().unwrap();
    let stale = SpaceRegistry::handle(Some(&session));
    let runner = root.join("runner.txt");
    fs::write(&runner, "old").unwrap();
    commands::create_skill_snapshot("demo".into(), "old".into()).unwrap();
    let head = || skillhub_core::version_policy::head(&root).unwrap();
    let target = head();
    fs::write(&runner, "current").unwrap();
    commands::create_skill_snapshot("demo".into(), "current".into()).unwrap();
    let state = || {
        (
            head(),
            fs::read(root.join(".git/index")).unwrap(),
            fs::read(&runner).unwrap(),
            fs::read(root.join(".skillhub.json")).unwrap(),
        )
    };
    let before = state();
    use skillhub_core::{host::block_on, library_sync};
    for generation in [1, 2] {
        let channel = skillhub_core::skillhub_dir();
        let next = runtime_env::new_space_session_at(
            &channel,
            session.deployment().clone(),
            None,
            session.generation() + generation - 1,
        )
        .unwrap();
        runtime_env::write_space_session_at(&channel, &next).unwrap();
        let expected = Some(stale.clone());
        let errors = block_on(async {
            [
                commands::restore_skill_version_in_space(
                    "demo".into(),
                    target.clone(),
                    None,
                    expected.clone(),
                )
                .await
                .err(),
                commands::get_local_skills_in_space(expected.clone())
                    .await
                    .err(),
                commands::get_skill_versions_in_space("demo".into(), expected.clone())
                    .await
                    .err(),
                commands::get_skill_version_state_in_space("demo".into(), expected.clone())
                    .await
                    .err(),
                commands::list_trash_items_async_in_space(expected.clone())
                    .await
                    .err(),
                commands::restore_trash_item_in_space("demo".into(), expected.clone())
                    .await
                    .err(),
                library_sync::library_list_entries(expected.clone())
                    .await
                    .err(),
                library_sync::library_restore_entry("demo".into(), expected)
                    .await
                    .err(),
            ]
        });
        assert!(before == state(), "stale restore changed current worktree");
        for error in errors {
            assert_eq!(
                error.as_deref(),
                Some("Space or account switched; previous request discarded.")
            );
        }
    }
}
