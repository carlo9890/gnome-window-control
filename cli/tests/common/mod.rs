// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! What the test binaries share: the wctl under test, and runs of it against a
//! session bus that does not exist.

// Each test binary compiles this module and uses only a part of it.
#![allow(dead_code)]

use std::path::PathBuf;
use std::process::Command;

/// The binary under test, which cargo builds first.
pub const WCTL: &str = env!("CARGO_BIN_EXE_wctl");

/// A bus address that cannot connect, so a command that tries is obvious.
pub const NO_BUS: &str = "unix:path=/nonexistent/wctl-test-bus";

pub fn wctl(args: &[&str]) -> (String, i32) {
    wctl_env(args, None)
}

/// `wctl` with an optional WCTL_TIMEOUT. The variable is removed when no value
/// is given, so a developer who exports it in their own shell cannot change
/// what this suite tests.
pub fn wctl_env(args: &[&str], timeout: Option<&str>) -> (String, i32) {
    let mut command = Command::new(WCTL);
    command.args(args).env("DBUS_SESSION_BUS_ADDRESS", NO_BUS);
    match timeout {
        Some(value) => command.env("WCTL_TIMEOUT", value),
        None => command.env_remove("WCTL_TIMEOUT"),
    };
    let output = command.output().expect("wctl runs");
    let mut combined = String::from_utf8_lossy(&output.stdout).into_owned();
    combined.push_str(&String::from_utf8_lossy(&output.stderr));
    (combined, output.status.code().unwrap_or(-1))
}

#[track_caller]
pub fn expect_die(needle: &str, args: &[&str]) {
    let (out, code) = wctl(args);
    assert_ne!(code, 0, "wctl {args:?} should fail, printed: {out}");
    assert!(
        out.contains(needle),
        "wctl {args:?} should mention {needle:?}, printed: {out}"
    );
}

/// The output of a command that must succeed.
#[track_caller]
pub fn expect_ok(args: &[&str]) -> String {
    let (out, code) = wctl(args);
    assert_eq!(code, 0, "wctl {args:?} printed: {out}");
    out
}

#[track_caller]
pub fn expect_not(forbidden: &str, args: &[&str]) {
    let (out, _) = wctl(args);
    assert!(
        !out.contains(forbidden),
        "wctl {args:?} should not mention {forbidden:?}, printed: {out}"
    );
}

/// An empty folder under the temp dir, named by `tag` and the process ID.
pub fn scratch_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("wctl-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}
