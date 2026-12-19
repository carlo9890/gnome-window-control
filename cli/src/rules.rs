// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! The rules.json document format: parsing, validation and the resolved shape
//! of one rule.
//!
//! This is a SECOND implementation of a grammar the extension already has in
//! `window-control@carlo9890.github.io/rules-format.js`. That is deliberate --
//! `wctl` cannot load GJS, and the whole point of `wctl rules check` is to give
//! the same verdict without a running shell. The two are kept honest by
//! `tests/vectors/rules-spec.json`, which both read: the `rules_spec_vectors`,
//! `geometry_vectors`, `frame_limit_vector`, `match_vectors`,
//! `min_width_vectors`, `dropin_vectors` and `decoding_vectors` tests below
//! assert its groups, and
//! `tests/check-rules-format.js` asserts the same ones against the extension.
//!
//! So the error strings here are not this file's to choose. They are the
//! extension's messages, reproduced exactly: `docs/specs/RULES-JSON.md` states
//! the format and `tests/vectors/rules-spec.json` pins the messages. A message
//! changes here, in rules-format.js and in the vectors together.
//!
//! The action tokens are NOT revalidated here: `geometry::resolve_place_rect`
//! and `geometry::tile_cells` already own that grammar for `wctl place` and
//! `wctl tile`, and a rule must accept exactly what those accept.

use serde_json::{Map, Value};

use crate::geometry::{self, Rect};
use crate::table::sanitize;

/// The workarea `place` tokens are resolved against at validation time, so a
/// grammar error is reported when the file is read rather than when a window
/// first appears. Mirrors PROBE_WORKAREA in rules-format.js.
pub const PROBE_WORKAREA: Rect = Rect {
    x: 0,
    y: 0,
    width: 1000,
    height: 1000,
};

/// Every key a rule object may carry, in the order the message lists them.
///
/// A new key follows the "Change the rules format" steps in docs/CODING.md.
pub const RULE_KEYS: [&str; 7] = [
    "match",
    "place",
    "tile",
    "center",
    "workspace",
    "monitor",
    "overlay",
];

/// Every `match` key, mapped to the selector kind it means.
pub const MATCH_KEYS: [(&str, &str); 6] = [
    ("class", "class"),
    ("title", "title"),
    ("substr", "substring"),
    ("title_prefix", "prefix"),
    ("title_suffix", "suffix"),
    ("class_prefix", "class_prefix"),
];

/// The `match` key that is a condition on the monitor rather than a window
/// predicate.
pub const MIN_WIDTH_KEY: &str = "min_width";

/// The window predicate keys, as the "must name at least one of" message
/// lists them.
fn match_key_names() -> String {
    MATCH_KEYS.map(|(key, _)| key).join(", ")
}

/// Every `match` key, as the "unknown key" message lists them.
fn all_match_key_names() -> String {
    format!("{}, {MIN_WIDTH_KEY}", match_key_names())
}

/// The logical width of a monitor from its width in mutter's stage
/// coordinates: the stage is logical already in mutter's logical layout mode,
/// and physical, so scaled by `scale`, in the physical one. Mirrors
/// `_monitorWidth` in rules.js.
pub fn logical_width(stage_width: i64, scale: f64, stage_is_logical: bool) -> i64 {
    if scale == 1.0 || stage_is_logical {
        stage_width
    } else {
        (stage_width as f64 / scale).round() as i64
    }
}

/// Does a monitor this wide meet a rule's `min_width`? A rule without one fits
/// every monitor. A width of None is a monitor that does not exist, which a
/// rule with `min_width` never fits. Mirrors fitsMonitor in rules-format.js.
pub fn fits_monitor(min_width: Option<i64>, monitor_width: Option<i64>) -> bool {
    match (min_width, monitor_width) {
        (None, _) => true,
        (Some(min_width), Some(width)) => width >= min_width,
        (Some(_), None) => false,
    }
}

/// The text of a rules file as the extension reads it. rules-files.js decodes
/// with a non-fatal `TextDecoder`, so a file that is not UTF-8 still loads,
/// with U+FFFD in place of each invalid sequence.
pub fn decode(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// A name in rules.d that is loaded as a rules file. Mirrors isDropInName in
/// rules-format.js. ASCII only, so sorting the names sorts them in the byte
/// order the extension loads them in.
pub fn is_drop_in_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".json") else {
        return false;
    };
    let mut bytes = stem.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub const CENTER_AXES: [&str; 3] = ["horizontal", "vertical", "both"];

/// One `match` predicate: a selector kind and the value it compares against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Match {
    /// The rules.json key, one of `MATCH_KEYS`.
    pub key: String,
    /// The predicate kind that key maps to.
    pub kind: String,
    pub value: String,
}

/// The geometry action of a rule, if it has one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Place([String; 4]),
    Tile(String),
    Center(String),
}

/// One validated rule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rule {
    pub matches: Vec<Match>,
    /// The logical width the monitor the rule resolves against must have.
    pub min_width: Option<i64>,
    pub action: Option<Action>,
    pub workspace: Option<i64>,
    pub monitor: Option<i64>,
    pub overlay: bool,
}

impl Rule {
    /// Does every predicate hold for this window? An empty match list is
    /// impossible -- validation refuses it -- so this is never vacuously true.
    pub fn matches_window(&self, wm_class: &str, title: &str) -> bool {
        self.matches.iter().all(|m| match m.kind.as_str() {
            "class" => wm_class == m.value,
            "title" => title == m.value,
            "substring" => title.contains(&m.value),
            "prefix" => title.starts_with(&m.value),
            "suffix" => title.ends_with(&m.value),
            "class_prefix" => wm_class.starts_with(&m.value),
            _ => false,
        })
    }

    /// The rectangle this rule's action resolves to on a workarea, or None
    /// when it has no geometry action. `frame` is the window's current frame,
    /// which only `center` reads.
    pub fn resolve(&self, workarea: Rect, frame: Rect) -> Option<Rect> {
        match self.action.as_ref()? {
            Action::Place(tokens) => {
                let refs = tokens.each_ref().map(String::as_str);
                geometry::resolve_place_rect(refs, workarea).ok()
            }
            Action::Tile(position) => geometry::tile_cells(position)
                .ok()
                .map(|cells| geometry::tile_rect(cells, workarea)),
            Action::Center(axis) => Some(geometry::center_rect(axis, frame, workarea)),
        }
    }
}

/// A `place` token as JavaScript's `String()` would render it.
///
/// rules-format.js does `tokens.map(String)` before matching the token
/// grammar, so `"place": [0, 0, 800, 600]` is as valid as the string form.
/// Reproducing that conversion is what makes the two agree on a document with
/// JSON numbers in it.
///
/// Only integer-valued numbers can produce a valid token: every other shape
/// fails the `^[1-9][0-9]*$` and `^-?[0-9]+$` grammars in both languages, so
/// the fallbacks need only be unambiguously invalid, not byte-identical to V8.
fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => {
            if let Some(int) = number.as_i64() {
                return int.to_string();
            }
            match number.as_f64() {
                // JSON's 800.0 parses to the same JS number as 800, and
                // String() renders it "800". serde_json would say "800.0".
                Some(float) if float.fract() == 0.0 && float.abs() < 1e21 => {
                    format!("{}", float as i64)
                }
                _ => number.to_string(),
            }
        }
        Value::Bool(true) => "true".to_string(),
        Value::Bool(false) => "false".to_string(),
        Value::Null => "null".to_string(),
        Value::Array(_) => "[array]".to_string(),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

fn place_usage(label: &str) -> String {
    format!(
        "{label}.place: X is a number or left|center|right, \
         Y a number or top|center|bottom, \
         WIDTH and HEIGHT a positive number or a percentage"
    )
}

/// The entries of a JSON object in the order JavaScript enumerates them:
/// canonical array indices ("1", not "01" and not 4294967295) first, ascending,
/// then every other key in file order. `Object.keys` and `Object.entries` in
/// rules-format.js walk that order, so a check that stops at the first bad key
/// names the same one only if it walks it too.
fn js_entries(object: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut entries: Vec<_> = object.iter().collect();
    entries.sort_by_cached_key(|(key, _)| array_index(key).map_or((1, 0), |index| (0, index)));
    entries
}

fn array_index(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|index| *index != u32::MAX && index.to_string() == key)
}

/// Validate a `workspace` or `monitor` index. Absent is Ok(None).
fn compile_index(rule: &Map<String, Value>, key: &str, label: &str) -> Result<Option<i64>, String> {
    let Some(value) = rule.get(key) else {
        return Ok(None);
    };
    integer_from(value, 0)
        .map(Some)
        .ok_or_else(|| format!("{label}.{key}: must be a non-negative integer"))
}

/// The value as an integer from `min` to `i32::MAX`, or None.
///
/// JSON's 2.0 and 2e0 parse to the JS number 2, which Number.isInteger
/// accepts, so a float with no fraction is an integer here too. as_f64 is
/// exact over the accepted range, and refuses nothing as_i64 would accept
/// inside it. Mirrors isIntegerFrom in rules-format.js.
fn integer_from(value: &Value, min: i32) -> Option<i64> {
    value
        .as_f64()
        .filter(|number| {
            number.fract() == 0.0 && (f64::from(min)..=f64::from(i32::MAX)).contains(number)
        })
        .map(|number| number as i64)
}

/// Validate one rule, or return the message naming the offending key.
///
/// The order of the checks is part of the contract: a document with two
/// problems must report the same one the extension reports.
pub fn compile_rule(rule: &Value, index: usize) -> Result<Rule, String> {
    let label = format!("rules[{index}]");
    let Some(rule) = rule.as_object() else {
        return Err(format!("{label}: must be an object"));
    };

    for (key, _) in js_entries(rule) {
        if !RULE_KEYS.contains(&key.as_str()) {
            return Err(format!(
                "{label}.{}: unknown key (use {})",
                sanitize(key),
                RULE_KEYS.join(", ")
            ));
        }
    }

    let Some(match_block) = rule.get("match").and_then(Value::as_object) else {
        return Err(format!("{label}.match: must be an object"));
    };

    let mut matches = Vec::new();
    let mut min_width = None;
    for (key, value) in js_entries(match_block) {
        if key == MIN_WIDTH_KEY {
            min_width = Some(
                integer_from(value, 1)
                    .ok_or_else(|| format!("{label}.match.{key}: must be a positive integer"))?,
            );
            continue;
        }
        let Some((_, kind)) = MATCH_KEYS.iter().find(|(name, _)| name == key) else {
            return Err(format!(
                "{label}.match.{}: unknown key (use {})",
                sanitize(key),
                all_match_key_names()
            ));
        };
        let Some(text) = value.as_str() else {
            return Err(format!("{label}.match.{key}: must be a string"));
        };
        if text.is_empty() {
            return Err(format!("{label}.match.{key}: must not be empty"));
        }
        matches.push(Match {
            key: key.clone(),
            kind: (*kind).to_string(),
            value: text.to_string(),
        });
    }
    if matches.is_empty() {
        return Err(format!(
            "{label}.match: must name at least one of {}",
            match_key_names()
        ));
    }

    let present: Vec<&str> = ["place", "tile", "center"]
        .into_iter()
        .filter(|key| rule.contains_key(*key))
        .collect();
    if present.len() > 1 {
        return Err(format!(
            "{label}: place, tile and center are mutually exclusive"
        ));
    }

    let action = if let Some(place) = rule.get("place") {
        let tokens = place
            .as_array()
            .filter(|items| items.len() == 4)
            .ok_or_else(|| format!("{label}.place: must be [X, Y, WIDTH, HEIGHT]"))?;
        let tokens: [String; 4] = [
            js_string(&tokens[0]),
            js_string(&tokens[1]),
            js_string(&tokens[2]),
            js_string(&tokens[3]),
        ];
        let refs = tokens.each_ref().map(String::as_str);
        // Resolved against the probe workarea, not merely pattern-matched, so
        // a percentage that cannot produce a pixel is caught here too.
        geometry::resolve_place_rect(refs, PROBE_WORKAREA).map_err(|_| place_usage(&label))?;
        Some(Action::Place(tokens))
    } else if let Some(tile) = rule.get("tile") {
        let position = tile
            .as_str()
            .filter(|position| geometry::tile_cells(position).is_ok())
            .ok_or_else(|| {
                format!(
                    "{label}.tile: must be one of {}",
                    geometry::TILE_POSITIONS.join(", ")
                )
            })?;
        Some(Action::Tile(position.to_string()))
    } else if let Some(center) = rule.get("center") {
        let axis = center
            .as_str()
            .filter(|axis| CENTER_AXES.contains(axis))
            .ok_or_else(|| format!("{label}.center: must be one of {}", CENTER_AXES.join(", ")))?;
        Some(Action::Center(axis.to_string()))
    } else {
        None
    };

    let workspace = compile_index(rule, "workspace", &label)?;
    let monitor = compile_index(rule, "monitor", &label)?;
    let overlay = match rule.get("overlay") {
        None => false,
        Some(Value::Bool(overlay)) => *overlay,
        Some(_) => return Err(format!("{label}.overlay: must be a boolean")),
    };
    if action.is_none() && workspace.is_none() && monitor.is_none() && !overlay {
        return Err(format!(
            "{label}: has nothing to do (add place, tile, center, workspace, monitor or overlay)"
        ));
    }

    Ok(Rule {
        matches,
        min_width,
        action,
        workspace,
        monitor,
        overlay,
    })
}

/// Validate a whole parsed document.
///
/// The first problem wins and nothing is returned: a file with one bad rule
/// loads no rules at all in the extension, so a check that reported the rest as
/// usable would be lying about what the shell will do with the file.
pub fn compile_rules(document: &Value) -> Result<Vec<Rule>, String> {
    let Some(rules) = document.as_array() else {
        return Err("the top-level value must be an array of rules".to_string());
    };
    rules
        .iter()
        .enumerate()
        .map(|(index, rule)| compile_rule(rule, index))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shared vectors, read from the repository rather than restated here:
    /// tests/check-rules-format.js asserts the same file against the
    /// extension's implementation, and that is the whole point of it.
    fn vectors() -> Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tests/vectors/rules-spec.json"
        );
        let text =
            std::fs::read_to_string(path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"));
        serde_json::from_str(&text).expect("the vectors are valid JSON")
    }

    fn rect(value: &Value) -> Rect {
        Rect {
            x: value["x"].as_i64().unwrap(),
            y: value["y"].as_i64().unwrap(),
            width: value["width"].as_i64().unwrap(),
            height: value["height"].as_i64().unwrap(),
        }
    }

    fn place_rule(tokens: &Value) -> Rule {
        let tokens: Vec<String> = tokens.as_array().unwrap().iter().map(js_string).collect();
        Rule {
            matches: vec![],
            min_width: None,
            action: Some(Action::Place([
                tokens[0].clone(),
                tokens[1].clone(),
                tokens[2].clone(),
                tokens[3].clone(),
            ])),
            workspace: None,
            monitor: None,
            overlay: false,
        }
    }

    /// The geometry vectors, through the same `Rule::resolve` a rule uses.
    /// `geometry.rs` pins these numbers too, from its own unit tests; this
    /// asserts the rules layer reaches them rather than its own arithmetic.
    #[test]
    fn geometry_vectors() {
        let vectors = vectors();

        for case in vectors["geometry"]["place"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let rule = place_rule(&case["tokens"]);
            assert_eq!(
                rule.resolve(rect(&case["workarea"]), PROBE_WORKAREA),
                Some(rect(&case["rect"])),
                "place: {name}"
            );
        }

        for case in vectors["geometry"]["place_invalid"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let rule = place_rule(&case["tokens"]);
            assert_eq!(
                rule.resolve(rect(&case["workarea"]), PROBE_WORKAREA),
                None,
                "place_invalid: {name}"
            );
        }

        for group in vectors["geometry"]["tile"].as_array().unwrap() {
            let workarea = rect(&group["workarea"]);
            for (position, expected) in group["cells"].as_object().unwrap() {
                let rule = Rule {
                    matches: vec![],
                    min_width: None,
                    action: Some(Action::Tile(position.clone())),
                    workspace: None,
                    monitor: None,
                    overlay: false,
                };
                assert_eq!(
                    rule.resolve(workarea, PROBE_WORKAREA),
                    Some(rect(expected)),
                    "tile: {position}"
                );
            }
        }

        for case in vectors["geometry"]["center"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let rule = Rule {
                matches: vec![],
                min_width: None,
                action: Some(Action::Center(case["axis"].as_str().unwrap().to_string())),
                workspace: None,
                monitor: None,
                overlay: false,
            };
            assert_eq!(
                rule.resolve(rect(&case["workarea"]), rect(&case["frame"])),
                Some(rect(&case["rect"])),
                "center: {name}"
            );
        }
    }

    /// The frame limit, against `geometry::FRAME_LIMIT`.
    #[test]
    fn frame_limit_vector() {
        assert_eq!(
            vectors()["frame_limit"]["value"].as_i64(),
            Some(i64::from(geometry::FRAME_LIMIT))
        );
    }

    /// The match vectors, against `Rule::matches_window`. `pid` is not a
    /// rules.json key, so every kind but that one reaches this.
    /// `match.no_predicate` is read by tests/check-rules-format.js only: the
    /// CLI builds no predicate from a bare kind.
    #[test]
    fn match_vectors() {
        let vectors = vectors();
        for case in vectors["match"]["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let kind = case["kind"].as_str().unwrap();
            if kind == "pid" {
                continue;
            }
            let rule = Rule {
                matches: vec![Match {
                    key: kind.to_string(),
                    kind: kind.to_string(),
                    value: case["value"].as_str().unwrap().to_string(),
                }],
                min_width: None,
                action: Some(Action::Tile("left".to_string())),
                workspace: None,
                monitor: None,
                overlay: false,
            };
            // A null class or title is the empty string on the wire: the
            // extension's document carries "" for a window with neither.
            let window = &case["window"];
            assert_eq!(
                rule.matches_window(
                    window["wm_class"].as_str().unwrap_or(""),
                    window["title"].as_str().unwrap_or(""),
                ),
                case["matches"].as_bool().unwrap(),
                "match: {name}"
            );
        }
    }

    /// The monitor condition, against `fits_monitor`.
    #[test]
    fn min_width_vectors() {
        let vectors = vectors();
        for case in vectors["match"]["min_width"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            assert_eq!(
                fits_monitor(case["min_width"].as_i64(), case["monitor_width"].as_i64()),
                case["fits"].as_bool().unwrap(),
                "min_width: {name}"
            );
        }
    }

    /// The drop-in names and their load order, against `is_drop_in_name` and
    /// the default sort.
    #[test]
    fn dropin_vectors() {
        let vectors = vectors();
        for case in vectors["dropins"]["names"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            assert_eq!(
                is_drop_in_name(name),
                case["loaded"].as_bool().unwrap(),
                "drop-in name: {name:?}"
            );
        }
        let strings = |key: &str| -> Vec<String> {
            vectors["dropins"]["order"][key]
                .as_array()
                .unwrap()
                .iter()
                .map(|name| name.as_str().unwrap().to_string())
                .collect()
        };
        let mut sorted = strings("input");
        sorted.sort();
        assert_eq!(sorted, strings("output"));
    }

    /// The bytes of a rules file and the text the extension reads from them,
    /// against `decode`.
    #[test]
    fn decoding_vectors() {
        let vectors = vectors();
        for case in vectors["decoding"]["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let bytes: Vec<u8> = case["bytes"]
                .as_str()
                .unwrap()
                .split_whitespace()
                .map(|byte| u8::from_str_radix(byte, 16).unwrap())
                .collect();
            assert_eq!(
                decode(&bytes),
                case["text"].as_str().unwrap(),
                "decoding: {name}"
            );
        }
    }

    #[test]
    fn logical_width_divides_out_the_scale_of_a_physical_stage_only() {
        assert_eq!(logical_width(3840, 2.0, false), 1920);
        assert_eq!(logical_width(3840, 2.0, true), 3840);
        assert_eq!(logical_width(1920, 1.0, false), 1920);
        assert_eq!(logical_width(2880, 1.5, false), 1920);
    }

    #[test]
    fn a_compiled_rule_carries_its_min_width() {
        let document = serde_json::json!([
            {"match": {"class": "a", "min_width": 3000}, "tile": "left"},
            {"match": {"class": "a"}, "tile": "left"},
        ]);
        let compiled = compile_rules(&document).unwrap();
        assert_eq!(compiled[0].min_width, Some(3000));
        assert_eq!(compiled[1].min_width, None);
        assert_eq!(compiled[0].matches.len(), 1);
    }

    /// Every validation case in the shared vectors, verdict and message.
    ///
    /// This is the parity gate. A message reworded here without being reworded
    /// in rules-format.js (and in the vectors) fails here.
    #[test]
    fn rules_spec_vectors() {
        let vectors = vectors();
        let cases = vectors["validation"].as_array().expect("validation cases");
        assert!(cases.len() > 40, "the vector file looks truncated");

        for case in cases {
            let name = case["name"].as_str().unwrap();
            let result = compile_rules(&case["document"]);
            let expected_valid = case["valid"].as_bool().unwrap();

            match (result, expected_valid) {
                (Ok(rules), true) => {
                    let expected = case["document"].as_array().map_or(0, Vec::len);
                    assert_eq!(rules.len(), expected, "{name}: rule count");
                }
                (Ok(_), false) => panic!(
                    "{name}: expected it to be refused with: {}",
                    case["message"].as_str().unwrap()
                ),
                (Err(message), true) => {
                    panic!("{name}: expected it to be accepted, got: {message}")
                }
                (Err(message), false) => {
                    assert_eq!(message, case["message"].as_str().unwrap(), "{name}");
                }
            }
        }
    }

    #[test]
    fn js_entries_puts_array_indices_first_ascending() {
        let object = serde_json::json!({
            "b": 0, "10": 0, "a": 0, "2": 0, "01": 0, "+3": 0, "4294967295": 0, "4294967294": 0,
        });
        let keys: Vec<&str> = js_entries(object.as_object().unwrap())
            .into_iter()
            .map(|(key, _)| key.as_str())
            .collect();
        assert_eq!(
            keys,
            ["2", "10", "4294967294", "b", "a", "01", "+3", "4294967295"]
        );
    }

    #[test]
    fn js_string_renders_numbers_the_way_javascript_does() {
        assert_eq!(js_string(&serde_json::json!(800)), "800");
        assert_eq!(js_string(&serde_json::json!(-50)), "-50");
        assert_eq!(js_string(&serde_json::json!(800.0)), "800");
        assert_eq!(js_string(&serde_json::json!("50%")), "50%");
        assert_eq!(js_string(&serde_json::json!(null)), "null");
        assert_eq!(js_string(&serde_json::json!(true)), "true");
    }

    /// A JSON number and its string form must produce the same verdict, which
    /// is the only reason js_string exists.
    #[test]
    fn place_accepts_json_numbers_and_strings_alike() {
        let numbers = serde_json::json!([{"match": {"class": "a"}, "place": [0, 0, 800, 600]}]);
        let strings =
            serde_json::json!([{"match": {"class": "a"}, "place": ["0", "0", "800", "600"]}]);
        assert_eq!(
            compile_rules(&numbers).unwrap(),
            compile_rules(&strings).unwrap()
        );
    }

    /// The whole file is refused, not just the bad rule.
    #[test]
    fn one_bad_rule_refuses_the_whole_document() {
        let document = serde_json::json!([
            {"match": {"class": "a"}, "tile": "left"},
            {"match": {"class": "b"}, "tile": "nowhere"},
        ]);
        assert!(compile_rules(&document).is_err());
    }
}
