use serde::{Deserialize, Serialize};

pub(crate) const ERROR: &str = "版本说明无效：标题须为 1–10 字，至少填写一项改进，每项最多 40 字、共最多 8 项，总长最多 500 字，且不能换行。示例：--title '搜索优化' --improve '搜索更方便'";

pub(crate) fn valid_message(message: &str) -> bool {
    !message.trim().is_empty() && message.encode_utf16().count() <= 500 && !message.contains('\0')
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Changes {
    pub feature: Vec<String>,
    pub improve: Vec<String>,
    pub fix: Vec<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct VersionNote {
    pub title: Option<String>,
    pub changes: Changes,
}

impl VersionNote {
    pub fn push(&mut self, flag: &str, value: &str) -> bool {
        match flag {
            "--title" if self.title.is_none() => self.title = Some(value.into()),
            "--feature" => self.changes.feature.push(value.into()),
            "--improve" => self.changes.improve.push(value.into()),
            "--fix" => self.changes.fix.push(value.into()),
            _ => return false,
        }
        true
    }

    pub fn format(&self) -> Result<String, &'static str> {
        let title = self.title.as_deref().unwrap_or("").trim();
        let items = [
            &self.changes.feature,
            &self.changes.improve,
            &self.changes.fix,
        ];
        let valid = |s: &str, max| {
            !s.trim().is_empty()
                && s.trim().chars().count() <= max
                && !s.chars().any(char::is_control)
        };
        let count: usize = items.iter().map(|items| items.len()).sum();
        if !valid(title, 10)
            || !(1..=8).contains(&count)
            || !items
                .iter()
                .flat_map(|items| items.iter())
                .all(|item| valid(item, 40))
        {
            return Err(ERROR);
        }
        let mut lines = vec![title.to_string()];
        for (label, items) in [
            ("新功能", &self.changes.feature),
            ("优化", &self.changes.improve),
            ("修复", &self.changes.fix),
        ] {
            lines.extend(items.iter().map(|item| format!("{label}：{}", item.trim())));
        }
        let message = lines.join("\n");
        if !valid_message(&message) {
            return Err(ERROR);
        }
        Ok(message)
    }
}

pub(crate) fn parse(message: &str) -> Option<(String, Changes)> {
    let mut lines = message.trim().lines().collect::<Vec<_>>();
    if lines
        .last()
        .is_some_and(|line| line.starts_with("SkillHub-Version:"))
    {
        lines.pop();
    }
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    if lines.len() < 2 || lines[0].trim().is_empty() {
        return None;
    }
    let mut changes = Changes::default();
    for line in &lines[1..] {
        let (label, value) = line.split_once('：')?;
        let value = value.trim();
        if value.is_empty() {
            return None;
        }
        match label {
            "新功能" => changes.feature.push(value.into()),
            "优化" => changes.improve.push(value.into()),
            "修复" => changes.fix.push(value.into()),
            _ => return None,
        }
    }
    Some((lines[0].trim().into(), changes))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Deserialize)]
    struct Fixture {
        title: String,
        changes: Changes,
        message: String,
    }

    #[test]
    fn shared_fixture_round_trips_with_trailer() {
        let fixtures: Vec<Fixture> =
            serde_json::from_str(include_str!("../../tests/fixtures/version-notes.json")).unwrap();
        for fixture in fixtures {
            let note = VersionNote {
                title: Some(fixture.title.clone()),
                changes: fixture.changes.clone(),
            };
            assert_eq!(
                format!("{}\n\nSkillHub-Version: 0.1.2", note.format().unwrap()),
                fixture.message
            );
            assert_eq!(
                parse(&fixture.message),
                Some((fixture.title, fixture.changes))
            );
        }
        assert_eq!(parse("旧说明\n其他内容"), None);
    }

    #[test]
    fn validation_limits_and_trimming() {
        let mut note = VersionNote::default();
        assert!(note.format().is_err());
        note.push("--title", " 标题 ");
        note.push("--feature", " 功能 ");
        assert_eq!(note.format().unwrap(), "标题\n新功能：功能");
        note.title = Some("长".repeat(11));
        assert!(note.format().is_err());
        note.title = Some("标题".into());
        note.changes.feature = vec!["长".repeat(41)];
        assert!(note.format().is_err());
        note.changes.feature = vec!["项".into(); 9];
        assert!(note.format().is_err());
        note.changes.feature = vec!["长".repeat(40); 8];
        let formatted = note.format().unwrap();
        assert!(formatted.len() > 500);
        assert!(valid_message(&formatted));
        assert!(valid_message(&"中".repeat(500)));
        assert!(!valid_message(&"中".repeat(501)));
        assert!(valid_message(&"😀".repeat(250)));
        assert!(!valid_message(&"😀".repeat(251)));
        note.changes.feature = vec!["😀".repeat(40); 8];
        assert_eq!(note.format(), Err(ERROR));
    }
}
