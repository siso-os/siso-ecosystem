use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    Str(String),
    Array(Vec<JsonValue>),
    Object(BTreeMap<String, JsonValue>),
}

impl JsonValue {
    pub fn as_object(&self) -> Option<&BTreeMap<String, JsonValue>> {
        match self {
            JsonValue::Object(map) => Some(map),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            JsonValue::Array(arr) => Some(arr),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsonValue::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            JsonValue::Bool(b) => Some(*b),
            _ => None,
        }
    }
}

pub fn parse_json(input: &str) -> Result<JsonValue, String> {
    let mut parser = Parser::new(input);
    let val = parser.parse_value()?;
    parser.skip_ws();
    if parser.pos < parser.bytes.len() {
        return Err(format!(
            "unexpected trailing token at byte {}",
            parser.pos
        ));
    }
    Ok(val)
}

struct Parser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\n' | b'\r' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self) -> Result<JsonValue, String> {
        self.skip_ws();
        let b = self
            .peek()
            .ok_or_else(|| "unexpected end of JSON input".to_string())?;
        match b {
            b'n' => self.parse_literal("null", JsonValue::Null),
            b't' => self.parse_literal("true", JsonValue::Bool(true)),
            b'f' => self.parse_literal("false", JsonValue::Bool(false)),
            b'"' => self.parse_string().map(JsonValue::Str),
            b'[' => self.parse_array(),
            b'{' => self.parse_object(),
            b'-' | b'0'..=b'9' => self.parse_number(),
            other => Err(format!(
                "unexpected byte '{}' at byte {}",
                other as char, self.pos
            )),
        }
    }

    fn parse_literal(&mut self, lit: &str, val: JsonValue) -> Result<JsonValue, String> {
        if self.src[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(val)
        } else {
            Err(format!("expected '{}' at byte {}", lit, self.pos))
        }
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') {
            return Err(format!("expected '\"' at byte {}", self.pos));
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = self
                    .peek()
                    .ok_or_else(|| "unterminated string escape".to_string())?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.pos + 2 <= self.bytes.len()
                                && self.bytes[self.pos] == b'\\'
                                && self.bytes[self.pos + 1] == b'u'
                            {
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&low) {
                                    return Err(format!(
                                        "invalid low surrogate at byte {}",
                                        self.pos
                                    ));
                                }
                                let combined = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                let ch = char::from_u32(combined).ok_or_else(|| {
                                    format!("invalid unicode scalar at byte {}", self.pos)
                                })?;
                                out.push(ch);
                            } else {
                                return Err(format!(
                                    "missing low surrogate at byte {}",
                                    self.pos
                                ));
                            }
                        } else {
                            let ch = char::from_u32(code as u32).ok_or_else(|| {
                                format!("invalid unicode escape at byte {}", self.pos)
                            })?;
                            out.push(ch);
                        }
                    }
                    other => {
                        return Err(format!(
                            "invalid escape '\\{}' at byte {}",
                            other as char, self.pos
                        ));
                    }
                }
            } else if b < 0x20 {
                return Err(format!("unescaped control character at byte {}", self.pos));
            } else {
                let start = self.pos;
                while self.pos < self.bytes.len() {
                    let c = self.bytes[self.pos];
                    if c == b'"' || c == b'\\' || c < 0x20 {
                        break;
                    }
                    self.pos += 1;
                }
                out.push_str(&self.src[start..self.pos]);
            }
        }
        Err("unterminated JSON string".to_string())
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err(format!("truncated \\u escape at byte {}", self.pos));
        }
        let slice = &self.src[self.pos..self.pos + 4];
        self.pos += 4;
        u16::from_str_radix(slice, 16)
            .map_err(|_| format!("invalid hex escape '{}' at byte {}", slice, self.pos - 4))
    }

    fn parse_number(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(format!("invalid number at byte {}", start)),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(format!("invalid fractional number at byte {}", start));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(format!("invalid exponent at byte {}", start));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        let num_str = &self.src[start..self.pos];
        let num = num_str
            .parse::<f64>()
            .map_err(|_| format!("invalid number '{}' at byte {}", num_str, start))?;
        Ok(JsonValue::Number(num))
    }

    fn parse_array(&mut self) -> Result<JsonValue, String> {
        self.pos += 1; // '['
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonValue::Array(items));
                }
                _ => return Err(format!("expected ',' or ']' at byte {}", self.pos)),
            }
        }
    }

    fn parse_object(&mut self) -> Result<JsonValue, String> {
        self.pos += 1; // '{'
        let mut map = BTreeMap::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonValue::Object(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(format!("expected ':' at byte {}", self.pos));
            }
            self.pos += 1;
            let val = self.parse_value()?;
            map.insert(key, val);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonValue::Object(map));
                }
                _ => return Err(format!("expected ',' or '}}' at byte {}", self.pos)),
            }
        }
    }
}

pub struct JsonWriter {
    buf: String,
    pretty: bool,
    indent: usize,
}

impl JsonWriter {
    pub fn with_capacity(cap: usize, pretty: bool) -> Self {
        Self {
            buf: String::with_capacity(cap),
            pretty,
            indent: 0,
        }
    }

    pub fn into_string(self) -> String {
        self.buf
    }

    fn write_indent(&mut self) {
        if self.pretty {
            for _ in 0..self.indent {
                self.buf.push_str("  ");
            }
        }
    }

    pub fn begin_object(&mut self) {
        self.buf.push('{');
        self.indent += 1;
    }

    pub fn end_object(&mut self, non_empty: bool) {
        self.indent -= 1;
        if self.pretty && non_empty {
            self.buf.push('\n');
            self.write_indent();
        }
        self.buf.push('}');
    }

    pub fn begin_array(&mut self) {
        self.buf.push('[');
        self.indent += 1;
    }

    pub fn end_array(&mut self, non_empty: bool) {
        self.indent -= 1;
        if self.pretty && non_empty {
            self.buf.push('\n');
            self.write_indent();
        }
        self.buf.push(']');
    }

    pub fn write_key(&mut self, key: &str, first: bool) {
        if !first {
            self.buf.push(',');
        }
        if self.pretty {
            self.buf.push('\n');
            self.write_indent();
        }
        self.write_str(key);
        if self.pretty {
            self.buf.push_str(": ");
        } else {
            self.buf.push(':');
        }
    }

    pub fn write_elem_sep(&mut self, first: bool) {
        if !first {
            self.buf.push(',');
        }
        if self.pretty {
            self.buf.push('\n');
            self.write_indent();
        }
    }

    pub fn write_str(&mut self, s: &str) {
        self.buf.push('"');
        let bytes = s.as_bytes();
        let mut last = 0usize;
        for (i, &b) in bytes.iter().enumerate() {
            let esc = match b {
                b'"' => Some("\\\""),
                b'\\' => Some("\\\\"),
                b'\n' => Some("\\n"),
                b'\r' => Some("\\r"),
                b'\t' => Some("\\t"),
                0x08 => Some("\\b"),
                0x0C => Some("\\f"),
                0x00..=0x1F => None,
                _ => continue,
            };
            if i > last {
                self.buf.push_str(&s[last..i]);
            }
            if let Some(e) = esc {
                self.buf.push_str(e);
            } else {
                let hi = HEX[(b >> 4) as usize] as char;
                let lo = HEX[(b & 0x0F) as usize] as char;
                self.buf.push_str("\\u00");
                self.buf.push(hi);
                self.buf.push(lo);
            }
            last = i + 1;
        }
        if last < bytes.len() {
            self.buf.push_str(&s[last..]);
        }
        self.buf.push('"');
    }

    pub fn write_usize(&mut self, v: usize) {
        self.write_u64(v as u64);
    }

    pub fn write_u64(&mut self, mut v: u64) {
        if v == 0 {
            self.buf.push('0');
            return;
        }
        let mut digits = [0u8; 20];
        let mut idx = 20usize;
        while v > 0 {
            idx -= 1;
            digits[idx] = b'0' + (v % 10) as u8;
            v /= 10;
        }
        // SAFETY: digits[idx..] contains only ASCII '0'..='9'
        if let Ok(s) = std::str::from_utf8(&digits[idx..]) {
            self.buf.push_str(s);
        }
    }

    pub fn write_bool(&mut self, v: bool) {
        self.buf.push_str(if v { "true" } else { "false" });
    }
}

const HEX: &[u8; 16] = b"0123456789abcdef";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_nested_json_and_escapes() {
        let input = r#"{
            "protected_tables": ["protected_sessions", "auth.tokens"],
            "allowed_writers": { "protected_sessions": ["src/auth/store.ts"] },
            "use_default_protected": false,
            "note": "line1\n\"quoted\"\u0041"
        }"#;
        let parsed = parse_json(input).expect("valid json");
        let obj = parsed.as_object().expect("object");
        assert_eq!(obj.get("use_default_protected").and_then(JsonValue::as_bool), Some(false));
        assert_eq!(
            obj.get("note").and_then(JsonValue::as_str),
            Some("line1\n\"quoted\"A")
        );
    }

    #[test]
    fn writes_escaped_json_strings() {
        let mut w = JsonWriter::with_capacity(64, false);
        w.write_str("a\"b\\c\nd\x01");
        assert_eq!(w.into_string(), "\"a\\\"b\\\\c\\nd\\u0001\"");
    }
}
