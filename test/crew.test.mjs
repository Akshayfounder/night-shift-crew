import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, startScriptedServer } from "../src/scripted-server.mjs";
import { buildReport, handoverPage, nextReview, recordTriageTool, sonarGate } from "../src/crew.mjs";

test("security reports outrank everything else", () => {
  assert.deepEqual(decide("The error page leaks the Authorization token"), { label: "security", priority: "P0" });
});

test("a typo in the docs is a P3", () => {
  assert.equal(decide("Typo in the readme").priority, "P3");
});

test("record_triage is idempotent by issue number", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-"));
  const tool = recordTriageTool(dir);
  const first = tool.execute({ number: 7, label: "bug", priority: "P1", note: "n" });
  const second = tool.execute({ number: 7, label: "docs", priority: "P3", note: "again" });
  assert.equal(first.recorded, true);
  assert.equal(second.recorded, false);
  const rows = readFileSync(join(dir, "triage.jsonl"), "utf8").trim().split("\n");
  assert.equal(rows.length, 1);
});

test("the scripted model streams a tool call for a triage prompt", async () => {
  const { baseUrl, close } = await startScriptedServer();
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "scripted",
        stream: true,
        messages: [
          { role: "system", content: "You triage one issue report." },
          { role: "user", content: "Issue #12: crash on start. Body: data loss after restart." }
        ]
      })
    });
    const body = await response.text();
    assert.match(body, /record_triage/);
    assert.match(body, /\[DONE\]/);
  } finally {
    await close();
  }
});

test("the review date follows the priority, not a model's mood", () => {
  const from = new Date("2026-12-21T04:00:00Z");
  assert.equal(nextReview("P0", from), "2026-12-22");
  assert.equal(nextReview("P1", from), "2026-12-22");
  assert.equal(nextReview("P2", from), "2026-12-24");
  assert.equal(nextReview("P3", from), "2026-12-28");
  assert.equal(nextReview("P9", from), "2026-12-24", "an unknown priority falls back to three days");
});

test("a triage record carries its review date", () => {
  const dir = mkdtempSync(join(tmpdir(), "crew-"));
  const result = recordTriageTool(dir).execute({ number: 11, label: "bug", priority: "P0", note: "n" });
  assert.match(result.nextReview, /^\d{4}-\d{2}-\d{2}$/);
});

test("the morning report leads with one number", () => {
  const records = [
    { number: 101, label: "bug", priority: "P1", note: "sync", at: "x", nextReview: "2026-12-21" },
    { number: 102, label: "docs", priority: "P3", note: "typo", at: "x", nextReview: "2026-12-28" }
  ];
  const report = buildReport(records, "2026-12-21");
  const lines = report.split("\n");
  assert.equal(lines[0], "# Morning report");
  assert.equal(lines[2], "**1 issue needs you today.**");
  assert.match(report, /#101 bug P1/);
  assert.match(report, /2 issues triaged: 1 bug, 1 docs/);
  assert.match(report, /2026-12-28 — #102/);
});

test("the report says plainly when nothing is due", () => {
  const records = [{ number: 1, label: "docs", priority: "P3", note: "n", at: "x", nextReview: "2027-01-01" }];
  assert.match(buildReport(records, "2026-12-21"), /Nothing is due today/);
  assert.match(buildReport(records, "2026-12-21"), /\*\*0 issues need you today\.\*\*/);
});

test("the handover sheet has both views and the real numbers", () => {
  const records = [
    { number: 101, label: "bug", priority: "P0", note: "sync", at: "x", nextReview: "2026-12-22" },
    { number: 102, label: "docs", priority: "P3", note: "typo", at: "x", nextReview: "2026-12-28" }
  ];
  const html = handoverPage(records, [{ number: 101 }, { number: 102 }, { number: 103 }], "2026-12-21");
  assert.match(html, /For the maintainer/);
  assert.match(html, /For whoever asks how it is going/);
  assert.match(html, /2 triaged · 1 still open/);
  assert.match(html, /#101/);
  assert.match(html, /No model wrote this page/);
});

test("the handover sheet escapes issue text instead of injecting it", () => {
  const records = [{ number: 5, label: "bug", priority: "P2", note: "<script>alert(1)</script>", at: "x", nextReview: "2026-12-24" }];
  const html = handoverPage(records, [], "2026-12-21");
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.match(html, /&lt;script&gt;/);
});

test("the report carries the SonarQube gate line the agents read", async () => {
  const ok = await sonarGate("proj", async () => ({ ok: true, json: async () => ({ projectStatus: { status: "OK", conditions: [] } }) }));
  assert.match(ok, /Passed/);
  const failed = await sonarGate("proj", async () => ({
    ok: true,
    json: async () => ({ projectStatus: { status: "ERROR", conditions: [{ metricKey: "new_coverage", status: "ERROR" }] } })
  }));
  assert.match(failed, /ERROR/);
  assert.match(failed, /new_coverage/);
  const down = await sonarGate("proj", async () => { throw new Error("network down"); });
  assert.match(down, /could not be read/);
  const report = buildReport([], "2026-12-21", "Quality gate: **Passed** on main.");
  assert.match(report, /## SonarQube/);
});
