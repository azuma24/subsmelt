use aho_corasick::AhoCorasick;
use napi_derive::napi;

/// Only eliminate impossible matches. JavaScript owns Unicode word boundaries,
/// regexp syntax, replacement semantics and counts. Empty entries are rules
/// the caller must always evaluate (regex or case-insensitive).
#[napi]
pub struct CorrectionMatcher {
    search: AhoCorasick,
    indices: Vec<u32>,
    required: Vec<u32>,
}

#[napi]
impl CorrectionMatcher {
    #[napi(constructor)]
    pub fn new(patterns: Vec<String>) -> napi::Result<Self> {
        let mut required = Vec::new();
        let mut indices = Vec::new();
        for (i, p) in patterns.iter().enumerate() {
            if p.is_empty() {
                required.push(i as u32);
            } else {
                indices.push(i as u32);
            }
        }
        // Sentinel for the end of the rule list.
        required.push(patterns.len() as u32);
        let search = AhoCorasick::new(indices.iter().map(|&i| &patterns[i as usize]))
            .map_err(|err| napi::Error::from_reason(err.to_string()))?;
        Ok(Self {
            search,
            indices,
            required,
        })
    }

    /// The first possible rule in *list* order, including overlapping and
    /// duplicate literals. Re-query the current text after applying each rule.
    #[napi]
    pub fn next_index(&self, text: String, start: u32) -> u32 {
        let mut first = self.required[self
            .required
            .partition_point(|&i| i < start)
            .min(self.required.len() - 1)];
        if first <= start {
            return first;
        }
        for (n, found) in self.search.find_overlapping_iter(&text).enumerate() {
            // On highly repetitive input, stop enumerating matches and let
            // the caller try the next rule directly.
            if n == 64 {
                return start;
            }
            let index = self.indices[found.pattern().as_usize()];
            if index >= start {
                first = first.min(index);
                if first == start {
                    break;
                }
            }
        }
        first
    }
}
