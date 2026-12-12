//! Bounded, byte-preserving filtering of accidentally printed injected values.
use std::{io::Write, sync::Arc};
use zeroize::{Zeroize as _, Zeroizing};

pub(super) struct Filter {
    secrets: Arc<Zeroizing<Vec<String>>>,
    pending: Zeroizing<Vec<u8>>,
}
impl Filter {
    pub(super) fn new(secrets: Arc<Zeroizing<Vec<String>>>) -> Self {
        Self {
            secrets,
            pending: Zeroizing::new(Vec::new()),
        }
    }
    pub(super) fn write(
        &mut self,
        bytes: &[u8],
        eof: bool,
        output: &mut impl Write,
    ) -> std::io::Result<()> {
        self.pending.extend_from_slice(bytes);
        let mut safe = Zeroizing::new(Vec::new());
        let mut index = 0;
        while index < self.pending.len() {
            let rest = &self.pending[index..];
            if let Some(size) = self
                .secrets
                .iter()
                .filter(|s| !s.is_empty() && rest.starts_with(s.as_bytes()))
                .map(String::len)
                .max()
            {
                safe.extend_from_slice(b"[REDACTED]");
                index += size;
            } else if !eof
                && self
                    .secrets
                    .iter()
                    .any(|s| !s.is_empty() && s.as_bytes().starts_with(rest))
            {
                break;
            } else {
                safe.push(self.pending[index]);
                index += 1;
            }
        }
        self.pending[..index].zeroize();
        self.pending.drain(..index);
        output.write_all(&safe)?;
        output.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_chunk_boundary_and_longest_match_are_safe() {
        let secrets = Arc::new(Zeroizing::new(vec![
            "fake-private-value".into(),
            "fake-private-value-long".into(),
        ]));
        let input = b"before fake-private-value-long after fake-private-value\n";
        for split in 0..=input.len() {
            let mut filter = Filter::new(secrets.clone());
            let mut result = vec![];
            filter.write(&input[..split], false, &mut result).unwrap();
            filter.write(&input[split..], true, &mut result).unwrap();
            assert!(!String::from_utf8_lossy(&result).contains("fake-private-value"));
            assert!(String::from_utf8_lossy(&result).contains("before [REDACTED]"));
        }
    }
    #[test]
    fn partial_prefix_at_eof_is_preserved_without_buffering_unrelated_output() {
        let mut filter = Filter::new(Arc::new(Zeroizing::new(vec!["private".into()])));
        let mut result = vec![];
        filter.write(b"hello pri", false, &mut result).unwrap();
        assert_eq!(result, b"hello ");
        filter.write(b"", true, &mut result).unwrap();
        assert_eq!(result, b"hello pri");
    }
}
