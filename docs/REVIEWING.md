# Reviewing

Call the Skill tool with `project-review:project-review-change` for the rules
review, or with `worktree-flow:worktree-review` to review a PR and push the
fixes. **Local delta:** the rules below, which win where they disagree with the
skill.

## extensions.gnome.org review

Run it first on every review that touches `window-control@carlo9890.github.io/`.
A human reviewer on extensions.gnome.org reads every file of an upload and
rejects it at the first violation; a rejection costs a release and weeks in the
queue.

1. Fetch the
   [review guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html)
   and the
   [best practices](https://gjs.guide/extensions/review-guidelines/best-practices.html)
   with WebFetch.
2. Check every `.js` file under `window-control@carlo9890.github.io/` against
   every rule on both pages, the files the change leaves untouched included:
   the reviewer rejects the upload, not the diff.
3. Read every comment as that reviewer does, by the
   [AI-generated](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#extensions-must-not-be-ai-generated)
   and [Comments](https://gjs.guide/extensions/review-guidelines/best-practices.html#comments)
   rules.
4. Run `./tests/check-shexli.sh`: it runs shexli, the analyzer of
   extensions.gnome.org, and fails on a finding that
   `tests/shexli-allowlist.txt` does not accept.
5. Where the pages reject a pattern, they win over this repository: its docs,
   a code comment, existing code and a test. A test that pins a rejected
   pattern changes with the code.
6. Each guideline violation, and each shexli finding that
   `tests/shexli-allowlist.txt` does not accept, blocks the merge.
   Fix it in the same PR. A follow-up, a "not applied" outcome or a prepared
   answer for the reviewer leaves it open.

The review is done when the extensions.gnome.org reviewer could read every file
and find nothing to reject.

## Quality rules

Check each rule below on the diff.

- **SPDX header**: a new `.js` or `.rs` file outside the extension and `cli/`
  starts with the two lines `tests/check-source-rules.sh` requires.
- **Log levels**: a per-call handler logs with `console.debug()`.
  `console.log()` is for the enable/disable lifecycle only, because it is
  visible by default and a per-call line outlives the session
  ([MONITORING.md](MONITORING.md)). `console.warn()` is for a feature the
  extension turns off while it keeps running: a rules file that fails
  validation, a shortcut that cannot be registered. `console.error()` is for a
  catch block only. Flag each other use.
- **Log content**: a log line holds the method name and the outcome, never a
  title, a WM class or another caller-supplied match value. A keyword argument,
  such as `WaitForWindow`'s `kind`, may be logged once it has been validated;
  flag one logged before that, because any process on the session bus could
  write text into the journal.
- **Client text in plain output**: a window field a client sets, such as a title
  or a `wm_class`, that `wctl` prints outside `--json` goes through
  `table::sanitize` in `cli/src/table.rs`; `table::render` already does. Flag a
  field printed another way: a raw newline in it forges a row.
- **User guide**: a user-facing change updates its page in `docs/user-guide/`,
  and `README.md` where the change alters what it shows, in the same PR. Flag a
  change that leaves either one stale.
- **Doc text**: a new, changed or moved Markdown file anywhere in this
  repository meets the `instruction-writing:writing-project-docs` standard.
  Call the Skill tool with it and an argument that says the review only reads
  its standard, even where it loaded earlier in this session, and apply every
  rule of the files it names as its standard to the lines the change wrote and
  to the name and place of each doc it creates or moves. Read
  [DOCUMENTING.md](DOCUMENTING.md) too: its local rules and recorded decisions
  win over the standard.

## Project-specific rules

- **Scope.** Each of these blocks the merge until the maintainer approves it on
  the PR:
  - extension code that reads pixels, injects input or ends a window's client
    (`kill()`, a signal to its PID);
  - a new or changed D-Bus method that lays out windows, `ApplyRules` excepted
    ([0001](decisions/0001-the-d-bus-interface-offers-geometry-primitives-and-no-layout.md));
  - a new property in the `ListDetailed` window document, or window data that
    another method returns and `ListDetailed` does not;
  - any other D-Bus addition that does not act on a window's geometry, state,
    workspace, focus or close.

  The correct forms: `wctl tile` and `wctl center` compose a layout from
  `Move`, `MoveResize` and `GetWorkarea`; rules and shortcuts take their
  rectangles from `rules-format.js`; `Close` uses `Meta.Window.delete`.
- `tests/shexli-allowlist.txt` belongs to the maintainer. Flag a change that
  adds an entry, or raises or removes a `highest-shell-version`.
- A row in the method table of `docs/user-guide/dbus.md` gives the signature
  and the description of the interface XML. `tests/check-dbus-doc-table.sh`
  checks the method names only.
- A script under `scripts/` that sends a state-changing call to
  `org.gnome.Shell` refuses the login session bus unless the caller opts in.
  `scripts/debug-dbus.sh` and its `--real-session-ok` flag are the correct form.

## Out of scope / non-blocking

- A finding that `tests/shexli-allowlist.txt` accepts is no defect: do not "fix"
  it ([0006](decisions/0006-one-extension-serves-every-gnome-shell-version-from-45.md)).
  The file holds the reason and the answer for the extensions.gnome.org reviewer.
- A `shell-version` entry above the file's `highest-shell-version` blocks until
  the maintainer approves it there.
