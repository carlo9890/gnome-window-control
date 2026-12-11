// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// Validation for the rules editor: the extension's own compileRules, plus the
// line the first error is on, so the editor can mark it, and the addition of a
// rule at the start of the text. Imports only rules-format.js, which imports nothing.

import { compileRules } from '../rules-format.js';

export function rulesLabel(count) {
    return count === 1 ? '1 rule' : `${count} rules`;
}

// The subtitle of a drop-in file's row.
export function ruleSummary(text) {
    const result = checkRules(text);
    return result.ok ? rulesLabel(result.count) : result.message;
}

// `text` with `rule` added as the first element of its array, so that it wins
// over an older rule for the same window, or null when `text` is no JSON
// array. The other rules keep their form.
export function prependRule(text, rule) {
    let rules;
    try {
        rules = JSON.parse(text);
    } catch {
        return null;
    }
    if (!Array.isArray(rules))
        return null;
    if (rules.length === 0)
        return `[\n  ${rule}\n]\n`;
    const open = text.indexOf('[') + 1;
    const rest = text.slice(open);
    return `${text.slice(0, open)}\n  ${rule},${/^[ \t]*\r?\n/.test(rest) ? '' : '\n  '}${rest}`;
}

// { ok: true, count } or { ok: false, message, line }, with `line` 1-based, or
// null when the message names no place in the text.
export function checkRules(text) {
    try {
        return { ok: true, count: compileRules(text).length };
    } catch (e) {
        return { ok: false, message: e.message, line: errorLine(text, e.message) };
    }
}

// The line ends of the editor's GtkTextBuffer. JSON.parse counts the same,
// except U+2029, which a string can hold.
const LINE_END = /\r\n|[\r\n\u2029]/g;
const JSON_LINE_END = /\r\n|[\r\n]/g;

function lineAt(text, offset) {
    return (text.slice(0, offset).match(LINE_END)?.length ?? 0) + 1;
}

function errorLine(text, message) {
    const json = /at line (\d+) column (\d+)/.exec(message);
    if (json) {
        const lineStarts = [0, ...[...text.matchAll(JSON_LINE_END)].map(end => end.index + end[0].length)];
        return lineAt(text, lineStarts[Number(json[1]) - 1] + Number(json[2]) - 1);
    }
    const rule = /^rules\[(\d+)\]/.exec(message);
    if (rule) {
        const offset = elementOffsets(text)[Number(rule[1])];
        if (offset !== undefined)
            return lineAt(text, offset);
    }
    return null;
}

// The offset of each element of the top-level array. Called only on text that
// JSON.parse accepted.
export function elementOffsets(text) {
    const offsets = [];
    let depth = 0;
    let inString = false;
    let escaped = false;
    let expectElement = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inString) {
            if (escaped)
                escaped = false;
            else if (c === '\\')
                escaped = true;
            else if (c === '"')
                inString = false;
            continue;
        }
        if (/\s/.test(c))
            continue;
        if (depth === 1 && expectElement) {
            expectElement = false;
            if (c !== ']')
                offsets.push(i);
        }
        if (c === '"') {
            inString = true;
        } else if (c === '[' || c === '{') {
            depth++;
            if (depth === 1)
                expectElement = true;
        } else if (c === ']' || c === '}') {
            depth--;
        } else if (c === ',' && depth === 1) {
            expectElement = true;
        }
    }
    return offsets;
}
