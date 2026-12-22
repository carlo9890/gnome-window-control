// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! Activation, focus and the window-state commands.

use crate::commands::{not_found, refused, report, take_flag};
use crate::fail::{Fail, Result, EXIT_NOT_FOUND};
use crate::model::{self, Ctx, Window};
use crate::selector::{self, Kind};

const ACTIVATE_USAGE: &str =
    "Usage: wctl activate <ID> [--no-animation] or wctl activate -t|-s|-c|-p <value>";

/// `activate` keeps the extension's first-match rule, so it has its own parser
/// instead of going through the unique-match selector resolver. A later option
/// overrides an earlier one.
pub fn activate(ctx: &mut Ctx, args: &[String]) -> Result<()> {
    let (no_animation, args) = take_flag(args, "--no-animation");
    let mut kind = None;
    let mut value = "";

    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let what = match arg.as_str() {
            "-t" => "a title",
            "-s" => "a substring",
            "-c" => "a WM class",
            "-p" => "a PID",
            other if other.starts_with('-') => {
                return Err(Fail::error(format!("Unknown option: {other}")))
            }
            id => {
                (kind, value) = (None, id);
                continue;
            }
        };
        let Some(argument) = args.next() else {
            return Err(Fail::error(format!(
                "Option {arg} requires {what} argument"
            )));
        };
        (kind, value) = (selector::kind_for_option(arg), argument);
    }

    if value.is_empty() {
        return Err(Fail::error(ACTIVATE_USAGE));
    }
    if no_animation && kind.is_some() {
        return Err(Fail::error("Option --no-animation requires a window ID"));
    }

    let ok = match kind {
        None => {
            let id = selector::validate_id(value)?;
            let method = if no_animation {
                "ActivateNoAnimation"
            } else {
                "Activate"
            };
            ctx.bus.call_bool(method, &(id,))?
        }
        Some(Kind::Title) => ctx.bus.call_bool("ActivateByTitle", &(value,))?,
        Some(Kind::Substring) => ctx.bus.call_bool("ActivateByTitleSubstring", &(value,))?,
        Some(Kind::Class) => ctx.bus.call_bool("ActivateByWmClass", &(value,))?,
        Some(Kind::Pid) => {
            let pid = selector::validate_pid(value)?;
            ctx.bus.call_bool("ActivateByPid", &(pid,))?
        }
    };

    report(ok, "Window activated", || {
        Fail::plain(format!("Window not found: {value}")).with_code(EXIT_NOT_FOUND)
    })
}

pub fn focus(ctx: &mut Ctx, args: &[String]) -> Result<()> {
    let selector = selector::parse_exact(0, "Usage: wctl focus <WINDOW>", args)?;
    let id = selector::lookup(ctx, &selector)?;
    let ok = ctx.bus.call_bool("Focus", &(id,))?;
    // The extension also answers false for a window mutter does not focus
    // because it is hidden.
    report(ok, "Window focused", || {
        refused(ctx, id, |_| {
            format!(
                "Window {id} is hidden (minimized or on another workspace); activate it instead"
            )
        })
    })
}

/// The state commands that take nothing but a window.
pub fn simple(ctx: &mut Ctx, method: &str, success: &str, args: &[String]) -> Result<()> {
    let usage = format!("Usage: wctl {} <WINDOW>", method.to_lowercase());
    let selector = selector::parse_exact(0, &usage, args)?;
    let id = selector::lookup(ctx, &selector)?;
    let ok = ctx.bus.call_bool(method, &(id,))?;
    report(ok, success, || not_found(id))
}

/// `minimize` and `unminimize`: a window, and optionally no animation.
pub fn minimizing(ctx: &mut Ctx, method: &str, success: &str, args: &[String]) -> Result<()> {
    let usage = format!(
        "Usage: wctl {} <WINDOW> [--no-animation]",
        method.to_lowercase()
    );
    let (no_animation, args) = take_flag(args, "--no-animation");
    let selector = selector::parse_exact(0, &usage, &args)?;
    let id = selector::lookup(ctx, &selector)?;
    let ok = if no_animation {
        ctx.bus.call_bool(&format!("{method}NoAnimation"), &(id,))?
    } else {
        ctx.bus.call_bool(method, &(id,))?
    };
    // The extension answers false for a missing window, and to a minimize also
    // for a window mutter does not let minimize.
    report(ok, success, || {
        if method != "Minimize" {
            return not_found(id);
        }
        refused(ctx, id, |_| format!("Window {id} cannot be minimized"))
    })
}

/// `above` and `sticky`: a window plus an on/off state.
pub fn boolean(
    ctx: &mut Ctx,
    method: &str,
    on_message: &str,
    off_message: &str,
    args: &[String],
) -> Result<()> {
    let name = method.trim_start_matches("Set").to_lowercase();
    let usage = format!("Usage: wctl {name} <WINDOW> on|off");
    let selector = selector::parse_exact(1, &usage, args)?;

    let state = match args[selector.shift].as_str() {
        "on" | "true" | "1" => true,
        "off" | "false" | "0" => false,
        _ => return Err(Fail::error("State must be 'on' or 'off'")),
    };
    let id = selector::lookup(ctx, &selector)?;

    let ok = ctx.bus.call_bool(method, &(id, state))?;
    let message = if state { on_message } else { off_message };
    report(ok, message, || {
        if method != "SetSticky" {
            return not_found(id);
        }
        refused(ctx, id, |window| sticky_refusal(window, id, state))
    })
}

/// Why SetSticky came back `false`.
///
/// The extension reads the state back, because mutter's unstick() is a no-op
/// for a window it holds on all workspaces for its own reason: with the GNOME
/// default workspaces-only-on-primary, every window on a secondary monitor.
/// "Window not found" for that would send the reader after a window that is
/// right there, so the state is read to tell the two apart.
fn sticky_refusal(window: &Window, id: u64, state: bool) -> String {
    if !state && model::flag(window, "is_on_all_workspaces") {
        return format!(
            "Window {id} is held on all workspaces by mutter, so sticky cannot be turned off. \
             That is every window on a secondary monitor while \
             workspaces-only-on-primary is set, which is the GNOME default."
        );
    }
    let wanted = if state { "on" } else { "off" };
    format!("Window {id} could not be set sticky {wanted}")
}
