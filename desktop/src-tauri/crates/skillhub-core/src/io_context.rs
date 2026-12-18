//! Filesystem error context. Bare `io::Error::to_string()` drops the path, so a
//! missing file surfaces as "os error 2" with no hint which operation failed.

use std::path::Path;

/// `map_err` adapter naming the operation and the exact local path.
pub(crate) fn io_ctx<'a>(
    operation: &'a str,
    path: &'a Path,
) -> impl FnOnce(std::io::Error) -> String + 'a {
    move |error| format!("{operation} {}: {error}", path.display())
}

/// Same, for operations that act on two paths (copy / rename).
pub(crate) fn io_ctx2<'a>(
    operation: &'a str,
    from: &'a Path,
    to: &'a Path,
) -> impl FnOnce(std::io::Error) -> String + 'a {
    move |error| {
        format!(
            "{operation} {} -> {}: {error}",
            from.display(),
            to.display()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_names_operation_and_path() {
        let missing = std::env::temp_dir().join("skillhub-io-ctx-missing/none");
        let message = std::fs::read_link(&missing)
            .map_err(io_ctx("read_link", &missing))
            .unwrap_err();
        assert!(message.starts_with("read_link "));
        assert!(message.contains("skillhub-io-ctx-missing"));
    }
}
