// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! The rules files on disk: which files the extension reads and in what order,
//! what `wctl rules add` and `remove` write to, and how they write it.
//!
//! `crate::rules` owns the grammar of a file, `commands::rules` the
//! subcommands and what they print.

use std::fs::TryLockError;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::fail::{Fail, Result};
use crate::rules;

/// How long `add` and `remove` wait for the lock of the rules folder. Another
/// one holds it for a few milliseconds.
const LOCK_TIMEOUT: Duration = Duration::from_secs(3);

/// The rules file the extension reads.
///
/// `$XDG_CONFIG_HOME/gnome-window-control/rules.json`, falling back to
/// `~/.config` when that is unset or empty -- the same rule
/// `GLib.get_user_config_dir()` applies inside the extension, so both name the
/// same file for the same user.
fn default_path() -> Result<PathBuf> {
    let base = match std::env::var("XDG_CONFIG_HOME") {
        Ok(value) if !value.is_empty() => PathBuf::from(value),
        _ => {
            let home = std::env::var("HOME")
                .map_err(|_| Fail::error("Neither XDG_CONFIG_HOME nor HOME is set"))?;
            PathBuf::from(home).join(".config")
        }
    };
    Ok(base.join("gnome-window-control").join("rules.json"))
}

/// The file a subcommand acts on: the `--file` one, else the extension's own.
pub fn rules_path(file: Option<PathBuf>) -> Result<PathBuf> {
    file.map_or_else(default_path, Ok)
}

/// The drop-in folder beside `user_file`, the `default_path()`.
pub fn drop_in_folder(user_file: &Path) -> PathBuf {
    user_file.with_file_name("rules.d")
}

pub const USER_LABEL: &str = "rules.json";

/// One file of the load order. `name` is None for rules.json, so the order of
/// the names is the load order.
pub struct Source {
    pub name: Option<String>,
    pub path: PathBuf,
}

impl Source {
    /// The label a message names the file by: rules.json, or rules.d/<name>.
    pub fn label(&self) -> String {
        match &self.name {
            None => USER_LABEL.to_string(),
            Some(name) => format!("rules.d/{name}"),
        }
    }
}

/// The drop-in files in `folder`, in load order. A missing folder has none.
/// `metadata` follows a symlink, and skips a FIFO before anything opens it.
fn drop_ins(folder: &Path) -> Result<Vec<Source>> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(Fail::error(format!(
                "Cannot read {}: {e}",
                folder.display()
            )))
        }
    };
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| {
            rules::is_drop_in_name(name)
                && std::fs::metadata(folder.join(name)).is_ok_and(|metadata| metadata.is_file())
        })
        .collect();
    names.sort();
    Ok(names
        .into_iter()
        .map(|name| Source {
            path: folder.join(&name),
            name: Some(name),
        })
        .collect())
}

/// The rules of one file, under its source label.
pub struct RuleFile {
    pub label: String,
    pub path: PathBuf,
    pub raw: Vec<Value>,
    pub compiled: Vec<rules::Rule>,
}

/// Every rule of the files, in load order: (label, index in the file, rule).
pub fn numbered(files: &[RuleFile]) -> impl Iterator<Item = (&str, usize, &rules::Rule)> {
    files.iter().flat_map(|file| {
        let label = file.label.as_str();
        let rules = file.compiled.iter().enumerate();
        rules.map(move |(index, rule)| (label, index, rule))
    })
}

/// The rules of one file, or None when it does not exist.
fn load_file(source: &Source, name_the_file: bool) -> Result<Option<RuleFile>> {
    Ok(
        read_rules(&source.path, name_the_file)?.map(|(raw, compiled)| RuleFile {
            label: source.label(),
            path: source.path.clone(),
            raw,
            compiled,
        }),
    )
}

/// Each file with what loading it gave: None when it does not exist.
pub type LoadOrder = Vec<(Source, Result<Option<RuleFile>>)>;

/// rules.json, then each drop-in file beside it, each loaded on its own as
/// the extension loads it. What a file that does not load means is the
/// subcommand's to decide. With a drop-in file, a validation message of
/// rules.json names its path, as a drop-in's does; without one it names no
/// file.
///
/// A rules.d that cannot be listed is a warning: the extension still loads
/// rules.json then.
fn load_order(user_file: &Path) -> LoadOrder {
    let drop_ins = drop_ins(&drop_in_folder(user_file)).unwrap_or_else(|failure| {
        eprintln!("Warning: {failure}");
        Vec::new()
    });
    let user = Source {
        name: None,
        path: user_file.to_path_buf(),
    };
    let user_rules = load_file(&user, !drop_ins.is_empty());
    std::iter::once((user, user_rules))
        .chain(drop_ins.into_iter().map(|source| {
            let rules = load_file(&source, true);
            (source, rules)
        }))
        .collect()
}

/// The files a subcommand reads: the `--file` one alone, else the load order.
pub fn order_of(file: Option<PathBuf>) -> Result<LoadOrder> {
    let Some(path) = file else {
        return Ok(load_order(&default_path()?));
    };
    let source = Source { name: None, path };
    let rules = load_file(&source, false);
    Ok(vec![(source, rules)])
}

/// The bytes of the rules file, or None when it does not exist. Not an error:
/// an absent file means no rules.
///
/// The extension's own rules.json is refused before it is opened when it is
/// no regular file, as the extension skips it: a read of a FIFO does not
/// finish while nothing writes to it. An explicit `--file` may be a pipe, as
/// in `--file <(...)`. `metadata` follows a symlink.
pub fn read_file(path: &Path) -> Result<Option<Vec<u8>>> {
    match std::fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(metadata)
            if !metadata.is_file() && default_path().is_ok_and(|user_file| user_file == path) =>
        {
            return Err(Fail::error(format!(
                "Cannot read {}: not a regular file",
                path.display()
            )))
        }
        _ => {}
    }
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Fail::error(format!("Cannot read {}: {e}", path.display()))),
    }
}

/// Parse the file text, reporting a syntax error the way the extension's load
/// failure reads: the file is refused whole.
///
/// serde_json refuses some text the extension's `JSON.parse` loads: a number
/// too large for a double such as `1e400` (the extension then gives the key's
/// own message), a lone surrogate escape, and arrays nested past the recursion
/// limit. `wctl rules add` never writes any of these.
fn parse(text: &str, path: &Path) -> Result<Value> {
    serde_json::from_str(text)
        .map_err(|e| Fail::error(format!("{}: not valid JSON: {e}", path.display())))
}

/// The document for `add` and `remove`, which rewrite it whole: acting on a
/// file we could not read correctly would discard whatever the user actually
/// wrote. So a file that is not UTF-8 is refused here, though the
/// extension loads it: the rewrite would put U+FFFD over those bytes.
///
/// The bytes, None for an absent file, are what `write_atomically` compares.
pub fn load_to_rewrite(path: &Path) -> Result<(Vec<Value>, Option<Vec<u8>>)> {
    let Some(bytes) = read_file(path)? else {
        return Ok((Vec::new(), None));
    };
    let text = std::str::from_utf8(&bytes).map_err(|_| {
        Fail::error(format!(
            "Cannot rewrite {}: it has bytes that are not UTF-8, and they would be lost. \
             Save the file as UTF-8 first.",
            path.display()
        ))
    })?;
    let (raw, _) = compile_text(text, path, false)?;
    Ok((raw, Some(bytes)))
}

/// The rules of the file, or None when it does not exist. `name_the_file`
/// puts the path before a validation message, which names no file of its own;
/// a read or parse failure names it already.
pub fn read_rules(
    path: &Path,
    name_the_file: bool,
) -> Result<Option<(Vec<Value>, Vec<rules::Rule>)>> {
    let Some(bytes) = read_file(path)? else {
        return Ok(None);
    };
    compile_text(&rules::decode(&bytes), path, name_the_file).map(Some)
}

fn compile_text(
    text: &str,
    path: &Path,
    name_the_file: bool,
) -> Result<(Vec<Value>, Vec<rules::Rule>)> {
    let document = parse(text, path)?;
    let compiled = rules::compile_rules(&document).map_err(|message| {
        if name_the_file {
            Fail::error(format!("{}: {message}", path.display()))
        } else {
            Fail::error(message)
        }
    })?;
    let raw = document
        .as_array()
        .expect("compile_rules refuses a non-array")
        .clone();
    Ok((raw, compiled))
}

/// The document as `list --json` and `--dry-run` print it and a write stores it.
pub fn pretty(document: &[Value]) -> Result<String> {
    serde_json::to_string_pretty(document).map_err(|e| Fail::error(e.to_string()))
}

/// What the extension makes of the file `add` or `remove` writes.
pub enum Target {
    /// rules.json: no `--file`, or one that names it.
    User,
    /// A file in rules.d the extension reads, by its name.
    DropIn(String),
    /// A file in rules.d with a name the extension skips.
    SkippedName(String),
    /// Any other `--file`: the extension never reads it.
    Other,
}

impl Target {
    pub fn of(file: Option<&Path>) -> Self {
        let Some(path) = file else {
            return Target::User;
        };
        let Ok(user_file) = default_path() else {
            return Target::Other;
        };
        // rules.json may be a link, say into a dotfiles repository, and
        // `--file` may name the file it points to.
        if let (Ok(file), Ok(user)) = (
            std::fs::canonicalize(path),
            std::fs::canonicalize(&user_file),
        ) {
            if file == user {
                return Target::User;
            }
        }
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Target::Other;
        };
        let parent = if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        };
        let folder = resolve_folder(parent);
        let user_folder = user_file.parent().map(resolve_folder);
        if Some(&folder) == user_folder.as_ref() && Some(name) == user_file.file_name() {
            return Target::User;
        }
        if folder != resolve_folder(&drop_in_folder(&user_file)) {
            return Target::Other;
        }
        let name = name.to_string_lossy().into_owned();
        if rules::is_drop_in_name(&name) {
            Target::DropIn(name)
        } else {
            Target::SkippedName(name)
        }
    }

    pub fn links(&self) -> Links {
        match self {
            Target::DropIn(_) => Links::Cut,
            Target::User | Target::SkippedName(_) | Target::Other => Links::Refuse,
        }
    }
}

/// `folder` as an absolute path without symlinks. A folder that does not
/// exist yet, as rules.d before the first drop-in, is resolved through its
/// parent, so a relative `--file rules.d/x.json` still names rules.d.
fn resolve_folder(folder: &Path) -> PathBuf {
    let Ok(absolute) = std::path::absolute(folder) else {
        return folder.to_path_buf();
    };
    if let Ok(resolved) = std::fs::canonicalize(&absolute) {
        return resolved;
    }
    match (absolute.parent(), absolute.file_name()) {
        (Some(parent), Some(name)) => {
            std::fs::canonicalize(parent).map_or(absolute.clone(), |parent| parent.join(name))
        }
        _ => absolute,
    }
}

/// The other files of the load order, split around `target`: a rule in a file
/// before it can shadow the new rule, and the new rule can shadow one in a
/// file after it. A file that does not load is left out; `rules check` names
/// it.
pub fn files_around(target: &Target) -> (Vec<RuleFile>, Vec<RuleFile>) {
    let own = match target {
        Target::User => None,
        Target::DropIn(name) => Some(name.as_str()),
        Target::SkippedName(_) | Target::Other => return (Vec::new(), Vec::new()),
    };
    let Ok(user_file) = default_path() else {
        return (Vec::new(), Vec::new());
    };
    let (mut before, mut after) = (Vec::new(), Vec::new());
    for (source, rules) in load_order(&user_file) {
        let side = match source.name.as_deref().cmp(&own) {
            std::cmp::Ordering::Less => &mut before,
            std::cmp::Ordering::Greater => &mut after,
            std::cmp::Ordering::Equal => continue,
        };
        if let Ok(Some(file)) = rules {
            side.push(file);
        }
    }
    (before, after)
}

/// Take the lock that `add` and `remove` hold from the read of the file to its
/// replacement, so that of two at a time the second reads what the first wrote.
///
/// The lock is on the folder: the file itself is another one after each write.
/// It ends when the returned handle is dropped. A file system without locks
/// gives none, and the command goes on as it would alone. A lock that another
/// program keeps is an error: a wait without an end would say nothing.
pub fn lock_folder_of(path: &Path) -> Result<Option<std::fs::File>> {
    let Ok(folder) = std::fs::File::open(folder_of(path)) else {
        return Ok(None);
    };
    let give_up = Instant::now() + LOCK_TIMEOUT;
    loop {
        match folder.try_lock() {
            Ok(()) => return Ok(Some(folder)),
            Err(TryLockError::Error(_)) => return Ok(None),
            Err(TryLockError::WouldBlock) if Instant::now() < give_up => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(TryLockError::WouldBlock) => {
                return Err(Fail::error(format!(
                    "Cannot change {}: another program holds the lock of its folder",
                    path.display()
                )))
            }
        }
    }
}

/// The folder of `path`. A bare file name has an empty parent.
fn folder_of(path: &Path) -> &Path {
    path.parent()
        .filter(|folder| !folder.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

pub fn create_folder_of(path: &Path) -> Result<()> {
    let folder = folder_of(path);
    std::fs::create_dir_all(folder)
        .map_err(|e| Fail::error(format!("Cannot create {}: {e}", folder.display())))
}

/// Write the document, atomically.
///
/// Serialise to a temp file in the SAME directory and rename over the target.
/// A rename within a directory is atomic, so a reader never sees a half-written
/// file -- and the extension watches the directory rather than the file for
/// exactly this pattern (see the directory monitor in rules.js), so the reload
/// fires.
///
/// A symlinked `path`, say into a dotfiles repository, is written through: the
/// file it points to is replaced, then the link is replaced by an identical one.
/// Replacing the link with the file would cut the repository copy off, and
/// writing only the target would raise no event in the watched directory. A
/// dangling link names the file to create. The new link is made before the
/// target is touched, so a link that cannot be made changes nothing.
///
/// A file with a second hard link, say a dotfiles copy, is refused
/// (`Links::Refuse`): the rename would leave the other name on the old text,
/// and a write in place that fails half way leaves both names cut off. A
/// drop-in is always renamed, as docs/specs/RULES-JSON.md requires.
///
/// `read` is what `load_to_rewrite` read. A file that differs from it is
/// refused: an editor takes no lock, and the rename would drop its save.
pub fn write_atomically(
    path: &Path,
    document: &[Value],
    links: Links,
    read: Option<&[u8]>,
) -> Result<()> {
    let text = format!("{}\n", pretty(document)?);
    let Ok(link) = std::fs::read_link(path) else {
        return replace_file(path, &text, links, read);
    };
    let link_directory = path.parent().unwrap_or(Path::new("."));
    let target = match std::fs::canonicalize(path) {
        Ok(target) => target,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => link_directory.join(&link),
        Err(e) => {
            return Err(Fail::error(format!(
                "Cannot resolve {}: {e}",
                path.display()
            )))
        }
    };

    let temporary_link = link_directory.join(temporary_name(path, ".link"));
    let _ = std::fs::remove_file(&temporary_link);
    std::os::unix::fs::symlink(&link, &temporary_link)
        .map_err(|e| Fail::error(format!("Cannot write {}: {e}", temporary_link.display())))?;
    if let Err(failure) = replace_file(&target, &text, links, read) {
        let _ = std::fs::remove_file(&temporary_link);
        return Err(failure);
    }
    rename_over(&temporary_link, path)
}

/// What a write does with a file that has a second hard link.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Links {
    /// Change nothing and fail.
    Refuse,
    /// Rename a new file over the name; the other names keep the old text.
    Cut,
}

/// Replace the regular file at `path` with `text` through a temporary file in
/// its directory.
fn replace_file(path: &Path, text: &str, links: Links, read: Option<&[u8]>) -> Result<()> {
    use std::os::unix::fs::MetadataExt;

    if links == Links::Refuse && std::fs::metadata(path).is_ok_and(|metadata| metadata.nlink() > 1)
    {
        return Err(Fail::error(format!(
            "Cannot rewrite {}: it has a second hard link, which the rewrite would cut off. \
             Replace the hard link with a symlink, or edit the file by hand.",
            path.display()
        )));
    }
    create_folder_of(path)?;
    let directory = folder_of(path);

    let temporary = directory.join(temporary_name(path, ""));
    // Synced before the rename: some file systems commit the rename before
    // the data, and a power loss between the two leaves the rules file empty.
    write_synced(std::fs::File::create(&temporary), text.as_bytes()).map_err(|e| {
        // A write that fails after creating the file (a full disk) must not
        // leave it next to the rules file.
        let _ = std::fs::remove_file(&temporary);
        Fail::error(format!("Cannot write {}: {e}", temporary.display()))
    })?;
    // The new file takes the place of the old one, so it keeps its mode.
    if let Ok(metadata) = std::fs::metadata(path) {
        let _ = std::fs::set_permissions(&temporary, metadata.permissions());
    }
    // Last before the rename, so that the time in which a save is lost is short.
    if let Err(failure) = refuse_if_changed(path, read) {
        let _ = std::fs::remove_file(&temporary);
        return Err(failure);
    }
    rename_over(&temporary, path)
}

fn refuse_if_changed(path: &Path, read: Option<&[u8]>) -> Result<()> {
    if read_file(path)?.as_deref() == read {
        return Ok(());
    }
    Err(Fail::error(format!(
        "Cannot rewrite {}: another program changed it in the meantime. \
         Nothing was written; run the command again.",
        path.display()
    )))
}

fn write_synced(file: std::io::Result<std::fs::File>, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;

    let mut file = file?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// `.<name of path><infix>.<pid>`. The leading dot keeps the extension from
/// reading the file as a drop-in before the rename.
fn temporary_name(path: &Path, infix: &str) -> std::ffi::OsString {
    let mut name = std::ffi::OsString::from(".");
    name.push(path.file_name().unwrap_or_default());
    name.push(format!("{infix}.{}", std::process::id()));
    name
}

fn rename_over(temporary: &Path, path: &Path) -> Result<()> {
    std::fs::rename(temporary, path).map_err(|e| {
        let _ = std::fs::remove_file(temporary);
        Fail::error(format!("Cannot replace {}: {e}", path.display()))
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn temporary_name_is_a_dot_name_after_the_target() {
        let pid = std::process::id();
        assert_eq!(
            temporary_name(Path::new("/x/rules.d/revier.json"), ""),
            std::ffi::OsString::from(format!(".revier.json.{pid}"))
        );
        assert_eq!(
            temporary_name(Path::new("rules.json"), ".link"),
            std::ffi::OsString::from(format!(".rules.json.link.{pid}"))
        );
        assert!(!rules::is_drop_in_name(
            &temporary_name(Path::new("revier.json"), "").to_string_lossy()
        ));
    }

    #[test]
    fn drop_in_folder_is_beside_rules_json() {
        assert_eq!(
            drop_in_folder(Path::new("/c/gnome-window-control/rules.json")),
            Path::new("/c/gnome-window-control/rules.d")
        );
    }

    fn scratch_folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("wctl-{name}-{}", std::process::id()));
        std::fs::remove_dir_all(&folder).ok();
        std::fs::create_dir_all(&folder).expect("a scratch folder");
        folder
    }

    /// A dotfiles copy kept as a hard link is refused with nothing changed; a
    /// drop-in is renamed into place whatever its links.
    #[test]
    fn a_write_refuses_a_hard_link_unless_the_file_is_a_drop_in() {
        use std::os::unix::fs::MetadataExt;

        let folder = scratch_folder("hard-link");
        let (file, other_name) = (folder.join("rules.json"), folder.join("dotfiles.json"));
        let document = [json!({"match": {"class": "foot"}, "tile": "right"})];
        let written = "[\n  {\n    \"match\": {\n      \"class\": \"foot\"\n    },\n    \"tile\": \"right\"\n  }\n]\n";

        std::fs::write(&file, "[]\n").unwrap();
        std::fs::hard_link(&file, &other_name).unwrap();
        let inode = std::fs::metadata(&file).unwrap().ino();
        let refused = write_atomically(&file, &document, Links::Refuse, Some(b"[]\n"))
            .unwrap_err()
            .to_string();
        assert!(refused.contains("it has a second hard link"), "{refused}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "[]\n");
        assert_eq!(std::fs::metadata(&file).unwrap().ino(), inode);

        write_atomically(&file, &document, Links::Cut, Some(b"[]\n")).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), written);
        assert_eq!(std::fs::read_to_string(&other_name).unwrap(), "[]\n");

        // With one name left, the rename is not refused.
        write_atomically(&file, &[], Links::Refuse, Some(written.as_bytes())).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "[]\n");
        let names: Vec<_> = std::fs::read_dir(&folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names.len(), 2, "left behind: {names:?}");

        assert_eq!(Target::User.links(), Links::Refuse);
        assert_eq!(Target::Other.links(), Links::Refuse);
        assert_eq!(Target::DropIn("a.json".to_string()).links(), Links::Cut);
        std::fs::remove_dir_all(&folder).ok();
    }

    /// A save by a program that takes no lock, between the read and the rename,
    /// stays: a changed, a new and a deleted file, and one behind a symlink.
    #[test]
    fn a_write_refuses_a_file_that_changed_after_the_read() {
        let folder = scratch_folder("changed");
        let (file, link) = (folder.join("rules.json"), folder.join("link.json"));
        std::os::unix::fs::symlink("rules.json", &link).unwrap();
        let (old, saved) = (
            "[]\n",
            "[{\"match\":{\"class\":\"foot\"},\"tile\":\"left\"}]\n",
        );

        for (path, before, after) in [
            (&file, Some(old), Some(saved)),
            (&file, None, Some(saved)),
            (&file, Some(old), None),
            (&link, Some(old), Some(saved)),
        ] {
            let put = |text: Option<&str>| match text {
                Some(text) => std::fs::write(&file, text).unwrap(),
                None => std::fs::remove_file(&file).unwrap_or_default(),
            };
            put(before);
            let (document, read) = load_to_rewrite(path).unwrap();
            put(after);

            let refusal = write_atomically(path, &document, Links::Refuse, read.as_deref())
                .unwrap_err()
                .to_string();
            assert!(
                refusal.contains("another program changed it in the meantime"),
                "{before:?} to {after:?}: {refusal}"
            );
            assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), after);
            let left = std::fs::read_dir(&folder).unwrap().count();
            assert_eq!(left, 1 + usize::from(after.is_some()), "a file is left");
        }
        std::fs::remove_dir_all(&folder).ok();
    }

    /// The extension loads a file that is not UTF-8, so `check`, `list` and
    /// `test` read it as the extension does; `add` and `remove` would write
    /// U+FFFD over the bytes, and refuse it.
    #[test]
    fn a_file_that_is_not_utf8_loads_and_is_not_rewritten() {
        let folder = scratch_folder("latin-1");
        let file = folder.join("rules.json");
        std::fs::write(
            &file,
            b"[{\"match\":{\"title\":\"Caf\xe9\"},\"tile\":\"left\"}]",
        )
        .unwrap();

        let (raw, compiled) = read_rules(&file, false)
            .expect("the extension loads it")
            .expect("the file exists");
        assert_eq!(
            raw,
            vec![json!({"match": {"title": "Caf\u{fffd}"}, "tile": "left"})]
        );
        assert_eq!(compiled.len(), 1);

        let Err(refusal) = load_to_rewrite(&file) else {
            panic!("a rewrite would lose the bytes");
        };
        assert_eq!(
            refusal.to_string(),
            format!(
                "Cannot rewrite {}: it has bytes that are not UTF-8, and they would be lost. \
                 Save the file as UTF-8 first.",
                file.display()
            )
        );
        std::fs::remove_dir_all(&folder).ok();
    }
}
