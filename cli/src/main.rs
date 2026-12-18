// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! wctl - command-line client for the GNOME Window Control shell extension.
//!
//! Argument parsing is hand written. The CLI grammar is not the conventional
//! one an argument-parser library models: the `<WINDOW>` slot is either a
//! positional or an option pair (`-c kitty`) that shifts every later positional,
//! and the help text, usage strings and error wording are a frozen contract
//! that the live suites assert. A generated parser would have to be overridden
//! at each of those points, so there is nothing left for it to do.

mod commands;
mod dbus;
mod fail;
mod geometry;
mod help;
mod model;
mod rules;
mod selector;
mod table;

use std::time::Duration;

use commands::{completion, geometry as geom, query, rules as rules_cmd, state, wait, wsmon};
use dbus::DEFAULT_TIMEOUT_SECONDS;
use fail::{Fail, Result};
use model::Ctx;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The extension version this build expects the shell to have loaded.
///
/// `scripts/release.sh` refuses to run unless `cli/Cargo.toml` is `0.<N>.0`
/// where N is the `version-name` in the extension's `metadata.json`. That
/// makes wctl's MINOR version the extension version it was built against.
pub const EXPECTED_EXTENSION_VERSION: &str = env!("CARGO_PKG_VERSION_MINOR");

/// The oldest extension version this build still works with.
///
/// wctl works with every extension from this version up to
/// `EXPECTED_EXTENSION_VERSION`, and `wctl version --json` asserts that range
/// as `compatible`. A feature newer than this version is gated on a capability
/// name from `GetCapabilities`; only the maintainer raises this baseline.
pub const MIN_EXTENSION_VERSION: &str = "16";

/// Every command wctl dispatches, in the order the help text introduces them.
///
/// The help text and both completion scripts are authored by hand, so a unit
/// test cross-checks all three against this list, and
/// `tests/check-name-copies.sh` checks `docs/user-guide/wctl.md`. Adding a
/// command means adding it here.
pub const COMMANDS: [&str; 32] = [
    "list",
    "focused",
    "info",
    "workspaces",
    "monitors",
    "workarea",
    "activate",
    "focus",
    "wait",
    "move",
    "resize",
    "move-resize",
    "place",
    "tile",
    "center",
    "resolve-place",
    "rules",
    "workspace",
    "move-to-workspace",
    "move-to-monitor",
    "minimize",
    "unminimize",
    "maximize",
    "unmaximize",
    "fullscreen",
    "unfullscreen",
    "above",
    "sticky",
    "close",
    "version",
    "help",
    "completion",
];

/// Restore the default SIGPIPE disposition.
///
/// Rust ignores SIGPIPE at startup, so a write to a closed pipe returns EPIPE,
/// which print!/println! turn into a panic -- and this crate builds with
/// `panic = "abort"`, so the process dies on SIGABRT with a panic dump on
/// stderr. `wctl list --json | head` is an ordinary thing to type. Restoring
/// SIG_DFL lets the kernel terminate the process on the signal, as every other
/// CLI in a pipeline does.
fn restore_sigpipe() {
    // Safety: signal() with SIG_DFL for SIGPIPE is async-signal-safe and this
    // runs before any thread is spawned.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
}

fn main() {
    restore_sigpipe();
    // Not env::args(): it panics on an argument that is not UTF-8, and with
    // `panic = "abort"` that is a SIGABRT and a panic dump, not an error.
    let args: Result<Vec<String>> = std::env::args_os()
        .skip(1)
        .map(|arg| {
            arg.into_string()
                .map_err(|_| Fail::error("Arguments must be valid UTF-8"))
        })
        .collect();
    if let Err(failure) = args.and_then(|args| run(&args)) {
        std::process::exit(failure.report());
    }
}

/// Parse a whole number of seconds for the reply timeout.
///
/// `wait` has its own parser: its value feeds a millisecond D-Bus argument, so
/// it carries an overflow bound this one does not need.
fn timeout_seconds(token: &str, source: &str) -> Result<u64> {
    let seconds = if geometry::is_positive_integer(token) {
        token.parse::<u64>().ok()
    } else {
        None
    };
    seconds.ok_or_else(|| Fail::error(format!("{source} must be a positive number of seconds")))
}

/// The reply timeout from the environment, or the default.
///
/// An unset or empty `WCTL_TIMEOUT` means "use the default"; anything else is
/// parsed and a bad value is an error. Falling back to the default for a typo
/// would leave a script silently waiting 25 s on the path where the whole point
/// of setting it was not to.
fn timeout_from_env() -> Result<Duration> {
    let default = Duration::from_secs(DEFAULT_TIMEOUT_SECONDS);
    match std::env::var("WCTL_TIMEOUT") {
        Err(std::env::VarError::NotPresent) => Ok(default),
        Err(std::env::VarError::NotUnicode(_)) => Err(Fail::error(
            "WCTL_TIMEOUT must be a positive number of seconds",
        )),
        Ok(value) if value.is_empty() => Ok(default),
        Ok(value) => Ok(Duration::from_secs(timeout_seconds(
            &value,
            "WCTL_TIMEOUT",
        )?)),
    }
}

/// Take the options that must be settled before a bus connection exists, and
/// return them with the arguments that are left.
///
/// They sit before the command because the `<WINDOW>` slot already shifts every
/// positional after it; a global option that could appear anywhere would have
/// to be stripped by each command's own parser.
///
/// The FLAG is validated here, because a bad one the user typed is a usage
/// error whatever the command. `WCTL_TIMEOUT` is not: see `reply_timeout`.
fn global_options(args: &[String]) -> Result<(Option<Duration>, &[String])> {
    if args.first().map(String::as_str) == Some("--timeout") {
        let Some(value) = args.get(1) else {
            return Err(Fail::error("Option --timeout requires a value"));
        };
        let timeout = Duration::from_secs(timeout_seconds(value, "--timeout")?);
        return Ok((Some(timeout), &args[2..]));
    }
    Ok((None, args))
}

/// The reply timeout for a command that opens a bus connection.
///
/// `Bus` calls this when it opens a connection, not before dispatch, so a
/// stale or mistyped value cannot break a command that never opens one: the
/// `rules` subcommands that only read or write the file, and every usage
/// error, are reported as if the variable were unset. That
/// matters most for `wctl completion bash`: it is run from a shell rc file,
/// usually as `eval "$(wctl completion bash)"`, where an error would reach
/// every new shell and install no completion at all.
fn reply_timeout(flag: Option<Duration>) -> Result<Duration> {
    match flag {
        Some(timeout) => Ok(timeout),
        None => timeout_from_env(),
    }
}

fn run(args: &[String]) -> Result<()> {
    let (timeout_flag, args) = global_options(args)?;

    let Some(command) = args.first().map(String::as_str) else {
        print!("{}", help::text());
        return Ok(());
    };
    let rest = &args[1..];

    // Help, version and completion need no bus.
    match command {
        "help" | "--help" | "-h" => {
            print!("{}", help::text());
            return Ok(());
        }
        // The bare form must stay headless -- the guard tests pin that it
        // needs no bus. `version --json` asks the SHELL what it loaded, which
        // is the whole point of it, so that form falls through to the dispatch
        // below where a connection exists.
        "version" | "--version" | "-v" if rest.is_empty() => {
            println!("wctl {VERSION}");
            return Ok(());
        }
        "completion" => return completion::completion(rest),
        _ => {}
    }

    let mut ctx = Ctx::new(timeout_flag);
    match command {
        "list" => query::list(&mut ctx, rest),
        "focused" => query::focused(&mut ctx, rest),
        "info" => query::info(&mut ctx, rest),
        "workspaces" => query::workspaces(&mut ctx, rest),
        "monitors" => query::monitors(&mut ctx, rest),
        "workarea" => query::workarea(&mut ctx, rest),
        "version" | "--version" | "-v" => query::version(&mut ctx, rest),

        "activate" => state::activate(&mut ctx, rest),
        "focus" => state::focus(&mut ctx, rest),
        "wait" => wait::wait(&mut ctx, rest),

        "move" => geom::move_window(&mut ctx, rest),
        "resize" => geom::resize(&mut ctx, rest),
        "move-resize" => geom::move_resize(&mut ctx, rest),
        "place" => geom::place(&mut ctx, rest),
        "tile" => geom::tile(&mut ctx, rest),
        "center" => geom::center(&mut ctx, rest),
        "resolve-place" => geom::resolve_place(&mut ctx, rest),

        // The bus connection in Ctx is lazy, so every rules subcommand but
        // `test` still reaches its verdict without one -- asserted by the
        // guard tests against an unreachable address. `add` and `remove` try
        // it after writing, for a warning that an unreachable bus silences.
        "rules" => rules_cmd::rules(&mut ctx, rest),

        "workspace" => wsmon::workspace(&mut ctx, rest),
        "move-to-workspace" => wsmon::move_to_workspace(&mut ctx, rest),
        "move-to-monitor" => wsmon::move_to_monitor(&mut ctx, rest),

        "minimize" => state::minimizing(&mut ctx, "Minimize", "Window minimized", rest),
        "unminimize" => state::minimizing(&mut ctx, "Unminimize", "Window unminimized", rest),
        "maximize" => state::simple(&mut ctx, "Maximize", "Window maximized", rest),
        "unmaximize" => state::simple(&mut ctx, "Unmaximize", "Window unmaximized", rest),
        "fullscreen" => state::simple(&mut ctx, "Fullscreen", "Window fullscreened", rest),
        "unfullscreen" => state::simple(&mut ctx, "Unfullscreen", "Window unfullscreened", rest),
        "close" => state::simple(&mut ctx, "Close", "Window closed", rest),
        "above" => state::boolean(
            &mut ctx,
            "SetAbove",
            "Window set to always-on-top",
            "Window removed from always-on-top",
            rest,
        ),
        "sticky" => state::boolean(
            &mut ctx,
            "SetSticky",
            "Window set to all workspaces",
            "Window removed from all workspaces",
            rest,
        ),

        other => Err(Fail::error(format!(
            "Unknown command: {other}. Run 'wctl help' for usage."
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bash_completion_lists_every_command_in_order() {
        let line = completion::BASH
            .lines()
            .find(|line| line.trim_start().starts_with("local commands=\""))
            .expect("bash completion declares a command list");
        let listed = line
            .split_once('"')
            .and_then(|(_, rest)| rest.split_once('"'))
            .map(|(commands, _)| commands)
            .expect("command list is quoted");
        assert_eq!(listed, COMMANDS.join(" "));
    }

    #[test]
    fn zsh_completion_describes_every_command() {
        let script = completion::ZSH;
        for command in COMMANDS {
            assert!(
                script.contains(&format!("'{command}:")),
                "zsh completion is missing {command}"
            );
        }
    }

    #[test]
    fn zsh_completion_replaces_every_character_the_table_replaces() {
        // Below U+00A0 the table replaces control characters only, which the
        // script leaves to [[:cntrl:]]. It lists every other one by its
        // UTF-8 bytes.
        let listed = completion::ZSH
            .lines()
            .find_map(|line| line.trim_start().strip_prefix("local unsafe=$'"))
            .and_then(|sequences| sequences.strip_suffix('\''))
            .expect("zsh completion declares the unsafe sequences");
        let replaced: Vec<String> = ('\u{a0}'..=char::MAX)
            .filter(|c| table::sanitize(&c.to_string()) == "?")
            .map(|c| {
                c.to_string()
                    .bytes()
                    .map(|byte| format!("\\x{byte:02x}"))
                    .collect()
            })
            .collect();
        assert_eq!(listed, replaced.join("|"));
    }

    #[test]
    fn help_documents_every_command() {
        let help = help::text();
        for command in COMMANDS {
            // A synopsis line: four spaces, then the command as a whole word.
            // A bare substring would let "focus" pass on "focused" and
            // "resize" on "move-resize".
            let synopsis = help.lines().any(|line| {
                line.strip_prefix("    ").is_some_and(|rest| {
                    rest.strip_prefix(command)
                        .is_some_and(|after| after.is_empty() || after.starts_with(' '))
                })
            });
            assert!(synopsis, "help text has no synopsis line for {command}");
        }
    }

    #[test]
    fn help_carries_its_sections_and_version() {
        let help = help::text();
        for section in [
            "USAGE:",
            "GLOBAL OPTIONS:",
            "WINDOW SELECTOR:",
            "LISTING COMMANDS:",
            "ACTIVATION COMMANDS:",
            "INFO COMMANDS:",
            "GEOMETRY COMMANDS:",
            "TILING & POSITIONING:",
            "WORKSPACE & MONITOR COMMANDS:",
            "STATE COMMANDS:",
            "EXAMPLES:",
            "SHELL COMPLETION:",
            "EXIT CODES:",
            "ENVIRONMENT:",
        ] {
            assert!(help.contains(section), "help text is missing {section}");
        }
        assert!(help.starts_with(&format!("wctl {VERSION} - Window Control CLI")));
        assert!(
            !help.contains("{VERSION}"),
            "version placeholder was left in"
        );
    }
}
