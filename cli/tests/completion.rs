// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! The shell completions that the real binary emits, run by bash and zsh.

mod common;

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use common::{expect_ok, scratch_dir, wctl, NO_BUS, WCTL};

#[test]
fn emitted_completions_are_valid_shell_scripts() {
    for shell in ["bash", "zsh"] {
        let script = expect_ok(&["completion", shell]);

        let Ok(mut child) = Command::new(shell)
            .arg("-n")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
        else {
            eprintln!("skipping {shell} syntax check: {shell} is not installed");
            continue;
        };
        child
            .stdin
            .take()
            .expect("stdin is piped")
            .write_all(script.as_bytes())
            .expect("script is written");
        let output = child.wait_with_output().expect("shell exits");
        assert!(
            output.status.success(),
            "{shell} completion is not valid {shell}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

/// The words the bash completion offers for `line`, the last word being the
/// one completed. A stub `_init_completion` fills the four variables the
/// bash-completion package would, so the package need not be installed. The
/// window IDs come from this binary, which finds no bus.
fn bash_completions(line: &[&str]) -> Vec<String> {
    let script = format!(
        r#"_init_completion() {{
    words=("${{COMP_WORDS[@]}}"); cword=$COMP_CWORD
    cur=${{words[cword]}}; prev=${{words[cword-1]}}
}}
source <(wctl completion bash)
COMP_WORDS=({words}); COMP_CWORD={cword}
_wctl
[[ ${{#COMPREPLY[@]}} -eq 0 ]] || printf '%s\n' "${{COMPREPLY[@]}}""#,
        words = line
            .iter()
            .map(|word| format!("'{word}'"))
            .collect::<Vec<_>>()
            .join(" "),
        cword = line.len() - 1,
    );
    let path = format!(
        "{}:{}",
        Path::new(WCTL)
            .parent()
            .expect("binary directory")
            .display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let output = Command::new("bash")
        .args(["-c", &script])
        .env("PATH", path)
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .output()
        .expect("bash runs");
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(String::from)
        .collect()
}

#[test]
fn bash_completion_offers_what_each_position_accepts() {
    let offered = bash_completions(&["wctl", ""]);
    assert!(
        offered.iter().any(|word| word == "--timeout"),
        "{offered:?}"
    );
    // The global option is taken once.
    let offered = bash_completions(&["wctl", "--timeout", "2", ""]);
    assert!(offered.iter().any(|word| word == "list"), "{offered:?}");
    assert!(
        !offered.iter().any(|word| word == "--timeout"),
        "{offered:?}"
    );
    // --no-animation may come before the window.
    let offered = bash_completions(&["wctl", "minimize", "--no-animation", ""]);
    assert!(offered.iter().any(|word| word == "focused"), "{offered:?}");
    // A flag already given is not offered again.
    assert_eq!(bash_completions(&["wctl", "info", "111", ""]), ["--json"]);
    assert!(bash_completions(&["wctl", "info", "111", "--json", ""]).is_empty());

    // The value of an option is the user's own word: nothing is offered.
    for line in [
        &["wctl", "tile", "-c", ""][..],
        &["wctl", "wait", "-c", ""],
        &["wctl", "list", "--class", ""],
        &["wctl", "resolve-place", "--monitor", ""],
        &["wctl", "rules", "test", "-c", ""],
    ] {
        let offered = bash_completions(line);
        assert!(offered.is_empty(), "{line:?} offered {offered:?}");
    }
    // A flag takes no position, on either side of the selector, and a
    // selector with its value fills the <WINDOW> slot.
    assert_eq!(
        bash_completions(&["wctl", "place", "--json", "111", ""]),
        ["left", "center", "right"]
    );
    assert_eq!(
        bash_completions(&["wctl", "tile", "--settled", ""]),
        ["focused", "-c", "-t", "-s", "-p"]
    );
    assert_eq!(
        bash_completions(&["wctl", "tile", "--json", "-c", "kitty", ""]),
        [
            "top-left",
            "top-center",
            "top-right",
            "left",
            "center",
            "right",
            "bottom-left",
            "bottom-center",
            "bottom-right",
            "wide-left",
            "wide-right"
        ]
    );
}

/// `script` run by `shell` with `flags`, in a new, empty home folder, with
/// this wctl first on PATH: stdout and stderr, or None when the shell is not
/// installed.
fn run_in_new_home(
    tag: &str,
    shell: &str,
    flags: &[&str],
    script: &str,
) -> Option<(String, String)> {
    let home = scratch_dir(&format!("home-{tag}"));
    let path = format!(
        "{}:{}",
        Path::new(WCTL)
            .parent()
            .expect("binary directory")
            .display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let output = Command::new(shell)
        .args(flags)
        .args(["-c", script])
        .env("HOME", &home)
        .env("PATH", path)
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .output();
    std::fs::remove_dir_all(&home).ok();
    let Ok(output) = output else {
        eprintln!("skipping: {shell} is not installed");
        return None;
    };
    Some((
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

/// The bash lines of `wctl help` work as written on an account that has no
/// completions folder yet.
#[test]
fn bash_completion_installs_as_the_help_says() {
    let install = [
        "mkdir -p ~/.local/share/bash-completion/completions",
        "wctl completion bash > ~/.local/share/bash-completion/completions/wctl",
    ];
    let (help, _) = wctl(&["help"]);
    for line in install {
        assert!(help.contains(line), "help has no {line:?}");
    }
    let (script, _) = wctl(&["completion", "bash"]);
    let check = format!(
        "{}\ncat ~/.local/share/bash-completion/completions/wctl",
        install.join("\n")
    );
    if let Some((stdout, stderr)) =
        run_in_new_home("bash-install", "bash", &["--norc", "--noprofile"], &check)
    {
        assert_eq!(stderr, "");
        assert_eq!(stdout, script);
    }
}

/// The zsh lines of `wctl help` work as written on an account that has no
/// site-functions folder yet: compinit finds `_wctl` and registers it for
/// wctl, and the first call of the autoloaded function completes. Sourced
/// after compinit, the script registers itself and completes nothing.
#[test]
fn zsh_completion_installs_as_the_help_says() {
    let install = [
        "mkdir -p ~/.local/share/zsh/site-functions",
        "wctl completion zsh > ~/.local/share/zsh/site-functions/_wctl",
    ];
    let before_compinit = "fpath=(~/.local/share/zsh/site-functions $fpath)";
    let (help, _) = wctl(&["help"]);
    for line in install.iter().chain([&before_compinit]) {
        assert!(help.contains(line), "help has no {line:?}");
    }
    // A stand-in _arguments shows that the autoloaded body called the
    // completion rather than compdef: the real one needs a completion widget.
    let autoloaded = format!(
        "{}\n{before_compinit}\nautoload -Uz compinit\ncompinit -D -u\n\
         print -r -- \"registered: ${{_comps[wctl]-}}\"\n\
         _arguments() {{ print -r -- completes }}\n_wctl",
        install.join("\n")
    );
    let sourced = "autoload -Uz compinit\ncompinit -D -u\nsource <(wctl completion zsh)\n\
         print -r -- \"registered: ${_comps[wctl]-}\"";
    for (tag, script, expected) in [
        (
            "zsh-fpath",
            autoloaded.as_str(),
            "registered: _wctl\ncompletes\n",
        ),
        ("zsh-source", sourced, "registered: _wctl\n"),
    ] {
        if let Some((stdout, stderr)) = run_in_new_home(tag, "zsh", &["-f"], script) {
            assert_eq!(stderr, "", "{tag}");
            assert_eq!(stdout, expected, "{tag}");
        }
    }
}

/// A window title cannot reorder its row in the zsh completion menu: the
/// separators and the bidirectional controls that `wctl list` replaces become
/// '?' there too, in a UTF-8 locale and in one where zsh reads bytes. A
/// stand-in `wctl` prints the window list, and a stand-in `_describe` prints
/// the rows it is given.
#[test]
fn zsh_completion_replaces_the_bidirectional_controls_of_a_title() {
    let replaced = [
        '\u{061C}', '\u{200E}', '\u{200F}', '\u{2028}', '\u{2029}', '\u{202A}', '\u{202B}',
        '\u{202C}', '\u{202D}', '\u{202E}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}',
    ];
    // Ordinary text and the neighbours of the replaced ranges stay.
    let kept = "caf\u{e9} \u{5e9}\u{61b}\u{61d}\u{200d}\u{202f}\u{2065}\u{206a}";
    let mut titles: Vec<String> = replaced.iter().map(|c| format!("a{c}b")).collect();
    titles.push(kept.to_string());
    let windows: Vec<String> = titles
        .iter()
        .enumerate()
        .map(|(id, title)| format!(r#"{{"id":{id},"title":"{title}","wm_class":"kitty"}}"#))
        .collect();
    let mut expected: String = (0..replaced.len())
        .map(|id| format!("{id}:a?b\n"))
        .collect();
    expected.push_str(&format!(
        "{}:{kept}\nfocused:Focused window\n",
        replaced.len()
    ));
    for locale in ["C.UTF-8", "C"] {
        let script = format!(
            "LC_ALL={locale}\nautoload -Uz compinit\ncompinit -D -u\n\
             source <(wctl completion zsh)\n\
             wctl() {{ print -r -- '[{}]' }}\n\
             _describe() {{ print -rl -- \"${{(@P)4}}\" }}\n_wctl_window_ids",
            windows.join(",")
        );
        if let Some((stdout, stderr)) = run_in_new_home("zsh-bidi", "zsh", &["-f"], &script) {
            assert_eq!(stderr, "", "{locale}");
            assert_eq!(stdout, expected, "{locale}");
        }
    }
}
