import { existsSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, anchors, codeBlocks, links, markdownFiles, read } from "./kit.js";

/**
 * Item 11: every link and heading in the documentation. Relative links must point at files that exist, and their
 * #anchors at headings that exist (GitHub's anchor rules); every file the README links to exists; every code block
 * says its language. Links to other sites are listed but not fetched (the tests run offline).
 */

describe("links, anchors and code blocks in the documentation", () => {
  const files = markdownFiles();

  it("covers the documentation files", () => {
    expect(files).toContain("README.md");
    expect(files.filter((f) => f.startsWith("docs/")).length).toBeGreaterThanOrEqual(9);
  });

  it("every relative link points at a file that exists, and every #anchor at a heading that exists", () => {
    const broken: string[] = [];
    let checked = 0;
    for (const file of files) {
      for (const l of links(file)) {
        if (/^[a-z]+:/i.test(l.target)) continue; // http:, https:, mailto:
        const [path, anchor] = l.target.split("#") as [string, string | undefined];
        const target = path === "" ? file : normalize(join(dirname(file), path));
        checked += 1;
        if (!existsSync(join(ROOT, target))) {
          broken.push(`${file}:${l.line}: ${l.target} (no file ${target})`);
          continue;
        }
        if (anchor !== undefined && target.endsWith(".md") && !anchors(target).has(anchor)) broken.push(`${file}:${l.line}: ${l.target} (no heading #${anchor} in ${target})`);
      }
    }
    expect(broken).toEqual([]);
    expect(checked).toBeGreaterThan(20);
  });

  it("every file linked from the README exists", () => {
    const targets = links("README.md").filter((l) => !/^[a-z]+:/i.test(l.target)).map((l) => l.target.split("#")[0] as string);
    expect(targets.length).toBeGreaterThanOrEqual(10);
    for (const t of targets) expect(existsSync(join(ROOT, t)), t).toBe(true);
    // And every guide in docs/ is reachable from the README.
    const docs = files.filter((f) => f.startsWith("docs/"));
    expect(docs.filter((d) => !targets.includes(d))).toEqual([]);
  });

  it("every code block says its language", () => {
    const bare = files.flatMap((f) => codeBlocks(f)).filter((b) => b.lang === "").map((b) => `${b.file}:${b.line}`);
    expect(bare).toEqual([]);
  });

  it("no heading appears twice in one file at the same level under the same parent (anchors stay unique and meaningful)", () => {
    for (const file of files) {
      const hs = read(file).split("\n").filter((l) => /^#{1,2}\s/.test(l));
      const dup = hs.filter((h, i) => hs.indexOf(h) !== i);
      expect(dup, file).toEqual([]);
    }
  });

  it("links to other sites are well-formed https URLs", () => {
    const malformed: string[] = [];
    for (const file of files) {
      for (const l of links(file)) {
        if (!/^https?:/.test(l.target)) continue;
        try {
          new URL(l.target);
        } catch {
          malformed.push(`${file}:${l.line}`);
        }
      }
    }
    expect(malformed).toEqual([]);
  });
});
