//! The public entry remains owned by the standalone distribution.
#[cfg(unix)]
#[test]
fn manager_preserves_distribution_entry_and_rejects_standalone_foreign_alias() {
    use std::{fs, os::unix::fs::symlink, process::Command};
    let home = std::env::temp_dir().join(format!("skillhub-manager-entry-{}", std::process::id()));
    fs::create_dir_all(home.join(".local/bin")).unwrap();
    let binary = env!("CARGO_BIN_EXE_skillhub");
    // Cargo --workspace builds two same-named bin targets into this path.
    // Exercise whichever distribution is present; the dedicated -p CLI gate
    // and Linux candidate suite separately require standalone behavior.
    let status = Command::new(binary)
        .args(["status", "--json"])
        .env("HOME", &home)
        .output()
        .unwrap();
    let status: serde_json::Value = serde_json::from_slice(&status.stdout).unwrap();
    let standalone = status["data"]["distribution"] == "standalone";
    let alias = home.join(".local/bin/skillhub");
    symlink(binary, &alias).unwrap();
    let run = |action: &str| {
        Command::new(binary)
            .args(["manager", action, "--apply", "--json"])
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .output()
            .unwrap()
    };
    for action in ["install", "repair", "repair"] {
        let result = run(action);
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        assert_eq!(
            fs::read_link(&alias).unwrap(),
            std::path::PathBuf::from(binary)
        );
        let value: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(value["data"]["manager"]["valid"], true);
        for (name, text) in skillhub_core::system_skill::files() {
            assert_eq!(
                fs::read_to_string(
                    home.join(".skillhub/system-skills/yitan-skillhub-manager")
                        .join(name)
                )
                .unwrap(),
                text
            );
        }
        if standalone {
            assert!(home
                .join(".skillhub/runtime/bin/yitan-skillhub-runtime")
                .is_file());
        }
    }
    fs::remove_file(&alias).unwrap();
    let foreign = home.join("foreign");
    fs::write(&foreign, "keep foreign bytes").unwrap();
    symlink(&foreign, &alias).unwrap();
    let result = run("repair");
    assert_eq!(result.status.code(), Some(if standalone { 4 } else { 0 }));
    assert_eq!(fs::read_link(&alias).unwrap(), foreign);
    assert_eq!(fs::read_to_string(&alias).unwrap(), "keep foreign bytes");
    // Manager source is read-only; restore fixture permissions for cleanup.
    use std::os::unix::fs::PermissionsExt;
    fn writable(path: &std::path::Path) {
        if let Ok(m) = fs::symlink_metadata(path) {
            if m.file_type().is_symlink() {
                return;
            }
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
            if m.is_dir() {
                for child in fs::read_dir(path).unwrap() {
                    writable(&child.unwrap().path());
                }
            }
        }
    }
    writable(&home);
    fs::remove_dir_all(home).unwrap();
}
