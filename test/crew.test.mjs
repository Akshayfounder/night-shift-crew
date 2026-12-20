import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, startScriptedServer } from "../src/scripted-server.mjs";
import { recordTriageTool } from "../src/crew.mjs";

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
