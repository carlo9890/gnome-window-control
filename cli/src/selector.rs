// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! The `<WINDOW>` selector shared by every command that acts on a window, and
//! the `list` filters.
//!
//! A numeric ID costs no D-Bus call, `focused` costs one `GetFocused`, and the
//! match options cost one `ListDetailed` that the calling command reuses from
//! the context cache. The argument-count check happens before any of that, so
//! a usage error never needs the extension.

use std::fmt;
use std::str::FromStr;

use crate::fail::{Fail, Result, EXIT_NOT_FOUND};
use crate::geometry::is_integer;
use crate::model::{self, Ctx, Window};
use crate::table;

/// What a match option compares a window by.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Class,
    Title,
    Substring,
    Pid,
}

impl Kind {
    /// The name the extension and the error messages use.
    pub fn name(self) -> &'static str {
        match self {
            Kind::Class => "class",
            Kind::Title => "title",
            Kind::Substring => "substring",
            Kind::Pid => "pid",
        }
    }
}

impl fmt::Display for Kind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Target {
    Id(u64),
    Focused,
    Match(Kind, String),
}

#[derive(Debug)]
pub struct Selector {
    pub target: Target,
    /// How many arguments the selector occupied.
    pub shift: usize,
}

pub fn is_window_id(token: &str) -> bool {
    !token.is_empty() && token.chars().all(|c| c.is_ascii_digit())
}

/// The number a run of ASCII digits holds, or None for any other token and for
/// a number `T` cannot hold. `str::parse` alone also takes a sign.
pub fn parse_digits<T: FromStr>(token: &str) -> Option<T> {
    if !is_window_id(token) {
        return None;
    }
    token.parse().ok()
}

pub fn validate_id(token: &str) -> Result<u64> {
    parse_digits(token).ok_or_else(|| Fail::error("Window ID must be a number"))
}

/// A process ID: a positive integer an i32 can hold, which is what the
/// extension's `i` argument carries and what `_matchPredicate` accepts.
pub fn validate_pid(token: &str) -> Result<i32> {
    parse_digits(token)
        .filter(|pid| *pid > 0)
        .ok_or_else(|| Fail::error("PID must be a number"))
}

/// Refuse a match value the extension would refuse: a PID that is not one,
/// and an empty substring, which matches every window. An empty class or
/// title is refused too: the window list reports a missing one as "", but the
/// extension's own predicate (`wait`) compares the missing value, so the two
/// would name different windows.
pub fn validate_value(kind: Kind, value: &str) -> Result<()> {
    match kind {
        Kind::Pid => validate_pid(value).map(|_| ()),
        Kind::Substring if value.is_empty() => Err(Fail::error("Substring must not be empty")),
        Kind::Class if value.is_empty() => Err(Fail::error("Class must not be empty")),
        Kind::Title if value.is_empty() => Err(Fail::error("Title must not be empty")),
        _ => Ok(()),
    }
}

/// The kind a match option names, or None for any other token.
pub fn kind_for_option(option: &str) -> Option<Kind> {
    match option {
        "-c" => Some(Kind::Class),
        "-t" => Some(Kind::Title),
        "-s" => Some(Kind::Substring),
        "-p" => Some(Kind::Pid),
        _ => None,
    }
}

/// Parse the selector at the front of the argument list. Pure: no D-Bus.
pub fn parse(args: &[String]) -> Result<Selector> {
    let first = args.first().map(String::as_str).unwrap_or("");
    if let Some(kind) = kind_for_option(first) {
        let Some(value) = args.get(1) else {
            return Err(Fail::error(format!("Option {first} requires an argument")));
        };
        validate_value(kind, value)?;
        return Ok(Selector {
            target: Target::Match(kind, value.clone()),
            shift: 2,
        });
    }
    // A negative number is a bad window ID, not an unknown option: the suites
    // pin that message.
    if first.starts_with('-') && !is_integer(first) {
        return Err(Fail::error(format!("Unknown option: {first}")));
    }
    let target = match first {
        "focused" => Target::Focused,
        id => Target::Id(validate_id(id)?),
    };
    Ok(Selector { target, shift: 1 })
}

fn matches(window: &Window, kind: Kind, value: &str) -> bool {
    match kind {
        Kind::Class => model::text(window, "wm_class") == value,
        Kind::Title => model::text(window, "title") == value,
        Kind::Substring => model::text(window, "title").contains(value),
        Kind::Pid => value
            .parse::<i64>()
            .is_ok_and(|pid| model::number(window, "pid") == pid),
    }
}

/// Pick the single window matching the selector, or explain why that failed.
pub fn select_id(windows: &[Window], kind: Kind, value: &str) -> Result<u64> {
    let found: Vec<&Window> = windows.iter().filter(|w| matches(w, kind, value)).collect();

    if found.is_empty() {
        return Err(
            Fail::error(format!("No window matches {kind} '{value}'")).with_code(EXIT_NOT_FOUND)
        );
    }

    if found.len() > 1 {
        let rows: Vec<Vec<String>> = found
            .iter()
            .map(|w| {
                vec![
                    model::id(w).to_string(),
                    model::text(w, "wm_class").to_string(),
                    model::text(w, "title").to_string(),
                ]
            })
            .collect();
        let candidates = table::render(&rows);
        return Err(Fail::error(format!(
            "{kind} '{value}' matches {} windows; use an ID:\n{}",
            found.len(),
            candidates.trim_end_matches('\n')
        )));
    }

    Ok(model::id(found[0]))
}

/// Parse the selector and require at least `min_after` arguments after it.
///
/// Pure: no D-Bus. `usage` is reported when the selector is missing or too
/// few arguments follow it. A command validates every trailing VALUE it takes
/// before calling `lookup`, so a usage error never costs a bus call -- the
/// rule `dbus.rs` relies on to keep the guard tests headless.
pub fn parse_min(min_after: usize, usage: &str, args: &[String]) -> Result<Selector> {
    if args.is_empty() {
        return Err(Fail::error(usage));
    }
    let selector = parse(args)?;
    if args.len() - selector.shift < min_after {
        return Err(Fail::error(usage));
    }
    Ok(selector)
}

/// `parse_min` for a command that takes an EXACT number of arguments after
/// the selector, so an excess argument is refused too.
pub fn parse_exact(after: usize, usage: &str, args: &[String]) -> Result<Selector> {
    let selector = parse_min(after, usage, args)?;
    if args.len() - selector.shift != after {
        return Err(Fail::error(usage));
    }
    Ok(selector)
}

/// Turn a parsed selector into a window ID. This is the half that may touch
/// the bus: `focused` costs one `GetFocused`, a match option one
/// `ListDetailed` cached in `ctx` for the command that follows.
pub fn lookup(ctx: &mut Ctx, selector: &Selector) -> Result<u64> {
    match &selector.target {
        Target::Id(id) => Ok(*id),
        Target::Focused => {
            let (id, _, _) = ctx.bus.get_focused()?;
            if id == 0 {
                return Err(Fail::error("No window focused").with_code(EXIT_NOT_FOUND));
            }
            Ok(id)
        }
        Target::Match(kind, value) => select_id(&ctx.windows()?, *kind, value),
    }
}

/// Apply the `list` filters. A workspace filter keeps sticky windows, which are
/// visible on every workspace; a monitor filter does not, because a sticky
/// window still lives on one monitor.
pub fn filter(
    windows: &[Window],
    workspace: Option<i64>,
    monitor: Option<i64>,
    class: Option<&str>,
) -> Vec<Window> {
    windows
        .iter()
        .filter(|w| {
            workspace.is_none_or(|ws| {
                model::number(w, "workspace_index") == ws || model::flag(w, "is_on_all_workspaces")
            }) && monitor.is_none_or(|mon| model::number(w, "monitor_index") == mon)
                && class.is_none_or(|c| model::text(w, "wm_class") == c)
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fail::EXIT_ERROR;
    use serde_json::Value;

    /// The `match` group of the vectors that tests/check-rules-format.js reads
    /// for the extension.
    fn match_vectors() -> Value {
        let vectors: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tests/vectors/rules-spec.json"
        )))
        .unwrap();
        vectors["match"].clone()
    }

    fn selector_kinds() -> Vec<Kind> {
        ["-c", "-t", "-s", "-p"]
            .into_iter()
            .filter_map(kind_for_option)
            .collect()
    }

    fn selector_kind(case: &Value) -> Option<Kind> {
        selector_kinds()
            .into_iter()
            .find(|kind| case["kind"] == kind.name())
    }

    #[test]
    fn selector_kind_vectors() {
        let names: Vec<&str> = selector_kinds().into_iter().map(Kind::name).collect();
        assert_eq!(match_vectors()["selector_kinds"], serde_json::json!(names));
    }

    #[test]
    fn selector_match_vectors() {
        for case in match_vectors()["cases"].as_array().unwrap() {
            let Some(kind) = selector_kind(case) else {
                continue;
            };
            let name = &case["name"];
            let value = case["value"].as_str().unwrap();
            assert!(validate_value(kind, value).is_ok(), "{name}");
            assert_eq!(
                matches(&case["window"], kind, value),
                case["matches"].as_bool().unwrap(),
                "{name}"
            );
        }
    }

    #[test]
    fn refused_selector_value_vectors() {
        let vectors = match_vectors();
        let refused: Vec<(Kind, &Value)> = vectors["no_predicate"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|case| Some((selector_kind(case)?, case)))
            .collect();
        assert!(refused.len() >= 5, "the vector file looks truncated");
        for (kind, case) in refused {
            let value = case["value"].as_str().unwrap();
            assert!(validate_value(kind, value).is_err(), "{}", case["name"]);
        }
    }

    // Fixture: three windows; id 3 is sticky (workspace_index -1, on all
    // workspaces).
    const WINDOWS: &str = r#"[
     {"id":1,"title":"Doc A","wm_class":"kitty","pid":100,"workspace_index":0,"monitor_index":0,"is_on_all_workspaces":false},
     {"id":2,"title":"Doc B","wm_class":"kitty","pid":200,"workspace_index":1,"monitor_index":1,"is_on_all_workspaces":false},
     {"id":3,"title":"Mail","wm_class":"thunderbird","pid":300,"workspace_index":-1,"monitor_index":0,"is_on_all_workspaces":true}
    ]"#;

    fn fixture() -> Vec<Value> {
        serde_json::from_str(WINDOWS).unwrap()
    }

    fn ids(windows: &[Window]) -> Vec<u64> {
        windows.iter().map(model::id).collect()
    }

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn option_to_kind() {
        assert_eq!(kind_for_option("-c"), Some(Kind::Class));
        assert_eq!(kind_for_option("-t"), Some(Kind::Title));
        assert_eq!(kind_for_option("-s"), Some(Kind::Substring));
        assert_eq!(kind_for_option("-p"), Some(Kind::Pid));
        assert_eq!(kind_for_option("-x"), None);
    }

    fn parsed(items: &[&str]) -> (Target, usize) {
        let selector = parse(&args(items)).unwrap();
        (selector.target, selector.shift)
    }

    #[test]
    fn parse_id_and_focused_occupy_one_argument() {
        assert_eq!(parsed(&["12345", "left"]), (Target::Id(12345), 1));
        assert_eq!(parsed(&["focused"]), (Target::Focused, 1));
    }

    #[test]
    fn parse_match_options_occupy_two_arguments() {
        let matched = |kind, value: &str| (Target::Match(kind, value.to_string()), 2);
        assert_eq!(
            parsed(&["-c", "kitty", "left"]),
            matched(Kind::Class, "kitty")
        );
        assert_eq!(
            parsed(&["-t", "My Doc - Editor", "1", "2"]),
            matched(Kind::Title, "My Doc - Editor")
        );
        assert_eq!(parsed(&["-s", "Doc"]), matched(Kind::Substring, "Doc"));
        assert_eq!(parsed(&["-p", "4242"]), matched(Kind::Pid, "4242"));
    }

    #[test]
    fn parse_rejects_bad_selectors() {
        assert_eq!(
            parse(&args(&["-p", "abc"])).unwrap_err().to_string(),
            "PID must be a number"
        );
        assert_eq!(
            parse(&args(&["-s", ""])).unwrap_err().to_string(),
            "Substring must not be empty"
        );
        assert_eq!(
            parse(&args(&["-c"])).unwrap_err().to_string(),
            "Option -c requires an argument"
        );
        assert_eq!(
            parse(&args(&["-x", "foo"])).unwrap_err().to_string(),
            "Unknown option: -x"
        );
        assert_eq!(
            parse(&args(&["abc"])).unwrap_err().to_string(),
            "Window ID must be a number"
        );
        assert_eq!(
            parse(&args(&[""])).unwrap_err().to_string(),
            "Window ID must be a number"
        );
    }

    #[test]
    fn select_unique_matches() {
        let windows = fixture();
        assert_eq!(select_id(&windows, Kind::Class, "thunderbird").unwrap(), 3);
        assert_eq!(select_id(&windows, Kind::Title, "Doc B").unwrap(), 2);
        assert_eq!(select_id(&windows, Kind::Substring, "Mai").unwrap(), 3);
        assert_eq!(select_id(&windows, Kind::Pid, "200").unwrap(), 2);
    }

    #[test]
    fn select_reports_ambiguity_with_candidates() {
        let windows = fixture();
        let err = select_id(&windows, Kind::Class, "kitty").unwrap_err();
        assert_eq!(err.code(), EXIT_ERROR);
        let err = err.to_string();
        assert!(err.contains("matches 2 windows"), "{err}");
        assert!(err.contains("use an ID:"), "{err}");
        assert!(err.contains("Doc A"), "{err}");
        assert!(err.contains("Doc B"), "{err}");

        assert!(select_id(&windows, Kind::Substring, "Doc").is_err());
    }

    #[test]
    fn select_reports_no_match() {
        let windows = fixture();
        let err = select_id(&windows, Kind::Class, "nope").unwrap_err();
        assert_eq!(err.to_string(), "No window matches class 'nope'");
        assert_eq!(err.code(), EXIT_NOT_FOUND);
    }

    #[test]
    fn filters() {
        let windows = fixture();
        assert_eq!(ids(&filter(&windows, None, None, None)), vec![1, 2, 3]);
        // A workspace filter includes sticky windows.
        assert_eq!(ids(&filter(&windows, Some(1), None, None)), vec![2, 3]);
        assert_eq!(ids(&filter(&windows, Some(0), None, None)), vec![1, 3]);
        assert_eq!(ids(&filter(&windows, None, Some(0), None)), vec![1, 3]);
        assert_eq!(
            ids(&filter(&windows, None, None, Some("kitty"))),
            vec![1, 2]
        );
        // Filters combine with AND.
        assert_eq!(
            ids(&filter(&windows, Some(0), None, Some("kitty"))),
            vec![1]
        );
        // An unknown workspace keeps only the sticky windows.
        assert_eq!(ids(&filter(&windows, Some(7), None, None)), vec![3]);
    }
}
