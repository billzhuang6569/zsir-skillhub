//! Process distribution and managed-entry version negotiation.
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

static STANDALONE: AtomicBool = AtomicBool::new(false);

pub fn standalone_cli(args: &[String]) -> i32 {
    STANDALONE.store(true, Ordering::Relaxed);
    crate::run_cli(args)
}

pub fn name() -> &'static str {
    if STANDALONE.load(Ordering::Relaxed) {
        "standalone"
    } else {
        "bundled"
    }
}

pub fn desktop_available(home: &Path) -> bool {
    if name() == "bundled" {
        return true;
    }
    let app = if cfg!(target_os = "macos") {
        "一探 SkillHub.app"
    } else {
        "SkillHub/skillhub.exe"
    };
    crate::application_roots(home)
        .iter()
        .any(|root| root.join(app).exists())
}

pub fn version(value: &str) -> Result<(u64, u64, u64), String> {
    let parts = value
        .trim_start_matches('v')
        .split('.')
        .map(str::parse::<u64>)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "无法识别组件版本")?;
    match parts.as_slice() {
        [major, minor, patch] => Ok((*major, *minor, *patch)),
        _ => Err("无法识别组件版本".into()),
    }
}

pub fn require_no_downgrade(installed: &str, candidate: &str) -> Result<(), String> {
    if version(installed)? > version(candidate)? {
        return Err(format!(
            "已安装组件 {installed} 比当前程序 {candidate} 更新；已阻止降级"
        ));
    }
    Ok(())
}
