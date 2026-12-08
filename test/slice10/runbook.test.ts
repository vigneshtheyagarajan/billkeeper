import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, codeBlocks } from "./kit.js";

/**
 * Item 9: docs/runbook.md shows the real output of each procedure. test/slice10/runbook/run-all.sh ran them on real
 * database files and kept one transcript per incident; the document must show exactly those transcripts, in order,
 * and each must end the way the procedure says (verify clean, or the deliveries sent).
 */

const blocks = codeBlocks("docs/runbook.md").filter((b) => b.lang === "text");
const INCIDENTS = ["stuck", "failing", "locked", "backlog", "damaged"];

describe("the runbook", () => {
  it("shows exactly the transcripts of the real runs, one per incident", () => {
    // HTTP header lines printed by curl end in CRLF; Markdown shows them as plain lines.
    const transcript = (n: string) => readFileSync(join(ROOT, "test/slice10/runbook", `${n}.txt`), "utf8").replace(/\r\n/g, "\n").trimEnd();
    expect(blocks.map((b) => b.content)).toEqual(INCIDENTS.map(transcript));
  });

  it("each procedure starts from the problem and ends with it solved", () => {
    const t = Object.fromEntries(INCIDENTS.map((n, i) => [n, blocks[i]!.content]));
    // stuck: verify finds it, the run names it (exit 2), the repair, then a clean run and a clean verify.
    expect(t["stuck"]).toMatch(/ERROR \[missing-plan\][\s\S]*error on sub_\w+: plan plan_\w+ does not exist\n\(exit 2\)[\s\S]*\(exit 0\)\n\$ billkeeper verify\n.*\nOK\n\(exit 0\)$/);
    // failing: an open invoice with two failed attempts, paid now, the subscription active again, verify OK.
    expect(t["failing"]).toMatch(/attemptCount: 2[\s\S]*"outcome":"paid"[\s\S]*\nactive\n[\s\S]*OK\n\(exit 0\)$/);
    // locked: 503 busy with Retry-After, the holder found and stopped, the same write succeeds.
    expect(t["locked"]).toMatch(/"code":"busy"[\s\S]*HTTP\/1\.1 503 Service Unavailable\nretry-after: 1[\s\S]*error: busy: [\s\S]*\$ kill \d+[\s\S]*"email":"new@example.com"[\s\S]*OK\n\(exit 0\)$/);
    // backlog: 30 to retry, visible in the metrics, then all 30 delivered.
    expect(t["backlog"]).toMatch(/30 to retry[\s\S]*billkeeper_webhook_deliveries_retrying 30[\s\S]*30 delivered, 0 to retry, 0 dead[\s\S]*billkeeper_webhook_deliveries_retrying 0/);
    // damaged: the duplicate found, reversed with a note, verify OK.
    expect(t["damaged"]).toMatch(/ERROR \[duplicate-payment\][\s\S]*took back 40\.00 EUR[\s\S]*OK\n\(exit 0\)$/);
  });
});
