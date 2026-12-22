// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! The commands, grouped the way `wctl help` groups them.

pub mod completion;
pub mod geometry;
pub mod query;
pub mod rules;
pub mod state;
pub mod wait;
pub mod wsmon;

use std::io::IsTerminal;

use serde_json::Value;

use crate::fail::{Fail, Result, EXIT_NOT_FOUND, EXIT_REFUSED};
use crate::geometry::Rect;
use crate::model::{self, Ctx, Window};
use crate::table;

const BOLD: &str = "\x1b[1m";
const RESET: &str = "\x1b[0m";

/// Print a table, emboldening the header line when stdout is a terminal.
pub fn print_table(rows: &[Vec<String>]) {
    let rendered = table::render(rows);
    if !std::io::stdout().is_terminal() {
        print!("{rendered}");
        return;
    }
    let mut lines = rendered.lines();
    if let Some(header) = lines.next() {
        println!("{BOLD}{header}{RESET}");
    }
    for line in lines {
        println!("{line}");
    }
}

/// The header row of a table.
pub fn header(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| name.to_string()).collect()
}

/// Report the result of a boolean D-Bus action.
///
/// The extension answers `false` for a window it cannot find, so the failure
/// message goes to stdout, the shape the suites assert. The caller supplies the
/// `Fail`, because it knows which `EXIT_*` code the refusal deserves. It is a
/// closure, because a caller may have to ask the extension why it refused, and
/// the success path must not pay for that call.
pub fn report(ok: bool, success: &str, failure: impl FnOnce() -> Fail) -> Result<()> {
    if ok {
        println!("{success}");
        Ok(())
    } else {
        Err(failure())
    }
}

pub fn rect_json(rect: Rect) -> Value {
    serde_json::json!({
        "x": rect.x,
        "y": rect.y,
        "width": rect.width,
        "height": rect.height,
    })
}

/// Parse a workspace or monitor index: a non-negative integer an i32 can
/// hold. `label` is "Workspace" or "Monitor" and names the index in the
/// message the suites pin.
pub fn index(token: &str, label: &str) -> Result<i32> {
    crate::selector::parse_digits(token)
        .ok_or_else(|| Fail::error(format!("{label} index must be a number")))
}

/// Seconds the client waits beyond the extension's own timeout, as a guard
/// against a shell that never replies at all.
pub const CLIENT_GRACE_SECONDS: u64 = 5;

/// Every option of any command that takes a value.
const VALUE_OPTIONS: [&str; 14] = [
    "-c",
    "-t",
    "-s",
    "-p",
    "--title-prefix",
    "--title-suffix",
    "--class-prefix",
    "--class",
    "--workspace",
    "--monitor",
    "--timeout",
    "--min-width",
    "--at",
    "--file",
];

/// The arguments one word at a time: an option of `VALUE_OPTIONS` with its
/// value, or a single argument. A value is so never read as an option name: a
/// window whose title is literally `--json` is addressable with `-t --json`.
pub fn words(mut args: &[String]) -> impl Iterator<Item = &[String]> {
    std::iter::from_fn(move || {
        let takes_value = VALUE_OPTIONS.contains(&args.first()?.as_str());
        let (word, rest) = args.split_at(args.len().min(1 + usize::from(takes_value)));
        args = rest;
        Some(word)
    })
}

/// Split one flag that may appear anywhere out of an argument list.
///
/// The `<WINDOW>` slot shifts every positional after it, so a flag has to be
/// removed before the selector is parsed; it is accepted on either side of the
/// selector.
pub fn take_flag(args: &[String], flag: &str) -> (bool, Vec<String>) {
    let (flags, rest): (Vec<_>, Vec<_>) = words(args).partition(|word| word[0] == flag);
    (!flags.is_empty(), rest.concat())
}

/// The monitor documents `ListMonitors` reports.
pub fn monitor_list(ctx: &mut Ctx) -> Result<Vec<serde_json::Value>> {
    let json = ctx.bus.call_json("ListMonitors")?;
    model::parse_array(&json, "monitor list")
}

/// Index of the primary monitor.
///
/// `place` and `tile` resolve against the monitor their window is on. The
/// commands that take no window default to the PRIMARY monitor rather than
/// monitor 0, which is not necessarily the same one.
pub fn primary_monitor(ctx: &mut Ctx) -> Result<i32> {
    monitor_list(ctx)?
        .iter()
        .find(|monitor| model::flag(monitor, "is_primary"))
        .map(|monitor| model::number(monitor, "index") as i32)
        .ok_or_else(|| {
            Fail::error("No primary monitor reported; name a monitor index (see wctl monitors)")
        })
}

/// The workarea of one monitor, or None when the shell has no such monitor.
///
/// `GetWorkarea` answers (-1, -1, -1, -1) for an index that does not exist.
/// Passed through, that sentinel is a negative rectangle every caller would
/// have to recognise for itself, and the arithmetic built on it produces
/// nonsense rather than an error.
pub fn workarea_if_present(ctx: &mut Ctx, index: i32) -> Result<Option<Rect>> {
    let rect = ctx.bus.get_workarea(index)?;
    Ok((rect.2 >= 0 && rect.3 >= 0).then(|| Rect::from(rect)))
}

/// The workarea of one monitor. A monitor that does not exist is reported as
/// EXIT_NOT_FOUND, distinguishable from a call that failed, which is what a
/// script probing "is there a second monitor?" needs.
pub fn workarea_of(ctx: &mut Ctx, index: i32) -> Result<Rect> {
    workarea_if_present(ctx, index)?
        .ok_or_else(|| Fail::error(format!("No such monitor: {index}")).with_code(EXIT_NOT_FOUND))
}

pub fn not_found(id: u64) -> Fail {
    Fail::plain(format!("Window not found: {id}")).with_code(EXIT_NOT_FOUND)
}

/// Why an action on a window came back `false`: the window is gone, or the
/// shell refused, for the reason `refusal` gives for the window as it is now.
pub fn refused(ctx: &mut Ctx, id: u64, refusal: impl FnOnce(&Window) -> String) -> Fail {
    ctx.invalidate_windows();
    match ctx.window_by_id(id) {
        Ok(window) => Fail::plain(refusal(&window)).with_code(EXIT_REFUSED),
        Err(failure) => failure,
    }
}

/// Parse the lone optional `--json` flag shared by several commands.
pub fn parse_json_flag(args: &[String]) -> Result<bool> {
    let mut json = false;
    for arg in args {
        match arg.as_str() {
            "--json" => json = true,
            other if other.starts_with('-') => {
                return Err(Fail::error(format!("Unknown option: {other}")))
            }
            other => return Err(Fail::error(format!("Unexpected argument: {other}"))),
        }
    }
    Ok(json)
}

/// Render a JSON scalar the way `jq -r` renders it, for table cells.
pub fn cell(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => "null".to_string(),
        Some(other) => other.to_string(),
    }
}
