// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! Argument-validation tests that run the real binary.
//!
//! Every case here must fail before wctl opens the session bus, so the suite is
//! headless: it points DBUS_SESSION_BUS_ADDRESS at a socket that does not
//! exist, and any case that reached the bus would report a connection error
//! instead of the expected message.

mod common;

use std::process::Command;

use common::{expect_die, expect_not, expect_ok, scratch_dir, wctl, wctl_env, NO_BUS, WCTL};

#[test]
fn global_timeout_guards() {
    expect_die("Option --timeout requires an argument", &["--timeout"]);
    for value in ["abc", "0", "-5", "2.5", ""] {
        expect_die(
            "--timeout must be a positive number of seconds",
            &["--timeout", value, "list"],
        );
    }

    // The flag must be settled before the bus is touched, like every other
    // argument guard here.
    let (out, code) = wctl(&["--timeout", "2", "help"]);
    assert_eq!(
        code, 0,
        "--timeout should be accepted before a command: {out}"
    );
    assert!(out.contains("Window Control CLI"));
}

/// A bad WCTL_TIMEOUT must not break a command that never opens a connection.
///
/// `wctl completion bash` is the one that matters: it is run from a shell rc
/// file, so an error there reaches every new shell and installs no completion.
#[test]
fn wctl_timeout_is_only_read_when_a_connection_is_needed() {
    for args in [
        vec!["help"],
        vec!["--version"],
        vec!["version"],
        vec!["completion", "bash"],
        vec!["completion", "zsh"],
    ] {
        let (out, code) = wctl_env(&args, Some("abc"));
        assert_eq!(code, 0, "wctl {args:?} with a bad WCTL_TIMEOUT: {out}");
        // Not "contains WCTL_TIMEOUT": `help` documents the variable, so the
        // name appears in perfectly good output. The error text is the signal.
        assert!(
            !out.contains("WCTL_TIMEOUT must be"),
            "wctl {args:?} should not validate WCTL_TIMEOUT, printed: {out}"
        );
    }

    // The rules file commands open no connection either, and a usage error is
    // reported before one would be.
    let dir = scratch_dir("timeout-rules");
    let file = dir.join("rules.json");
    std::fs::write(&file, "[]").expect("rules file");
    let path = file.to_str().unwrap();
    for args in [
        vec!["rules", "check", "--file", path],
        vec!["rules", "list", "--file", path],
        vec!["rules", "path", "--file", path],
    ] {
        let (out, code) = wctl_env(&args, Some("abc"));
        assert_eq!(code, 0, "wctl {args:?} with a bad WCTL_TIMEOUT: {out}");
        assert!(!out.contains("WCTL_TIMEOUT must be"), "printed: {out}");
    }
    std::fs::remove_dir_all(&dir).ok();
    let (out, _) = wctl_env(&["move", "abc", "1", "2"], Some("abc"));
    assert!(out.contains("Window ID must be a number"), "printed: {out}");

    // An explicit flag is a usage error whatever the command, because the user
    // typed it for this invocation.
    expect_die(
        "--timeout must be a positive number of seconds",
        &["--timeout", "abc", "help"],
    );
}

/// Under `--json` a failed call is a document, but a bad WCTL_TIMEOUT is a
/// usage error, whatever the selector form: no document reports it.
#[test]
fn a_bad_wctl_timeout_is_no_json_document() {
    for args in [
        vec!["version", "--json"],
        vec!["tile", "42", "left", "--json"],
        vec!["place", "42", "0", "0", "50%", "100%", "--json"],
        vec!["center", "42", "--json"],
    ] {
        let (out, code) = wctl_env(&args, Some("abc"));
        assert_eq!(code, 1, "wctl {args:?} with a bad WCTL_TIMEOUT: {out}");
        assert!(
            out.contains("WCTL_TIMEOUT must be") && !out.starts_with('{'),
            "wctl {args:?} printed: {out}"
        );
    }
}

#[test]
fn wctl_timeout_environment_guards() {
    for (value, command) in [
        ("abc", "list"),
        ("0", "list"),
        ("2.5", "list"),
        ("abc", "wait"),
    ] {
        let args: &[&str] = if command == "wait" {
            &["wait", "-c", "x"]
        } else {
            &["list"]
        };
        let (out, code) = wctl_env(args, Some(value));
        assert_ne!(code, 0, "WCTL_TIMEOUT={value} should fail, printed: {out}");
        assert!(
            out.contains("WCTL_TIMEOUT must be a positive number of seconds"),
            "WCTL_TIMEOUT={value} printed: {out}"
        );
    }

    // Empty means "unset", so it must not be an error -- it reaches the bus and
    // fails there instead.
    let (out, _) = wctl_env(&["list"], Some(""));
    assert!(
        !out.contains("WCTL_TIMEOUT must be"),
        "an empty WCTL_TIMEOUT should mean unset, printed: {out}"
    );

    // The flag wins over the variable, and is validated the same way.
    let (out, _) = wctl_env(&["--timeout", "abc", "list"], Some("5"));
    assert!(
        out.contains("--timeout must be a positive number of seconds"),
        "printed: {out}"
    );
}

#[test]
fn geometry_argument_guards() {
    expect_die("Window ID must be a number", &["move", "abc", "1", "2"]);
    expect_die("X coordinate must be a number", &["move", "123", "x", "2"]);
    expect_die("Y coordinate must be a number", &["move", "123", "1", "y"]);
    expect_die(
        "Width must be a positive number",
        &["resize", "123", "-5", "100"],
    );
    expect_die(
        "Height must be a positive number",
        &["resize", "123", "100", "-5"],
    );
    // Zero is not a positive extent.
    expect_die(
        "Width must be a positive number",
        &["resize", "123", "0", "100"],
    );
    expect_die(
        "Height must be a positive number",
        &["resize", "123", "100", "0"],
    );
    expect_die(
        "Width must be a positive number",
        &["move-resize", "123", "0", "0", "0", "100"],
    );
    expect_die(
        "Width must be a positive number",
        &["move-resize", "123", "0", "0", "abc", "100"],
    );
    expect_die("Invalid axis", &["center", "123", "diagonal"]);
}

/// A position or a size past the frame limit of tests/vectors/rules-spec.json
/// is refused, up to the int32 bounds, where mutter's arithmetic overflows,
/// and beyond them. The limit itself goes on to the bus.
#[test]
fn geometry_arguments_are_bounded_to_the_frame_limit() {
    let x_range = "X coordinate must be from -1000000 to 1000000";
    let y_range = "Y coordinate must be from -1000000 to 1000000";
    for bad in [
        "1000001",
        "-1000001",
        "2147483647",
        "-2147483648",
        "9999999999",
    ] {
        expect_die(x_range, &["move", "123", bad, "0"]);
        expect_die(y_range, &["move", "123", "0", bad]);
        expect_die(x_range, &["move-resize", "123", bad, "0", "100", "100"]);
        expect_die(y_range, &["move-resize", "123", "0", bad, "100", "100"]);
    }
    for bad in ["1000001", "2147483647", "9999999999"] {
        expect_die(
            "Width must be at most 1000000",
            &["resize", "123", bad, "100"],
        );
        expect_die(
            "Height must be at most 1000000",
            &["resize", "123", "100", bad],
        );
        expect_die(
            "Width must be at most 1000000",
            &["move-resize", "123", "0", "0", bad, "100"],
        );
        expect_die(
            "Height must be at most 1000000",
            &["move-resize", "123", "0", "0", "100", bad],
        );
    }

    let reaches_the_bus = "Cannot connect to the session bus";
    expect_die(reaches_the_bus, &["move", "123", "1000000", "-1000000"]);
    expect_die(reaches_the_bus, &["resize", "123", "1000000", "1000000"]);
    expect_die(
        reaches_the_bus,
        &[
            "move-resize",
            "123",
            "-1000000",
            "1000000",
            "1000000",
            "1000000",
        ],
    );
}

#[test]
fn state_argument_guards() {
    expect_die("State must be 'on' or 'off'", &["above", "123", "maybe"]);
    expect_die("State must be 'on' or 'off'", &["sticky", "123", "maybe"]);
}

#[test]
fn every_window_taking_command_rejects_a_non_numeric_id() {
    expect_die("Window ID must be a number", &["focus", "abc"]);
    expect_die("Window ID must be a number", &["info", "abc"]);
    // A negative number is a bad ID, not an unknown option: the wording is a
    // contract (docs/decisions/0009-the-wctl-argument-parser-and-completion-scripts-are-written-by-hand.md).
    expect_die("Window ID must be a number", &["focus", "-1"]);
    expect_die("Window ID must be a number", &["minimize", "-1"]);
    expect_die("Window ID must be a number", &["tile", "abc", "center"]);
    expect_die("Window ID must be a number", &["center", "abc"]);
    expect_die(
        "Window ID must be a number",
        &["place", "abc", "left", "top", "50%", "100%"],
    );
    expect_die("Window ID must be a number", &["above", "abc", "on"]);
}

#[test]
fn usage_guards_fire_before_any_bus_call() {
    expect_die("Usage: wctl move", &["move", "123"]);
    expect_die("Usage: wctl center", &["center"]);
    expect_die("Usage: wctl tile", &["tile"]);
    expect_die("Usage: wctl tile", &["tile", "123"]);
    // A selector option occupies two arguments, so the count check still has to
    // happen before the bus call.
    expect_die("Usage: wctl tile", &["tile", "-c", "kitty"]);
    expect_die("Usage: wctl move", &["move", "-s", "Doc", "100"]);
    expect_die("Usage: wctl above", &["above", "focused"]);
    expect_die(
        "Usage: wctl place",
        &["place", "focused", "left", "top", "50%"],
    );
    expect_die(
        "Usage: wctl place",
        &["place", "123", "left", "top", "50%", "100%", "extra"],
    );
    expect_die("Usage: wctl info", &["info"]);

    // move/resize/move-resize take no flags, so anything past their arguments
    // is a mistake -- most likely a --json or --settled copied from the
    // neighbouring commands.
    expect_die("Usage: wctl move", &["move", "123", "0", "0", "--json"]);
    expect_die("Usage: wctl move", &["move", "123", "0", "0", "extra"]);
    expect_die(
        "Usage: wctl resize",
        &["resize", "123", "800", "600", "--settled"],
    );
    expect_die(
        "Usage: wctl move-resize",
        &["move-resize", "123", "0", "0", "800", "600", "--json"],
    );
    // The excess-argument check runs against the parsed selector shift, so it
    // is headless even for an option selector -- which would otherwise cost a
    // ListDetailed before reporting the typo.
    expect_die(
        "Usage: wctl move",
        &["move", "-c", "kitty", "0", "0", "extra"],
    );
    expect_die("Usage: wctl tile", &["tile", "123", "left", "extra"]);
    expect_die("Usage: wctl center", &["center", "123", "both", "extra"]);
    expect_die(
        "Usage: wctl place",
        &["place", "-t", "Doc", "left", "top", "50%", "100%", "extra"],
    );

    // --json is stripped before the selector runs, so the count check still
    // sees the real positionals on either side of it.
    expect_die(
        "Usage: wctl place",
        &[
            "place", "123", "left", "top", "50%", "100%", "extra", "--json",
        ],
    );
    expect_die("Usage: wctl place", &["place", "--json", "123", "left"]);

    expect_die("Usage: wctl resolve-place", &["resolve-place"]);
    expect_die(
        "Usage: wctl resolve-place",
        &["resolve-place", "center", "top", "50%"],
    );
    expect_die(
        "Usage: wctl resolve-place",
        &["resolve-place", "center", "top", "50%", "100%", "extra"],
    );
    expect_die(
        "Option --monitor requires an argument",
        &["resolve-place", "center", "top", "50%", "100%", "--monitor"],
    );
    expect_die(
        "Monitor index must be a number",
        &[
            "resolve-place",
            "--monitor",
            "abc",
            "center",
            "top",
            "50%",
            "100%",
        ],
    );
    expect_die(
        "Unknown option: --bogus",
        &["resolve-place", "--bogus", "center", "top", "50%", "100%"],
    );
}

/// A value error after an option or `focused` selector is a usage error like
/// any other, so it must be reported before the selector is looked up -- with
/// the bus unreachable, reaching it would print the not-running hint instead.
#[test]
fn value_guards_fire_before_the_selector_is_looked_up() {
    expect_die("Invalid position", &["tile", "-c", "kitty", "nowhere"]);
    expect_die("Invalid axis", &["center", "focused", "sideways"]);
    expect_die(
        "State must be 'on' or 'off'",
        &["above", "-c", "kitty", "maybe"],
    );
    expect_die(
        "X coordinate must be a number",
        &["move", "focused", "abc", "0"],
    );
    expect_die(
        "Width must be a positive number",
        &["resize", "-t", "Doc", "0", "1"],
    );
    expect_die(
        "X coordinate must be from -1000000 to 1000000",
        &["move", "focused", "2147483647", "2147483647"],
    );
    expect_die(
        "Width must be at most 1000000",
        &["resize", "-c", "kitty", "2147483647", "2147483647"],
    );
    expect_die(
        "Workspace index must be a number",
        &["move-to-workspace", "-s", "Doc", "abc"],
    );
    expect_die(
        "Monitor index must be a number",
        &["move-to-monitor", "focused", "-1"],
    );
    expect_die(
        "Unexpected argument: extra",
        &["info", "-c", "kitty", "extra"],
    );
}

/// Every window-taking command refuses an argument it would otherwise ignore.
#[test]
fn stray_arguments_are_refused_everywhere() {
    expect_die(
        "Usage: wctl move-to-workspace",
        &["move-to-workspace", "123", "2", "3"],
    );
    expect_die(
        "Usage: wctl move-to-monitor",
        &["move-to-monitor", "123", "0", "x"],
    );
    expect_die("Usage: wctl above", &["above", "123", "on", "--json"]);
    expect_die("Usage: wctl sticky", &["sticky", "123", "off", "extra"]);
    expect_die("Usage: wctl minimize", &["minimize", "123", "junk"]);
    expect_die(
        "Usage: wctl minimize <WINDOW> [--no-animation]",
        &["minimize", "--no-animation"],
    );
    expect_die(
        "Usage: wctl unminimize <WINDOW> [--no-animation]",
        &["unminimize", "123", "--no-animation", "junk"],
    );
    expect_die(
        "Unknown option: --instant",
        &["minimize", "--instant", "123"],
    );
    expect_die("Usage: wctl focus", &["focus", "focused", "junk"]);
    expect_die("Usage: wctl close", &["close", "-c", "kitty", "now"]);
    expect_die("Usage: wctl workspace", &["workspace", "1", "2"]);
    expect_die("Unexpected argument: zsh", &["completion", "bash", "zsh"]);
}

/// A bad place token is a usage error, reported before the workarea is
/// fetched: with the bus unreachable, reaching it would print the connect
/// error instead.
#[test]
fn place_tokens_are_checked_before_any_bus_call() {
    let cases = [
        (
            ["sideways", "0", "50%", "50%"],
            "Invalid X position: sideways. Use a number or left|center|right",
        ),
        (
            ["0", "left", "50%", "50%"],
            "Invalid Y position: left. Use a number or top|center|bottom",
        ),
        (
            ["0", "0", "bogus", "50%"],
            "Invalid WIDTH: bogus. Use a positive number or percentage like 50%",
        ),
        (
            ["0", "0", "50%", "-5"],
            "Invalid HEIGHT: -5. Use a positive number or percentage like 50%",
        ),
        (
            ["0", "0", "0%", "50%"],
            "WIDTH percentage resolves to 0 pixels: 0%",
        ),
        // One past the frame limit of tests/vectors/rules-spec.json, and the
        // int32 bounds, where mutter's arithmetic overflows.
        (
            ["1000001", "0", "50%", "50%"],
            "Invalid X position: 1000001. Use a number or left|center|right",
        ),
        (
            ["0", "-2147483648", "50%", "50%"],
            "Invalid Y position: -2147483648. Use a number or top|center|bottom",
        ),
        (
            ["0", "0", "1000001", "50%"],
            "Invalid WIDTH: 1000001. Use a positive number or percentage like 50%",
        ),
        (
            ["0", "0", "50%", "2147483647"],
            "Invalid HEIGHT: 2147483647. Use a positive number or percentage like 50%",
        ),
    ];
    for (tokens, message) in cases {
        for command in [
            ["place", "123"].as_slice(),
            ["place", "-c", "kitty"].as_slice(),
            ["resolve-place"].as_slice(),
        ] {
            let args = [command, tokens.as_slice()].concat();
            let (out, code) = wctl(&args);
            assert_eq!(code, 1, "wctl {args:?} printed: {out}");
            assert!(
                out.contains(message) && !out.contains("connect"),
                "wctl {args:?} should print {message:?}, printed: {out}"
            );
        }
    }
}

/// A session bus that cannot be reached is exit 5, like a bus with nobody
/// serving the interface, but the message points at the bus address.
#[test]
fn an_unreachable_bus_names_the_session_bus() {
    let (out, code) = wctl(&["list"]);
    assert_eq!(code, 5, "wctl list printed: {out}");
    assert!(
        out.contains("Cannot connect to the session bus")
            && out.contains("DBUS_SESSION_BUS_ADDRESS")
            && !out.contains("extension is not running"),
        "wctl list printed: {out}"
    );
}

/// A window titled `--json` is still addressable: the output flags are taken
/// from the argument list, but never out of a selector's value slot.
#[test]
fn output_flags_are_not_taken_from_a_selector_value() {
    // Each parses in full and goes on to the bus. A flag taken out of the
    // value slot would leave a usage error or "Option -t requires an
    // argument" instead, before any connection.
    let reaches_the_bus = "Cannot connect to the session bus";
    expect_die(reaches_the_bus, &["tile", "-t", "--json", "left"]);
    expect_die(
        reaches_the_bus,
        &["place", "-s", "--settled", "0", "0", "100", "100"],
    );
    expect_die(reaches_the_bus, &["info", "-t", "--json"]);
    expect_die(reaches_the_bus, &["center", "--json", "-c", "--settled"]);
}

#[test]
fn selector_option_guards() {
    expect_die("Unknown option: -x", &["tile", "-x", "left"]);
    expect_die("Option -c requires an argument", &["tile", "-c"]);
    expect_die("PID must be a number", &["tile", "-p", "abc", "left"]);
    // An empty substring matches every window, so with one window open it
    // would close that one.
    expect_die("Substring must not be empty", &["close", "-s", ""]);
}

#[test]
fn workspace_and_monitor_guards() {
    expect_die("Usage: wctl workspace", &["workspace"]);
    expect_die("Workspace index must be a number", &["workspace", "abc"]);
    expect_die(
        "Usage: wctl move-to-workspace",
        &["move-to-workspace", "123"],
    );
    expect_die(
        "Workspace index must be a number",
        &["move-to-workspace", "123", "abc"],
    );
    expect_die("Usage: wctl move-to-monitor", &["move-to-monitor"]);
    expect_die(
        "Monitor index must be a number",
        &["move-to-monitor", "123", "-1"],
    );

    expect_die("Monitor index must be a number", &["workarea", "abc"]);
    expect_die("Unknown option: --bogus", &["workarea", "--bogus"]);
    // A leading dash is an option everywhere in this CLI, so a negative index
    // is reported as one rather than as a bad number. No monitor index is
    // negative, and special-casing it would be the only place a positional
    // could start with a dash.
    expect_die("Unknown option: -1", &["workarea", "-1"]);
    expect_die("Unexpected argument: 1", &["workarea", "0", "1"]);
}

#[test]
fn wait_guards() {
    // A PID the extension would refuse, or one that can never match, is a
    // usage error here rather than an InvalidArgs reply or a full timeout.
    expect_die("PID must be a number", &["wait", "-p", "0"]);
    expect_die("PID must be a number", &["wait", "-p", "99999999999"]);
    expect_die("Substring must not be empty", &["wait", "-s", ""]);
    expect_die("Class must not be empty", &["wait", "-c", ""]);
    expect_die("Title must not be empty", &["wait", "-t", ""]);
    expect_die("Class must not be empty", &["info", "-c", ""]);
    expect_die(
        "-c requires a value; an empty one would match only a window whose class is the empty string",
        &["rules", "add", "-c", "", "tile", "left"],
    );
    expect_die(
        "-t requires a value; an empty one would match only a window whose title is the empty string",
        &["rules", "add", "-t", "", "tile", "left"],
    );
    expect_die(
        "-s requires a value; an empty one would match every window",
        &["rules", "add", "-s", "", "tile", "left"],
    );
    expect_die("Usage: wctl wait", &["wait"]);
    expect_die("Usage: wctl wait", &["wait", "-c", "a", "-t", "b"]);
    expect_die("Usage: wctl wait", &["wait", "123"]);
    expect_die("PID must be a number", &["wait", "-p", "abc"]);
    expect_die(
        "Timeout must be a positive",
        &["wait", "-c", "kitty", "--timeout", "0"],
    );
    expect_die(
        "Timeout must be a positive",
        &["wait", "-c", "kitty", "--timeout", "abc"],
    );
    expect_die(
        "Option --timeout requires an argument",
        &["wait", "-c", "kitty", "--timeout"],
    );
    expect_die("Option -c requires an argument", &["wait", "-c"]);
}

#[test]
fn list_filter_guards() {
    expect_die(
        "Workspace index must be a number",
        &["list", "--workspace", "abc"],
    );
    expect_die(
        "Monitor index must be a number",
        &["list", "--monitor", "x"],
    );
    expect_die("Option --class requires an argument", &["list", "--class"]);
    expect_die("Unknown option", &["list", "--bogus"]);
    expect_die("Unexpected argument", &["list", "extra"]);
    expect_die("Unknown option", &["workspaces", "--bogus"]);
    // All-digit but wider than i64: a dropped filter would list every window
    // with exit 0.
    expect_die(
        "Workspace index must be a number",
        &["list", "--workspace", "99999999999999999999"],
    );
    expect_die(
        "Monitor index must be a number",
        &["list", "--monitor", "99999999999999999999"],
    );
    expect_die("Unknown option", &["monitors", "--bogus"]);
}

#[test]
fn dispatch_guards() {
    expect_die("Unknown shell: elvish", &["completion", "elvish"]);
    expect_die("Usage: wctl completion", &["completion"]);
    expect_die("Usage: wctl completion", &["completion", ""]);
    expect_die("Unknown command", &["no-such-command"]);
}

#[test]
fn activate_guards() {
    expect_die("Usage: wctl activate", &["activate"]);
    expect_die("Window ID must be a number", &["activate", "abc"]);
    expect_die("Option -t requires an argument", &["activate", "-t"]);
    expect_die("Unknown option: -x", &["activate", "-x"]);
    expect_die(
        "Usage: wctl activate <ID> [--no-animation]",
        &["activate", "--no-animation"],
    );
    expect_die(
        "Option --no-animation requires a window ID",
        &["activate", "-c", "kitty", "--no-animation"],
    );
    expect_die(
        "Window ID must be a number",
        &["activate", "abc", "--no-animation"],
    );
}

#[test]
fn center_accepts_every_axis_spelling() {
    // These fail later, on the absent bus, but must not be refused by the axis
    // guard: h/v are the short forms and no argument means both.
    for args in [
        vec!["center", "123", "h"],
        vec!["center", "123", "v"],
        vec!["center", "123", "horizontal"],
        vec!["center", "123", "vertical"],
        vec!["center", "123", "both"],
        vec!["center", "123"],
    ] {
        expect_not("Invalid axis", &args);
    }
}

#[test]
fn every_command_is_dispatched() {
    // A command that fell through to the dispatch default would say so; each of
    // these must fail for its own reason (usage, or the missing bus) instead.
    for command in wctl_commands() {
        let (out, _) = wctl(&[command]);
        assert!(
            !out.contains("Unknown command"),
            "{command} is not wired into the dispatch: {out}"
        );
    }
}

/// The command inventory, read from the shipped bash completion so this test
/// cannot drift from what the binary emits.
fn wctl_commands() -> Vec<&'static str> {
    let script = expect_ok(&["completion", "bash"]);
    let line: &str = Box::leak(script.into_boxed_str())
        .lines()
        .find(|line| line.trim_start().starts_with("local commands=\""))
        .expect("bash completion declares a command list");
    line.split('"')
        .nth(1)
        .expect("quoted list")
        .split(' ')
        .collect()
}

#[test]
fn help_and_version_need_no_bus() {
    for args in [vec!["help"], vec!["--help"], vec!["-h"], vec![]] {
        let out = expect_ok(&args);
        assert!(out.contains("Window Control CLI"), "wctl {args:?}: {out}");
        assert!(out.contains("USAGE:"), "wctl {args:?}: {out}");
    }

    for args in [vec!["version"], vec!["--version"], vec!["-v"]] {
        let out = expect_ok(&args);
        assert_eq!(
            out.trim_end(),
            format!("wctl {}", env!("CARGO_PKG_VERSION"))
        );
    }
}

/// Each entry starts a line of the help text, so a mention in prose or inside
/// another synopsis, as `move` in `move-resize`, does not satisfy it.
#[test]
fn help_shows_the_arguments_of_each_command() {
    let help = expect_ok(&["help"]);
    for synopsis in [
        "--timeout <SECONDS>",
        "wctl list --json",
        "--workspace <N>",
        "focused [--json]",
        "workspaces [--json]",
        "monitors [--json]",
        "workarea [<MONITOR>] [--json]",
        "activate -c <CLASS>",
        "wait -c|-t|-s|-p <VALUE> [--timeout <SECONDS>]",
        "info <WINDOW>",
        "move <WINDOW> <X> <Y>",
        "move-resize <WINDOW> <X> <Y> <W> <H>",
        "place <WINDOW> <X> <Y> <W> <H>",
        "tile <WINDOW> <position>",
        "center <WINDOW> [horizontal|vertical|both]",
        "resolve-place [--monitor <N>] <X> <Y> <W> <H> [--json]",
        "workspace <N>",
        "move-to-workspace <WINDOW> <N>",
        "move-to-monitor <WINDOW> <N>",
        "above <WINDOW> on|off",
        "sticky <WINDOW> on|off",
    ] {
        assert!(
            help.lines()
                .any(|line| line.trim_start().starts_with(synopsis)),
            "no help line starts with {synopsis:?}"
        );
    }
}

#[test]
fn an_argument_that_is_not_utf8_is_an_error_not_a_crash() {
    use std::os::unix::ffi::OsStrExt;
    let output = Command::new(WCTL)
        .args(["list", "-t"])
        .arg(std::ffi::OsStr::from_bytes(b"caf\xe9"))
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .output()
        .expect("wctl runs");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "stderr: {stderr}");
    assert!(
        stderr.contains("Arguments must be valid UTF-8"),
        "stderr: {stderr}"
    );
}
