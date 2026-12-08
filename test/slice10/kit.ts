import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/** Shared helpers for the slice 10 (documentation) tests: reading the Markdown files the way a reader sees them. */

export const ROOT = new URL("../../", import.meta.url).pathname;

export function tempDir(prefix = "bk-slice10-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, path: (name: string) => join(dir, name), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Every Markdown file a reader gets: the top-level ones and everything under docs/. Paths relative to the root. */
export function markdownFiles(): string[] {
  const top = readdirSync(ROOT).filter((f) => f.endsWith(".md"));
  const docs = readdirSync(join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`);
  return [...top, ...docs].sort();
}

export function read(file: string): string {
  return readFileSync(join(ROOT, file), "utf8");
}

export interface CodeBlock {
  readonly file: string;
  /** 1-based line of the opening fence. */
  readonly line: number;
  readonly lang: string;
  readonly content: string;
}

/** The fenced code blocks of a Markdown text, with the language written after the opening fence ("" if none). */
export function codeBlocks(file: string, text = read(file)): CodeBlock[] {
  const out: CodeBlock[] = [];
  const lines = text.split("\n");
  let open: { line: number; lang: string; indent: string; body: string[] } | null = null;
  lines.forEach((l, i) => {
    if (open) {
      if (/^\s*```\s*$/.test(l)) {
        out.push({ file, line: open.line, lang: open.lang, content: open.body.join("\n") });
        open = null;
      } else open.body.push(l.startsWith(open.indent) ? l.slice(open.indent.length) : l);
      return;
    }
    const m = /^(\s*)```(.*)$/.exec(l);
    if (m) open = { line: i + 1, lang: (m[2] as string).trim(), indent: m[1] as string, body: [] };
  });
  if (open) throw new Error(`${file}:${(open as { line: number }).line}: a code block is never closed`);
  return out;
}

/** The text outside code blocks (code blocks become empty lines, so line numbers still match). */
export function prose(text: string): string {
  let inside = false;
  return text
    .split("\n")
    .map((l) => {
      if (/^\s*```/.test(l)) {
        inside = !inside;
        return "";
      }
      return inside ? "" : l;
    })
    .join("\n");
}

/** GitHub's anchor for a heading: formatting dropped, lower case, punctuation removed, spaces to hyphens. */
export function slug(heading: string): string {
  return heading
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, "$1")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** The anchors of a file's headings, with GitHub's -1, -2 suffixes for repeats. */
export function anchors(file: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const l of prose(read(file)).split("\n")) {
    const m = /^#{1,6}\s+(.*)$/.exec(l);
    if (!m) continue;
    const base = slug(m[1] as string);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}

export interface Link {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly target: string;
}

/** Markdown links [text](target) outside code blocks and inline code. */
export function links(file: string): Link[] {
  const out: Link[] = [];
  prose(read(file))
    .split("\n")
    .forEach((l, i) => {
      const withoutCode = l.replace(/`[^`]*`/g, "");
      for (const m of withoutCode.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)) out.push({ file, line: i + 1, text: m[1] as string, target: m[2] as string });
    });
  return out;
}

/** Every file under a folder, relative to the root. */
export function filesUnder(dir: string): string[] {
  const abs = join(ROOT, dir);
  return readdirSync(abs).flatMap((f) => {
    const p = join(abs, f);
    return statSync(p).isDirectory() ? filesUnder(relative(ROOT, p)) : [relative(ROOT, p)];
  });
}

/** A block of a Markdown file between two marker comments, e.g. <!-- example:start --> and <!-- example:end -->. */
export function between(text: string, start: string, end: string): string {
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a < 0 || b < 0 || b < a) throw new Error(`markers ${start} / ${end} not found`);
  return text.slice(a + start.length, b);
}
