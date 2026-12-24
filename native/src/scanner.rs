use napi_derive::napi;
use std::collections::HashMap;

/// Match only files that actually exist. Keys and stems already include the
/// exact folder and JS-folded basename. Index the suffixes on disk once instead
/// of constructing every possible output path for every source.
#[napi]
pub fn match_task_outputs(
    keys: Vec<String>,
    stems: Vec<String>,
    suffixes: Vec<String>,
) -> Vec<u32> {
    let ranks: HashMap<&str, usize> = suffixes
        .iter()
        .enumerate()
        .map(|(i, suffix)| (suffix.as_str(), i))
        .collect();
    let mut outputs: HashMap<&str, Vec<(usize, u32)>> = HashMap::new();
    for (index, key) in keys.iter().enumerate() {
        let Some(dot) = key.strip_suffix(".srt").and_then(|stem| stem.rfind('.')) else {
            continue;
        };
        let (stem, suffix) = key.split_at(dot);
        if let Some(&rank) = ranks.get(suffix) {
            outputs.entry(stem).or_default().push((rank, index as u32));
        }
    }
    // Emit pairs in source order, then in task/alias order as in TypeScript.
    for matches in outputs.values_mut() {
        matches.sort_unstable();
    }
    let mut pairs = Vec::new();
    for (index, stem) in stems.iter().enumerate() {
        if let Some(matches) = outputs.get(stem.as_str()) {
            for &(_, output) in matches {
                if output != index as u32 {
                    pairs.extend([index as u32, output]);
                }
            }
        }
    }
    pairs
}
