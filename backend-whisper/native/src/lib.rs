//! Align recognizer tokens to the original transcript and cut timed cues.
//! Each call processes an entire source segment, including all its words.
use pyo3::prelude::*;

type Word = (String, f64, f64);

fn space(c: char) -> bool {
    // Python str.isspace also includes the four ASCII information separators.
    c.is_whitespace() || matches!(c, '\u{1c}'..='\u{1f}')
}

#[pyfunction]
fn align_words(
    text: &str,
    start: f64,
    end: f64,
    words: Vec<Word>,
    attaches: &Bound<'_, PyAny>,
) -> PyResult<Vec<Word>> {
    let mut aligned: Vec<Word> = Vec::with_capacity(words.len());
    let mut remaining = text;
    let mut last_start = f64::NEG_INFINITY;
    for (raw, from, to) in words {
        let part = raw.trim_matches(space);
        if part.is_empty() {
            continue;
        }
        let Some(rest) = remaining.trim_start_matches(space).strip_prefix(part) else {
            return Ok(vec![]);
        };
        if !from.is_finite() || !to.is_finite() || from < last_start || to < from {
            return Ok(vec![]);
        }
        last_start = from;
        let fragment = &remaining[..remaining.len() - rest.len()];
        remaining = rest;
        let mut from = from.max(start).min(end);
        let to = to.max(start).min(end);
        if let Some((previous, prev_start, prev_end)) = aligned.last_mut() {
            // Ordinary alphanumeric words cannot be a punctuation attachment.
            // Use the host's Unicode categories and decimal rules otherwise.
            let check = !part.starts_with(char::is_alphanumeric)
                || !previous
                    .trim_start_matches(space)
                    .starts_with(char::is_alphanumeric)
                || previous.ends_with('.');
            if to <= from.max(*prev_end)
                || *prev_end <= *prev_start
                || (check
                    && attaches
                        .call1((previous.as_str(), fragment))?
                        .extract::<bool>()?)
            {
                previous.push_str(fragment);
                *prev_end = prev_end.max(to);
                continue;
            }
            from = from.max(*prev_end);
        }
        aligned.push((fragment.to_owned(), from, to));
    }
    if !remaining.trim_matches(space).is_empty()
        || (!aligned.is_empty() && aligned[aligned.len() - 1].2 <= aligned[0].1)
    {
        aligned.clear();
    }
    Ok(aligned)
}

fn emit(cues: &mut Vec<Word>, run: &[Word]) {
    let mut text = String::new();
    for (fragment, _, _) in run {
        text.push_str(fragment);
    }
    cues.push((
        text.trim_matches(space).to_owned(),
        run[0].1,
        run[run.len() - 1].2,
    ));
}

#[pyfunction]
fn split_words(
    mut words: Vec<Word>,
    duration: f64,
    gap: f64,
    sentence_end: &str,
    clause_end: &str,
) -> Vec<Word> {
    words.retain(|(text, _, _)| !text.trim_matches(space).is_empty());
    let mut cues = vec![];
    let mut first = 0;
    for (i, (text, start, end)) in words.iter().enumerate() {
        if i > first && start - words[i - 1].2 > gap {
            emit(&mut cues, &words[first..i]);
            first = i;
        }
        // Compare clocks directly instead of copying the growing run each time.
        while first < i && end - words[first].1 > duration {
            let midpoint = first + (i - first) / 2;
            let cut = (midpoint..i - 1)
                .rev()
                .find(|&j| words[j].0.ends_with(|c| clause_end.contains(c)))
                .map_or(i, |j| j + 1);
            emit(&mut cues, &words[first..cut]);
            first = cut;
        }
        if text.ends_with(|c| sentence_end.contains(c)) {
            emit(&mut cues, &words[first..=i]);
            first = i + 1;
        }
    }
    if first < words.len() {
        emit(&mut cues, &words[first..]);
    }
    cues
}

#[pymodule]
fn _segmenter(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(align_words, m)?)?;
    m.add_function(wrap_pyfunction!(split_words, m)?)
}
