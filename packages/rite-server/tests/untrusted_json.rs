//! What `serde_json` makes of hostile JSON, pinned.
//!
//! The server parses request bodies it did not write, and axum turns on `serde_json`'s
//! `raw_value` feature for the whole build. With it, an object whose only key is
//! `$serde_json::private::RawValue` is not read as an object: its string is parsed as JSON.
//! Up to 1.0.156 that second parse escaped the nesting limit, so a few kilobytes could
//! overflow the stack (RUSTSEC-2026-0650), and a `RawValue` taken from a `Map` was not
//! checked to be one JSON value (RUSTSEC-2026-0649).
//!
//! Each test fails on 1.0.154 and passes on 1.0.157.

use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Map, Value};

const MAGIC: &str = "$serde_json::private::RawValue";

/// The advisory's own payload: 120 arrays per layer, each layer hidden in the string of
/// the next, so no single layer reaches the limit of 128.
fn layered(layers: usize) -> String {
    let mut nested = "1".to_string();
    for _ in 0..layers {
        let text = format!("{}{nested}{}", "[".repeat(120), "]".repeat(120))
            .replace('\\', "\\u005c")
            .replace('"', "\\u0022");
        nested = format!(r#"{{"{MAGIC}":"{text}"}}"#);
    }
    nested
}

#[test]
fn a_layer_hidden_in_a_string_is_refused() {
    let err = serde_json::from_str::<Value>(&layered(2)).unwrap_err();
    assert_eq!(
        err.to_string(),
        "unsupported nesting of RawValue at line 1 column 122"
    );
}

#[test]
fn four_hundred_layers_return_an_error_instead_of_overflowing_the_stack() {
    let err = serde_json::from_str::<Value>(&layered(400)).unwrap_err();
    assert_eq!(
        err.to_string(),
        "unsupported nesting of RawValue at line 1 column 122"
    );
}

#[test]
fn a_raw_value_taken_from_a_map_cannot_smuggle_a_member() {
    let input = format!(r#"{{"{MAGIC}":"1,\"role\":\"admin\""}}"#);
    let map: Map<String, Value> = serde_json::from_str(&input).unwrap();
    let raw = <&RawValue>::deserialize(&map);
    assert!(
        raw.is_err(),
        "a RawValue holding more than one JSON value: {:?}",
        raw.map(RawValue::get)
    );
}
