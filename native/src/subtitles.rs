use crate::space;
use napi_derive::napi;
use std::fmt::Write;

#[napi(object)]
pub struct SubtitleData {
    pub header: Option<String>,
    pub starts: Vec<f64>,
    pub ends: Vec<f64>,
    pub texts: Vec<String>,
    pub settings: Vec<String>,
}

struct Timing<'a> {
    start: u64,
    end: u64,
    settings: &'a str,
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn clock(s: &str) -> Option<u64> {
    let (whole, frac) = s.split_once([',', '.'])?;
    let mut fields = whole.rsplit(':');
    let seconds = fields.next()?;
    let minutes = fields.next()?;
    let hours = fields.next().unwrap_or("0");
    if fields.next().is_some()
        || seconds.len() > 2
        || minutes.len() > 2
        || frac.len() > 3
        || ![seconds, minutes, hours, frac].into_iter().all(digits)
    {
        return None;
    }
    let m: u64 = minutes.parse().ok()?;
    let s: u64 = seconds.parse().ok()?;
    if m >= 60 || s >= 60 {
        return None;
    }
    let ms = frac.parse::<u64>().ok()? * 10_u64.pow(3 - frac.len() as u32);
    let total = hours
        .parse::<u64>()
        .ok()?
        .checked_mul(3_600_000)?
        .checked_add(m * 60_000 + s * 1_000 + ms)?;
    (total < (1 << 53)).then_some(total)
}

fn timing(line: &str) -> Option<Timing<'_>> {
    let (left, right) = line.trim_matches(space).split_once(" --> ")?;
    let right = right.trim_start_matches(space);
    let (end, settings) = right.split_once(space).unwrap_or((right, ""));
    if settings.contains('\r') {
        return None;
    }
    Some(Timing {
        start: clock(left.trim_end_matches(space))?,
        end: clock(end)?,
        settings: settings.trim_matches(space),
    })
}

// The last line before a new timing can be an identifier. Only trim empty
// lines at the edges, never inside the dialogue. The last cue has no next id.
fn dialogue(lines: &mut Vec<&str>, followed_by_timing: bool) -> String {
    if followed_by_timing
        && lines.last().is_some_and(|s| {
            digits(s.trim_matches(space)) || (lines.len() >= 2 && lines[lines.len() - 2].is_empty())
        })
    {
        lines.pop();
    }
    while lines.last() == Some(&"") {
        lines.pop();
    }
    let first = lines
        .iter()
        .position(|s| !s.is_empty())
        .unwrap_or(lines.len());
    let text = lines[first..].join("\n");
    lines.clear();
    text
}

/// Accept ordinary subtitle files. On a malformed clock, ambiguous block or
/// unsupported syntax, abandon the entire pass. Only the lenient parser emits
/// invalid-line callbacks, so it can report each original line exactly once.
fn read(content: &str, vtt: bool, mut emit: impl FnMut(Timing, String)) -> Option<Option<String>> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    if content.contains(['\u{2028}', '\u{2029}']) {
        return None;
    }
    let mut lines = content.lines();
    let mut line = lines.find(|s| !s.trim_matches(space).is_empty())?;
    let mut header = None;
    let mut vtt = vtt;
    if line.trim_start_matches(space).starts_with("WEBVTT") {
        if line.split(space).next() != Some("WEBVTT") {
            return None;
        }
        let mut block = vec![line];
        for s in lines.by_ref() {
            if s.trim_matches(space).is_empty() {
                break;
            }
            block.push(s);
        }
        header = Some(block.join("\n").trim_matches(space).to_owned());
        vtt = true;
        line = lines.find(|s| !s.trim_matches(space).is_empty())?;
    }
    if !line.contains("-->") {
        if vtt && skipped_block(line) {
            return None;
        }
        line = lines.next()?;
    }
    let mut current = timing(line)?;
    let mut buffer = Vec::new();
    for line in lines {
        if line.contains("-->") {
            let next = timing(line)?;
            emit(current, dialogue(&mut buffer, true));
            current = next;
        } else if vtt && skipped_block(line) {
            return None;
        } else {
            buffer.push(line);
        }
    }
    emit(current, dialogue(&mut buffer, false));
    Some(header)
}

fn skipped_block(line: &str) -> bool {
    matches!(line.split(space).next(), Some("NOTE" | "STYLE" | "REGION"))
}

#[napi]
pub fn parse_subtitles(content: String, vtt: bool) -> Option<SubtitleData> {
    let mut data = SubtitleData {
        header: None,
        starts: Vec::new(),
        ends: Vec::new(),
        texts: Vec::new(),
        settings: Vec::new(),
    };
    data.header = read(&content, vtt, |time, text| {
        data.starts.push(time.start as f64);
        data.ends.push(time.end as f64);
        data.texts.push(text);
        data.settings.push(time.settings.to_owned());
    })?;
    Some(data)
}

fn write_clock(out: &mut String, ms: u64, separator: char) {
    write!(
        out,
        "{:02}:{:02}:{:02}{}{:03}",
        ms / 3_600_000,
        ms / 60_000 % 60,
        ms / 1_000 % 60,
        separator,
        ms % 1_000
    )
    .unwrap();
}

/// Pure conversion drops the source header and numbers cues from one.
/// Keep both passes in Rust so no intermediate JS cue objects are needed.
#[napi]
pub fn convert_subtitles(content: String, from_vtt: bool, to_vtt: bool) -> Option<String> {
    let mut out = String::with_capacity(content.len());
    let sep = if to_vtt { '.' } else { ',' };
    if to_vtt {
        out.push_str("WEBVTT\n\n");
    }
    let mut index = 0;
    read(&content, from_vtt, |time, text| {
        if index > 0 {
            out.push('\n');
        }
        index += 1;
        writeln!(&mut out, "{index}").unwrap();
        write_clock(&mut out, time.start, sep);
        out.push_str(" --> ");
        write_clock(&mut out, time.end, sep);
        if to_vtt && !time.settings.is_empty() {
            out.push(' ');
            out.push_str(time.settings);
        }
        writeln!(&mut out, "\n{text}").unwrap();
    })?;
    Some(out)
}
