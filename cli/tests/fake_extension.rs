// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! wctl commands against a fake of the extension, for what they report once a
//! window is found: the outcomes that a real shell gives only now and then.
//!
//! Each test starts its own dbus-daemon and serves the fake on it, so no call
//! reaches the session bus of the user.

mod common;

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

use zbus::{block_on, connection, interface, Connection, DBusError};

use common::{scratch_dir, WCTL};

/// The one window of the fake, named by what it does. Its ID is 42.
#[derive(Clone, Copy, PartialEq)]
enum Window {
    NeverSettles,
    ClosesWhileSettling,
    HeldOnAllWorkspaces,
    CannotBeMinimized,
    Maximized,
    BelongsToAnother,
}

/// The errors that dbus-service.js raises by name.
#[derive(Debug, DBusError)]
#[zbus(prefix = "org.gnome.Shell.Extensions.WindowControl")]
enum Raised {
    NotFound(String),
    Refused(String),
    Timeout(String),
}

struct FakeExtension {
    window: Window,
}

/// The signatures are those of dbus-interface.js, and the error messages those
/// of dbus-service.js.
#[interface(name = "org.gnome.Shell.Extensions.WindowControl")]
impl FakeExtension {
    fn list_detailed(&self) -> String {
        let held = self.window == Window::HeldOnAllWorkspaces;
        serde_json::json!([{
            "id": 42,
            "title": "Doc",
            "wm_class": "kitty",
            "is_on_all_workspaces": held,
            "workspace_index": if held { -1 } else { 0 },
            "monitor_index": 1,
            "pid": 4242,
            "has_parent": self.window == Window::BelongsToAnother,
            "frame_rect": { "x": 2000, "y": 100, "width": 800, "height": 600 },
        }])
        .to_string()
    }

    fn get_capabilities(&self) -> Vec<String> {
        vec!["rules".to_string()]
    }

    fn get_focused(&self) -> (u64, String, String) {
        (0, String::new(), String::new())
    }

    fn get_workarea(&self, monitor_index: i32) -> (i32, i32, i32, i32) {
        match monitor_index {
            1 => (1920, 32, 2560, 1408),
            _ => (-1, -1, -1, -1),
        }
    }

    fn move_resize(
        &self,
        window_id: u64,
        _x: i32,
        _y: i32,
        _width: i32,
        _height: i32,
    ) -> Result<(), Raised> {
        match self.window {
            Window::Maximized => Err(Raised::Refused(format!(
                "Cannot change the geometry of window {window_id}: \
                 the window is maximized; unmaximize it first"
            ))),
            _ => Ok(()),
        }
    }

    fn wait_for_geometry(
        &self,
        window_id: u64,
        _quiet_ms: i32,
        timeout_ms: i32,
    ) -> Result<(i32, i32, i32, i32), Raised> {
        match self.window {
            Window::NeverSettles => Err(Raised::Timeout(format!(
                "Window {window_id} frame did not settle within {timeout_ms} ms"
            ))),
            Window::ClosesWhileSettling => Err(Raised::NotFound(format!(
                "Window {window_id} closed while waiting for its frame to settle"
            ))),
            _ => Ok((1920, 32, 640, 1408)),
        }
    }

    fn set_sticky(&self, _window_id: u64, _sticky: bool) -> bool {
        self.window != Window::HeldOnAllWorkspaces
    }

    fn minimize(&self, _window_id: u64) -> bool {
        self.window != Window::CannotBeMinimized
    }
}

/// A dbus-daemon of the test's own, killed on drop, so also when an assertion
/// panics.
struct PrivateBus {
    daemon: Child,
    dir: PathBuf,
}

impl PrivateBus {
    fn start() -> Self {
        static STARTED: AtomicU32 = AtomicU32::new(0);
        let number = STARTED.fetch_add(1, Ordering::Relaxed);
        let dir = scratch_dir(&format!("bus-{number}"));
        // Not --session: that configuration can start the services installed
        // on this machine.
        let config = dir.join("bus.conf");
        std::fs::write(
            &config,
            format!(
                r#"<busconfig>
  <type>session</type>
  <listen>unix:path={}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*"/>
    <allow receive_sender="*"/>
    <allow own="*"/>
  </policy>
</busconfig>"#,
                dir.join("bus").display()
            ),
        )
        .expect("bus configuration");
        let daemon = Command::new("dbus-daemon")
            .arg(format!("--config-file={}", config.display()))
            .args(["--nofork", "--print-address"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap_or_else(|err| {
                panic!(
                    "this test needs dbus-daemon (package dbus-daemon on Debian and Ubuntu): {err}"
                )
            });
        let mut bus = PrivateBus { daemon, dir };
        bus.wait_until_it_listens();
        bus
    }

    /// The daemon prints its address once it listens.
    fn wait_until_it_listens(&mut self) {
        let stdout = self.daemon.stdout.take().expect("piped stdout");
        let mut line = String::new();
        BufReader::new(stdout)
            .read_line(&mut line)
            .expect("dbus-daemon output");
        assert!(
            line.starts_with(&self.address()),
            "dbus-daemon did not start, printed: {line:?}"
        );
    }

    fn address(&self) -> String {
        format!("unix:path={}", self.dir.join("bus").display())
    }
}

impl Drop for PrivateBus {
    fn drop(&mut self) {
        self.daemon.kill().ok();
        self.daemon.wait().ok();
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

/// `wctl` with the words of `line`, on a new bus where the fake serves
/// `window`: stdout, stderr, exit code.
fn wctl_on(window: Window, line: &str) -> (String, String, i32) {
    let bus = PrivateBus::start();
    let _served: Connection = block_on(
        connection::Builder::address(bus.address().as_str())
            .serve_at(
                "/org/gnome/Shell/Extensions/WindowControl",
                FakeExtension { window },
            )
            .name("org.gnome.Shell")
            .build(),
    )
    .expect("the fake extension is served");
    let output = Command::new(WCTL)
        .args(line.split(' '))
        .env("DBUS_SESSION_BUS_ADDRESS", bus.address())
        .env_remove("WCTL_TIMEOUT")
        .output()
        .expect("wctl runs");
    (
        String::from_utf8(output.stdout).expect("UTF-8"),
        String::from_utf8(output.stderr).expect("UTF-8"),
        output.status.code().expect("an exit code"),
    )
}

#[track_caller]
fn expect(window: Window, line: &str, stdout: &str, stderr: &str, code: i32) {
    assert_eq!(
        wctl_on(window, line),
        (stdout.to_string(), stderr.to_string(), code),
        "wctl {line}"
    );
}

/// Every command names a missing target on stdout, with nothing on stderr.
#[test]
fn a_missing_target_is_named_on_stdout() {
    for (line, message) in [
        ("info -c nope", "No window matches class 'nope'\n"),
        ("info focused", "No window focused\n"),
        ("info 7", "Window not found: 7\n"),
        ("workarea 9", "No such monitor: 9\n"),
        (
            "resolve-place --monitor 9 0 0 800 600",
            "No such monitor: 9\n",
        ),
    ] {
        expect(Window::Maximized, line, message, "", 2);
    }
}

/// A script reads the document of a placement on exit 2 as on exit 0.
#[test]
fn a_placement_of_a_missing_window_is_a_document_under_json() {
    for (line, message) in [
        ("tile -c nope left --json", "No window matches class 'nope'"),
        (
            "place -c nope 0 0 800 600 --json",
            "No window matches class 'nope'",
        ),
        ("center focused --json", "No window focused"),
    ] {
        let document =
            format!("{{\"window_id\":null,\"placed\":false,\"message\":\"{message}\"}}\n");
        expect(Window::Maximized, line, &document, "", 2);
    }
}

/// The extension skips such a window, so a match would explain a placement
/// that never happens.
#[test]
fn rules_test_matches_no_window_that_belongs_to_another() {
    let dir = scratch_dir("dialog-rules");
    let file = dir.join("rules.json");
    std::fs::write(&file, r#"[{"match":{"class":"kitty"},"tile":"left"}]"#).expect("write");
    let line = format!("rules test 42 --file {}", file.display());

    let (matched, _, _) = wctl_on(Window::Maximized, &line);
    assert!(matched.contains("Matched rule 0"), "{matched}");

    let (stdout, stderr, code) = wctl_on(Window::BelongsToAnother, &line);
    assert_eq!((stderr.as_str(), code), ("", 0));
    assert!(
        stdout.ends_with(
            "No rule applies to a window that belongs to another window, such as a dialog\n"
        ),
        "{stdout}"
    );
    let (stdout, _, _) = wctl_on(Window::BelongsToAnother, &format!("{line} --json"));
    let document: serde_json::Value = serde_json::from_str(&stdout).expect("JSON");
    assert_eq!(document["matched"], serde_json::Value::Null);
    assert_eq!(document["skipped"], "belongs to another window");
    std::fs::remove_dir_all(&dir).ok();
}

/// The window did move, so the output says placed, and exit 4 says that the
/// frame did not settle.
#[test]
fn a_placement_that_does_not_settle_is_still_placed() {
    expect(
        Window::NeverSettles,
        "tile 42 left --settled --json",
        concat!(
            r#"{"window_id":42,"monitor_index":1,"#,
            r#""workarea":{"x":1920,"y":32,"width":2560,"height":1408},"#,
            r#""target":{"x":1920,"y":32,"width":640,"height":1408},"#,
            r#""placed":true,"settled":false,"#,
            r#""message":"Window 42 frame did not settle within 3000 ms"}"#,
            "\n"
        ),
        "",
        4,
    );
    expect(
        Window::NeverSettles,
        "tile 42 left --settled",
        "Window tiled to left\n",
        "Error: Window 42 frame did not settle within 3000 ms\n",
        4,
    );
}

#[test]
fn a_window_that_closes_while_it_settles_is_not_found() {
    expect(
        Window::ClosesWhileSettling,
        "place 42 center top 50% 100% --settled --json",
        concat!(
            r#"{"window_id":42,"monitor_index":1,"#,
            r#""workarea":{"x":1920,"y":32,"width":2560,"height":1408},"#,
            r#""target":{"x":2560,"y":32,"width":1280,"height":1408},"#,
            r#""placed":true,"settled":false,"#,
            r#""message":"Window 42 closed while waiting for its frame to settle"}"#,
            "\n"
        ),
        "",
        2,
    );
    expect(
        Window::ClosesWhileSettling,
        "place 42 center top 50% 100% --settled",
        "Window placed\nWindow 42 closed while waiting for its frame to settle\n",
        "",
        2,
    );
}

#[test]
fn sticky_off_explains_a_window_held_on_all_workspaces() {
    expect(
        Window::HeldOnAllWorkspaces,
        "sticky 42 off",
        "Window 42 is held on all workspaces by mutter, so sticky cannot be turned off. \
         That is every window on a secondary monitor while \
         workspaces-only-on-primary is set, which is the GNOME default.\n",
        "",
        3,
    );
}

#[test]
fn minimize_says_that_an_existing_window_cannot_be_minimized() {
    expect(
        Window::CannotBeMinimized,
        "minimize 42",
        "Window 42 cannot be minimized\n",
        "",
        3,
    );
}

#[test]
fn a_refused_placement_is_a_document_under_json() {
    expect(
        Window::Maximized,
        "place 42 center top 50% 100% --json",
        concat!(
            r#"{"window_id":42,"monitor_index":1,"#,
            r#""workarea":{"x":1920,"y":32,"width":2560,"height":1408},"#,
            r#""target":{"x":2560,"y":32,"width":1280,"height":1408},"#,
            r#""placed":false,"message":"Cannot change the geometry of window 42: "#,
            r#"the window is maximized; unmaximize it first"}"#,
            "\n"
        ),
        "",
        3,
    );
}
