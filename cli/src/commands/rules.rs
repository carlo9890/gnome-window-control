// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! `wctl rules` -- the auto-placement rules files the extension reads:
//! rules.json, then the drop-in files in rules.d.
//!
//! The files are local (`crate::rules_files`) and so is the grammar
//! (`crate::rules`), and the extension picks a change up on its own through its
//! directory monitor (rules.js). `check`, `list` and `path` never open the bus.
//! `add` and `remove` open it only after a file the extension reads is written,
//! to warn that the loaded extension does not report the `rules` capability.
//! `test` opens it to resolve a live window, and refuses an extension without
//! that capability or without the capability of a match key or a rule key the
//! file holds. `apply` asks the extension to apply the rules it has loaded
//! again.
//!
//! `rules` is a single entry in `COMMANDS`, with the subcommand parsed here, so
//! the flat dispatch inventory in main.rs stays flat and the cross-checks
//! against the help text and both completion scripts keep working unchanged.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use crate::commands::{
    header, index, monitor_list, parse_json_flag, print_table, rect_json, take_flag, words,
    workarea_if_present, workarea_of,
};
use crate::fail::{missing_argument, not_found, Fail, Result, EXIT_NO_EXTENSION};
use crate::geometry;
use crate::model::{self, Ctx};
use crate::rules::{self, cross_file_shadows, newly_shadowed, shadows, MatchKey};
use crate::rules_files::{
    create_folder_of, drop_in_folder, files_around, load_to_rewrite, lock_folder_of, numbered,
    order_of, pretty, read_file, read_rules, rules_path, write_atomically, LoadOrder, RuleFile,
    Target, USER_LABEL,
};
use crate::selector;
use crate::table::sanitize;

/// The capability an extension reports when it applies rules.json.
pub const RULES_CAPABILITY: &str = "rules";

/// How long the warning check waits for the shell.
///
/// The file is already written when it runs, so a shell that does not answer
/// must cost a moment and no more: `rules add` runs from keybindings, and the
/// 25 s a real call is entitled to would read as a hang.
const CAPABILITY_PROBE: Duration = Duration::from_secs(1);

/// The capability an extension reports when it serves ApplyRules.
const APPLY_CAPABILITY: &str = "rules-apply";

/// The capability an extension reports when it reads rules.d.
const DROP_IN_CAPABILITY: &str = "rules-dropin";

const NO_DROP_IN_SUPPORT: &str =
    "The extension GNOME Shell has loaded does not read rules.d, so only the \
     rules in rules.json are applied. Install a newer extension, then restart \
     the shell (log out and back in on Wayland).";

const NO_APPLY_SUPPORT: &str =
    "The extension GNOME Shell has loaded cannot apply the rules again. Check \
     with 'wctl version --json', install a newer extension, then restart the \
     shell (log out and back in on Wayland).";

const NO_RULES_SUPPORT: &str =
    "The extension GNOME Shell has loaded does not apply rules. Check with \
     'wctl version --json', install a newer extension, then restart the shell \
     (log out and back in on Wayland).";

/// The match keys added after `rules`, each with the capability an extension
/// reports when it knows them and the warning for one that does not.
const NEWER_MATCH_KEYS: [(&[&str], &str, &str); 3] = [
    (
        &[MatchKey::TitlePrefix.name(), MatchKey::TitleSuffix.name()],
        "rules-title-affix",
        "The extension GNOME Shell has loaded does not know title_prefix and \
         title_suffix. It refuses a rules file that has one, so no rule is applied \
         until a newer extension is loaded: install it, then restart the shell (log \
         out and back in on Wayland).",
    ),
    (
        &[MatchKey::ClassPrefix.name()],
        "rules-class-prefix",
        "The extension GNOME Shell has loaded does not know class_prefix. It \
         refuses a rules file that has it, so no rule is applied until a newer \
         extension is loaded: install it, then restart the shell (log out and \
         back in on Wayland).",
    ),
    (
        &[rules::MIN_WIDTH_KEY],
        "rules-min-width",
        "The extension GNOME Shell has loaded does not know min_width. It \
         refuses a rules file that has it, so no rule is applied until a newer \
         extension is loaded: install it, then restart the shell (log out and \
         back in on Wayland).",
    ),
];

/// The rule keys added after `rules`, in the shape of `NEWER_MATCH_KEYS`. A key
/// counts when it is present, whatever its value: the extension refuses a key
/// it does not know before it reads the value.
const NEWER_RULE_KEYS: [(&[&str], &str, &str); 1] = [(
    &["overlay"],
    "rules-overlay",
    "The extension GNOME Shell has loaded does not know the overlay key. It \
     refuses a rules file that has it, so no rule is applied until a newer \
     extension is loaded: install it, then restart the shell (log out and back \
     in on Wayland).",
)];

/// Warn, without failing, that the written file will not be applied yet: the
/// loaded extension does not apply rules, or it refuses a match key or a rule
/// key the file holds. One unknown key turns every rule off, so this looks at
/// the whole file.
///
/// A drop-in gets no key warning: an extension that does not read rules.d
/// ignores it whole, and one that does knows every key.
///
/// The file is valid either way and takes effect once the extension is updated,
/// so writing it is not refused. Only a shell that answers warns: no shell at
/// all is silent, because editing rules before a session exists is legitimate.
/// The shell is asked once, so a silent one costs one `CAPABILITY_PROBE`.
fn warn_if_unsupported(ctx: &Ctx, document: &[Value], is_drop_in: bool) {
    let Some(reported) = ctx.bus.reported_capabilities(CAPABILITY_PROBE) else {
        return;
    };
    for warning in write_warnings(&reported, document, is_drop_in) {
        eprintln!("Warning: {warning}");
    }
}

/// The warnings of `warn_if_unsupported`.
fn write_warnings(reported: &[String], document: &[Value], is_drop_in: bool) -> Vec<&'static str> {
    let mut warnings = Vec::new();
    if !reported.iter().any(|name| name == RULES_CAPABILITY) {
        warnings.push(NO_RULES_SUPPORT);
    }
    if !is_drop_in {
        warnings.extend(refused_keys(reported, document));
    } else if !reported.iter().any(|name| name == DROP_IN_CAPABILITY) {
        warnings.push(NO_DROP_IN_SUPPORT);
    }
    warnings
}

/// The warning of each `NEWER_MATCH_KEYS` and `NEWER_RULE_KEYS` entry that the
/// document uses and the extension does not report.
fn refused_keys(reported: &[String], document: &[Value]) -> Vec<&'static str> {
    let in_match = NEWER_MATCH_KEYS.iter().map(|entry| (entry, true));
    let in_rule = NEWER_RULE_KEYS.iter().map(|entry| (entry, false));
    in_match
        .chain(in_rule)
        .filter(|((keys, capability, _), is_match_key)| {
            let uses_key = document.iter().any(|rule| {
                let block = if *is_match_key {
                    rule["match"].as_object()
                } else {
                    rule.as_object()
                };
                block.is_some_and(|block| keys.iter().any(|key| block.contains_key(*key)))
            });
            uses_key && !reported.iter().any(|name| name == capability)
        })
        .map(|((_, _, warning), _)| *warning)
        .collect()
}

const USAGE: &str = "Usage: wctl rules <check|list|path|add|remove|test|apply> [OPTIONS]";

const ADD_USAGE: &str =
    "Usage: wctl rules add <-c CLASS|-t TITLE|-s SUBSTR|--title-prefix TEXT|--title-suffix TEXT|--class-prefix TEXT> [tile POSITION|place X Y W H|center [AXIS]] \
[--min-width N] [--workspace N] [--monitor N] [--overlay] [--at N] [--dry-run]";

/// Take `--file PATH` out of the argument list, leaving the rest.
fn take_file_option(args: &[String]) -> Result<(Option<PathBuf>, Vec<String>)> {
    let mut path = None;
    let mut rest = Vec::with_capacity(args.len());
    for word in words(args) {
        if word[0] != "--file" {
            rest.extend_from_slice(word);
            continue;
        }
        // A following option is not a path: `--file --json` would otherwise
        // report "no rules file" for a file named --json.
        let Some(value) = word
            .get(1)
            .filter(|value| !value.is_empty() && !value.starts_with("--"))
        else {
            return Err(missing_argument("--file"));
        };
        path = Some(PathBuf::from(value));
    }
    Ok((path, rest))
}

/// The files of the load order that load, and the failure of rules.json when
/// it does not.
struct LoadedFiles {
    files: Vec<RuleFile>,
    /// Kept for an extension that does not read rules.d: for it, rules.json
    /// is the only file, and one that does not load is an error.
    user_failure: Option<Fail>,
}

/// The files of `order` that load, for `list`, `test` and `apply`. One that
/// does not is named in a warning and left out, as the extension leaves it
/// out. A file that is alone fails instead. An absent file has no rules.
fn loaded_files(order: LoadOrder) -> Result<LoadedFiles> {
    let alone = order.len() == 1;
    let mut loaded = LoadedFiles {
        files: Vec::new(),
        user_failure: None,
    };
    for (source, rules) in order {
        match rules {
            Ok(Some(file)) => loaded.files.push(file),
            Ok(None) => loaded.files.push(RuleFile {
                label: source.label(),
                path: source.path,
                raw: Vec::new(),
                compiled: Vec::new(),
            }),
            Err(failure) if alone => return Err(failure),
            Err(failure) => {
                eprintln!("Warning: {failure}");
                if source.name.is_none() {
                    loaded.user_failure = Some(failure);
                }
            }
        }
    }
    Ok(loaded)
}

/// `wctl rules check [--file PATH] [--json]`
///
/// The verdict and the message text are the extension's own, from
/// `crate::rules`, so a file this accepts is a file the shell will load and a
/// message printed here is the message the journal would carry.
fn check(args: &[String]) -> Result<()> {
    let (file, rest) = take_file_option(args)?;
    let json = parse_json_flag(&rest)?;
    report_files(order_of(file)?, json)
}

fn valid_line(path: &Path, count: usize) -> String {
    let plural = if count == 1 { "" } else { "s" };
    format!("{}: {count} rule{plural}, valid", path.display())
}

/// The `check --json` document of one file, from what loading it produced.
fn check_report(path: &Path, rules: &Result<Option<RuleFile>>) -> Value {
    let path = path.display().to_string();
    match rules {
        Ok(None) => serde_json::json!({
            "path": path,
            "exists": false,
            "valid": true,
            "rules": 0,
        }),
        Ok(Some(file)) => serde_json::json!({
            "path": path,
            "exists": true,
            "valid": true,
            "rules": file.compiled.len(),
        }),
        Err(failure) => serde_json::json!({
            "path": path,
            "exists": true,
            "valid": false,
            "error": failure.to_string(),
        }),
    }
}

/// `check` of the files, in load order. Every file is reported before the
/// verdict, so one broken file does not hide another.
///
/// With `--json`, the top-level fields describe the first file, rules.json or
/// the `--file` one, and each drop-in reports its own in `dropins`.
fn report_files(order: LoadOrder, json: bool) -> Result<()> {
    let alone = order.len() == 1;
    let mut errors = Vec::new();
    let mut loaded = Vec::new();
    let mut report = Value::Null;
    let mut drop_in_reports = Vec::new();
    for (source, rules) in order {
        let mut entry = check_report(&source.path, &rules);
        if source.name.is_none() {
            report = entry;
        } else {
            // A listed drop-in exists, so `exists` says nothing about it.
            if let Some(fields) = entry.as_object_mut() {
                fields.remove("exists");
            }
            drop_in_reports.push(entry);
        }
        match rules {
            Ok(None) => {
                if !json {
                    let no_rules = if alone { "; no rules are loaded" } else { "" };
                    println!("No rules file at {}{no_rules}", source.path.display());
                }
            }
            Ok(Some(file)) => {
                if !json {
                    println!("{}", valid_line(&source.path, file.compiled.len()));
                }
                loaded.push(file);
            }
            Err(failure) => errors.push(failure),
        }
    }

    let loaded: Vec<_> = loaded
        .iter()
        .map(|file| (file.label.as_str(), file.compiled.as_slice()))
        .collect();
    for (earlier, earlier_index, later, later_index) in cross_file_shadows(&loaded) {
        eprintln!(
            "Warning: rule {earlier_index} of {earlier} already matches every window rule \
             {later_index} of {later} would, and the first match wins, so rule {later_index} \
             of {later} will never fire."
        );
    }

    if json {
        if !alone {
            report["dropins"] = Value::Array(drop_in_reports);
        }
        if errors.is_empty() {
            println!("{report}");
            return Ok(());
        }
        return Err(Fail::plain(report.to_string()));
    }
    let Some(last) = errors.pop() else {
        return Ok(());
    };
    for error in errors {
        error.report();
    }
    Err(last)
}

/// How a rule reads in the `list` table.
fn describe_match(rule: &rules::Rule) -> String {
    rule.matches
        .iter()
        .map(|m| format!("{}={}", m.key.name(), m.value))
        .chain(
            rule.min_width
                .map(|width| format!("{}={width}", rules::MIN_WIDTH_KEY)),
        )
        .collect::<Vec<_>>()
        .join(" ")
}

fn describe_action(rule: &rules::Rule) -> String {
    match &rule.action {
        Some(rules::Action::Tile(position)) => format!("tile {position}"),
        Some(rules::Action::Center(axis)) => format!("center {axis}"),
        Some(rules::Action::Place(tokens)) => format!("place {}", tokens.join(" ")),
        None => String::new(),
    }
}

/// The action in a sentence, where the empty cell of the `list` table would
/// read as a missing word.
fn describe_action_or_none(rule: &rules::Rule) -> String {
    let action = describe_action(rule);
    if action.is_empty() {
        "(no geometry)".to_string()
    } else {
        action
    }
}

/// `wctl rules list [--file PATH] [--json]`
///
/// Without `--file`, the table holds every file in load order, and `--json`
/// still prints rules.json alone: a script reads that document unchanged.
fn list(args: &[String]) -> Result<()> {
    let (file, rest) = take_file_option(args)?;
    let json = parse_json_flag(&rest)?;
    let merged = file.is_none();

    if json {
        // The file unchanged, the way `list --json` and `info --json` emit the
        // extension's document unchanged.
        let (raw, _) = read_rules(&rules_path(file)?, false)?.unwrap_or_default();
        println!("{}", pretty(&raw)?);
        return Ok(());
    }

    let files = loaded_files(order_of(file)?)?.files;

    // No file and no rules print nothing at all: a `wctl rules list | wc -l`
    // should say 0, not 1 for a header over an empty table.
    if files.iter().all(|file| file.compiled.is_empty()) {
        return Ok(());
    }

    let mut header = header(&[
        "INDEX",
        "MATCH",
        "ACTION",
        "WORKSPACE",
        "MONITOR",
        "OVERLAY",
    ]);
    if merged {
        header.insert(0, "SOURCE".to_string());
    }
    let mut rows = vec![header];
    for file in &files {
        for (index, rule) in file.compiled.iter().enumerate() {
            let mut row = vec![
                index.to_string(),
                describe_match(rule),
                describe_action(rule),
                rule.workspace.map(|n| n.to_string()).unwrap_or_default(),
                rule.monitor.map(|n| n.to_string()).unwrap_or_default(),
                if rule.overlay { "yes" } else { "" }.to_string(),
            ];
            if merged {
                row.insert(0, file.label.clone());
            }
            rows.push(row);
        }
    }
    print_table(&rows);
    Ok(())
}

/// `wctl rules path [--file PATH | --dir]`
fn path_command(args: &[String]) -> Result<()> {
    let (file, rest) = take_file_option(args)?;
    let (dir, rest) = take_flag(&rest, "--dir");
    if let Some(unexpected) = rest.first() {
        return Err(Fail::error(format!("Unexpected argument: {unexpected}")));
    }
    if dir && file.is_some() {
        return Err(Fail::error("Option --dir cannot be used with --file"));
    }
    let path = rules_path(file)?;
    if dir {
        println!("{}", drop_in_folder(&path).display());
    } else {
        println!("{}", path.display());
    }
    Ok(())
}

/// Parse the match selector of `rules add`.
///
/// Only the selectors a STATIC file can carry. A numeric ID, `focused`
/// and `-p` all name a window that exists right now, which is exactly what a
/// rule cannot do: it is evaluated against windows that do not exist yet.
fn parse_rule_match(args: &[String]) -> Result<Value> {
    let refused = |named: &str| {
        Fail::error(format!(
            "{named} names a window that already exists; a rule matches windows \
             that do not exist yet. Use -c <CLASS>, -t <TITLE>, -s <SUBSTR>, \
             --title-prefix <TEXT>, --title-suffix <TEXT> or --class-prefix <TEXT>."
        ))
    };

    let first = args.first().map(String::as_str).unwrap_or("");
    let key = match first {
        "-c" => MatchKey::Class,
        "-t" => MatchKey::Title,
        "-s" => MatchKey::Substr,
        "--title-prefix" => MatchKey::TitlePrefix,
        "--title-suffix" => MatchKey::TitleSuffix,
        "--class-prefix" => MatchKey::ClassPrefix,
        "-p" => return Err(refused("-p <PID>")),
        "focused" => return Err(refused("focused")),
        "" => return Err(Fail::error(ADD_USAGE)),
        other if selector::is_window_id(other) => return Err(refused("A window ID")),
        other => return Err(Fail::error(format!("Unknown selector option: {other}"))),
    };
    let Some(value) = args.get(1) else {
        return Err(missing_argument(first));
    };
    if value.is_empty() {
        // An empty class or title matches only a window whose class or title
        // is the empty string, any other empty value every window: either way
        // not a rule anyone means.
        let matches = match first {
            "-c" => "only a window whose class is the empty string",
            "-t" => "only a window whose title is the empty string",
            _ => "every window",
        };
        return Err(Fail::error(format!(
            "{first} requires a value; an empty one would match {matches}"
        )));
    }

    Ok(json!({ key.name(): value }))
}

/// Parse the value of the action `kind` of `rules add`, validating through the
/// same grammar the rule will be validated by.
fn parse_rule_action(kind: &str, rest: &[String]) -> Result<Value> {
    match kind {
        "tile" => {
            let [position] = rest else {
                return Err(Fail::error("Usage: wctl rules add <MATCH> tile <POSITION>"));
            };
            // The command's own grammar, so a rule cannot accept a position
            // `wctl tile` would refuse.
            geometry::tile_cells(position)?;
            Ok(json!(position))
        }
        "center" => match rest {
            [] => Ok(json!("both")),
            [axis] => Ok(json!(geometry::parse_center_axis(axis)?)),
            _ => Err(Fail::error(
                "Usage: wctl rules add <MATCH> center [horizontal|vertical|both]",
            )),
        },
        "place" => {
            let [x, y, width, height] = rest else {
                return Err(Fail::error(
                    "Usage: wctl rules add <MATCH> place <X> <Y> <WIDTH> <HEIGHT>",
                ));
            };
            let tokens = [x, y, width, height].map(String::as_str);
            // Resolved against the probe workarea, the same check the rule
            // itself gets at load time, so a percentage that cannot produce a
            // pixel is refused here rather than written and then rejected.
            geometry::resolve_place_rect(tokens, rules::PROBE_WORKAREA)?;
            Ok(json!(tokens))
        }
        other => Err(Fail::error(format!(
            "Unknown action: {other}. Use tile, place or center."
        ))),
    }
}

/// After a write: warn about what keeps the extension from applying it.
fn warn_after_write(target: &Target, ctx: &Ctx, document: &[Value]) {
    match target {
        Target::User => warn_if_unsupported(ctx, document, false),
        Target::DropIn(_) => warn_if_unsupported(ctx, document, true),
        Target::SkippedName(name) => eprintln!(
            "Warning: The extension does not read {name} in rules.d. A drop-in \
             name starts with a letter or a digit, has only letters, digits, \
             '.', '_' and '-', and ends in .json."
        ),
        Target::Other => {}
    }
}

/// The options of `rules add` that take a value.
#[derive(Default)]
struct AddOptions {
    workspace: Option<i64>,
    monitor: Option<i64>,
    min_width: Option<i64>,
    at: Option<String>,
}

/// Split the value options out of the arguments of `rules add`, leaving the
/// match and the action: the options may appear anywhere, and the action is
/// positional.
fn take_add_options(args: &[String]) -> Result<(AddOptions, Vec<String>)> {
    let mut options = AddOptions::default();
    let mut rest = Vec::with_capacity(args.len());
    for word in words(args) {
        let option = word[0].as_str();
        if !matches!(option, "--workspace" | "--monitor" | "--min-width" | "--at") {
            rest.extend_from_slice(word);
            continue;
        }
        let Some(value) = word.get(1) else {
            return Err(missing_argument(option));
        };
        match option {
            "--workspace" => options.workspace = Some(index(value, "Workspace")?.into()),
            "--monitor" => options.monitor = Some(index(value, "Monitor")?.into()),
            "--min-width" => {
                // i32 is the bound the rule itself is validated against.
                let width = selector::parse_digits::<i32>(value)
                    .filter(|width| *width > 0)
                    .ok_or_else(|| Fail::error("--min-width must be a positive number"))?;
                options.min_width = Some(width.into());
            }
            // --at is a position in the file, not a rule field: any run of
            // digits is a number here, and one past the end is reported as
            // that.
            _ if !selector::is_window_id(value) => {
                return Err(Fail::error("--at must be a non-negative number"))
            }
            _ => options.at = Some(value.clone()),
        }
    }
    Ok((options, rest))
}

/// Warn about each rule that cannot fire once the rule at `position` of
/// `rules`, the new content of `target`, is there: that rule itself, or a rule
/// after it, in this file or in another of the load order.
fn warn_about_shadows(target: &Target, rules: &[rules::Rule], position: usize) {
    // First match wins, so only an EARLIER rule can shadow this one: one in
    // a file loaded before this one, or one before it in this file.
    let added = &rules[position];
    let (before, after) = files_around(target);
    let earlier_files =
        numbered(&before).map(|(label, index, rule)| (format!("rule {index} of {label}"), rule));
    let earlier_here = rules[..position]
        .iter()
        .enumerate()
        .map(|(index, rule)| (format!("rule {index}"), rule));
    if let Some((shadow, _)) = earlier_files
        .chain(earlier_here)
        .find(|(_, earlier)| shadows(earlier, added))
    {
        eprintln!(
            "Warning: {shadow} already matches every window this rule would, \
             and the first match wins, so the new rule will never fire."
        );
    }
    let earlier_file_rules: Vec<_> = before.iter().flat_map(|file| &file.compiled).collect();
    for index in newly_shadowed(&earlier_file_rules, rules, position) {
        eprintln!(
            "Warning: this rule matches every window rule {index} would, \
             and the first match wins, so rule {index} will never fire."
        );
    }
    for (label, index, later) in numbered(&after) {
        if shadows(added, later) {
            eprintln!(
                "Warning: this rule matches every window rule {index} of {label} would, \
                 and the first match wins, so rule {index} of {label} will never fire."
            );
        }
    }
}

/// `wctl rules add <MATCH> [ACTION] [--min-width N] [--workspace N] [--monitor N] [--overlay] [--at N] [--dry-run]`
///
/// The action may be left out when `--workspace`, `--monitor` or `--overlay` is
/// given: the grammar accepts a rule that only moves the window there, or only
/// makes it an overlay.
fn add(ctx: &mut Ctx, args: &[String]) -> Result<()> {
    let (file, args) = take_file_option(args)?;
    let (dry_run, args) = take_flag(&args, "--dry-run");
    let (overlay, args) = take_flag(&args, "--overlay");

    let (options, rest) = take_add_options(&args)?;

    // Built in RULE_KEYS order, so the file reads the way the spec lists them.
    let mut rule = json!({ "match": parse_rule_match(&rest)? });
    if let Some(min_width) = options.min_width {
        rule["match"][rules::MIN_WIDTH_KEY] = json!(min_width);
    }
    match rest[2..].split_first() {
        Some((kind, action_args)) => rule[kind] = parse_rule_action(kind, action_args)?,
        None if options.workspace.is_some() || options.monitor.is_some() || overlay => {}
        None => {
            return Err(Fail::error(format!(
                "A rule needs an action, --workspace, --monitor or --overlay. {ADD_USAGE}"
            )))
        }
    }
    if let Some(workspace) = options.workspace {
        rule["workspace"] = json!(workspace);
    }
    if let Some(monitor) = options.monitor {
        rule["monitor"] = json!(monitor);
    }
    if overlay {
        rule["overlay"] = json!(true);
    }

    // The warnings are about the files the extension READS, so any other
    // `--file` earns neither them nor the bus call they cost.
    let target = Target::of(file.as_deref());
    let path = rules_path(file)?;
    let lock = if dry_run {
        None
    } else {
        create_folder_of(&path)?;
        lock_folder_of(&path)?
    };
    let (mut raw, read) = load_to_rewrite(&path)?;

    let position = match options.at {
        None => raw.len(),
        Some(at) => match at.parse::<usize>() {
            Ok(at) if at <= raw.len() => at,
            _ => {
                return Err(Fail::error(format!(
                    "--at {at} is past the end; the file has {} rule(s)",
                    raw.len()
                )))
            }
        },
    };

    // Validated in the position it will occupy, so the index in any message is
    // the index it would really have.
    raw.insert(position, rule);
    let compiled = rules::compile_rules(&Value::Array(raw.clone())).map_err(Fail::error)?;
    warn_about_shadows(&target, &compiled, position);

    if dry_run {
        println!("{}", pretty(&raw)?);
        return Ok(());
    }

    write_atomically(&path, &raw, target.links(), read.as_deref())?;
    drop(lock);
    println!("Added rule {position} to {}", path.display());
    warn_after_write(&target, ctx, &raw);
    Ok(())
}

/// `wctl rules remove <INDEX> [--file PATH] [--dry-run]`
fn remove(ctx: &mut Ctx, args: &[String]) -> Result<()> {
    let (file, args) = take_file_option(args)?;
    let (dry_run, args) = take_flag(&args, "--dry-run");
    let [index] = args.as_slice() else {
        return Err(Fail::error("Usage: wctl rules remove <INDEX>"));
    };
    if !selector::is_window_id(index) {
        return Err(Fail::error("Rule index must be a non-negative number"));
    }

    let target = Target::of(file.as_deref());
    let path = rules_path(file)?;
    let lock = if dry_run {
        None
    } else {
        lock_folder_of(&path)?
    };
    let (mut raw, read) = load_to_rewrite(&path)?;
    // A number too large for usize is past the end like any other.
    let Some(index) = index.parse().ok().filter(|index| *index < raw.len()) else {
        return Err(Fail::error(format!(
            "No rule {index}; the file has {} rule(s)",
            raw.len()
        )));
    };

    raw.remove(index);
    if dry_run {
        println!("{}", pretty(&raw)?);
        return Ok(());
    }
    write_atomically(&path, &raw, target.links(), read.as_deref())?;
    drop(lock);
    println!("Removed rule {index} from {}", path.display());
    warn_after_write(&target, ctx, &raw);
    Ok(())
}

/// `wctl rules test <WINDOW> [--file PATH] [--json]`
///
/// Why a rule did not fire, answered from outside the shell. Every cause is
/// otherwise invisible: an earlier rule matched first, the class or title is
/// not what the user typed, or the action resolves to nothing on that monitor's
/// workarea. The extension's own `rules[N] -> id` lines are `console.debug` and
/// hidden unless the shell is restarted with G_MESSAGES_DEBUG set.
///
/// Strictly read-only: it resolves the rectangle and never calls MoveResize.
fn test(ctx: &mut Ctx, args: &[String]) -> Result<()> {
    let usage = "Usage: wctl rules test <WINDOW> [--file PATH] [--json]";
    let (file, args) = take_file_option(args)?;
    let merged = file.is_none();
    let (json, args) = take_flag(&args, "--json");
    let selector = selector::parse_exact(0, usage, &args)?;

    // The files are read BEFORE the bus call: a broken rules file is the
    // user's problem to fix either way, and reporting it costs nothing.
    let path = rules_path(file.clone())?;
    let loaded = loaded_files(order_of(file)?)?;

    // A match reported against an extension that ignores the file would
    // explain a placement that never happens. This command needs the shell
    // anyway, so a failed call is reported here rather than swallowed and met
    // again, after a second full timeout, at the window lookup.
    let capabilities = ctx.bus.get_capabilities()?;
    if !capabilities.iter().any(|name| name == RULES_CAPABILITY) {
        return Err(Fail::error(NO_RULES_SUPPORT).with_code(EXIT_NO_EXTENSION));
    }
    let files = files_the_extension_loads(&capabilities, loaded)?;
    let rules: Vec<_> = numbered(&files).collect();

    let id = selector::lookup(ctx, &selector)?;
    let window = ctx.window_by_id(id)?;
    let wm_class = model::text(&window, "wm_class").to_string();
    let title = model::text(&window, "title").to_string();
    let window_monitor = model::number(&window, "monitor_index");
    let monitor_widths = if rules.iter().any(|(_, _, rule)| rule.min_width.is_some()) {
        monitor_widths(ctx)?
    } else {
        Vec::new()
    };

    let has_parent = model::flag(&window, "has_parent");

    // Every rule that matches, in load order. The first wins; the rest are
    // shadowed, which is the case this command exists to name. A min_width is
    // tested against the monitor the rule resolves against: its own, else the
    // one the window is on.
    let matching: Vec<&(&str, usize, &rules::Rule)> = rules
        .iter()
        .filter(|_| !has_parent)
        .filter(|(_, _, rule)| {
            let monitor = rule.monitor.unwrap_or(window_monitor);
            let width = monitor_widths
                .iter()
                .find(|(index, _)| *index == monitor)
                .map(|(_, width)| *width);
            rule.matches_window(&wm_class, &title) && rules::fits_monitor(rule.min_width, width)
        })
        .collect();

    let winner = matching.first().map(|(_, _, rule)| *rule);
    // The workarea the extension would use: the rule's monitor when it names
    // one, otherwise the monitor the window is on. rules.js skips the rest of
    // a rule whose monitor does not exist -- the monitor move and the geometry
    // -- so that is an outcome to report, not an error. A missing monitor the
    // window itself reports is still an error.
    let rule_monitor = winner.and_then(|rule| rule.monitor);
    let monitor = rule_monitor.unwrap_or(window_monitor) as i32;
    let workarea = if rule_monitor.is_some() {
        workarea_if_present(ctx, monitor)?
    } else {
        Some(workarea_of(ctx, monitor)?)
    };
    let frame = model::frame_rect(&window);
    // rules.js skips the geometry of a fullscreen window.
    let fullscreen =
        model::flag(&window, "is_fullscreen") && winner.is_some_and(|rule| rule.action.is_some());
    let frame_change = winner.and_then(|rule| {
        frame_changes_first(rule, model::flag(&window, "is_maximized"), window_monitor)
    });
    let target = winner
        .zip(workarea)
        .filter(|_| !fullscreen && frame_change.is_none())
        .and_then(|(rule, workarea)| rule.resolve(workarea, frame));

    if json {
        let mut report = serde_json::json!({
            "window": {"id": id, "wm_class": wm_class, "title": title},
            "rules_file": path.display().to_string(),
            "rules": rules.len(),
            "matched": matching.first().map(|(_, index, _)| index),
            "overlay": winner.map(|rule| rule.overlay),
            "shadowed": matching.iter().skip(1).map(|(_, index, _)| index).collect::<Vec<_>>(),
            "monitor_index": monitor,
            "workarea": workarea.map(rect_json),
            "target": target.map(rect_json),
        });
        if has_parent {
            report["skipped"] = serde_json::json!(SKIPPED_HAS_PARENT);
        } else if workarea.is_none() {
            report["skipped"] = serde_json::json!(SKIPPED_NO_SUCH_MONITOR);
        } else if fullscreen {
            report["skipped"] = serde_json::json!(SKIPPED_FULLSCREEN);
        } else if let Some(change) = frame_change {
            report["target_depends_on"] = serde_json::json!(change.json());
        }
        if merged {
            report["matched_source"] =
                serde_json::json!(matching.first().map(|(label, _, _)| label));
            report["shadowed_sources"] = serde_json::json!(matching
                .iter()
                .skip(1)
                .map(|(label, _, _)| label)
                .collect::<Vec<_>>());
        }
        println!("{report}");
        return Ok(());
    }

    println!("{}", window_line(id, &wm_class, &title));
    if rules.is_empty() {
        // rules.json is among the files unless it was left out: broken, or
        // refused beside a drop-in.
        if !files.iter().any(|file| file.label == USER_LABEL) {
            println!("{}", no_rule_loaded_line(&path));
            return Ok(());
        }
        match read_file(&path)? {
            None => println!("No rules file at {}", path.display()),
            Some(_) => println!("{}: no rules", path.display()),
        }
        return Ok(());
    }

    if has_parent {
        println!("No rule applies to a window that belongs to another window, such as a dialog");
        return Ok(());
    }

    let Some(&&(label, index, rule)) = matching.first() else {
        println!(
            "No rule matches this window (checked {} rules)",
            rules.len()
        );
        return Ok(());
    };

    println!("{}", matched_line(label, index, rule));
    for (label, index, shadowed) in matching.iter().skip(1) {
        println!("{}", shadowed_line(label, *index, shadowed));
    }
    if let Some(workspace) = rule.workspace {
        println!("  workspace: {workspace}");
    }
    if rule.overlay {
        println!("  overlay: yes");
    }
    let Some(workarea) = workarea else {
        println!("{}", no_such_monitor_line(monitor));
        return Ok(());
    };
    println!(
        "  monitor {monitor}, workarea {},{} {}x{}",
        workarea.x, workarea.y, workarea.width, workarea.height
    );
    if fullscreen {
        println!("  the window is fullscreen; the geometry would be skipped");
        return Ok(());
    }
    if let Some(change) = frame_change {
        println!("{}", change.line());
        return Ok(());
    }
    match target {
        Some(rect) => println!(
            "  would place at {},{} {}x{}",
            rect.x, rect.y, rect.width, rect.height
        ),
        None if rule.action.is_none() => println!("  no geometry action"),
        None => println!("  the action resolves to nothing on this workarea; it would be skipped"),
    }
    Ok(())
}

/// What rules.js does to the window before a `center` rule reads its frame.
/// The frame it centres is then not the listed one, and `ListDetailed` gives
/// no other, so `test` has no rectangle to name.
#[derive(Clone, Copy, Debug, PartialEq)]
enum FrameChange {
    Restore,
    MonitorMove,
}

impl FrameChange {
    fn line(self) -> &'static str {
        match self {
            FrameChange::Restore => {
                "  the window is maximized; the extension would restore it and center the frame it has then"
            }
            FrameChange::MonitorMove => {
                "  the extension would move the window to the monitor first and center the frame it has there"
            }
        }
    }

    fn json(self) -> &'static str {
        match self {
            FrameChange::Restore => "restored frame",
            FrameChange::MonitorMove => "frame after the monitor move",
        }
    }
}

/// A maximized window is restored first. A move to the rule's monitor changes
/// the position, which a rule that centers on one axis keeps on the other; a
/// rule that centers on both reads only the size.
fn frame_changes_first(
    rule: &rules::Rule,
    maximized: bool,
    window_monitor: i64,
) -> Option<FrameChange> {
    let Some(rules::Action::Center(axis)) = &rule.action else {
        return None;
    };
    if maximized {
        Some(FrameChange::Restore)
    } else if axis != "both"
        && rule
            .monitor
            .is_some_and(|monitor| monitor != window_monitor)
    {
        Some(FrameChange::MonitorMove)
    } else {
        None
    }
}

/// A rule of `test`'s output: "rule N" for rules.json, "rule N of <label>" for
/// a drop-in.
fn rule_name(label: &str, index: usize) -> String {
    if label == USER_LABEL {
        format!("rule {index}")
    } else {
        format!("rule {index} of {label}")
    }
}

/// `test`'s line when no rule is loaded and rules.json was left out.
fn no_rule_loaded_line(path: &Path) -> String {
    format!("No rule is loaded from {} or rules.d", path.display())
}

/// The files whose rules the loaded extension applies, for `test` and
/// `apply`, with a warning for each one left out.
fn files_the_extension_loads(
    capabilities: &[String],
    loaded: LoadedFiles,
) -> Result<Vec<RuleFile>> {
    let (warnings, files) = extension_files(capabilities, loaded);
    for warning in warnings {
        eprintln!("Warning: {warning}");
    }
    files
}

/// The decision of `files_the_extension_loads`, and its warnings.
///
/// An extension that does not read rules.d reads rules.json alone, so a
/// rules.json that does not load fails. The
/// extension refuses a file whole for one key it does not know. A refused
/// rules.json that is the only file leaves nothing to test or apply, so that
/// fails; any other refused file is left out.
fn extension_files(
    capabilities: &[String],
    loaded: LoadedFiles,
) -> (Vec<String>, Result<Vec<RuleFile>>) {
    let mut warnings = Vec::new();
    let mut files = loaded.files;
    if !capabilities.iter().any(|name| name == DROP_IN_CAPABILITY) {
        if files.iter().any(|file| file.label != USER_LABEL) {
            warnings.push(NO_DROP_IN_SUPPORT.to_string());
            files.retain(|file| file.label == USER_LABEL);
        }
        if let Some(failure) = loaded.user_failure {
            return (warnings, Err(failure));
        }
    }
    if let [only] = files.as_slice() {
        if let (USER_LABEL, Some(warning)) = (
            only.label.as_str(),
            refused_keys(capabilities, &only.raw).first(),
        ) {
            let failure = Fail::error(*warning).with_code(EXIT_NO_EXTENSION);
            return (warnings, Err(failure));
        }
    }
    files.retain(|file| match refused_keys(capabilities, &file.raw).first() {
        Some(warning) => {
            warnings.push(format!("{}: {warning}", file.path.display()));
            false
        }
        None => true,
    });
    (warnings, Ok(files))
}

/// (index, logical width) of every monitor, what `min_width` is compared
/// against. Mutter's layout mode is asked only when a monitor is scaled.
fn monitor_widths(ctx: &mut Ctx) -> Result<Vec<(i64, i64)>> {
    let monitors = monitor_list(ctx)?;
    let scale = |monitor: &Value| monitor["scale"].as_f64().unwrap_or(1.0);
    let stage_is_logical = if monitors.iter().any(|monitor| scale(monitor) != 1.0) {
        ctx.bus.stage_is_logical()?
    } else {
        false
    };
    Ok(monitors
        .iter()
        .map(|monitor| {
            let width = rules::logical_width(
                model::number(monitor, "width"),
                scale(monitor),
                stage_is_logical,
            );
            (model::number(monitor, "index"), width)
        })
        .collect())
}

/// `wctl rules apply [<WINDOW>]`
///
/// The extension applies the rules it has loaded to every open window, or to
/// the one named, as it does to a new window. The rules files are read first,
/// as `test` reads them: a rules.json the extension refuses loads no rule, and
/// an apply would then report success while it does nothing.
fn apply(ctx: &mut Ctx, args: &[String]) -> Result<()> {
    let selector = if args.is_empty() {
        None
    } else {
        Some(selector::parse_exact(
            0,
            "Usage: wctl rules apply [<WINDOW>]",
            args,
        )?)
    };

    let loaded = loaded_files(order_of(None)?)?;

    let capabilities = ctx.bus.get_capabilities()?;
    if !capabilities.iter().any(|name| name == APPLY_CAPABILITY) {
        return Err(Fail::error(NO_APPLY_SUPPORT).with_code(EXIT_NO_EXTENSION));
    }
    files_the_extension_loads(&capabilities, loaded)?;

    // ApplyRules reads 0 as every open window, so the window ID 0, which no
    // window has, must not reach it.
    let id = match &selector {
        Some(selector) => match selector::lookup(ctx, selector)? {
            0 => return Err(not_found(0)),
            id => id,
        },
        None => 0,
    };
    let applied: u32 = ctx.bus.call("ApplyRules", &(id,))?;
    println!("{}", applied_line(id, applied));
    Ok(())
}

fn applied_line(id: u64, applied: u32) -> String {
    match (id, applied) {
        (0, 1) => "Applied the rules to 1 window".to_string(),
        (0, count) => format!("Applied the rules to {count} windows"),
        (id, 0) => format!(
            "No rule applied to window {id}: no rule matches it, or it opened a moment \
             ago and its own rule is still on the way"
        ),
        (id, _) => format!("Applied a rule to window {id}"),
    }
}

const SKIPPED_NO_SUCH_MONITOR: &str = "no such monitor";
const SKIPPED_FULLSCREEN: &str = "fullscreen";
const SKIPPED_HAS_PARENT: &str = "belongs to another window";

fn window_line(id: u64, wm_class: &str, title: &str) -> String {
    format!(
        "Window {id}  class={}  title={}",
        sanitize(wm_class),
        sanitize(title)
    )
}

/// A match value comes from a rules file, and a drop-in is written by another
/// program, so the two lines that print one go through `sanitize`: a newline
/// in a value would forge a line of the report.
fn matched_line(label: &str, index: usize, rule: &rules::Rule) -> String {
    sanitize(&format!(
        "Matched {}: {} -> {}",
        rule_name(label, index),
        describe_match(rule),
        describe_action_or_none(rule)
    ))
}

fn shadowed_line(label: &str, index: usize, rule: &rules::Rule) -> String {
    sanitize(&format!(
        "  {} also matches but is shadowed: {} -> {}",
        rule_name(label, index),
        describe_match(rule),
        describe_action_or_none(rule)
    ))
}

fn no_such_monitor_line(monitor: i32) -> String {
    format!("  monitor {monitor} does not exist; the extension skips the rest of this rule")
}

/// Dispatch the subcommand. Unknown ones are a usage error, and no subcommand
/// prints the usage line rather than defaulting to one of them.
///
/// The bus connection inside `ctx` is lazy, so `check`, `list` and `path` reach
/// their verdict without one.
pub fn rules(ctx: &mut Ctx, args: &[String]) -> Result<()> {
    let Some(subcommand) = args.first().map(String::as_str) else {
        return Err(Fail::error(USAGE));
    };
    let rest = &args[1..];
    match subcommand {
        "check" => check(rest),
        "list" => list(rest),
        "path" => path_command(rest),
        "add" => add(ctx, rest),
        "remove" => remove(ctx, rest),
        "test" => test(ctx, rest),
        "apply" => apply(ctx, rest),
        other => Err(Fail::error(format!(
            "Unknown rules subcommand: {other}. {USAGE}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_line_cannot_be_forged_by_a_title_or_a_class() {
        assert_eq!(
            window_line(
                7,
                "kitty\u{1b}]0;x\u{7}",
                "a\nMatched rule 0: forged\u{1b}[2J"
            ),
            "Window 7  class=kitty?]0;x?  title=a?Matched rule 0: forged?[2J"
        );
    }

    #[test]
    fn a_match_value_cannot_forge_a_line_of_the_test_report() {
        let forged = rules::compile_rule(
            &json!({"match": {"title": "a\n  would place at 0,0 1x1\u{1b}[2J"}, "tile": "left"}),
            0,
        )
        .expect("a valid rule");
        assert_eq!(
            matched_line(USER_LABEL, 0, &forged),
            "Matched rule 0: title=a?  would place at 0,0 1x1?[2J -> tile left"
        );
        assert_eq!(
            shadowed_line(USER_LABEL, 1, &forged),
            "  rule 1 also matches but is shadowed: title=a?  would place at 0,0 1x1?[2J -> tile left"
        );
    }

    #[test]
    fn refused_keys_names_each_key_the_extension_does_not_report() {
        let document = [
            json!({"match": {"class_prefix": "chrome-"}, "tile": "left"}),
            json!({"match": {"title_suffix": " - Mozilla"}, "tile": "right"}),
        ];
        let reported = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();

        assert_eq!(
            refused_keys(&reported(&["rules"]), &document),
            vec![NEWER_MATCH_KEYS[0].2, NEWER_MATCH_KEYS[1].2]
        );
        assert_eq!(
            refused_keys(&reported(&["rules", "rules-title-affix"]), &document),
            vec![NEWER_MATCH_KEYS[1].2]
        );
        assert!(refused_keys(
            &reported(&["rules", "rules-title-affix", "rules-class-prefix"]),
            &document
        )
        .is_empty());
        assert!(refused_keys(&reported(&["rules"]), &document[..0]).is_empty());
    }

    /// `overlay` is a rule key, so it counts at the top of a rule and not in
    /// `match`. A `false` value counts too: the extension refuses the key.
    #[test]
    fn refused_keys_names_the_overlay_rule_key() {
        let reported = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let overlay_warning = NEWER_RULE_KEYS[0].2;

        for value in [json!(true), json!(false)] {
            let document = [json!({"match": {"class": "a"}, "tile": "left", "overlay": value})];
            assert_eq!(
                refused_keys(&reported(&["rules"]), &document),
                vec![overlay_warning]
            );
            assert!(refused_keys(&reported(&["rules", "rules-overlay"]), &document).is_empty());
        }

        let in_match = [json!({"match": {"overlay": "a"}, "tile": "left"})];
        assert!(refused_keys(&reported(&["rules"]), &in_match).is_empty());

        let both = [json!({"match": {"class_prefix": "a"}, "overlay": true})];
        assert_eq!(
            refused_keys(&reported(&["rules"]), &both),
            vec![NEWER_MATCH_KEYS[1].2, overlay_warning]
        );
    }

    #[test]
    fn describe_match_names_the_min_width_last() {
        let rule = rules::compile_rule(
            &json!({"match": {"min_width": 3000, "class": "kitty"}, "tile": "left"}),
            0,
        )
        .expect("a valid rule");
        assert_eq!(describe_match(&rule), "class=kitty min_width=3000");
    }

    fn file(label: &str, document: Value) -> RuleFile {
        let compiled = rules::compile_rules(&document).expect("a valid file");
        RuleFile {
            label: label.to_string(),
            path: PathBuf::from(format!("/c/{label}")),
            raw: document.as_array().expect("an array").clone(),
            compiled,
        }
    }

    fn names(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    fn labels(files: &[RuleFile]) -> Vec<&str> {
        files.iter().map(|file| file.label.as_str()).collect()
    }

    fn loaded(files: Vec<RuleFile>, user_failure: Option<&str>) -> LoadedFiles {
        LoadedFiles {
            files,
            user_failure: user_failure.map(Fail::error),
        }
    }

    fn plain_file() -> Value {
        json!([{"match": {"class": "kitty"}, "tile": "left"}])
    }

    fn overlay_file() -> Value {
        json!([{"match": {"class": "kitty"}, "tile": "left", "overlay": true}])
    }

    /// Without rules-dropin only rules.json counts, so a rules.json that did
    /// not load is the error, although a drop-in loaded.
    #[test]
    fn extension_files_fail_on_a_broken_rules_json_without_rules_dropin() {
        let (warnings, files) = extension_files(
            &names(&["rules"]),
            loaded(vec![file("rules.d/a.json", plain_file())], Some("broken")),
        );
        assert_eq!(warnings, [NO_DROP_IN_SUPPORT]);
        let failure = files.err().expect("an error");
        assert_eq!(
            (failure.to_string(), failure.code()),
            ("broken".to_string(), 1)
        );

        let (warnings, files) = extension_files(
            &names(&["rules", "rules-dropin"]),
            loaded(vec![file("rules.d/a.json", plain_file())], Some("broken")),
        );
        assert!(warnings.is_empty());
        assert_eq!(labels(&files.expect("files")), ["rules.d/a.json"]);
    }

    /// The refused keys are checked with or without rules-dropin. A refused
    /// rules.json alone fails; any other refused file is left out.
    #[test]
    fn extension_files_check_the_refused_keys_of_every_file() {
        let (warnings, files) = extension_files(
            &names(&["rules", "rules-dropin"]),
            loaded(vec![file("rules.json", overlay_file())], None),
        );
        assert!(warnings.is_empty());
        let failure = files.err().expect("an error");
        assert_eq!(
            (failure.to_string(), failure.code()),
            (NEWER_RULE_KEYS[0].2.to_string(), EXIT_NO_EXTENSION)
        );

        let (warnings, files) = extension_files(
            &names(&["rules"]),
            loaded(
                vec![
                    file("rules.json", overlay_file()),
                    file("rules.d/a.json", plain_file()),
                ],
                None,
            ),
        );
        assert_eq!(warnings, [NO_DROP_IN_SUPPORT]);
        assert_eq!(files.err().expect("an error").code(), EXIT_NO_EXTENSION);

        let (warnings, files) = extension_files(
            &names(&["rules", "rules-dropin"]),
            loaded(
                vec![
                    file("rules.json", overlay_file()),
                    file("rules.d/a.json", plain_file()),
                    file("rules.d/b.json", overlay_file()),
                ],
                None,
            ),
        );
        assert_eq!(
            warnings,
            [
                format!("/c/rules.json: {}", NEWER_RULE_KEYS[0].2),
                format!("/c/rules.d/b.json: {}", NEWER_RULE_KEYS[0].2),
            ]
        );
        assert_eq!(labels(&files.expect("files")), ["rules.d/a.json"]);

        let (warnings, files) = extension_files(
            &names(&["rules", "rules-dropin", "rules-overlay"]),
            loaded(
                vec![
                    file("rules.json", overlay_file()),
                    file("rules.d/a.json", plain_file()),
                ],
                None,
            ),
        );
        assert!(warnings.is_empty());
        assert_eq!(
            labels(&files.expect("files")),
            ["rules.json", "rules.d/a.json"]
        );
    }

    /// A drop-in gets no refused-key warning; rules.json gets no rules.d one.
    #[test]
    fn write_warnings_name_refused_keys_for_rules_json_only() {
        let document = overlay_file();
        let document = document.as_array().expect("an array");
        assert_eq!(
            write_warnings(&names(&["rules"]), document, false),
            [NEWER_RULE_KEYS[0].2]
        );
        assert_eq!(
            write_warnings(&names(&["rules"]), document, true),
            [NO_DROP_IN_SUPPORT]
        );
        assert_eq!(
            write_warnings(&names(&[]), document, true),
            [NO_RULES_SUPPORT, NO_DROP_IN_SUPPORT]
        );
        assert!(write_warnings(&names(&["rules", "rules-dropin"]), document, true).is_empty());
    }

    #[test]
    fn no_rule_loaded_line_names_both_places() {
        assert_eq!(
            no_rule_loaded_line(Path::new("/c/rules.json")),
            "No rule is loaded from /c/rules.json or rules.d"
        );
    }

    #[test]
    fn rule_name_names_the_file_of_a_drop_in_rule_only() {
        assert_eq!(rule_name("rules.json", 2), "rule 2");
        assert_eq!(rule_name("rules.d/a.json", 2), "rule 2 of rules.d/a.json");
    }

    #[test]
    fn applied_line_names_the_count_or_the_window() {
        assert_eq!(applied_line(0, 0), "Applied the rules to 0 windows");
        assert_eq!(applied_line(0, 1), "Applied the rules to 1 window");
        assert_eq!(applied_line(0, 3), "Applied the rules to 3 windows");
        assert_eq!(
            applied_line(7, 0),
            "No rule applied to window 7: no rule matches it, or it opened a moment ago \
             and its own rule is still on the way"
        );
        assert_eq!(applied_line(7, 1), "Applied a rule to window 7");
    }

    /// `rules test` names no rectangle where rules.js changes the frame
    /// before a center rule reads it.
    #[test]
    fn frame_changes_first_for_a_center_rule_only() {
        let rule = |action: Value, monitor: Option<i64>| {
            let mut rule = json!({"match": {"class": "kitty"}});
            for (key, value) in action.as_object().unwrap() {
                rule[key] = value.clone();
            }
            if let Some(monitor) = monitor {
                rule["monitor"] = json!(monitor);
            }
            rules::compile_rule(&rule, 0).expect("a valid rule")
        };
        let center = |axis: &str, monitor| rule(json!({"center": axis}), monitor);
        let cases = [
            (center("both", None), true, 0, Some(FrameChange::Restore)),
            (
                center("horizontal", None),
                true,
                0,
                Some(FrameChange::Restore),
            ),
            (center("both", Some(1)), true, 0, Some(FrameChange::Restore)),
            (center("both", None), false, 0, None),
            (center("both", Some(1)), false, 0, None),
            (center("vertical", Some(1)), false, 1, None),
            (center("vertical", None), false, 1, None),
            (
                center("vertical", Some(1)),
                false,
                0,
                Some(FrameChange::MonitorMove),
            ),
            (
                center("horizontal", Some(0)),
                false,
                1,
                Some(FrameChange::MonitorMove),
            ),
            (rule(json!({"tile": "left"}), Some(1)), true, 0, None),
            (
                rule(json!({"place": ["0", "0", "50%", "50%"]}), None),
                true,
                0,
                None,
            ),
            (rule(json!({"workspace": 1}), Some(1)), true, 0, None),
        ];
        for (rule, maximized, window_monitor, expected) in cases {
            assert_eq!(
                frame_changes_first(&rule, maximized, window_monitor),
                expected,
                "{rule:?}, maximized {maximized}, on monitor {window_monitor}"
            );
        }
        assert_eq!(
            FrameChange::Restore.line(),
            "  the window is maximized; the extension would restore it and center the frame it has then"
        );
        assert_eq!(
            FrameChange::MonitorMove.line(),
            "  the extension would move the window to the monitor first and center the frame it has there"
        );
        assert_eq!(FrameChange::Restore.json(), "restored frame");
        assert_eq!(
            FrameChange::MonitorMove.json(),
            "frame after the monitor move"
        );
    }

    #[test]
    fn a_missing_rule_monitor_says_the_extension_skips_the_rule() {
        assert_eq!(
            no_such_monitor_line(1),
            "  monitor 1 does not exist; the extension skips the rest of this rule"
        );
        assert_eq!(SKIPPED_NO_SUCH_MONITOR, "no such monitor");
    }
}
