# Testing

```bash
mise run ci                                              # the crate gate: fmt, clippy, tests, build, cargo audit
env -u GI_TYPELIB_PATH gjs -m tests/check-rules-format.js   # rules grammar, no typelib
./tests/check-name-copies.sh                             # the commands in docs/user-guide/wctl.md, the D-Bus error names
env -u GI_TYPELIB_PATH gjs -m tests/check-prefs.js          # preferences logic
dir=$(find /usr/lib* -name 'Meta-*.typelib' -printf '%h\n' | sort -V | tail -1) &&
    GI_TYPELIB_PATH=${dir:?no Meta-*.typelib installed} gjs -m tests/check-extension-headless.js
./tests/check-markdown-links.py                          # links, anchors and record citations in the docs
./tests/check-dbus-doc-table.sh                          # the method table in docs/user-guide/dbus.md
./tests/check-source-rules.sh                            # source rules of CODING.md and REVIEWING.md
./tests/run-all-query-tests.sh                           # read-only, against a running extension
./tests/check-shexli.sh                                  # the extensions.gnome.org analyzer; needs the network
./tests/run-all-modification-tests.sh                    # state-changing: headless shell or VM guest only
```

## Layers

| Layer | Suite | Needs a running extension |
|---|---|---|
| Crate (CI) | `cli/src/**` unit tests, `cli/tests/` | No, but `dbus-daemon` |
| Rules grammar (CI) | `tests/check-rules-format.js` against `tests/vectors/rules-spec.json` | No |
| Preferences (CI) | `tests/check-prefs.js` | No |
| Fake windows (CI) | `tests/check-extension-headless.js`: the real extension modules against a fake display | No, but the mutter typelib (`gir1.2-mutter-14` on Ubuntu 24.04) |
| Query | `tests/run-all-query-tests.sh` | Yes |
| Modification | `tests/run-all-modification-tests.sh`, `tests/test-keybindings.sh` included | Yes, in a headless shell or a VM guest |

Coverage is not measured. The minimum checks below are the whole bar.

## CI gate

`.github/workflows/build.yml` runs the `extension` and `cli` jobs on a bare
`ubuntu-latest`. Run the release checks locally before a push that changes a
version or a dependency:

```bash
./scripts/check-version.sh
./tests/check-version-refusals.sh
./tests/check-release-notes-path.sh
mise run build:musl
```

`.github/workflows/docs.yml` runs `./tests/check-markdown-links.py` on every PR.

`.github/workflows/pages.yml` runs `./scripts/build-site.sh` on a PR that
touches a path in its `paths` filter, and deploys the site from `main`.

## Query and modification tests

The shell suites run the release binary `cli/target/release/wctl`: build it
first with `mise run build`. They also need `jq`. Set `WCTL` to test another binary:
`WCTL=$(command -v wctl) ./tests/run-all-query-tests.sh`.

- Run the modification runner only in a headless shell or a VM guest's session
  ([RUNNING.md](RUNNING.md)). It moves, focuses and closes windows, and the
  keyboard-shortcut suite injects keys over `org.gnome.Mutter.RemoteDesktop`
  into the shell that runs it.
- In a nested session, run `tests/test-modifications.sh` directly.
- The suites test the loaded extension. Against an older loaded build, a suite
  fails on "No such method" instead of skipping.
- Read the suite summary, never an assertion's exit status: an assertion records
  a failure and returns 0.
- Set `WCTL_TEST_SETTLE=1.5` in a nested or headless shell (default 0.5 s).

## Write a test

- Let a test or a reproduction write only to a scratch directory or a throwaway
  clone. Before a command that installs or keeps state (`install-wctl.sh`,
  `wctl rules add`, the preferences writer), set `HOME` and `XDG_CONFIG_HOME`
  to scratch directories.
- Pin **hardcoded** expected values in Rust unit tests. Never recompute them
  with the implementation's own formula.
- Put a test that proves an argument is refused before any D-Bus call in
  `cli/tests/rules.rs` for `wctl rules`, else in `cli/tests/cli.rs`: both run
  the binary against a bus that does not exist.
- Put a test of what `wctl` reports for a reply of the extension in
  `cli/tests/fake_extension.rs`.
- Read every group of `tests/vectors/rules-spec.json` from both sides,
  `tests/check-rules-format.js` and the unit tests of the crate, and give a new
  group a reader on each side in the same commit.
- Add a case to `tests/check-extension-headless.js` for extension logic a fake
  window can drive. Each section opens with a comment that says what it pins. A
  fake goes in `tests/fake-shell/`.
- Reuse the assertions and the window scaffolding of `tests/test-helper.sh`, and
  the tile geometry of `tests/geometry-helper.sh`.

### Add a shell suite

1. Name it `tests/test-<topic>.sh` and make it executable: the query runner
   runs every executable `test-*.sh`.
2. Source `tests/test-helper.sh`, and `tests/geometry-helper.sh` for geometry.
3. End with `summary`: a runner reads its `Passed:` count.
4. Add a state-changing suite to `MODIFICATION_TESTS` in
   `tests/runner-lib.sh`, or it runs in the read-only gate. Both runners read
   that list.

## Offline run of install-wctl.sh and release.sh

CI does not run either script end to end. After a change to one, run it with
stubs as the headers of both scripts say. Set `HOME` to a scratch directory for
`install-wctl.sh`: it installs to `$HOME/.local/bin`. Put no stub of `mise` on
`PATH` unless `MISE_DATA_DIR`, `MISE_CACHE_DIR` and `MISE_STATE_DIR` point to a
scratch directory: it breaks every mise tool on the machine.

## Minimum checks before a push

Before each push, run each check that the change brings in. The modification
suites are optional then. Before a release, every check of this list MUST pass,
the modification suites included.

- `mise run ci`: a file under `cli/` or `tests/vectors/`, or `.mise.toml`.
- Source scan (`./tests/check-source-rules.sh`): a `.js` or `.rs` file under
  `window-control@carlo9890.github.io/` or `cli/`, or the script itself.
- Rules grammar: `rules-format.js`, `cli/src/rules.rs`, `tests/vectors/`.
- Preferences: `prefs.js`, `prefs/`, the schema and every module they import.
- Fake windows: any `.js` file of the extension outside `prefs.js` and `prefs/`.
- Query: anything under `window-control@carlo9890.github.io/`, `cli/` or
  `tests/`. It reads the extension of the real session, which holds the old
  JavaScript until the user logs out and in.
- Reload-and-run: a JavaScript change. Reload it in a nested or headless shell
  or a VM guest ([RUNNING.md](RUNNING.md)) and run the query suite there. When
  the user gives no consent for a shell ([RUNNING.md](RUNNING.md#hard-rules)),
  record the skip in the PR.
- Modification suites: `./tests/run-all-modification-tests.sh`.
- Markdown links (`./tests/check-markdown-links.py`): a `*.md` file, a renamed
  or removed file, a source comment that cites a decision record, or the script
  itself.

Checks outside this list, each for its own files:

- A JavaScript change: `./scripts/build.sh validate`. CI runs it as a gate.
- `dbus-interface.js` or `docs/user-guide/dbus.md`:
  `./tests/check-dbus-doc-table.sh`.
- A file that `./tests/check-name-copies.sh` names at its top: that script.
- A change under `window-control@carlo9890.github.io/`, to
  `tests/shexli-allowlist.txt` or to `./tests/check-shexli.sh`:
  `./tests/check-shexli.sh`.
- `README.md`, `docs/user-guide/`, `docs/images/`, `mkdocs.yml`, `site/` or
  `./scripts/build-site.sh`: `./scripts/build-site.sh`.
