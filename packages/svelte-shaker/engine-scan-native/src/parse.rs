//! rsvelte's parser, as the AST JSON the engine reads.

use serde::Deserialize;
use serde_json::Value;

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
    Some(Value::deserialize(&mut deserializer).expect("rsvelte prints valid JSON"))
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
