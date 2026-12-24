use crate::space;
use napi_derive::napi;

fn width(ch: char, half_width: f64, thai: bool) -> f64 {
    if thai && matches!(ch, '\u{e31}' | '\u{e34}'..='\u{e3a}' | '\u{e47}'..='\u{e4e}') {
        0.0
    } else if (' '..='~').contains(&ch) {
        half_width
    } else {
        1.0
    }
}

// Only for single lines with one column per code point. Score each whitespace
// run once. Return UTF-16 offsets into the original trimmed JavaScript string.
fn best_break(line: &str, total: usize, limit: usize) -> (f64, f64) {
    let mut best = None;
    let mut chars = line.chars().peekable();
    let (mut column, mut offset) = (0, 0);
    let mut punctuated = false;
    while let Some(ch) = chars.next() {
        if column > limit {
            break;
        }
        if !space(ch) {
            punctuated = ",.;:!?，．；：！？、。".contains(ch);
            column += 1;
            offset += ch.len_utf16();
            continue;
        }
        let top = column;
        let start = offset;
        column += 1;
        offset += ch.len_utf16();
        while let Some(next) = chars.next_if(|&c| space(c)) {
            column += 1;
            offset += next.len_utf16();
        }
        let bottom = total - column;
        let rank = (!punctuated, top.abs_diff(bottom), top);
        if bottom <= limit && best.is_none_or(|(key, _, _)| rank < key) {
            best = Some((rank, start, offset));
        }
    }
    best.map_or((0.0, 0.0), |(_, start, end)| (start as f64, end as f64))
}

/// Four numbers per cue: total width, widest line, break start and break end.
/// Negative widths delegate markup to the existing subtitle decoder. Negative
/// offsets delegate complex breaks to the same word segmenter used by the app.
#[napi]
pub fn measure_cues(texts: Vec<String>, half_width: f64, thai: bool, wrap_width: u32) -> Vec<f64> {
    let mut output = Vec::with_capacity(texts.len() * 4);
    for text in texts {
        if text.contains(['<', '&', '{']) {
            output.extend([-1.0; 4]);
            continue;
        }
        let mut total = 0.0;
        let mut widest: f64 = 0.0;
        for line in text.split('\n') {
            // An empty f64 sum can be -0.0, which JS distinguishes from 0.
            let mut columns = 0.0;
            for ch in line.trim_matches(space).chars() {
                columns += width(ch, half_width, thai);
            }
            total += columns;
            widest = widest.max(columns);
        }
        let (start, end) = if wrap_width == 0 || widest <= f64::from(wrap_width) {
            (0.0, 0.0)
        } else if half_width != 1.0 || thai || text.contains(['\n', '-', '–']) {
            (-1.0, -1.0)
        } else {
            best_break(
                text.trim_matches(space),
                total as usize,
                wrap_width as usize,
            )
        };
        output.extend([total, widest, start, end]);
    }
    output
}
