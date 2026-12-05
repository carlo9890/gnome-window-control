#!/usr/bin/env python3
"""check-markdown-links.py - Fail unless every relative link and #anchor in the
Markdown files resolves, and every docs/decisions/NNNN citation in any file
names a record, and no comment in a .js, .rs or .sh file cites a record by its
bare number, such as "(0009)". Code spans and fences hold no links and are skipped; a citation
counts there too. An external URL is not checked. Not supported: setext
headings, <a> anchors, indented code blocks, emphasis, HTML or an image in a
heading, a heading in a list or a quote, an anchor on a folder, an unpaired
backtick in a table cell, escaped brackets, a query string, a parenthesis or a
space in a target, srcset, and a reference with no definition.
"""

import posixpath
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote

PROJECT_ROOT = Path(__file__).resolve().parent.parent

LIST_MARKER = r"(?:[-*+]|\d+[.)])[ \t]"
# Fences, comments and code spans in one pattern: the one that opens first wins.
SKIPPED = re.compile(
    rf"^[ \t>]*(?:{LIST_MARKER}[ \t]*)*(?P<fence>`{{3,}}(?=[^`\n]*$)|~{{3,}})[^\n]*\n.*?(?:^[ \t>]*(?P=fence)[`~]*[ \t]*$|\Z)"
    r"|<!--.*?-->"
    rf"|(?<![`\\])(?P<ticks>`+)(?!`)(?:(?!\n[ \t]*(?:\n|{LIST_MARKER}|\||>|#{{1,6}}[ \t])).)+?(?<!`)(?P=ticks)(?!`)",
    re.M | re.S,
)
HEADING = re.compile(r"^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$", re.M)
# An inline link or image, a reference definition, an HTML attribute.
LINK = re.compile(
    r"\]\(\s*<?([^)\s>]+)|^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*<?([^\s>]+)|\b(?:href|src)=[\"']([^\"']+)", re.M
)
EXTERNAL = re.compile(r"[a-z][a-z0-9+-]*:|//", re.I)
CITATION = re.compile(r"\bdecisions/(\d+(?:-[\w-]+(?:\.md)?)?)")
BARE_CITATION = re.compile(r"(?://|#).*?\((\d{4})\)")
SOURCE_SUFFIXES = (".js", ".rs", ".sh")


def blank(match):
    """Keep the line numbers of the text that follows."""
    return "\n" * match.group().count("\n")


def blank_unless_code_span(match):
    return match.group() if match["ticks"] else blank(match)


def anchors(markdown):
    """The GitHub heading slugs: a repeated slug gets -1, -2 and so on."""
    seen = {}
    found = set()
    for heading in HEADING.findall(SKIPPED.sub(blank_unless_code_span, markdown)):
        text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", heading)
        slug = re.sub(r"[^\w\- ]", "", text.lower()).replace(" ", "-")
        count = seen.get(slug, 0)
        seen[slug] = count + 1
        found.add(f"{slug}-{count}" if count else slug)
    return found


def line_of(text, match):
    return text.count("\n", 0, match.end()) + 1


# Untracked files too, so that a new file fails before it is committed.
listed = subprocess.run(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    cwd=PROJECT_ROOT, check=True, capture_output=True, text=True,
).stdout.split("\0")
files = {name for name in listed if name and (PROJECT_ROOT / name).is_file()}
folders = {parent.as_posix() for name in files for parent in Path(name).parents}
texts = {name: (PROJECT_ROOT / name).read_text(encoding="utf-8", errors="replace") for name in files}
markdown_files = sorted(name for name in files if name.endswith(".md"))
records = [Path(name).name for name in files if name.startswith("docs/decisions/")]

if not markdown_files or not records:
    sys.exit("Error: no Markdown file found, or no record in docs/decisions")

slugs = {name: anchors(texts[name]) for name in markdown_files}
errors = []
checked = 0

for name in markdown_files:
    text = SKIPPED.sub(blank, texts[name])
    for match in LINK.finditer(text):
        target = next(filter(None, match.groups()))
        if EXTERNAL.match(target):
            continue
        checked += 1
        path, _, anchor = unquote(target).partition("#")
        base = "" if path.startswith("/") else posixpath.dirname(name)
        resolved = posixpath.normpath(posixpath.join(base, path.lstrip("/"))) if path else name
        if resolved not in files and resolved not in folders:
            errors.append(f"{name}:{line_of(text, match)}: no such file: {target}")
        elif anchor and resolved in slugs and anchor not in slugs[resolved]:
            errors.append(f"{name}:{line_of(text, match)}: no such anchor: {target}")

for name in sorted(files):
    for match in CITATION.finditer(texts[name]):
        cited = match.group(1).removesuffix(".md")
        if not any(cited in (record[:4], record.removesuffix(".md")) for record in records):
            errors.append(f"{name}:{line_of(texts[name], match)}: no such record: {match.group()}")

record_numbers = {record[:4] for record in records}
for name in sorted(name for name in files if name.endswith(SOURCE_SUFFIXES)):
    for match in BARE_CITATION.finditer(texts[name]):
        if match.group(1) in record_numbers:
            errors.append(
                f"{name}:{line_of(texts[name], match)}: bare record number ({match.group(1)}):"
                f" cite it by path, docs/decisions/{match.group(1)}-....md (docs/DOCUMENTING.md, Checks)"
            )

if errors:
    print("Error: a Markdown link or a record citation does not resolve", file=sys.stderr)
    for error in errors:
        print(f"  {error}", file=sys.stderr)
    sys.exit(1)

print(f"All {checked} relative links in {len(markdown_files)} Markdown files resolve")
