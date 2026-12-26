// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! `wctl rules` run by the real binary on rules files in scratch folders.
//!
//! The session bus address names a socket that does not exist, so a verdict that
//! arrives at all is one reached without a shell.

mod common;

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use common::{expect_die, expect_not, expect_ok, scratch_dir, wctl, NO_BUS, WCTL};

/// The arguments of `wctl rules add --file <path>` with the words of `line`.
fn add_args<'a>(path: &'a str, line: &'a str) -> Vec<&'a str> {
    ["rules", "add", "--file", path]
        .into_iter()
        .chain(line.split(' '))
        .collect()
}

/// `wctl rules` never opens the bus: the file is local and so is the grammar.
///
/// Every case here runs against the unreachable NO_BUS address, so a verdict
/// that arrived at all is a verdict reached without a shell -- which is the
/// whole point of `rules check`.
#[test]
fn rules_guards_and_verdicts_need_no_bus() {
    let dir = scratch_dir("rules");
    let write = |name: &str, body: &str| {
        let path = dir.join(name);
        std::fs::write(&path, body).expect("write rules file");
        path.to_string_lossy().into_owned()
    };

    let good = write(
        "good.json",
        r#"[{"match":{"class":"kitty"},"tile":"left"}]"#,
    );
    let bad = write(
        "bad.json",
        r#"[{"match":{"class":"kitty"},"tile":"middle"}]"#,
    );
    let broken = write("broken.json", r#"[{"match":{"class":"k"} "tile":"left"}]"#);
    let absent = dir.join("absent.json").to_string_lossy().into_owned();

    // A valid file passes, and says how many rules the shell would load.
    let out = expect_ok(&["rules", "check", "--file", &good]);
    assert!(out.contains("1 rule, valid"), "printed: {out}");

    // An invalid one reports the extension's own message, verbatim.
    expect_die(
        "rules[0].tile: must be one of top-left, top-center, top-right",
        &["rules", "check", "--file", &bad],
    );

    // The unknown-key message quotes a key of the file. A newline or an
    // escape in it must not forge a line or reach the terminal.
    let forged = write(
        "forged.json",
        r#"[{"match":{"class":"k"},"tile":"left","a\nError: b\u001b[2J":1}]"#,
    );
    expect_die(
        "rules[0].a?Error: b?[2J: unknown key",
        &["rules", "check", "--file", &forged],
    );

    // A place at the int32 bound, where mutter's arithmetic overflows, is past
    // the frame limit.
    let overflow = write(
        "overflow.json",
        r#"[{"match":{"class":"kitty"},"place":[2147483647,2147483647,300,200]}]"#,
    );
    expect_die(
        "rules[0].place: X is a number or left|center|right",
        &["rules", "check", "--file", &overflow],
    );

    // Malformed JSON names the file rather than the grammar.
    expect_die("not valid JSON", &["rules", "check", "--file", &broken]);

    // An absent file is not an error: no file means no rules.
    let out = expect_ok(&["rules", "check", "--file", &absent]);
    assert!(out.contains("No rules file at"), "printed: {out}");

    // --json carries the verdict in the document, on both paths.
    let out = expect_ok(&["rules", "check", "--file", &good, "--json"]);
    assert!(out.contains("\"valid\":true"), "printed: {out}");
    let (out, code) = wctl(&["rules", "check", "--file", &bad, "--json"]);
    assert_ne!(code, 0);
    assert!(out.contains("\"valid\":false"), "printed: {out}");

    // Usage errors.
    expect_die("Usage: wctl rules", &["rules"]);
    expect_die("Unknown rules subcommand: bogus", &["rules", "bogus"]);
    expect_die(
        "Option --file requires an argument",
        &["rules", "check", "--file"],
    );
    expect_die("Unknown option: --nope", &["rules", "check", "--nope"]);

    // No case above may have produced a connection error.
    expect_not("connect", &["rules", "check", "--file", &good]);
    expect_not("connect", &["rules", "check", "--file", &bad]);

    std::fs::remove_dir_all(&dir).ok();
}

/// `wctl rules list/path/add/remove`: the local file surface, still no bus.
///
/// `add` and `remove` do try the bus after writing, for the warning that the
/// loaded extension does not apply rules, but only for the DEFAULT file and
/// never when nobody answers -- so every `--file` case here must still succeed
/// against NO_BUS, and in silence.
///
/// The invariant these assert hardest is that a REFUSED add or remove leaves
/// the file byte-identical. The command rewrites the whole document, so a
/// refusal that had already truncated the file would lose rules the user wrote
/// by hand.
#[test]
fn rules_file_surface_needs_no_bus() {
    let dir = scratch_dir("rules-file");
    let file = dir.join("rules.json");
    let path = file.to_string_lossy().into_owned();
    let read = || std::fs::read_to_string(&file).unwrap_or_default();
    std::fs::remove_file(&file).ok();

    // path prints the file it would use, without needing it to exist.
    let out = expect_ok(&["rules", "path", "--file", &path]);
    assert!(out.trim().ends_with("rules.json"), "printed: {out}");

    // list on an absent file prints nothing and succeeds.
    let out = expect_ok(&["rules", "list", "--file", &path]);
    assert!(out.is_empty(), "expected no output, printed: {out}");

    // add creates the file.
    let out = expect_ok(&add_args(&path, "-c kitty tile left"));
    assert!(
        !out.contains("does not apply rules"),
        "an unreachable bus must not warn, printed: {out}"
    );
    let (out, _) = wctl(&["rules", "list", "--file", &path]);
    assert!(out.contains("class=kitty"), "printed: {out}");
    assert!(out.contains("tile left"), "printed: {out}");

    // What add writes is what check accepts: the two share one grammar.
    expect_ok(&["rules", "check", "--file", &path]);

    // --at inserts and shifts the rest down.
    expect_ok(&add_args(&path, "--at 0 -t Calc center both"));
    let (out, _) = wctl(&["rules", "list", "--file", &path]);
    let rows: Vec<&str> = out.lines().skip(1).collect();
    assert!(rows[0].contains("title=Calc"), "printed: {out}");
    assert!(rows[1].contains("class=kitty"), "printed: {out}");

    // A selector naming an existing window is refused, and names the ones
    // that work in a static file.
    let before = read();
    for selector in [vec!["focused"], vec!["123"], vec!["-p", "999"]] {
        let mut args = vec!["rules", "add", "--file", &path];
        args.extend(selector);
        args.extend(["tile", "left"]);
        let (out, code) = wctl(&args);
        assert_ne!(code, 0, "{args:?} should be refused, printed: {out}");
        assert!(out.contains("-c <CLASS>"), "printed: {out}");
    }

    // A bad action is refused by the same grammar `wctl tile` uses.
    expect_die(
        "Invalid position: middle",
        &add_args(&path, "-c a tile middle"),
    );
    expect_die(
        "resolves to 0 pixels",
        &add_args(&path, "-c a place 0 0 0% 100"),
    );
    expect_die(
        "Invalid X position: 2147483647",
        &add_args(&path, "-c a place 2147483647 2147483647 300 200"),
    );

    // No action is a usage error, unless --workspace, --monitor or --overlay
    // gives the rule something to do.
    expect_die(
        "A rule needs an action, --workspace, --monitor or --overlay. Usage: wctl rules add",
        &add_args(&path, "-c a"),
    );
    // --at is a position in the file, so a huge one is past the end, not a
    // malformed number.
    expect_die(
        "--at 5000000000 is past the end; the file has 2 rule(s)",
        &add_args(&path, "-c a tile left --at 5000000000"),
    );
    expect_die(
        "--at 99999999999999999999999999 is past the end; the file has 2 rule(s)",
        &add_args(&path, "-c a tile left --at 99999999999999999999999999"),
    );
    expect_die(
        "--at must be a non-negative number",
        &add_args(&path, "-c a tile left --at -1"),
    );
    expect_die(
        "Workspace index must be a number",
        &add_args(&path, "-c a --workspace 2147483648"),
    );
    expect_die(
        "Monitor index must be a number",
        &add_args(&path, "-c a --monitor x"),
    );

    // None of those refusals touched the file.
    assert_eq!(read(), before, "a refused add must not rewrite the file");

    let moved = dir.join("workspace-only.json");
    std::fs::remove_file(&moved).ok();
    expect_ok(&add_args(moved.to_str().unwrap(), "-c Slack --workspace 2"));
    assert_eq!(
        std::fs::read_to_string(&moved).unwrap(),
        "[\n  {\n    \"match\": {\n      \"class\": \"Slack\"\n    },\n    \"workspace\": 2\n  }\n]\n"
    );

    // --dry-run prints the document it would write and changes nothing.
    let out = expect_ok(&add_args(&path, "-c Slack tile right --dry-run"));
    assert!(out.contains("Slack"), "printed: {out}");
    assert_eq!(read(), before, "--dry-run must not write");

    // An earlier rule that already matches everything is a warning, not an error.
    let out = expect_ok(&add_args(&path, "-c kitty tile right"));
    assert!(out.contains("never fire"), "printed: {out}");

    // list --json emits the file unchanged.
    let out = expect_ok(&["rules", "list", "--file", &path, "--json"]);
    assert_eq!(out, read(), "--json must emit the file unchanged");

    // remove takes the rule out and leaves the order of the rest.
    let out = expect_ok(&["rules", "remove", "--file", &path, "0"]);
    assert!(
        !out.contains("does not apply rules"),
        "an unreachable bus must not warn, printed: {out}"
    );
    let (out, _) = wctl(&["rules", "list", "--file", &path]);
    assert!(!out.contains("title=Calc"), "printed: {out}");
    assert!(out.contains("class=kitty"), "printed: {out}");

    // An index past the end is an ordinary error, as --at past the end is.
    let (out, code) = wctl(&["rules", "remove", "--file", &path, "99"]);
    assert_eq!(code, 1, "printed: {out}");

    // A file that does not parse is never rewritten: add and remove both refuse
    // rather than clobbering whatever the user actually wrote.
    let broken = r#"[{"match":{"class":"k"} "tile":"left"}]"#;
    std::fs::write(&file, broken).expect("write broken file");
    expect_die("not valid JSON", &add_args(&path, "-c a tile left"));
    expect_die("not valid JSON", &["rules", "remove", "--file", &path, "0"]);
    assert_eq!(read(), broken, "a broken file must be left alone");

    // Same for a file that parses but does not validate.
    let invalid = r#"[{"match":{"class":"k"},"tile":"middle"}]"#;
    std::fs::write(&file, invalid).expect("write invalid file");
    expect_die(
        "rules[0].tile: must be one of",
        &add_args(&path, "-c a tile left"),
    );
    assert_eq!(read(), invalid, "an invalid file must be left alone");

    // Nothing above may have reached the bus.
    expect_not("connect", &["rules", "list", "--file", &path]);
    expect_not("connect", &["rules", "path", "--file", &path]);

    std::fs::remove_dir_all(&dir).ok();
}

/// `wctl rules test` needs a shell, so only its guards are headless. The cases below must all fail BEFORE the bus call:
/// a usage error, and a rules file that does not validate.
#[test]
fn rules_test_guards_fire_before_the_bus() {
    let dir = scratch_dir("rules-test");
    let file = dir.join("rules.json");
    let path = file.to_string_lossy().into_owned();
    std::fs::write(&file, r#"[{"match":{"class":"kitty"},"tile":"left"}]"#).expect("write");

    // A missing selector is a usage error, not a connection error.
    expect_die(
        "Usage: wctl rules test",
        &["rules", "test", "--file", &path],
    );
    // So is an argument after the selector.
    expect_die(
        "Usage: wctl rules test",
        &["rules", "test", "--file", &path, "-c", "kitty", "extra"],
    );
    expect_die(
        "Unknown option: --bogus",
        &["rules", "test", "--file", &path, "--bogus"],
    );
    expect_not("connect", &["rules", "test", "--file", &path]);

    // The rules file is read before the window is looked up, so a file that
    // does not validate is reported as itself rather than as a dead bus.
    std::fs::write(&file, r#"[{"match":{"class":"k"},"tile":"middle"}]"#).expect("write");
    expect_die(
        "rules[0].tile: must be one of",
        &["rules", "test", "--file", &path, "-c", "kitty"],
    );

    std::fs::remove_dir_all(&dir).ok();
}

/// The user guide states this: add and remove write through a symbolic link, say into
/// a dotfiles repository. The link stays, unchanged, and its target gets the
/// change.
#[test]
fn rules_add_and_remove_write_through_a_symbolic_link() {
    let dir = scratch_dir("rules-link");
    let target = dir.join("dotfiles.json");
    let link = dir.join("rules.json");
    std::fs::write(&target, "[]\n").expect("write");
    std::os::unix::fs::symlink("dotfiles.json", &link).expect("symlink");

    expect_ok(&add_args(link.to_str().unwrap(), "-c kitty tile left"));
    assert_eq!(
        std::fs::read_link(&link).unwrap(),
        Path::new("dotfiles.json")
    );
    assert!(std::fs::read_to_string(&target).unwrap().contains("kitty"));

    // An index past the end is an ordinary error, like --at past the end.
    for index in ["7", "99999999999999999999999999"] {
        let (out, code) = wctl(&["rules", "remove", "--file", link.to_str().unwrap(), index]);
        assert_eq!(code, 1, "printed: {out}");
        assert!(
            out.contains(&format!("No rule {index}; the file has 1 rule(s)")),
            "printed: {out}"
        );
    }

    // remove does the same.
    std::fs::remove_file(&link).expect("remove");
    std::fs::write(&target, r#"[{"match":{"class":"a"},"tile":"left"}]"#).expect("write");
    std::os::unix::fs::symlink("dotfiles.json", &link).expect("symlink");
    expect_ok(&["rules", "remove", "--file", link.to_str().unwrap(), "0"]);
    assert_eq!(
        std::fs::read_link(&link).unwrap(),
        Path::new("dotfiles.json")
    );
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "[]\n");

    // A link made before its target exists, into a directory that does not
    // exist yet either: add creates both and keeps the link.
    std::fs::remove_file(&link).expect("remove");
    std::os::unix::fs::symlink("dotfiles/rules.json", &link).expect("symlink");
    expect_ok(&add_args(link.to_str().unwrap(), "-c kitty tile left"));
    assert_eq!(
        std::fs::read_link(&link).unwrap(),
        Path::new("dotfiles/rules.json")
    );
    assert!(std::fs::read_to_string(dir.join("dotfiles/rules.json"))
        .unwrap()
        .contains("kitty"));

    std::fs::remove_dir_all(&dir).ok();
}

/// Of two commands at a time the second reads what the first wrote, also for a
/// file named without its folder.
#[test]
fn rules_add_keeps_the_rules_of_every_command_that_runs_at_the_same_time() {
    let dir = scratch_dir("rules-parallel");
    // This folder does not exist yet: the first writer makes it.
    for name in ["new/rules.json", "bare.json"] {
        let children: Vec<_> = (0..20)
            .map(|index| {
                Command::new(WCTL)
                    .args(add_args(name, &format!("-c app{index} tile left")))
                    .current_dir(&dir)
                    .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
                    .stdout(Stdio::null())
                    .spawn()
                    .expect("wctl runs")
            })
            .collect();
        for mut child in children {
            assert!(child.wait().expect("wctl ends").success());
        }
        let text = std::fs::read_to_string(dir.join(name)).unwrap();
        for index in 0..20 {
            assert!(
                text.contains(&format!("\"app{index}\"")),
                "app{index} in {name}: {text}"
            );
        }
    }
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn rules_add_gives_up_on_a_lock_that_another_program_keeps() {
    let dir = scratch_dir("rules-locked");
    let file = dir.join("rules.json");
    std::fs::write(&file, "[]\n").expect("write");
    let folder = std::fs::File::open(&dir).expect("open");
    folder.lock().expect("lock");

    let path = file.to_str().unwrap();
    expect_ok(&add_args(path, "-c kitty tile left --dry-run"));
    expect_die(
        "another program holds the lock",
        &add_args(path, "-c kitty tile left"),
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "[]\n");
    drop(folder);
    std::fs::remove_dir_all(&dir).ok();
}

/// add and remove write a new file; it keeps the mode of the one it replaces.
#[test]
fn rules_add_keeps_the_file_mode() {
    use std::os::unix::fs::PermissionsExt;
    let dir = scratch_dir("rules-mode");
    let file = dir.join("rules.json");
    std::fs::write(&file, "[]\n").expect("write");
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    expect_ok(&add_args(file.to_str().unwrap(), "-c kitty tile left"));
    assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);

    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn rules_check_file_option_guards() {
    // An option is not a path.
    expect_die(
        "Option --file requires an argument",
        &["rules", "check", "--file", "--json"],
    );
    expect_die(
        "Option --file requires an argument",
        &["rules", "check", "--file", ""],
    );

    // With --json a file that cannot be read is reported as a document too.
    let dir = scratch_dir("rules-unreadable");
    let (out, code) = wctl(&["rules", "check", "--json", "--file", dir.to_str().unwrap()]);
    assert_eq!(code, 1);
    assert!(out.contains(r#""error":"Cannot read"#), "printed: {out}");
    assert!(out.contains(r#""valid":false"#), "printed: {out}");
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn rules_add_overlay_writes_the_key_with_or_without_an_action() {
    let dir = scratch_dir("rules-overlay");
    let file = dir.join("rules.json");
    let path = file.to_str().unwrap();

    // Alone, --overlay is the rule's action; the flag may come before the match.
    let out = expect_ok(&add_args(path, "--overlay -c quake --dry-run"));
    let document: serde_json::Value = serde_json::from_str(&out).expect("JSON");
    assert_eq!(
        document,
        serde_json::json!([{"match": {"class": "quake"}, "overlay": true}])
    );
    assert!(!file.exists(), "--dry-run must not write");

    // With an action, the key follows it in the order the spec lists them.
    expect_ok(&add_args(
        path,
        "-c quake place center top 1800 100% --monitor 0 --overlay",
    ));
    let text = std::fs::read_to_string(&file).expect("written");
    let keys: Vec<&str> = ["\"match\"", "\"place\"", "\"monitor\"", "\"overlay\": true"]
        .into_iter()
        .filter(|key| text.contains(key))
        .collect();
    assert_eq!(keys.len(), 4, "written: {text}");
    assert!(
        text.find("\"place\"") < text.find("\"monitor\"")
            && text.find("\"monitor\"") < text.find("\"overlay\""),
        "written: {text}"
    );

    let out = expect_ok(&["rules", "list", "--file", path]);
    let mut lines = out.lines();
    assert!(
        lines.next().unwrap_or("").trim_end().ends_with("OVERLAY"),
        "printed: {out}"
    );
    assert!(
        lines.next().unwrap_or("").trim_end().ends_with("yes"),
        "printed: {out}"
    );
    std::fs::remove_dir_all(&dir).ok();
}

/// `rules apply` checks its selector before the bus, and with or without one
/// it then needs the bus.
#[test]
fn rules_apply_guards_fire_before_any_bus_call() {
    // apply reads the extension's own rules file, so the test points
    // XDG_CONFIG_HOME at a directory of its own instead of the developer's.
    let config = scratch_dir("rules-apply");
    let rules_dir = config.join("gnome-window-control");
    std::fs::create_dir_all(&rules_dir).expect("temp dir");
    let apply = |args: &[&str]| {
        let (out, err, code) = wctl_config(&config, args);
        (out + &err, code)
    };
    let expect = |needle: &str, args: &[&str]| {
        let (out, code) = apply(args);
        assert_ne!(code, 0, "wctl {args:?} should fail, printed: {out}");
        assert!(
            out.contains(needle),
            "wctl {args:?} should mention {needle:?}, printed: {out}"
        );
    };

    expect("Usage: wctl rules apply", &["rules", "apply", "1", "2"]);
    expect("Option -c requires an argument", &["rules", "apply", "-c"]);
    assert!(!apply(&["rules", "apply", "1", "2"]).0.contains("connect"));
    // No file means no rules, so the call goes on to the bus.
    expect("connect", &["rules", "apply"]);
    expect("connect", &["rules", "apply", "focused"]);

    // A file the extension would refuse is reported before any bus call.
    std::fs::write(
        rules_dir.join("rules.json"),
        r#"[{"match":{"class":"a"},"tile":"nowhere"}]"#,
    )
    .expect("write rules file");
    expect("rules[0].tile: must be one of", &["rules", "apply"]);
    assert!(!apply(&["rules", "apply"]).0.contains("connect"));
    std::fs::remove_dir_all(&config).ok();
}

#[test]
fn rules_add_min_width_goes_into_match() {
    let dir = scratch_dir("rules-min-width");
    let file = dir.join("rules.json");
    let path = file.to_str().unwrap();

    let out = expect_ok(&add_args(
        path,
        "--min-width 3000 -c kitty place center top 75% 100% --dry-run",
    ));
    let document: serde_json::Value = serde_json::from_str(&out).expect("JSON");
    assert_eq!(
        document,
        serde_json::json!([{
            "match": {"class": "kitty", "min_width": 3000},
            "place": ["center", "top", "75%", "100%"],
        }])
    );

    for bad in ["0", "-1", "wide", "2147483648"] {
        expect_die(
            "--min-width must be a positive number",
            &add_args(path, &format!("-c kitty tile left --min-width {bad}")),
        );
    }
    expect_die(
        "Option --min-width requires an argument",
        &add_args(path, "-c kitty --min-width"),
    );
    // min_width names no window, so it is no action either.
    expect_die(
        "A rule needs an action",
        &add_args(path, "-c kitty --min-width 3000"),
    );

    // Written ahead of the general rule, the general one is no shadow of it;
    // the reverse order is.
    expect_ok(&add_args(path, "-c kitty tile left"));
    let out = expect_ok(&add_args(path, "-c kitty tile right --min-width 3000"));
    assert!(out.contains("will never fire"), "printed: {out}");
    let out = expect_ok(&add_args(
        path,
        "-c kitty tile right --min-width 3000 --at 0",
    ));
    assert!(!out.contains("will never fire"), "printed: {out}");

    let out = expect_ok(&["rules", "list", "--file", path]);
    assert!(
        out.lines()
            .nth(1)
            .unwrap_or("")
            .contains("class=kitty min_width=3000"),
        "printed: {out}"
    );
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn rules_add_takes_a_title_prefix_and_suffix() {
    let dir = scratch_dir("rules-prefix");
    let file = dir.join("rules.json");
    let path = file.to_str().unwrap();

    expect_ok(&add_args(path, "--title-prefix Report tile left"));
    expect_ok(&[
        "rules",
        "add",
        "--file",
        path,
        "--title-suffix",
        "- Mozilla Firefox",
        "tile",
        "right",
    ]);
    let (out, _) = wctl(&["rules", "list", "--file", path]);
    assert!(out.contains("title_prefix=Report"), "printed: {out}");
    assert!(
        out.contains("title_suffix=- Mozilla Firefox"),
        "printed: {out}"
    );

    // A rule under a more general one never fires: a title that starts with
    // "Report 2026" also starts with "Report".
    let out = expect_ok(&[
        "rules",
        "add",
        "--file",
        path,
        "--title-prefix",
        "Report 2026",
        "tile",
        "center",
    ]);
    assert!(
        out.contains("rule 0 already matches every window"),
        "printed: {out}"
    );

    // The value of a selector option is never read as an option name.
    expect_ok(&add_args(path, "--title-suffix --at tile left"));
    let (out, _) = wctl(&["rules", "list", "--file", path]);
    assert!(out.contains("title_suffix=--at"), "printed: {out}");

    expect_die(
        "--title-prefix requires a value",
        &[
            "rules",
            "add",
            "--file",
            path,
            "--title-prefix",
            "",
            "tile",
            "left",
        ],
    );
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn rules_add_takes_a_class_prefix() {
    let dir = scratch_dir("rules-class-prefix");
    let file = dir.join("rules.json");
    let path = file.to_str().unwrap();

    expect_ok(&add_args(
        path,
        "--class-prefix chrome-github.com__ place center top 50% 100%",
    ));
    let (out, _) = wctl(&["rules", "list", "--file", path]);
    assert!(
        out.contains("class_prefix=chrome-github.com__"),
        "printed: {out}"
    );
    // A class that starts with the prefix is covered by the earlier rule.
    let out = expect_ok(&add_args(
        path,
        "-c chrome-github.com__hk9890_revier-Default tile left",
    ));
    assert!(
        out.contains("rule 0 already matches every window"),
        "printed: {out}"
    );

    // The value of a selector option is never read as an option name.
    expect_ok(&add_args(path, "--class-prefix --at tile left"));
    let (out, _) = wctl(&["rules", "list", "--file", path]);
    assert!(out.contains("class_prefix=--at"), "printed: {out}");
    // Nor is it taken for --dry-run or --file.
    expect_ok(&add_args(path, "--class-prefix --dry-run tile left"));
    expect_ok(&[
        "rules",
        "add",
        "--title-prefix",
        "--file",
        "tile",
        "left",
        "--file",
        path,
    ]);
    let (out, _) = wctl(&["rules", "list", "--file", path]);
    assert!(out.contains("class_prefix=--dry-run"), "printed: {out}");
    assert!(out.contains("title_prefix=--file"), "printed: {out}");

    expect_die(
        "--class-prefix requires a value",
        &[
            "rules",
            "add",
            "--file",
            path,
            "--class-prefix",
            "",
            "tile",
            "left",
        ],
    );
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn rules_add_leaves_no_temporary_file_when_the_write_fails() {
    let dir = scratch_dir("rules-write-fail");
    let file = dir.join("rules.json");
    // A file size limit of 0 makes the write of the temporary file fail after
    // it has been created, the way a full disk does.
    let script = format!(
        "trap '' XFSZ; ulimit -f 0; exec \"$0\" rules add --file '{}' -c kitty tile left",
        file.display()
    );
    let output = Command::new("bash")
        .args(["-c", &script])
        .arg(WCTL)
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .output()
        .expect("bash runs");
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    let left: Vec<_> = std::fs::read_dir(&dir)
        .expect("read dir")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    assert!(left.is_empty(), "left behind: {left:?}");
    std::fs::remove_dir_all(&dir).ok();
}

/// `wctl` with XDG_CONFIG_HOME at `config`, so the default rules file and
/// rules.d are the test's own: stdout, stderr, exit code.
fn wctl_config(config: &Path, args: &[&str]) -> (String, String, i32) {
    let output = Command::new(WCTL)
        .args(args)
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .env("HOME", config)
        .env("XDG_CONFIG_HOME", config)
        .env_remove("WCTL_TIMEOUT")
        .output()
        .expect("wctl runs");
    (
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
        output.status.code().unwrap_or(-1),
    )
}

/// The source, index and match cells of each row of `rules list`.
fn rule_rows(out: &str) -> Vec<String> {
    out.lines()
        .skip(1)
        .map(|line| {
            line.split_whitespace()
                .take(3)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect()
}

/// A config folder with rules.json and the given rules.d files.
fn rules_config(tag: &str, user: &str, drop_ins: &[(&str, &str)]) -> PathBuf {
    let config = scratch_dir(tag);
    let folder = config.join("gnome-window-control");
    std::fs::create_dir_all(folder.join("rules.d")).expect("temp dir");
    std::fs::write(folder.join("rules.json"), user).expect("write rules.json");
    for (name, body) in drop_ins {
        std::fs::write(folder.join("rules.d").join(name), body).expect("write drop-in");
    }
    config
}

/// Without a drop-in file, `rules check` prints what it printed before
/// rules.d existed, byte for byte. Names the extension skips, a directory
/// named like a drop-in and a FIFO are no drop-in files.
#[test]
fn rules_check_without_drop_ins_reads_as_before() {
    let config = rules_config(
        "rules-no-dropins",
        r#"[{"match":{"class":"kitty"},"tile":"left"},{"match":{"class":"foot"},"tile":"right"}]"#,
        &[],
    );
    let folder = config.join("gnome-window-control");
    let user = folder.join("rules.json").display().to_string();
    let text = format!("{user}: 2 rules, valid\n");
    let json = format!(r#"{{"path":"{user}","exists":true,"valid":true,"rules":2}}"#) + "\n";

    let check_reads_as_before = |when: &str| {
        assert_eq!(
            wctl_config(&config, &["rules", "check"]),
            (text.clone(), String::new(), 0),
            "{when}"
        );
        assert_eq!(
            wctl_config(&config, &["rules", "check", "--json"]),
            (json.clone(), String::new(), 0),
            "{when}"
        );
    };
    check_reads_as_before("an empty rules.d");

    let skipped = r#"[{"match":{"class":"a"},"tile":"middle"}]"#;
    let drop_ins = folder.join("rules.d");
    for name in [".tool.json.123", "tool.json~", "tool.json.off", "notes.txt"] {
        std::fs::write(drop_ins.join(name), skipped).expect("write skipped file");
    }
    std::fs::create_dir(drop_ins.join("folder.json")).expect("directory");
    let status = Command::new("mkfifo")
        .arg(drop_ins.join("pipe.json"))
        .status()
        .expect("mkfifo runs");
    assert!(status.success());
    check_reads_as_before("only names the extension skips");

    std::fs::remove_dir_all(&config).ok();
}

/// Every file is reported, a broken drop-in by its path, and the exit code
/// says whether any file is broken. A rule of an earlier file that shadows a
/// later file's rule is a warning, not a failure.
#[test]
fn rules_check_reports_every_drop_in() {
    let config = rules_config(
        "rules-check-dropins",
        r#"[{"match":{"class":"kitty"},"tile":"left"}]"#,
        &[
            ("a.json", r#"[{"match":{"class":"kitty"},"tile":"right"}]"#),
            ("b.json", r#"[{"match":{"class":"foot"},"tile":"middle"}]"#),
            ("c.json", r#"[{"match":{"class":"mpv"},"tile":"center"}]"#),
        ],
    );
    let folder = config.join("gnome-window-control");
    let path = |name: &str| folder.join(name).display().to_string();

    let (out, err, code) = wctl_config(&config, &["rules", "check"]);
    assert_eq!(code, 1, "stdout: {out} stderr: {err}");
    assert_eq!(
        out,
        format!(
            "{}: 1 rule, valid\n{}: 1 rule, valid\n{}: 1 rule, valid\n",
            path("rules.json"),
            path("rules.d/a.json"),
            path("rules.d/c.json")
        )
    );
    assert!(
        err.contains(&format!(
            "Error: {}: rules[0].tile: must be one of",
            path("rules.d/b.json")
        )),
        "stderr: {err}"
    );
    assert!(
        err.contains(
            "Warning: rule 0 of rules.json already matches every window rule 0 of \
             rules.d/a.json would"
        ),
        "stderr: {err}"
    );

    let (out, _, code) = wctl_config(&config, &["rules", "check", "--json"]);
    assert_eq!(code, 1, "stdout: {out}");
    let report: serde_json::Value = serde_json::from_str(&out).expect("one JSON document");
    // The top-level fields are rules.json's own, which is valid.
    assert_eq!(report["path"], path("rules.json"));
    assert_eq!(report["valid"], true);
    assert_eq!(report["rules"], 1);
    assert!(report.get("error").is_none(), "report: {report}");
    let drop_ins = report["dropins"].as_array().expect("dropins");
    assert_eq!(drop_ins.len(), 3);
    assert_eq!(drop_ins[0]["path"], path("rules.d/a.json"));
    assert_eq!(drop_ins[0]["valid"], true);
    assert_eq!(drop_ins[0]["rules"], 1);
    assert_eq!(drop_ins[1]["valid"], false);
    assert!(drop_ins[1]["error"]
        .as_str()
        .is_some_and(|error| error.contains("rules[0].tile: must be one of")));

    // Without the broken file every file is valid.
    std::fs::remove_file(folder.join("rules.d/b.json")).expect("remove");
    let (out, _, code) = wctl_config(&config, &["rules", "check", "--json"]);
    assert_eq!(code, 0, "stdout: {out}");
    let report: serde_json::Value = serde_json::from_str(&out).expect("one JSON document");
    assert_eq!(report["valid"], true);
    assert_eq!(report["dropins"].as_array().map(Vec::len), Some(2));

    std::fs::remove_dir_all(&config).ok();
}

/// The table holds every file with its SOURCE and the index within that
/// file. `--json` stays rules.json alone, and `--file` one file.
#[test]
fn rules_list_merges_the_drop_ins() {
    let user = r#"[{"match":{"class":"kitty"},"tile":"left"}]"#;
    let config = rules_config(
        "rules-list-dropins",
        user,
        &[
            (
                "a.json",
                r#"[{"match":{"class":"foot"},"tile":"right"},{"match":{"class":"mpv"},"center":"both"}]"#,
            ),
            ("broken.json", "[{"),
        ],
    );
    let folder = config.join("gnome-window-control");

    let (out, err, code) = wctl_config(&config, &["rules", "list"]);
    assert_eq!(code, 0, "stderr: {err}");
    assert!(out.starts_with("SOURCE  "), "printed: {out}");
    assert_eq!(
        rule_rows(&out),
        [
            "rules.json 0 class=kitty",
            "rules.d/a.json 0 class=foot",
            "rules.d/a.json 1 class=mpv",
        ],
        "printed: {out}"
    );
    assert!(
        err.contains(&format!(
            "Warning: {}: not valid JSON",
            folder.join("rules.d/broken.json").display()
        )),
        "stderr: {err}"
    );

    let (out, err, code) = wctl_config(&config, &["rules", "list", "--json"]);
    assert_eq!((code, err.as_str()), (0, ""));
    let listed: serde_json::Value = serde_json::from_str(&out).expect("JSON");
    assert_eq!(
        listed,
        serde_json::from_str::<serde_json::Value>(user).unwrap()
    );

    let path = folder.join("rules.json").display().to_string();
    let (out, _, _) = wctl_config(&config, &["rules", "list", "--file", &path]);
    assert!(out.starts_with("INDEX "), "printed: {out}");
    assert_eq!(out.lines().count(), 2, "printed: {out}");

    std::fs::remove_dir_all(&config).ok();
}

#[test]
fn rules_path_dir_prints_the_drop_in_folder() {
    let config = rules_config("rules-path-dir", "[]", &[]);
    let (out, _, code) = wctl_config(&config, &["rules", "path", "--dir"]);
    assert_eq!(code, 0);
    assert_eq!(
        out,
        format!(
            "{}\n",
            config.join("gnome-window-control/rules.d").display()
        )
    );
    let (_, err, code) = wctl_config(&config, &["rules", "path", "--dir", "--file", "x.json"]);
    assert_eq!(code, 1);
    assert!(
        err.contains("Option --dir cannot be used with --file"),
        "stderr: {err}"
    );
    std::fs::remove_dir_all(&config).ok();
}

/// `add --file` into rules.d creates the folder, sees the rules of the files
/// loaded before it, and leaves no temporary file there. `remove` counts in
/// the one file.
#[test]
fn rules_add_and_remove_into_rules_d() {
    let config = scratch_dir("rules-add-dropin");
    let folder = config.join("gnome-window-control");
    std::fs::create_dir_all(&folder).expect("temp dir");
    std::fs::write(
        folder.join("rules.json"),
        r#"[{"match":{"class":"kitty"},"tile":"right"}]"#,
    )
    .expect("write rules.json");
    let drop_ins = folder.join("rules.d");
    let tool = drop_ins.join("tool.json").display().to_string();

    let (out, err, code) = wctl_config(&config, &add_args(&tool, "-c kitty tile left"));
    assert_eq!(code, 0, "stderr: {err}");
    assert_eq!(out, format!("Added rule 0 to {tool}\n"));
    assert!(
        err.contains("Warning: rule 0 of rules.json already matches every window this rule would"),
        "stderr: {err}"
    );

    let (_, err, _) = wctl_config(&config, &add_args(&tool, "-c foot tile left"));
    assert_eq!(err, "");

    // A rule added to rules.json comes first, so it can shadow a drop-in's.
    let (_, err, code) = wctl_config(&config, &["rules", "add", "-c", "foot", "tile", "right"]);
    assert_eq!(code, 0, "stderr: {err}");
    assert!(
        err.contains("Warning: this rule matches every window rule 1 of rules.d/tool.json would"),
        "stderr: {err}"
    );

    let (out, _, code) = wctl_config(&config, &["rules", "remove", "--file", &tool, "0"]);
    assert_eq!(code, 0);
    assert_eq!(out, format!("Removed rule 0 from {tool}\n"));
    let (out, _, _) = wctl_config(&config, &["rules", "list"]);
    let rows = rule_rows(&out);
    assert_eq!(
        rows,
        [
            "rules.json 0 class=kitty",
            "rules.json 1 class=foot",
            "rules.d/tool.json 0 class=foot"
        ]
    );

    let left: Vec<_> = std::fs::read_dir(&drop_ins)
        .expect("rules.d")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    assert_eq!(left, ["tool.json"]);

    // A name the extension skips is written, with a warning.
    let off = drop_ins.join("tool.json.off").display().to_string();
    let (_, err, code) = wctl_config(&config, &add_args(&off, "-c mpv tile left"));
    assert_eq!(code, 0, "stderr: {err}");
    assert!(
        err.contains("The extension does not read tool.json.off in rules.d"),
        "stderr: {err}"
    );

    std::fs::remove_dir_all(&config).ok();
}

/// A rules.d that cannot be listed is a warning, and rules.json is still
/// checked as before: the extension still loads it then.
#[test]
fn rules_check_warns_when_rules_d_cannot_be_listed() {
    let config = rules_config(
        "rules-d-not-a-folder",
        r#"[{"match":{"class":"kitty"},"tile":"left"}]"#,
        &[],
    );
    let folder = config.join("gnome-window-control");
    std::fs::remove_dir(folder.join("rules.d")).expect("remove rules.d");
    std::fs::write(folder.join("rules.d"), "").expect("a file named rules.d");

    let (out, err, code) = wctl_config(&config, &["rules", "check"]);
    assert_eq!(
        (out, code),
        (
            format!("{}: 1 rule, valid\n", folder.join("rules.json").display()),
            0
        )
    );
    assert!(
        err.starts_with(&format!(
            "Warning: Cannot read {}",
            folder.join("rules.d").display()
        )),
        "stderr: {err}"
    );

    std::fs::remove_dir_all(&config).ok();
}

/// A relative `--file` into a rules.d that does not exist yet is a drop-in
/// file too, so rules.json is checked for a rule that shadows the new one.
#[test]
fn rules_add_relative_file_into_a_missing_rules_d() {
    let config = scratch_dir("rules-add-relative");
    let folder = config.join("gnome-window-control");
    std::fs::create_dir_all(&folder).expect("temp dir");
    std::fs::write(
        folder.join("rules.json"),
        r#"[{"match":{"class":"kitty"},"tile":"right"}]"#,
    )
    .expect("write rules.json");

    let output = Command::new(WCTL)
        .args([
            "rules",
            "add",
            "--file",
            "rules.d/tool.json",
            "-c",
            "kitty",
            "tile",
            "left",
        ])
        .current_dir(&folder)
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .env("XDG_CONFIG_HOME", &config)
        .env_remove("WCTL_TIMEOUT")
        .output()
        .expect("wctl runs");
    let err = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(0), "stderr: {err}");
    assert!(
        err.contains("Warning: rule 0 of rules.json already matches every window this rule would"),
        "stderr: {err}"
    );
    assert!(folder.join("rules.d/tool.json").is_file());

    std::fs::remove_dir_all(&config).ok();
}

const BROKEN_TILE: &str = r#"[{"match":{"class":"a"},"tile":"middle"}]"#;

/// A broken rules.json beside a drop-in file is skipped with a warning, as
/// the extension skips it, and the drop-in still loads. Without a drop-in it
/// is the error it was before rules.d existed.
#[test]
fn rules_list_skips_a_broken_rules_json_beside_a_drop_in() {
    let config = rules_config(
        "rules-list-broken-user",
        BROKEN_TILE,
        &[("a.json", r#"[{"match":{"class":"foot"},"tile":"right"}]"#)],
    );
    let folder = config.join("gnome-window-control");
    let user = folder.join("rules.json").display().to_string();

    let (out, err, code) = wctl_config(&config, &["rules", "list"]);
    assert_eq!(code, 0, "stderr: {err}");
    assert!(
        err.starts_with(&format!("Warning: {user}: rules[0].tile: must be one of")),
        "stderr: {err}"
    );
    let rows = rule_rows(&out);
    assert_eq!(rows, ["rules.d/a.json 0 class=foot"], "printed: {out}");

    // test and apply skip it too and go on to the bus.
    for args in [&["rules", "test", "-c", "foot"][..], &["rules", "apply"]] {
        let (_, err, code) = wctl_config(&config, args);
        assert_ne!(code, 0);
        assert!(
            err.starts_with(&format!("Warning: {user}: rules[0].tile: must be one of")),
            "{args:?} stderr: {err}"
        );
        assert!(err.contains("connect"), "{args:?} stderr: {err}");
    }

    std::fs::remove_file(folder.join("rules.d/a.json")).expect("remove");
    let (out, err, code) = wctl_config(&config, &["rules", "list"]);
    assert_eq!((out.as_str(), code), ("", 1));
    assert!(
        err.starts_with("Error: rules[0].tile: must be one of"),
        "stderr: {err}"
    );
    for args in [&["rules", "test", "-c", "foot"][..], &["rules", "apply"]] {
        let (_, err, code) = wctl_config(&config, args);
        assert_eq!(code, 1, "{args:?} stderr: {err}");
        assert!(
            err.starts_with("Error: rules[0].tile: must be one of"),
            "{args:?} stderr: {err}"
        );
        assert!(!err.contains("connect"), "{args:?} stderr: {err}");
    }

    std::fs::remove_dir_all(&config).ok();
}

/// Beside a drop-in file, a broken rules.json is named by its path like a
/// broken drop-in, and `--json` reports it in the top-level fields alone.
#[test]
fn rules_check_names_a_broken_rules_json_beside_a_drop_in() {
    let config = rules_config(
        "rules-check-broken-user",
        BROKEN_TILE,
        &[("a.json", r#"[{"match":{"class":"foot"},"tile":"right"}]"#)],
    );
    let folder = config.join("gnome-window-control");
    let path = |name: &str| folder.join(name).display().to_string();

    let (out, err, code) = wctl_config(&config, &["rules", "check"]);
    assert_eq!(code, 1, "stdout: {out} stderr: {err}");
    assert_eq!(out, format!("{}: 1 rule, valid\n", path("rules.d/a.json")));
    assert!(
        err.starts_with(&format!(
            "Error: {}: rules[0].tile: must be one of",
            path("rules.json")
        )),
        "stderr: {err}"
    );

    let (out, _, code) = wctl_config(&config, &["rules", "check", "--json"]);
    assert_eq!(code, 1, "stdout: {out}");
    let report: serde_json::Value = serde_json::from_str(&out).expect("one JSON document");
    assert_eq!(report["path"], path("rules.json"));
    assert_eq!(report["exists"], true);
    assert_eq!(report["valid"], false);
    assert!(report["error"]
        .as_str()
        .is_some_and(|error| error.contains("rules[0].tile: must be one of")));
    assert_eq!(
        report["dropins"],
        serde_json::json!([{"path": path("rules.d/a.json"), "valid": true, "rules": 1}])
    );

    std::fs::remove_dir_all(&config).ok();
}

/// Beside a drop-in file, a missing rules.json is only that: the drop-in
/// rules are loaded. Without one it reads as before.
#[test]
fn rules_check_without_rules_json_beside_a_drop_in() {
    let config = rules_config(
        "rules-check-no-user",
        "[]",
        &[("a.json", r#"[{"match":{"class":"foot"},"tile":"right"}]"#)],
    );
    let folder = config.join("gnome-window-control");
    let user = folder.join("rules.json");
    std::fs::remove_file(&user).expect("remove rules.json");

    let (out, err, code) = wctl_config(&config, &["rules", "check"]);
    assert_eq!(
        (out, err.as_str(), code),
        (
            format!(
                "No rules file at {}\n{}: 1 rule, valid\n",
                user.display(),
                folder.join("rules.d/a.json").display()
            ),
            "",
            0
        )
    );

    std::fs::remove_file(folder.join("rules.d/a.json")).expect("remove");
    let (out, _, code) = wctl_config(&config, &["rules", "check"]);
    assert_eq!(
        (out, code),
        (
            format!("No rules file at {}; no rules are loaded\n", user.display()),
            0
        )
    );

    std::fs::remove_dir_all(&config).ok();
}

/// `add --file` that names the default rules.json is an add to rules.json,
/// so a drop-in rule the new rule shadows is a warning.
#[test]
fn rules_add_file_naming_rules_json_sees_the_drop_ins() {
    let config = rules_config(
        "rules-add-file-user",
        "[]",
        &[("a.json", r#"[{"match":{"class":"foot"},"tile":"right"}]"#)],
    );
    let user = config
        .join("gnome-window-control/rules.json")
        .display()
        .to_string();

    let (out, err, code) = wctl_config(&config, &add_args(&user, "-c foot tile left"));
    assert_eq!(code, 0, "stderr: {err}");
    assert_eq!(out, format!("Added rule 0 to {user}\n"));
    assert!(
        err.contains("Warning: this rule matches every window rule 0 of rules.d/a.json would"),
        "stderr: {err}"
    );

    std::fs::remove_dir_all(&config).ok();
}

/// A rules.json that is no regular file, as a FIFO, is refused before it is
/// opened: a read of a FIFO does not finish.
#[test]
fn rules_refuse_a_fifo_rules_json() {
    let config = rules_config("rules-fifo-user", "[]", &[]);
    let user = config.join("gnome-window-control/rules.json");
    std::fs::remove_file(&user).expect("remove rules.json");
    assert!(Command::new("mkfifo")
        .arg(&user)
        .status()
        .is_ok_and(|status| status.success()));
    let message = format!(
        "Error: Cannot read {}: not a regular file\n",
        user.display()
    );
    let fifo = user.display().to_string();
    for args in [
        &["rules", "check"][..],
        &["rules", "list"],
        &["rules", "check", "--file", &fifo],
        &["rules", "add", "-c", "kitty", "tile", "left"],
    ] {
        let (out, err, code) = wctl_config(&config, args);
        assert_eq!(
            (out.as_str(), err.as_str(), code),
            ("", message.as_str(), 1),
            "{args:?}"
        );
    }

    // Another FIFO is a pipe the caller fills, as `--file <(...)` is.
    let pipe = config.join("piped.json");
    assert!(Command::new("mkfifo")
        .arg(&pipe)
        .status()
        .is_ok_and(|status| status.success()));
    let writer = {
        let pipe = pipe.clone();
        std::thread::spawn(move || std::fs::write(pipe, "[]"))
    };
    let (out, err, code) = wctl_config(
        &config,
        &["rules", "check", "--file", &pipe.display().to_string()],
    );
    writer.join().unwrap().expect("write the pipe");
    assert_eq!(
        (out, err.as_str(), code),
        (format!("{}: 0 rules, valid\n", pipe.display()), "", 0)
    );

    std::fs::remove_dir_all(&config).ok();
}

/// A rules.json linked into a dotfiles repository is rules.json when
/// `--file` names the link target, so a drop-in rule the new rule shadows is
/// a warning.
#[test]
fn rules_add_file_naming_the_rules_json_link_target_sees_the_drop_ins() {
    let config = rules_config(
        "rules-add-link-target",
        "[]",
        &[("a.json", r#"[{"match":{"class":"foot"},"tile":"right"}]"#)],
    );
    let user = config.join("gnome-window-control/rules.json");
    let target = config.join("dotfiles.json");
    std::fs::rename(&user, &target).expect("move rules.json");
    std::os::unix::fs::symlink(&target, &user).expect("symlink");
    let target = target.display().to_string();

    let (out, err, code) = wctl_config(&config, &add_args(&target, "-c foot tile left"));
    assert_eq!(code, 0, "stderr: {err}");
    assert_eq!(out, format!("Added rule 0 to {target}\n"));
    assert!(
        err.contains("Warning: this rule matches every window rule 0 of rules.d/a.json would"),
        "stderr: {err}"
    );

    std::fs::remove_dir_all(&config).ok();
}

/// A rule with a newer key added to a drop-in earns no refused-key text. With
/// no bus, no capability warning is printed either; `write_warnings` in
/// commands/rules.rs pins the warnings of a shell that answers.
#[test]
fn rules_add_into_rules_d_prints_no_refused_key_text() {
    let config = rules_config("rules-add-dropin-newer-key", "[]", &[]);
    let tool = config
        .join("gnome-window-control/rules.d/tool.json")
        .display()
        .to_string();

    let (out, err, code) = wctl_config(
        &config,
        &add_args(&tool, "--class-prefix chrome- tile left --overlay"),
    );
    assert_eq!(code, 0, "stderr: {err}");
    assert_eq!(out, format!("Added rule 0 to {tool}\n"));
    assert_eq!(err, "");

    std::fs::remove_dir_all(&config).ok();
}

/// A rule added ahead of a narrower rule of the same file takes its windows:
/// `rules add --at` names the rule it turns off.
#[test]
fn rules_add_at_warns_about_the_later_rule_it_shadows() {
    let config = rules_config("rules-add-at-shadow", "[]", &[]);
    let user = config.join("gnome-window-control/rules.json");

    let (stdout, stderr, code) = wctl_config(
        &config,
        &[
            "rules",
            "add",
            "-c",
            "kitty",
            "place",
            "center",
            "top",
            "75%",
            "100%",
            "--min-width",
            "3000",
        ],
    );
    assert_eq!(
        (stdout, stderr.as_str(), code),
        (format!("Added rule 0 to {}\n", user.display()), "", 0)
    );

    let (stdout, stderr, code) = wctl_config(
        &config,
        &[
            "rules", "add", "-c", "kitty", "place", "center", "top", "100%", "100%", "--at", "0",
        ],
    );
    assert_eq!(
        (stdout, stderr.as_str(), code),
        (
            format!("Added rule 0 to {}\n", user.display()),
            "Warning: this rule matches every window rule 1 would, \
             and the first match wins, so rule 1 will never fire.\n",
            0
        )
    );
    std::fs::remove_dir_all(&config).ok();
}

/// A later rule that a rule of an earlier file turns off already is not one
/// the new rule turns off.
#[test]
fn rules_add_at_names_no_later_rule_an_earlier_file_shadows() {
    let config = rules_config(
        "rules-add-at-earlier-file",
        r#"[{"match":{"class":"kitty"},"tile":"left"}]"#,
        &[(
            "50-x.json",
            r#"[{"match":{"class":"kitty","title":"vim"},"center":"both"}]"#,
        )],
    );
    let drop_in = config.join("gnome-window-control/rules.d/50-x.json");
    let drop_in_arg = drop_in.display().to_string();

    let (stdout, stderr, code) = wctl_config(
        &config,
        &add_args(&drop_in_arg, "--at 0 -c kitty tile right"),
    );
    assert_eq!(code, 0, "stderr: {stderr}");
    assert_eq!(stdout, format!("Added rule 0 to {}\n", drop_in.display()));
    assert_eq!(
        stderr,
        "Warning: rule 0 of rules.json already matches every window this rule would, \
         and the first match wins, so the new rule will never fire.\n"
    );
    std::fs::remove_dir_all(&config).ok();
}

/// A rewrite would put U+FFFD over a byte that is not UTF-8, so `rules add`
/// and `rules remove` refuse the file and leave it as it is.
#[test]
fn rules_add_and_remove_refuse_a_file_that_is_not_utf8() {
    let config = rules_config("rules-not-utf8", "", &[]);
    let user = config.join("gnome-window-control/rules.json");
    // "Café" in Latin-1: e9 alone is no UTF-8 sequence.
    let latin1 = b"[{\"match\":{\"title\":\"Caf\xe9\"},\"tile\":\"left\"}]\n";
    std::fs::write(&user, latin1).expect("write rules.json");
    let refusal = format!(
        "Error: Cannot rewrite {}: it has bytes that are not UTF-8, and they would be lost. \
         Save the file as UTF-8 first.\n",
        user.display()
    );

    for args in [
        &["rules", "add", "-c", "kitty", "tile", "right"][..],
        &["rules", "remove", "0"],
    ] {
        assert_eq!(
            wctl_config(&config, args),
            (String::new(), refusal.clone(), 1),
            "{args:?}"
        );
        assert_eq!(std::fs::read(&user).expect("read rules.json"), latin1);
    }
    std::fs::remove_dir_all(&config).ok();
}

/// A rules.json with a second name is refused with nothing changed: a rename
/// would leave the other name on the old rules.
#[test]
fn rules_add_and_remove_refuse_a_hard_linked_file() {
    use std::os::unix::fs::MetadataExt;

    let rule = r#"[{"match": {"class": "foot"}, "tile": "right"}]"#;
    let config = rules_config("rules-hard-link", rule, &[]);
    let user = config.join("gnome-window-control/rules.json");
    let second_name = config.join("second-name.json");
    std::fs::hard_link(&user, &second_name).expect("hard link");
    let inode = std::fs::metadata(&user).expect("stat rules.json").ino();
    let refusal = format!(
        "Error: Cannot rewrite {}: it has a second hard link, which the rewrite would cut off. \
         Replace the hard link with a symlink, or edit the file by hand.\n",
        user.display()
    );

    for args in [
        &["rules", "add", "-c", "kitty", "tile", "left"][..],
        &["rules", "remove", "0"][..],
    ] {
        let (stdout, stderr, code) = wctl_config(&config, args);
        assert_eq!(
            (stdout.as_str(), stderr.as_str(), code),
            ("", refusal.as_str(), 1),
            "{args:?}"
        );
        assert_eq!(
            std::fs::read_to_string(&user).expect("read rules.json"),
            rule
        );
        let metadata = std::fs::metadata(&user).expect("stat rules.json");
        assert_eq!((metadata.ino(), metadata.nlink()), (inode, 2));
    }
    std::fs::remove_dir_all(&config).ok();
}
