//! Constant evaluator + value-set narrowing predicate. A total (never-panicking)
//! over-approximation: anything it cannot prove is `None`. The boolean results must
//! be SOUND — `evaluate_with_sets` returns a known value only when it holds for every
//! value in every set var's reachable set (docs/ARCHITECTURE.md §3, §13).

use crate::ast::unwrap_ts_assertions;
use serde_json::Value;
use hashbrown::HashMap;
use std::mem::discriminant;

/// A statically-known literal.
/// `Undefined` is distinct from `Null` and cannot round-trip through JSON, so the
/// env is always built engine-internally.
#[derive(Clone, Debug, PartialEq)]
pub enum Literal {
    Str(String),
    Num(f64),
    Bool(bool),
    Null,
    Undefined,
}

impl Literal {
    /// Read a literal off a `Literal` AST node (never `undefined` — source has no
    /// `undefined` literal; that is the `undefined` identifier). This is the only door
    /// through which a parsed value enters the engine.
    ///
    /// JSON has no form for the value of `/x/g` or `1n`, so those arrive as `null`, which
    /// only `raw` tells apart from a `null` in the source.
    pub fn from_node(node: &Value) -> Option<Literal> {
        match node.get("value")? {
            Value::String(s) => Some(Literal::Str(s.clone())),
            Value::Number(n) => Some(Literal::Num(parse_number_literal(node, n)?)),
            Value::Bool(b) => Some(Literal::Bool(*b)),
            Value::Null if node.get("raw").and_then(Value::as_str) == Some("null") => Some(Literal::Null),
            _ => None,
        }
    }

    fn to_number(&self) -> f64 {
        match self {
            Literal::Num(n) => *n,
            Literal::Bool(b) => {
                if *b {
                    1.0
                } else {
                    0.0
                }
            }
            Literal::Null => 0.0,
            Literal::Undefined => f64::NAN,
            Literal::Str(s) => js_string_to_number(s),
        }
    }

    /// Truthiness for an `{#if}` test (JS ToBoolean).
    pub fn is_truthy(&self) -> bool {
        self.to_boolean()
    }

    fn to_boolean(&self) -> bool {
        match self {
            Literal::Num(n) => *n != 0.0 && !n.is_nan(),
            Literal::Str(s) => !s.is_empty(),
            Literal::Bool(b) => *b,
            Literal::Null | Literal::Undefined => false,
        }
    }

    fn to_js_string(&self) -> String {
        match self {
            Literal::Str(s) => s.clone(),
            Literal::Bool(b) => b.to_string(),
            Literal::Null => "null".to_string(),
            Literal::Undefined => "undefined".to_string(),
            Literal::Num(n) => js_number_to_string(*n),
        }
    }

    /// Source text to substitute for a folded reference.
    pub fn to_source(&self) -> String {
        match self {
            Literal::Undefined => "undefined".to_string(),
            Literal::Null => "null".to_string(),
            Literal::Bool(b) => b.to_string(),
            Literal::Num(n) => number_source(*n),
            Literal::Str(s) => serde_json::to_string(s).unwrap_or_else(|_| format!("{s:?}")),
        }
    }

    /// How a value renders into a DOM string when interpolated (`String(value)`),
    /// for the CSS possible-class computation.
    pub fn to_dom_string(&self) -> String {
        self.to_js_string()
    }

}

/// Recover the exact `f64` a JS `Number` literal denotes, preferring the node's
/// verbatim `raw` source over serde_json's already-parsed `value`.
///
/// serde_json's float parser is NOT always correctly rounded: for a decimal
/// literal needing >17 significant digits it can land on the f64 *neighbouring*
/// the correctly-rounded value (e.g. `123456789012345680000` parses one ULP low).
/// That wrong neighbour then prints (via `ryu-js`) as a different decimal than JS
/// `Number` produces, so the folded text would not denote the source's value. Rust's
/// `str::parse::<f64>` IS correctly rounded (round-to-nearest, ties-to-even — same as
/// JS `Number`), so re-parsing the source token fixes it.
///
/// `raw` is the literal's exact source. Numeric separators (`1_000`) are stripped
/// (Rust's parser rejects `_`, JS ignores them). Non-decimal forms — `0x`/`0o`/
/// `0b`, and the `BigInt` `n` suffix — don't `str::parse` as f64; those fall back
/// to serde's `value`, which is exact for them (they never hit the >17-digit
/// rounding gap). Missing/unparseable `raw` also falls back, so nothing regresses.
fn parse_number_literal(node: &Value, parsed: &serde_json::Number) -> Option<f64> {
    if let Some(raw) = node.get("raw").and_then(Value::as_str) {
        let cleaned = if raw.contains('_') {
            std::borrow::Cow::Owned(raw.replace('_', ""))
        } else {
            std::borrow::Cow::Borrowed(raw)
        };
        if let Ok(v) = cleaned.parse::<f64>() {
            return Some(v);
        }
    }
    parsed.as_f64()
}

/// JS `ToNumber(String)` (ECMA-262 §7.1.4.1) for the cases the constant
/// evaluator needs. Trimmed empty is `0`; the non-decimal integer literals
/// (`0x`/`0o`/`0b`, no sign permitted) are folded per the `StringNumericLiteral`
/// grammar; everything else defers to the decimal parser. Unparseable input is
/// `NaN`, never a panic.
fn js_string_to_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    // `StringNumericLiteral` allows binary/octal/hex integer literals with no
    // sign. `i64::from_str_radix` used to (a) reject `0b`/`0o` entirely and (b)
    // overflow to NaN past `i64::MAX`, both diverging from JS — e.g.
    // `Number("0b101") === 5` and `Number("0xffffffffffffffff") === 18446744073709552000`.
    for (lower, upper, radix) in [("0x", "0X", 16u32), ("0o", "0O", 8), ("0b", "0B", 2)] {
        if let Some(digits) = t.strip_prefix(lower).or_else(|| t.strip_prefix(upper)) {
            return parse_radix_to_f64(digits, radix);
        }
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        // Rust's f64 parser accepts `inf`/`infinity`/`nan` (case-insensitive),
        // which JS's ToNumber rejects. A decimal `StringNumericLiteral` uses only
        // digits, `.`, sign, and the exponent marker `e`/`E`, so any other ASCII
        // letter means NaN — guard before parsing so those words don't leak in.
        _ if t.bytes().any(|b| b.is_ascii_alphabetic() && b != b'e' && b != b'E') => f64::NAN,
        _ => t.parse::<f64>().unwrap_or(f64::NAN),
    }
}

/// Fold the digits of a non-decimal integer literal into an f64, matching JS's
/// `MV(StringNumericLiteral)` rounded to nearest. A u128 accumulation gives a
/// single correctly-rounded cast for every literal that fits in 128 bits (well
/// past the 64-bit range where `i64` overflowed); only pathologically long
/// literals fall back to the running f64 fold. Any non-digit -> `NaN`, and empty
/// digits (a bare `0x`) -> `NaN`, both as JS does.
fn parse_radix_to_f64(digits: &str, radix: u32) -> f64 {
    if digits.is_empty() {
        return f64::NAN;
    }
    let mut int_acc: Option<u128> = Some(0);
    let mut float_acc = 0.0f64;
    for c in digits.chars() {
        let Some(d) = c.to_digit(radix) else {
            return f64::NAN;
        };
        float_acc = float_acc * f64::from(radix) + f64::from(d);
        int_acc = int_acc.and_then(|v| v.checked_mul(u128::from(radix))?.checked_add(u128::from(d)));
    }
    match int_acc {
        Some(v) => v as f64,
        None => float_acc,
    }
}

/// `Infinity` and `NaN` are written as arithmetic, because the text lands in a scope where
/// a local of that name would capture it.
fn number_source(n: f64) -> String {
    if n.is_nan() {
        "(0/0)".to_string()
    } else if n.is_infinite() {
        if n > 0.0 { "(1/0)" } else { "(-1/0)" }.to_string()
    } else if n == 0.0 && n.is_sign_negative() {
        "-0".to_string()
    } else {
        js_number_to_string(n)
    }
}

impl Literal {
    /// Whether the value may stand in the source as a constant.  The Svelte compiler folds
    /// the expression around a `-0` and loses its sign, so that one may not.
    pub(crate) fn is_foldable(&self) -> bool {
        !matches!(self, Literal::Num(n) if *n == 0.0 && n.is_sign_negative())
    }
}

/// JS `Number::toString` (radix 10, ECMA-262 §7.1.12.1). Deferred to `ryu-js`:
/// `format!("{n}")` diverges from the spec at the fixed/exponential cutoffs
/// (`1e21 -> "1e+21"`, `1e-7 -> "1e-7"`), which — because this feeds both the
/// folded source text and the CSS/text DOM string — would let a shaken component
/// render differently than the unshaken one.
fn js_number_to_string(n: f64) -> String {
    if n.is_nan() {
        "NaN".to_string()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() }
    } else {
        ryu_js::Buffer::new().format_finite(n).to_string()
    }
}

/// `a === b` (strict): same type, same value. NaN ≠ NaN and +0 === -0 fall out of
/// f64 semantics; differing variants are never equal.
fn strict_eq(a: &Literal, b: &Literal) -> bool {
    match (a, b) {
        (Literal::Str(x), Literal::Str(y)) => x == y,
        (Literal::Num(x), Literal::Num(y)) => x == y,
        (Literal::Bool(x), Literal::Bool(y)) => x == y,
        (Literal::Null, Literal::Null) => true,
        (Literal::Undefined, Literal::Undefined) => true,
        _ => false,
    }
}

/// `a == b` (loose, JS abstract equality): same type → strict; null ≍ undefined;
/// otherwise coerce both to Number and compare.
fn loose_eq(a: &Literal, b: &Literal) -> bool {
    if discriminant(a) == discriminant(b) {
        return strict_eq(a, b);
    }
    match (a, b) {
        (Literal::Null, Literal::Undefined) | (Literal::Undefined, Literal::Null) => true,
        (Literal::Null | Literal::Undefined, _) | (_, Literal::Null | Literal::Undefined) => false,
        _ => {
            let (x, y) = (a.to_number(), b.to_number());
            x == y // NaN compares false, as in JS
        }
    }
}

pub type Env = HashMap<String, Literal>;
pub type SetEnv = HashMap<String, Vec<Literal>>;

fn type_of(node: &Value) -> &str {
    node.get("type").and_then(Value::as_str).unwrap_or("")
}

/// Evaluate an ESTree expression against `env`, returning the proven literal or
/// `None`.
pub fn evaluate(node: &Value, env: &Env) -> Option<Literal> {
    let node = unwrap_ts_assertions(node);
    if !node.is_object() {
        return None;
    }
    match type_of(node) {
        "Literal" => Literal::from_node(node),
        "Identifier" => {
            let name = node.get("name").and_then(Value::as_str)?;
            if name == "undefined" {
                return Some(Literal::Undefined);
            }
            env.get(name).cloned()
        }
        "ConditionalExpression" => {
            // `test ? a : b`: sound only when the test is proven — evaluate the
            // taken arm, leaving the other unevaluated so its unknowns cannot
            // poison the result.
            let test = evaluate(node.get("test")?, env)?;
            let arm = if test.to_boolean() { "consequent" } else { "alternate" };
            evaluate(node.get(arm)?, env)
        }
        "UnaryExpression" => {
            let arg = evaluate(node.get("argument")?, env)?;
            match node.get("operator").and_then(Value::as_str)? {
                "!" => Some(Literal::Bool(!arg.to_boolean())),
                "-" => Some(Literal::Num(-arg.to_number())),
                "+" => Some(Literal::Num(arg.to_number())),
                "typeof" => Some(Literal::Str(js_typeof(&arg).to_string())),
                "void" => Some(Literal::Undefined),
                _ => None,
            }
        }
        "LogicalExpression" => {
            let left = evaluate(node.get("left")?, env)?;
            let op = node.get("operator").and_then(Value::as_str)?;
            match op {
                "&&" => {
                    if left.to_boolean() {
                        evaluate(node.get("right")?, env)
                    } else {
                        Some(left)
                    }
                }
                "||" => {
                    if left.to_boolean() {
                        Some(left)
                    } else {
                        evaluate(node.get("right")?, env)
                    }
                }
                "??" => match left {
                    Literal::Null | Literal::Undefined => evaluate(node.get("right")?, env),
                    _ => Some(left),
                },
                _ => None,
            }
        }
        "BinaryExpression" => {
            let l = evaluate(node.get("left")?, env)?;
            let r = evaluate(node.get("right")?, env)?;
            match node.get("operator").and_then(Value::as_str)? {
                "===" => Some(Literal::Bool(strict_eq(&l, &r))),
                "!==" => Some(Literal::Bool(!strict_eq(&l, &r))),
                "==" => Some(Literal::Bool(loose_eq(&l, &r))),
                "!=" => Some(Literal::Bool(!loose_eq(&l, &r))),
                "<" => Some(Literal::Bool(relational(&l, &r, |o| o == std::cmp::Ordering::Less))),
                ">" => Some(Literal::Bool(relational(&l, &r, |o| o == std::cmp::Ordering::Greater))),
                "<=" => Some(Literal::Bool(relational(&l, &r, |o| o != std::cmp::Ordering::Greater))),
                ">=" => Some(Literal::Bool(relational(&l, &r, |o| o != std::cmp::Ordering::Less))),
                "+" => Some(js_add(&l, &r)),
                "-" => Some(Literal::Num(l.to_number() - r.to_number())),
                "*" => Some(Literal::Num(l.to_number() * r.to_number())),
                "/" => Some(Literal::Num(l.to_number() / r.to_number())),
                "%" => Some(Literal::Num(l.to_number() % r.to_number())),
                _ => None,
            }
        }
        _ => None,
    }
}

fn js_typeof(v: &Literal) -> &'static str {
    match v {
        Literal::Str(_) => "string",
        Literal::Num(_) => "number",
        Literal::Bool(_) => "boolean",
        Literal::Null => "object",
        Literal::Undefined => "undefined",
    }
}

/// JS `+`: string concat if either side is a string, else numeric add.
fn js_add(l: &Literal, r: &Literal) -> Literal {
    if matches!(l, Literal::Str(_)) || matches!(r, Literal::Str(_)) {
        Literal::Str(format!("{}{}", l.to_js_string(), r.to_js_string()))
    } else {
        Literal::Num(l.to_number() + r.to_number())
    }
}

/// JS relational (`<`,`>`,`<=`,`>=`): both strings → lexicographic; else numeric
/// with NaN making every comparison false. `want` maps the ordering to the op.
fn relational(l: &Literal, r: &Literal, want: impl Fn(std::cmp::Ordering) -> bool) -> bool {
    if let (Literal::Str(a), Literal::Str(b)) = (l, r) {
        return want(a.cmp(b));
    }
    let (a, b) = (l.to_number(), r.to_number());
    match a.partial_cmp(&b) {
        Some(o) => want(o),
        None => false, // NaN
    }
}

// ---- value-set narrowing (Kleene three-valued) — `None` means "unknown / keep" ----

/// Sound set-aware predicate (`evaluate_with_sets`): a known value ONLY when the
/// boolean holds for the whole reachable set.
pub fn evaluate_with_sets(node: &Value, const_env: &Env, set_env: &SetEnv) -> Option<Literal> {
    let env = with_singleton_sets(const_env, set_env);
    if let Some(v) = evaluate(node, &env) {
        return Some(v);
    }
    eval_tri(node, &env, set_env).map(Literal::Bool)
}

/// `const_env` plus every one-value set as a constant. Such a set is a constant the
/// plan may not substitute (a fold demoted because the prop is read implicitly —
/// see `prune_implicitly_read_folds`); it must decide every branch the constant
/// would, or demoting it would shrink the dead spans.
fn with_singleton_sets<'a>(const_env: &'a Env, set_env: &SetEnv) -> std::borrow::Cow<'a, Env> {
    let mut merged: Option<Env> = None;
    for (name, set) in set_env {
        if set.len() != 1 || const_env.contains_key(name) {
            continue;
        }
        merged.get_or_insert_with(|| const_env.clone()).insert(name.clone(), set[0].clone());
    }
    match merged {
        Some(env) => std::borrow::Cow::Owned(env),
        None => std::borrow::Cow::Borrowed(const_env),
    }
}

fn eval_tri(node: &Value, const_env: &Env, set_env: &SetEnv) -> Option<bool> {
    let node = unwrap_ts_assertions(node);
    if !node.is_object() {
        return None;
    }
    match type_of(node) {
        "UnaryExpression" => {
            if node.get("operator").and_then(Value::as_str) == Some("!") {
                not_tri(eval_tri(node.get("argument")?, const_env, set_env))
            } else {
                None
            }
        }
        "LogicalExpression" => {
            let op = node.get("operator").and_then(Value::as_str)?;
            let left = eval_tri(node.get("left")?, const_env, set_env);
            if op == "&&" {
                if left == Some(false) {
                    return Some(false);
                }
                return and_tri(left, eval_tri(node.get("right")?, const_env, set_env));
            }
            if op == "||" {
                if left == Some(true) {
                    return Some(true);
                }
                return or_tri(left, eval_tri(node.get("right")?, const_env, set_env));
            }
            None
        }
        "BinaryExpression" => {
            let op = node.get("operator").and_then(Value::as_str)?;
            if matches!(op, "===" | "==" | "!==" | "!=") {
                let loose = op == "==" || op == "!=";
                let eq = equality_tri(node.get("left")?, node.get("right")?, const_env, set_env, loose);
                if op == "!==" || op == "!=" {
                    not_tri(eq)
                } else {
                    eq
                }
            } else {
                None
            }
        }
        _ => None,
    }
}

fn equality_tri(left: &Value, right: &Value, const_env: &Env, set_env: &SetEnv, loose: bool) -> Option<bool> {
    if let (Some(set), Some(lit)) = (set_var(left, set_env), evaluate(right, const_env)) {
        return match_tri(set, &lit, loose);
    }
    if let (Some(set), Some(lit)) = (set_var(right, set_env), evaluate(left, const_env)) {
        return match_tri(set, &lit, loose);
    }
    if let (Some(a), Some(b)) = (evaluate(left, const_env), evaluate(right, const_env)) {
        return Some(if loose { loose_eq(&a, &b) } else { strict_eq(&a, &b) });
    }
    None
}

/// The reachable value set for `node` if it is a bare set-var identifier, else
/// `None`.  Shared with the CSS class enumeration (css.rs) and the interprocedural set
/// pass-through (props.rs) so all decide "bare owner-prop reference" identically.
pub(crate) fn set_var<'a>(node: &Value, set_env: &'a SetEnv) -> Option<&'a Vec<Literal>> {
    // A `variant as const` / `variant!` reference is still a bare read of
    // `variant` (the assertion erases at runtime), so it narrows like the
    // identifier it wraps.
    let bare = unwrap_ts_assertions(node);
    if type_of(bare) == "Identifier" {
        if let Some(name) = bare.get("name").and_then(Value::as_str) {
            return set_env.get(name);
        }
    }
    None
}

fn match_tri(set: &[Literal], lit: &Literal, loose: bool) -> Option<bool> {
    let eq = |v: &Literal| if loose { loose_eq(v, lit) } else { strict_eq(v, lit) };
    if !set.iter().any(eq) {
        Some(false) // lit ∉ set
    } else if set.iter().all(eq) {
        Some(true) // set ⊆ {lit}
    } else {
        None // depends on the runtime value
    }
}

fn not_tri(t: Option<bool>) -> Option<bool> {
    t.map(|b| !b)
}
fn and_tri(a: Option<bool>, b: Option<bool>) -> Option<bool> {
    if a == Some(false) || b == Some(false) {
        Some(false)
    } else if a == Some(true) && b == Some(true) {
        Some(true)
    } else {
        None
    }
}
fn or_tri(a: Option<bool>, b: Option<bool>) -> Option<bool> {
    if a == Some(true) || b == Some(true) {
        Some(true)
    } else if a == Some(false) && b == Some(false) {
        Some(false)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn lit_str(v: &str) -> Value {
        json!({ "type": "Literal", "value": v })
    }
    fn ident(name: &str) -> Value {
        json!({ "type": "Identifier", "name": name })
    }
    fn bin(op: &str, l: Value, r: Value) -> Value {
        json!({ "type": "BinaryExpression", "operator": op, "left": l, "right": r })
    }
    fn sets(pairs: &[(&str, &[&str])]) -> SetEnv {
        pairs
            .iter()
            .map(|(k, vs)| (k.to_string(), vs.iter().map(|s| Literal::Str(s.to_string())).collect()))
            .collect()
    }
    fn bool_of(r: Option<Literal>) -> Option<bool> {
        match r {
            Some(Literal::Bool(b)) => Some(b),
            _ => None,
        }
    }

    #[test]
    fn strict_eq_false_when_not_in_set() {
        let variant = sets(&[("variant", &["primary", "secondary"])]);
        let e = bin("===", ident("variant"), lit_str("danger"));
        assert_eq!(bool_of(evaluate_with_sets(&e, &Env::new(), &variant)), Some(false));
        let loose = bin("==", ident("variant"), lit_str("danger"));
        assert_eq!(bool_of(evaluate_with_sets(&loose, &Env::new(), &variant)), Some(false));
    }

    #[test]
    fn unknown_when_one_of_several() {
        let variant = sets(&[("variant", &["primary", "secondary"])]);
        assert_eq!(
            evaluate_with_sets(&bin("===", ident("variant"), lit_str("primary")), &Env::new(), &variant),
            None
        );
    }

    #[test]
    fn singleton_set_decides_like_a_constant() {
        // A one-value set is a demoted constant: it must settle a bare truthiness
        // test (`!a`), which the set evaluator alone leaves unknown.
        let single = sets(&[("a", &["x"])]);
        let not_a = json!({ "type": "UnaryExpression", "operator": "!", "argument": ident("a") });
        assert_eq!(bool_of(evaluate_with_sets(&not_a, &Env::new(), &single)), Some(false));
        let pair = sets(&[("a", &["x", "y"])]);
        assert_eq!(evaluate_with_sets(&ident("a"), &Env::new(), &pair), None);
    }

    #[test]
    fn true_only_for_singleton_set() {
        let single = sets(&[("v", &["only"])]);
        assert_eq!(
            bool_of(evaluate_with_sets(&bin("===", ident("v"), lit_str("only")), &Env::new(), &single)),
            Some(true)
        );
    }

    #[test]
    fn neq_negates() {
        let variant = sets(&[("variant", &["primary", "secondary"])]);
        assert_eq!(
            bool_of(evaluate_with_sets(&bin("!==", ident("variant"), lit_str("danger")), &Env::new(), &variant)),
            Some(true)
        );
        assert_eq!(
            evaluate_with_sets(&bin("!==", ident("variant"), lit_str("primary")), &Env::new(), &variant),
            None
        );
    }

    #[test]
    fn kleene_combinations() {
        let variant = sets(&[("variant", &["primary", "secondary"])]);
        let empty = Env::new();
        // false && unknown -> false
        let a = json!({ "type": "LogicalExpression", "operator": "&&",
            "left": bin("===", ident("variant"), lit_str("danger")),
            "right": bin("===", ident("variant"), lit_str("primary")) });
        assert_eq!(bool_of(evaluate_with_sets(&a, &empty, &variant)), Some(false));
        // true || unknown -> true
        let b = json!({ "type": "LogicalExpression", "operator": "||",
            "left": bin("!==", ident("variant"), lit_str("danger")),
            "right": bin("===", ident("variant"), lit_str("primary")) });
        assert_eq!(bool_of(evaluate_with_sets(&b, &empty, &variant)), Some(true));
        // !(provably false) -> true
        let c = json!({ "type": "UnaryExpression", "operator": "!",
            "argument": bin("===", ident("variant"), lit_str("danger")) });
        assert_eq!(bool_of(evaluate_with_sets(&c, &empty, &variant)), Some(true));
        // unknown || unknown -> unknown
        let d = json!({ "type": "LogicalExpression", "operator": "||",
            "left": bin("===", ident("variant"), lit_str("primary")),
            "right": bin("===", ident("variant"), lit_str("secondary")) });
        assert_eq!(evaluate_with_sets(&d, &empty, &variant), None);
    }

    #[test]
    fn folds_pure_constants_and_const_props() {
        let variant = sets(&[("variant", &["primary", "secondary"])]);
        // 1 + 1 === 2
        let e = bin(
            "===",
            bin("+", json!({"type":"Literal","value":1}), json!({"type":"Literal","value":1})),
            json!({"type":"Literal","value":2}),
        );
        assert_eq!(bool_of(evaluate_with_sets(&e, &Env::new(), &variant)), Some(true));
        // size === 'lg' with size:'lg' in const_env
        let mut env = Env::new();
        env.insert("size".into(), Literal::Str("lg".into()));
        assert_eq!(
            bool_of(evaluate_with_sets(&bin("===", ident("size"), lit_str("lg")), &env, &variant)),
            Some(true)
        );
    }

    #[test]
    fn no_guess_on_ordering_or_arith_over_sets() {
        let nums: SetEnv = [("n".to_string(), vec![Literal::Num(1.0), Literal::Num(2.0)])].into_iter().collect();
        let gt = bin(">", ident("n"), json!({"type":"Literal","value":0}));
        assert_eq!(evaluate_with_sets(&gt, &Env::new(), &nums), None);
        let arith = bin(
            "===",
            bin("+", ident("n"), json!({"type":"Literal","value":1})),
            json!({"type":"Literal","value":2}),
        );
        assert_eq!(evaluate_with_sets(&arith, &Env::new(), &nums), None);
    }

    fn ts_as(inner: Value) -> Value {
        json!({ "type": "TSAsExpression", "expression": inner })
    }
    fn ts_non_null(inner: Value) -> Value {
        json!({ "type": "TSNonNullExpression", "expression": inner })
    }

    #[test]
    fn evaluate_reads_through_ts_assertions() {
                // `'chips' as const` folds to the literal.
        assert_eq!(evaluate(&ts_as(lit_str("chips")), &Env::new()), Some(Literal::Str("chips".into())));
        // `x!` folds through the env.
        let mut env = Env::new();
        env.insert("x".into(), Literal::Num(7.0));
        assert_eq!(evaluate(&ts_non_null(ident("x")), &env), Some(Literal::Num(7.0)));
        // Nested `('a' as const)!` peels both layers.
        assert_eq!(
            evaluate(&ts_non_null(ts_as(lit_str("a"))), &Env::new()),
            Some(Literal::Str("a".into()))
        );
        // A non-constant identifier under an assertion stays unknown.
        assert_eq!(evaluate(&ts_as(ident("dynamic")), &Env::new()), None);
    }

    #[test]
    fn set_var_reads_through_ts_assertions() {
        let variant = sets(&[("variant", &["primary", "secondary"])]);
        // `(variant as const) === 'danger'` narrows like the bare `variant`.
        let e = bin("===", ts_as(ident("variant")), lit_str("danger"));
        assert_eq!(bool_of(evaluate_with_sets(&e, &Env::new(), &variant)), Some(false));
    }

    #[test]
    fn number_to_string_matches_js_tostring() {
        // Each RHS is exactly what Node prints for `String(n)` / `n.toString()`,
        // including the fixed<->exponential cutoffs `format!("{n}")` gets wrong.
        let cases: &[(f64, &str)] = &[
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1e-6, "0.000001"),
            (1e-7, "1e-7"),
            (0.0000001, "1e-7"),
            (123456789012345680000.0, "123456789012345680000"),
            (100.0, "100"),
            (2.0, "2"),
            (2.5, "2.5"),
            (-0.0, "0"),
            (0.1 + 0.2, "0.30000000000000004"),
            (-1.5e300, "-1.5e+300"),
            (1234567890123456789012345.0, "1.2345678901234568e+24"),
            (f64::NAN, "NaN"),
            (f64::INFINITY, "Infinity"),
            (f64::NEG_INFINITY, "-Infinity"),
        ];
        for &(n, want) in cases {
            assert_eq!(js_number_to_string(n), want, "js_number_to_string({n})");
            // The DOM-string path (CSS possible-class, text interpolation) must
            // agree with the source-text path for numbers.
            assert_eq!(Literal::Num(n).to_dom_string(), want);
        }
    }

    #[test]
    fn number_literal_reparsed_from_raw_is_correctly_rounded() {
                // serde_json mis-rounds this >17-significant-digit integer literal by one
                // ULP: its `value` decodes to the neighbouring f64. The
        // literal node carries the verbatim `raw`, so `from_node` re-parses it with
        // Rust's correctly-rounded `str::parse` and recovers the exact f64 JS
        // `Number("123456789012345680000")` produces.
        let correct = 123456789012345680000f64; // == the JS Number value
        let node: Value = serde_json::from_str(
            r#"{ "type": "Literal", "value": 123456789012345680000, "raw": "123456789012345680000" }"#,
        )
        .unwrap();
        // The bug is real: the pre-parsed `value` alone is the wrong neighbour.
        let serde_value = node.get("value").unwrap().as_f64().unwrap();
        assert_ne!(serde_value.to_bits(), correct.to_bits());
        // `from_node` prefers `raw` and lands on the correct bits.
        assert_eq!(Literal::from_node(&node), Some(Literal::Num(correct)));

        // Numeric separators are stripped before parsing (Rust rejects `_`).
        let sep: Value =
            serde_json::from_str(r#"{ "type": "Literal", "value": 1000, "raw": "1_000" }"#).unwrap();
        assert_eq!(Literal::from_node(&sep), Some(Literal::Num(1000.0)));

        // A hex literal doesn't `str::parse` as f64 -> fall back to serde's value.
        let hex: Value =
            serde_json::from_str(r#"{ "type": "Literal", "value": 255, "raw": "0xff" }"#).unwrap();
        assert_eq!(Literal::from_node(&hex), Some(Literal::Num(255.0)));

        // No `raw` (some serialized nodes omit it) -> fall back, never panic.
        let bare: Value =
            serde_json::from_str(r#"{ "type": "Literal", "value": 42 }"#).unwrap();
        assert_eq!(Literal::from_node(&bare), Some(Literal::Num(42.0)));
    }

    #[test]
    fn string_to_number_matches_js_tonumber() {
        // RHS values are what Node's `Number(s)` returns.
        assert_eq!(js_string_to_number("0b101"), 5.0);
        assert_eq!(js_string_to_number("0B11"), 3.0);
        assert_eq!(js_string_to_number("0o17"), 15.0);
        assert_eq!(js_string_to_number("0O17"), 15.0);
        assert_eq!(js_string_to_number("0x1f"), 31.0);
        // Past i64::MAX: i64::from_str_radix would have overflowed to NaN.
        assert_eq!(js_string_to_number("0xffffffffffffffff"), 18446744073709552000.0);
        assert_eq!(js_string_to_number("0x10000000000000000"), 18446744073709552000.0);
        assert_eq!(js_string_to_number(" 0x1f "), 31.0);
        assert_eq!(js_string_to_number(""), 0.0);
        assert_eq!(js_string_to_number("1e3"), 1000.0);
        assert_eq!(js_string_to_number("-Infinity"), f64::NEG_INFINITY);
        // NaN cases (Rust's lenient parser / bad literals must not leak through).
        for bad in ["0x", "0b", "-0x1", "+0x1", "1_000", "inf", "infinity", "nan", "0xg"] {
            assert!(js_string_to_number(bad).is_nan(), "Number({bad:?}) should be NaN");
        }
    }

    #[test]
    fn loose_equality_coercion() {
        assert!(loose_eq(&Literal::Str("1".into()), &Literal::Num(1.0)));
        assert!(loose_eq(&Literal::Str("".into()), &Literal::Num(0.0)));
        assert!(loose_eq(&Literal::Null, &Literal::Undefined));
        assert!(!loose_eq(&Literal::Null, &Literal::Num(0.0)));
        assert!(!loose_eq(&Literal::Str("a".into()), &Literal::Num(0.0)));
        assert!(loose_eq(&Literal::Bool(true), &Literal::Num(1.0)));
    }
}
