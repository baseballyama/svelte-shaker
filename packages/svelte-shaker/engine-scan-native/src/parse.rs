//! rsvelte's parser, as the AST JSON the engine reads.

use std::fmt;

use serde::de::{DeserializeSeed, Deserializer, Error, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};

/// How many arrays and objects deep an AST may nest. The engine recurses over the AST, and
/// running out of stack aborts the Node process, which no `catch_unwind` stops. A deeper
/// component counts as one rsvelte cannot parse. An element takes three levels and an
/// operator one, so source written by hand stays far below.
const MAX_AST_DEPTH: usize = 1_000;

/// The stack of a thread that walks an AST of [`MAX_AST_DEPTH`]: room for 64 KiB per level.
pub const STACK_SIZE: usize = MAX_AST_DEPTH * (64 << 10);

/// The AST of `code` in the shape and with the UTF-16 offsets of `svelte/compiler`'s modern
/// `parse`, or `None` when rsvelte rejects the source or the AST nests too deeply.
pub fn parse_to_value(code: &str) -> Option<Value> {
    let json = rsvelte_svelte_compile::parse(code, false).ok()?.json();
    if depth(&json) > MAX_AST_DEPTH {
        return None;
    }
    let mut deserializer = serde_json::Deserializer::from_str(&json);
    // serde_json stops at 128 levels, which a chain of string concatenations can reach.
    deserializer.disable_recursion_limit();
    Some(WithoutLocations.deserialize(&mut deserializer).expect("rsvelte prints valid JSON"))
}

/// The fields that repeat a node's offsets as lines and columns. The engine edits by
/// offset, and these make up more than half of the objects in an AST.
const LOCATION_FIELDS: [&str; 2] = ["loc", "name_loc"];

/// Reads a [`Value`], skipping every [`LOCATION_FIELDS`].
struct WithoutLocations;

impl<'de> DeserializeSeed<'de> for WithoutLocations {
    type Value = Value;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for WithoutLocations {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_f64<E: Error>(self, value: f64) -> Result<Value, E> {
        Number::from_f64(value).map(Value::Number).ok_or_else(|| E::custom("not a JSON number"))
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(Value::String(value.to_owned()))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element_seed(WithoutLocations)? {
            items.push(item);
        }
        items.shrink_to_fit();
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut fields = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if LOCATION_FIELDS.contains(&key.as_str()) {
                map.next_value::<IgnoredAny>()?;
            } else {
                fields.insert(key, map.next_value_seed(WithoutLocations)?);
            }
        }
        Ok(Value::Object(fields))
    }
}

/// Whether `code` parses as a component.
pub fn parses(code: &str) -> bool {
    rsvelte_svelte_compile::parse(code, false).is_ok()
}

/// How many arrays and objects deep `json` nests.
fn depth(json: &str) -> usize {
    let (mut deepest, mut open) = (0, 0);
    let mut bytes = json.bytes();
    while let Some(byte) = bytes.next() {
        match byte {
            b'{' | b'[' => {
                open += 1;
                deepest = deepest.max(open);
            }
            b'}' | b']' => open -= 1,
            b'"' => {
                while let Some(byte) = bytes.next() {
                    match byte {
                        b'\\' => {
                            bytes.next();
                        }
                        b'"' => break,
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    deepest
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn depth_ignores_brackets_in_strings() {
        assert_eq!(depth(r#"{"a":[1,"[[\\\"[",{}],"b":"\\"}"#), 3);
    }

    #[test]
    fn offsets_count_utf16_units() {
        let ast = parse_to_value("<p>\u{1F600}</p><b></b>").expect("parses");
        assert_eq!(ast["fragment"]["nodes"][1]["start"], 9);
    }

    #[test]
    fn only_locations_are_dropped() {
        fn strip(value: &mut Value) {
            match value {
                Value::Object(fields) => {
                    fields.retain(|key, _| !LOCATION_FIELDS.contains(&key.as_str()));
                    fields.values_mut().for_each(strip);
                }
                Value::Array(items) => items.iter_mut().for_each(strip),
                _ => {}
            }
        }
        let code = "<script>let loc = {loc: [-1, 1.5e300, null, true, 0x10]};</script>\n\
                    {#if loc}<A name_loc=\"loc\" {...loc}/>{/if}<style>a { color: red }</style>";
        let json = rsvelte_svelte_compile::parse(code, false).expect("parses").json();
        let mut expected: Value = serde_json::from_str(&json).expect("valid JSON");
        assert!(json.contains("\"loc\":{") && json.contains("\"name_loc\":{"));
        strip(&mut expected);
        assert_eq!(parse_to_value(code), Some(expected));
    }

    #[test]
    fn an_ast_nested_too_deeply_is_rejected() {
        let sum = |terms: usize| format!("{{{}}}", vec!["a"; terms].join("+"));
        std::thread::Builder::new()
            .stack_size(STACK_SIZE)
            .spawn(move || {
                assert!(parse_to_value(&sum(900)).is_some());
                assert!(parse_to_value(&sum(1_100)).is_none());
                assert!(parse_to_value(&sum(100_000)).is_none());
            })
            .expect("a thread")
            .join()
            .expect("no panic");
    }
}
