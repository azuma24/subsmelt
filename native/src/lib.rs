mod corrections;
mod quality;
mod scanner;
mod subtitles;

// ECMAScript trim() and /\s/ include BOM but exclude NEXT LINE.
fn space(ch: char) -> bool {
    ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}')
}
