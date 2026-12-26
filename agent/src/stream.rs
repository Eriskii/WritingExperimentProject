//! A tool call's arguments read while the model is still writing them: the text of the object's
//! string fields, piece by piece, so prose reaches the note as it is written. Whatever else the
//! JSON holds is skipped, and JSON that goes wrong ends the pieces; the finished call is parsed
//! on its own, so nothing depends on this reading being complete.

/// The next piece of a string field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Piece {
    pub field: String,
    pub text: String,
    /// The field's string is complete.
    pub done: bool,
}

#[derive(Default)]
pub struct Arguments {
    at: At,
    field: String,
    text: String,
    escape: Escape,
    /// The first half of a character written as two `\u` escapes.
    high: Option<u32>,
}

#[derive(Default, Clone, Copy, PartialEq)]
enum At {
    #[default]
    Start,
    Key,
    InKey,
    Colon,
    Value,
    InText,
    /// Inside a value that is not a string: how deep in brackets, and whether in a string there.
    Other {
        depth: u32,
        string: bool,
        escaped: bool,
    },
    Comma,
    End,
}

#[derive(Default, Clone, Copy)]
enum Escape {
    #[default]
    None,
    Backslash,
    Unicode {
        digits: u32,
        value: u32,
    },
}

impl Arguments {
    /// Reads the next piece of the JSON.
    pub fn push(&mut self, json: &str) -> Vec<Piece> {
        let mut pieces = Vec::new();
        for c in json.chars() {
            self.step(c, &mut pieces);
        }
        if self.at == At::InText && !self.text.is_empty() {
            pieces.push(Piece { field: self.field.clone(), text: std::mem::take(&mut self.text), done: false });
        }
        pieces
    }

    fn step(&mut self, c: char, pieces: &mut Vec<Piece>) {
        self.at = match self.at {
            At::InKey | At::InText => match self.string(c) {
                Read::More => self.at,
                Read::Broken => At::End,
                Read::Closed if self.at == At::InKey => {
                    self.field = std::mem::take(&mut self.text);
                    At::Colon
                }
                Read::Closed => {
                    pieces.push(Piece { field: self.field.clone(), text: std::mem::take(&mut self.text), done: true });
                    At::Comma
                }
            },
            At::Other { depth, string: true, escaped } => match c {
                _ if escaped => At::Other { depth, string: true, escaped: false },
                '\\' => At::Other { depth, string: true, escaped: true },
                '"' => At::Other { depth, string: false, escaped: false },
                _ => self.at,
            },
            At::Other { depth, .. } => match c {
                '"' => At::Other { depth, string: true, escaped: false },
                '[' | '{' => At::Other { depth: depth + 1, string: false, escaped: false },
                ',' if depth == 0 => At::Key,
                '}' if depth == 0 => At::End,
                ']' | '}' => At::Other { depth: depth.saturating_sub(1), string: false, escaped: false },
                _ => self.at,
            },
            At::End => At::End,
            _ if c.is_whitespace() => self.at,
            At::Start if c == '{' => At::Key,
            At::Key if c == '"' => At::InKey,
            At::Colon if c == ':' => At::Value,
            At::Value => match c {
                '"' => At::InText,
                '[' | '{' => At::Other { depth: 1, string: false, escaped: false },
                _ => At::Other { depth: 0, string: false, escaped: false },
            },
            At::Comma if c == ',' => At::Key,
            _ => At::End,
        };
    }

    /// Takes a character of a string, decoding escapes into `text`.
    fn string(&mut self, c: char) -> Read {
        match self.escape {
            Escape::None => match c {
                '"' => {
                    self.lone();
                    return Read::Closed;
                }
                '\\' => self.escape = Escape::Backslash,
                _ => {
                    self.lone();
                    self.text.push(c);
                }
            },
            Escape::Backslash => {
                self.escape = Escape::None;
                let plain = match c {
                    'u' => {
                        self.escape = Escape::Unicode { digits: 0, value: 0 };
                        return Read::More;
                    }
                    'n' => '\n',
                    't' => '\t',
                    'r' => '\r',
                    'b' => '\u{8}',
                    'f' => '\u{c}',
                    '"' | '\\' | '/' => c,
                    _ => return Read::Broken,
                };
                self.lone();
                self.text.push(plain);
            }
            Escape::Unicode { digits, value } => {
                let Some(digit) = c.to_digit(16) else { return Read::Broken };
                let value = value * 16 + digit;
                if digits < 3 {
                    self.escape = Escape::Unicode { digits: digits + 1, value };
                    return Read::More;
                }
                self.escape = Escape::None;
                match (self.high.take(), value) {
                    (Some(high), 0xDC00..=0xDFFF) => {
                        let whole = 0x10000 + ((high - 0xD800) << 10) + (value - 0xDC00);
                        self.text.push(char::from_u32(whole).unwrap_or(char::REPLACEMENT_CHARACTER));
                    }
                    (before, _) => {
                        self.high = before;
                        self.lone();
                        match value {
                            0xD800..=0xDBFF => self.high = Some(value),
                            _ => self.text.push(char::from_u32(value).unwrap_or(char::REPLACEMENT_CHARACTER)),
                        }
                    }
                }
            }
        }
        Read::More
    }

    /// Half a character that its other half never followed.
    fn lone(&mut self) {
        if self.high.take().is_some() {
            self.text.push(char::REPLACEMENT_CHARACTER);
        }
    }
}

enum Read {
    More,
    Closed,
    Broken,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Each field's text, joined, and whether it finished.
    fn read(chunks: &[&str]) -> Vec<(String, String, bool)> {
        let mut arguments = Arguments::default();
        let mut fields: Vec<(String, String, bool)> = Vec::new();
        for piece in chunks.iter().flat_map(|chunk| arguments.push(chunk)) {
            match fields.last_mut().filter(|(field, _, done)| *field == piece.field && !done) {
                Some((_, text, done)) => {
                    text.push_str(&piece.text);
                    *done = piece.done;
                }
                None => fields.push((piece.field, piece.text, piece.done)),
            }
        }
        fields
    }

    #[test]
    fn text_arrives_as_it_is_written() {
        let mut arguments = Arguments::default();
        let piece = |field: &str, text: &str, done| Piece { field: field.into(), text: text.into(), done };
        assert_eq!(arguments.push(r#"{"to": "@"#), [piece("to", "@", false)]);
        assert_eq!(arguments.push(r#"3", "te"#), [piece("to", "3", true)]);
        assert_eq!(arguments.push(r#"xt":"She "#), [piece("text", "She ", false)]);
        assert_eq!(arguments.push(r#"left."}"#), [piece("text", "left.", true)]);
    }

    #[test]
    fn any_split_reads_the_same_as_the_whole() {
        let text = "“Don’t,” she said.\n\n\t\"No\" \\ / é 😀 — end";
        let escaped = r#"{ "n": 12, "to" : "@3", "deep": [{"a": "}]\""}, null], "text": "\u201cDon\u2019t,\u201d she said.\n\n\t\"No\" \\ \/ é \ud83d\ude00 — end", "last": true}"#;
        assert_eq!(serde_json::from_str::<serde_json::Value>(escaped).unwrap()["text"], json!(text));
        let expected = vec![("to".to_owned(), "@3".to_owned(), true), ("text".to_owned(), text.to_owned(), true)];
        let each: Vec<String> = escaped.chars().map(String::from).collect();
        assert_eq!(read(&each.iter().map(String::as_str).collect::<Vec<_>>()), expected);
        assert_eq!(read(&[escaped]), expected);
    }

    #[test]
    fn broken_json_ends_the_pieces() {
        assert_eq!(read(&[r#"{"to": "a\q", "text": "x"}"#]), []);
        assert_eq!(read(&["nonsense"]), []);
        assert_eq!(read(&[r#"{"text": "cut of"#]), [("text".into(), "cut of".into(), false)]);
        assert_eq!(read(&[r#"{"text": "\ud83d!"}"#]), [("text".into(), "\u{fffd}!".into(), true)]);
    }
}
