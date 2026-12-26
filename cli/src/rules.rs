// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! The rules.json document format: parsing, validation, the resolved shape of
//! one rule, and which rule shadows which.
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
//!
//! A change to the format changes all of these together:
//! - `docs/specs/RULES-JSON.md`, where it alters what an implementation must do.
//! - Here: `RULE_KEYS`, `compile_rule` and `Rule::resolve` for a rule key;
//!   `MatchKey` for a match key. The compiler then names each match that lacks
//!   it, but not `MatchKey::ALL`.
//! - `rules-format.js`: `RULE_KEYS` and `compileRule` for a rule key,
//!   `MATCH_KINDS` and `matchPredicate` for a match key. `rules.js` applies a
//!   rule key.
//! - `tests/vectors/rules-spec.json`: a case for each new value and message.
//! - For a new key: its capability name in `CAPABILITIES` in `dbus-service.js`
//!   and in `NEWER_MATCH_KEYS` or `NEWER_RULE_KEYS` in `commands/rules.rs`, its
//!   line in the key table of `docs/user-guide/rules.md` and its row in "Keys
//!   that need a newer extension". A new flag of `wctl rules add` is also in
//!   `help.rs` and `cli/completions/`.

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
/// The header of this file lists what a new key changes.
pub const RULE_KEYS: [&str; 7] = [
    "match",
    "place",
    "tile",
    "center",
    "workspace",
    "monitor",
    "overlay",
];

/// A `match` key that is a window predicate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MatchKey {
    Class,
    Title,
    Substr,
    TitlePrefix,
    TitleSuffix,
    ClassPrefix,
}

impl MatchKey {
    /// Every key, in the order the messages list them.
    const ALL: [MatchKey; 6] = [
        MatchKey::Class,
        MatchKey::Title,
        MatchKey::Substr,
        MatchKey::TitlePrefix,
        MatchKey::TitleSuffix,
        MatchKey::ClassPrefix,
    ];

    /// The key as a rules file spells it.
    pub const fn name(self) -> &'static str {
        match self {
            MatchKey::Class => "class",
            MatchKey::Title => "title",
            MatchKey::Substr => "substr",
            MatchKey::TitlePrefix => "title_prefix",
            MatchKey::TitleSuffix => "title_suffix",
            MatchKey::ClassPrefix => "class_prefix",
        }
    }

    fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|key| key.name() == name)
    }

    fn list() -> String {
        Self::ALL.map(Self::name).join(", ")
    }
}

/// The `match` key that is a condition on the monitor rather than a window
/// predicate.
pub const MIN_WIDTH_KEY: &str = "min_width";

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

/// One `match` predicate: a key and the value it compares against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Match {
    pub key: MatchKey,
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
        self.matches.iter().all(|m| match m.key {
            MatchKey::Class => wm_class == m.value,
            MatchKey::Title => title == m.value,
            MatchKey::Substr => title.contains(&m.value),
            MatchKey::TitlePrefix => title.starts_with(&m.value),
            MatchKey::TitleSuffix => title.ends_with(&m.value),
            MatchKey::ClassPrefix => wm_class.starts_with(&m.value),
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

/// Does `earlier` match every window `later` would?
///
/// First match wins, so a new rule under a more general one is dead. Each of
/// `earlier`'s predicates must be implied by one of `later`'s: an exact class
/// or title by the same value, a substring by any title predicate whose value
/// contains it, a prefix or suffix by a title or a like predicate that starts
/// or ends with it, and a class prefix by a class or a class prefix that
/// starts with it. An earlier `min_width` must be implied too: by a later one
/// at least as large, tested against the same monitor.
pub fn shadows(earlier: &Rule, later: &Rule) -> bool {
    use MatchKey::{Class, ClassPrefix, Substr, Title, TitlePrefix, TitleSuffix};

    let width_implied = match (earlier.min_width, later.min_width) {
        (None, _) => true,
        (Some(general), Some(specific)) => specific >= general && earlier.monitor == later.monitor,
        (Some(_), None) => false,
    };
    width_implied
        && earlier.matches.iter().all(|general| {
            later
                .matches
                .iter()
                .any(|specific| match (general.key, specific.key) {
                    (Class, Class) | (Title, Title) => general.value == specific.value,
                    (Substr, Title | Substr | TitlePrefix | TitleSuffix) => {
                        specific.value.contains(&general.value)
                    }
                    (TitlePrefix, Title | TitlePrefix) | (ClassPrefix, Class | ClassPrefix) => {
                        specific.value.starts_with(&general.value)
                    }
                    (TitleSuffix, Title | TitleSuffix) => specific.value.ends_with(&general.value),
                    (Class, Title | Substr | TitlePrefix | TitleSuffix | ClassPrefix)
                    | (Title, Class | Substr | TitlePrefix | TitleSuffix | ClassPrefix)
                    | (Substr, Class | ClassPrefix)
                    | (TitlePrefix, Class | Substr | TitleSuffix | ClassPrefix)
                    | (TitleSuffix, Class | Substr | TitlePrefix | ClassPrefix)
                    | (ClassPrefix, Title | Substr | TitlePrefix | TitleSuffix) => false,
                })
        })
}

/// The rules after `position` that the rule there shadows and that no other
/// rule before them shadows, in this file or in `earlier_files`: the ones a
/// rule inserted there turns off.
pub fn newly_shadowed(earlier_files: &[&Rule], rules: &[Rule], position: usize) -> Vec<usize> {
    let added = &rules[position];
    (position + 1..rules.len())
        .filter(|&later| {
            shadows(added, &rules[later])
                && !earlier_files
                    .iter()
                    .any(|earlier| shadows(earlier, &rules[later]))
                && !(0..later)
                    .any(|earlier| earlier != position && shadows(&rules[earlier], &rules[later]))
        })
        .collect()
}

/// Each rule that a rule of an earlier file shadows, as (earlier label, index,
/// later label, index), with the first rule that shadows it. `files` holds the
/// label and the rules of each file, in load order. A rule shadowed within its
/// own file is left to `rules add`, which warns when it is written.
pub fn cross_file_shadows<'a>(
    files: &[(&'a str, &[Rule])],
) -> Vec<(&'a str, usize, &'a str, usize)> {
    let mut found = Vec::new();
    for (position, (later_label, later_rules)) in files.iter().enumerate() {
        for (later_index, later) in later_rules.iter().enumerate() {
            let shadowing = files[..position].iter().find_map(|(label, rules)| {
                let index = rules.iter().position(|earlier| shadows(earlier, later))?;
                Some((*label, index))
            });
            if let Some((label, index)) = shadowing {
                found.push((label, index, *later_label, later_index));
            }
        }
    }
    found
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
/// the fallback need only be unambiguously invalid, not byte-identical to V8.
fn js_string(value: &Value) -> String {
    // JSON's 800.0 parses to the same JS number as 800, and String() renders
    // it "800". serde_json would say "800.0".
    if let Some(number) = value.as_f64().filter(|number| number.fract() == 0.0) {
        return (number as i64).to_string();
    }
    value
        .as_str()
        .map_or_else(|| value.to_string(), String::from)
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
        let Some(match_key) = MatchKey::from_name(key) else {
            return Err(format!(
                "{label}.match.{}: unknown key (use {}, {MIN_WIDTH_KEY})",
                sanitize(key),
                MatchKey::list()
            ));
        };
        let Some(text) = value.as_str() else {
            return Err(format!("{label}.match.{key}: must be a string"));
        };
        if text.is_empty() {
            return Err(format!("{label}.match.{key}: must not be empty"));
        }
        matches.push(Match {
            key: match_key,
            value: text.to_string(),
        });
    }
    if matches.is_empty() {
        return Err(format!(
            "{label}.match: must name at least one of {}",
            MatchKey::list()
        ));
    }

    let actions = ["place", "tile", "center"]
        .into_iter()
        .filter(|key| rule.contains_key(*key));
    if actions.count() > 1 {
        return Err(format!(
            "{label}: place, tile and center are mutually exclusive"
        ));
    }

    let action = if let Some(place) = rule.get("place") {
        let Some([x, y, width, height]) = place.as_array().map(Vec::as_slice) else {
            return Err(format!("{label}.place: must be [X, Y, WIDTH, HEIGHT]"));
        };
        let tokens = [x, y, width, height].map(js_string);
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
                    geometry::TILES.map(|(name, _)| name).join(", ")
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
    use serde_json::json;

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
        let [x, y, width, height] = tokens.as_array().unwrap().as_slice() else {
            panic!("four tokens: {tokens}");
        };
        Rule {
            matches: vec![],
            min_width: None,
            action: Some(Action::Place([x, y, width, height].map(js_string))),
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
    /// rules.json key, so every kind but that one reaches this. The tests in
    /// `selector.rs` read `match.no_predicate` and the kinds of the selector.
    #[test]
    fn match_vectors() {
        let vectors = vectors();
        for case in vectors["match"]["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            // The vectors name the kinds of matchPredicate in rules-format.js.
            let key = match case["kind"].as_str().unwrap() {
                "pid" => continue,
                "substring" => "substr",
                "prefix" => "title_prefix",
                "suffix" => "title_suffix",
                kind => kind,
            };
            let rule = Rule {
                matches: vec![Match {
                    key: MatchKey::from_name(key).unwrap(),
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

    fn rule(key: &str, value: &str) -> Rule {
        compile_rule(&json!({"match": {key: value}, "tile": "left"}), 0).expect("a valid rule")
    }

    /// An earlier min_width is a narrower rule unless the later one has at
    /// least that min_width on the same monitor.
    #[test]
    fn shadows_follows_what_a_min_width_implies() {
        let with = |min_width: Option<i64>, monitor: Option<i64>| {
            let mut block = json!({"class": "kitty"});
            if let Some(width) = min_width {
                block["min_width"] = json!(width);
            }
            let mut rule = json!({"match": block, "tile": "left"});
            if let Some(monitor) = monitor {
                rule["monitor"] = json!(monitor);
            }
            compile_rule(&rule, 0).expect("a valid rule")
        };
        let cases = [
            (None, None, Some(3000), None, true),
            (Some(3000), None, None, None, false),
            (Some(3000), None, Some(3000), None, true),
            (Some(3000), None, Some(3840), None, true),
            (Some(3840), None, Some(3000), None, false),
            (Some(3000), Some(1), Some(3000), None, false),
            (Some(3000), Some(1), Some(3000), Some(1), true),
        ];
        for (earlier_width, earlier_monitor, later_width, later_monitor, expected) in cases {
            assert_eq!(
                shadows(
                    &with(earlier_width, earlier_monitor),
                    &with(later_width, later_monitor)
                ),
                expected,
                "{earlier_width:?} on {earlier_monitor:?} before {later_width:?} on {later_monitor:?}"
            );
        }
    }

    /// Each title implication `shadows` knows, then the reverse of each: there
    /// the earlier rule is the narrower one, and a warning would be false.
    #[test]
    fn shadows_follows_what_a_title_predicate_implies() {
        let cases = [
            ("substr", "port", "title_prefix", "Report", true),
            ("substr", "port", "title_suffix", "Report", true),
            ("title_prefix", "Rep", "title", "Report", true),
            ("title_prefix", "Rep", "title_prefix", "Report", true),
            ("title_suffix", "ort", "title", "Report", true),
            ("title_suffix", "ort", "title_suffix", "Report", true),
            ("title_prefix", "Report", "substr", "port", false),
            ("title_suffix", "Report", "substr", "port", false),
            ("title", "Report", "title_prefix", "Rep", false),
            ("title_prefix", "Report", "title_prefix", "Rep", false),
            ("title", "Report", "title_suffix", "ort", false),
            ("title_suffix", "Report", "title_suffix", "ort", false),
            ("title_prefix", "Rep", "title_suffix", "Rep", false),
            ("title_suffix", "ort", "title_prefix", "ort", false),
        ];
        for (earlier_key, earlier_value, later_key, later_value, expected) in cases {
            assert_eq!(
                shadows(
                    &rule(earlier_key, earlier_value),
                    &rule(later_key, later_value)
                ),
                expected,
                "{earlier_key}={earlier_value} before {later_key}={later_value}"
            );
        }
    }

    /// The class implications, then their reverse, as for the title above.
    #[test]
    fn shadows_follows_what_a_class_prefix_implies() {
        let cases = [
            ("class_prefix", "chrome-", "class", "chrome-a-Default", true),
            (
                "class_prefix",
                "chrome-",
                "class_prefix",
                "chrome-github",
                true,
            ),
            (
                "class",
                "chrome-a-Default",
                "class_prefix",
                "chrome-",
                false,
            ),
            (
                "class_prefix",
                "chrome-github",
                "class_prefix",
                "chrome-",
                false,
            ),
            ("class_prefix", "chrome-", "title_prefix", "chrome-", false),
            ("title_prefix", "chrome-", "class_prefix", "chrome-", false),
        ];
        for (earlier_key, earlier_value, later_key, later_value, expected) in cases {
            assert_eq!(
                shadows(
                    &rule(earlier_key, earlier_value),
                    &rule(later_key, later_value)
                ),
                expected,
                "{earlier_key}={earlier_value} before {later_key}={later_value}"
            );
        }
    }

    fn compiled(document: Value) -> Vec<Rule> {
        compile_rules(&document).expect("a valid document")
    }

    /// `rules add --at` names each later rule of the file that the new rule
    /// turns off, and none that an earlier rule had turned off already.
    #[test]
    fn newly_shadowed_names_the_later_rules_the_inserted_rule_turns_off() {
        let general_first = compiled(json!([
            {"match": {"class": "kitty"}, "tile": "left"},
            {"match": {"class": "kitty", "min_width": 3000}, "tile": "right"},
            {"match": {"class": "foot"}, "tile": "right"},
            {"match": {"class": "kitty", "title": "vim"}, "center": "both"},
        ]));
        assert_eq!(newly_shadowed(&[], &general_first, 0), vec![1, 3]);

        // Rule 1 shadows rule 2 already, and rule 0 is narrower than rule 1.
        let already_off = compiled(json!([
            {"match": {"class": "kitty", "min_width": 3000}, "tile": "right"},
            {"match": {"class": "kitty"}, "tile": "left"},
            {"match": {"class": "kitty", "min_width": 3000}, "tile": "right"},
        ]));
        assert_eq!(newly_shadowed(&[], &already_off, 0), Vec::<usize>::new());

        let appended = compiled(json!([
            {"match": {"class": "kitty", "min_width": 3000}, "tile": "right"},
            {"match": {"class": "kitty"}, "tile": "left"},
        ]));
        assert_eq!(newly_shadowed(&[], &appended, 1), Vec::<usize>::new());

        // A rule of an earlier file shadows rule 1 already.
        let earlier_file = compiled(json!([{"match": {"class": "kitty"}, "tile": "left"}]));
        let drop_in = compiled(json!([
            {"match": {"class": "kitty"}, "tile": "right"},
            {"match": {"class": "kitty", "title": "vim"}, "center": "both"},
        ]));
        assert_eq!(
            newly_shadowed(&[&earlier_file[0]], &drop_in, 0),
            Vec::<usize>::new()
        );
    }

    /// Only a rule of an earlier file counts, and only the first one that
    /// shadows a rule is named.
    #[test]
    fn cross_file_shadows_names_the_first_earlier_file_rule() {
        let files = [
            (
                "rules.json",
                compiled(json!([{"match": {"class": "kitty"}, "tile": "left"}])),
            ),
            (
                "rules.d/a.json",
                compiled(json!([
                    {"match": {"class": "kitty"}, "tile": "right"},
                    {"match": {"class": "foot"}, "tile": "left"},
                    {"match": {"class": "foot"}, "tile": "right"},
                ])),
            ),
            (
                "rules.d/b.json",
                compiled(json!([
                    {"match": {"class": "kitty"}, "tile": "center"},
                    {"match": {"class": "foot"}, "tile": "center"},
                    {"match": {"class": "mpv"}, "tile": "center"},
                ])),
            ),
        ];
        let files = files
            .each_ref()
            .map(|(label, rules)| (*label, rules.as_slice()));
        assert_eq!(
            cross_file_shadows(&files),
            vec![
                ("rules.json", 0, "rules.d/a.json", 0),
                ("rules.json", 0, "rules.d/b.json", 0),
                ("rules.d/a.json", 1, "rules.d/b.json", 1),
            ]
        );
    }
}
