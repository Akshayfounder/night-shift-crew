/**
 * The crew: two agents and the tools they are allowed to touch.
 *
 * Triage agent  - reads one incoming issue report and decides a label, a priority and one line of
 *                 reasoning, then calls record_triage. It has no other tool, so it cannot edit code.
 * Reporter agent- reads the night's triage records and writes the morning report. It has no tools.
 *
 * Both agents run on any OpenAI-compatible endpoint through chatCompletionsModel, which is how the
 * same code runs against a scripted local server in tests and against OpenRouter on the night shift.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  inputStep,
  outputStep,
  runAgent,
  tool
} from "@future-agi/omega-core";

export const LABELS = ["bug", "docs", "deps", "tests", "performance", "security", "question"];
export const PRIORITIES = ["P0", "P1", "P2", "P3"];

/** One model provider for the whole crew. `apiKey` is optional so a local server needs none. */
export function openRouterModel({ baseUrl, model, apiKey, id = "crew-model" }) {
  return chatCompletionsModel({ id, baseUrl, model, ...(apiKey ? { apiKey } : {}) });
}

/**
 * When an issue comes back. P0 and P1 are reviewed tomorrow, P2 in three days, P3 in a week, so a
 * triaged-but-unresolved issue returns to the queue instead of scrolling away. Deterministic on purpose:
 * no model decides when a human sees something again.
 */
export const REVIEW_LADDER = { P0: 1, P1: 1, P2: 3, P3: 7 };

export function nextReview(priority, from = new Date()) {
  const days = REVIEW_LADDER[priority] ?? 3;
  return new Date(from.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

/** A tool that writes one triage decision to disk. Idempotent by issue number. */
export function recordTriageTool(stateDir) {
  const file = join(stateDir, "triage.jsonl");
  return tool({
    name: "record_triage",
    description: "Record the triage decision for one issue. Call it once, after you have decided.",
    inputSchema: { number: "number", label: "string", priority: "string", note: "string" },
    execute: ({ number, label, priority, note }) => {
      mkdirSync(stateDir, { recursive: true });
      const already = existsSync(file)
        ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [];
      if (already.some((row) => row.number === number)) return { recorded: false, number, reason: "already triaged" };
      const at = new Date();
      const row = { number, label, priority, note, at: at.toISOString(), nextReview: nextReview(priority, at) };
      appendFileSync(file, `${JSON.stringify(row)}\n`);
      return { recorded: true, ...row };
    }
  });
}

export function triageAgentSpec(model, toolNames = ["record_triage"]) {
  return {
    id: "triage",
    name: "Triage agent",
    instructions:
      "You triage one issue report for a small engineering team. Choose exactly one label from " +
      `${LABELS.join(", ")} and one priority from ${PRIORITIES.join(", ")}. ` +
      "P0 is data loss, a security hole or a total outage; P1 breaks a common path; P2 is a real bug " +
      "with a workaround; P3 is cosmetic or a question. Write the note as one plain sentence for the " +
      "morning report, no jargon. Then call record_triage with your decision and nothing else.",
    model: model.id,
    tools: toolNames
  };
}

export function reporterAgentSpec(model) {
  return {
    id: "reporter",
    name: "Reporter agent",
    instructions:
      "You write the morning report for an engineering team. Use only the records you are given. " +
      "Start with one sentence on what happened overnight, then a short list of what needs a human " +
      "today (P0 and P1 first), then a count per label. No praise, no filler, no invented issues.",
    model: model.id,
    tools: []
  };
}

/** One issue, one workflow: input -> triage agent -> output. Checkpointed after every superstep. */
export function triageWorkflow(model, issue, stateDir) {
  const record = recordTriageTool(stateDir);
  return defineWorkflow({
    id: `triage-${issue.number}`,
    name: `Triage issue #${issue.number}`,
    steps: [
      inputStep(),
      agentStep("triage", triageAgentSpec(model, [record.name]), {
        input:
          `Issue #${issue.number}: ${issue.title}\n` +
          `Reported by: ${issue.reporter}\n` +
          `Body: ${issue.body}`
      }),
      outputStep("final", { inputFrom: "nodes.triage.content" })
    ]
  }).workflow;
}

export function createRunner(model, stateDir, onEvent) {
  const tools = new ToolRegistry();
  tools.register(recordTriageTool(stateDir));
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
  return new AgentWorkflowRunner({
    runtime,
    agents: [triageAgentSpec(model), reporterAgentSpec(model)],
    ...(onEvent ? { onEvent } : {})
  });
}

/** Run one issue to completion. Returns the agent's closing text. */
export async function triageOne({ model, issue, stateDir, onEvent, resumeCheckpoint }) {
  const runner = createRunner(model, stateDir, onEvent);
  const workflow = triageWorkflow(model, issue, stateDir);
  const result = resumeCheckpoint
    ? await runner.resume(workflow, { input: resumeCheckpoint.state.input }, { checkpoint: resumeCheckpoint })
    : await runner.run(workflow, { input: { number: issue.number } });
  return result;
}

/** The morning report: one model call over the night's records. */
export async function writeMorningReport({ model, records }) {
  const facts = records
    .map((r) => `#${r.number} ${r.label} ${r.priority}: ${r.note}`)
    .join("\n");
  const result = await runAgent(
    reporterAgentSpec(model),
    `Here are last night's triage records, one per line.\n\n${facts}\n\nWrite the morning report.`,
    { providers: [model] }
  );
  return result.content;
}

/**
 * The morning report. Deterministic: it is built from the records, not from a model call, so it cannot
 * fail and it cannot invent an issue. One number at the top, then what is due.
 */
/** The review date for a record, derived from when it was written if the row predates the field. */
export function reviewDate(row) {
  return row.nextReview ?? nextReview(row.priority, new Date(row.at));
}

export function buildReport(records, today = new Date().toISOString().slice(0, 10), gate = null) {
  const due = records.filter((row) => reviewDate(row) <= today);
  const counts = records.reduce((all, row) => ({ ...all, [row.label]: (all[row.label] ?? 0) + 1 }), {});
  const lines = [`# Morning report`, "", `**${due.length} ${due.length === 1 ? "issue needs" : "issues need"} you today.**`, ""];
  if (due.length === 0) lines.push("Nothing is due today. Everything triaged so far is waiting on its review date.", "");
  else {
    lines.push("## Due today", "");
    for (const row of due.sort((a, b) => a.priority.localeCompare(b.priority) || a.number - b.number)) {
      lines.push(`- #${row.number} ${row.label} ${row.priority} — ${row.note} (review ${reviewDate(row)})`);
    }
    lines.push("");
  }
  lines.push("## Covered", "", `${records.length} issues triaged: ` +
    Object.entries(counts).map(([label, count]) => `${count} ${label}`).join(", ") + ".", "");
  if (gate) lines.push("## SonarQube", "", gate, "");
  const next = records.filter((row) => reviewDate(row) > today).sort((a, b) => reviewDate(a).localeCompare(reviewDate(b)));
  if (next.length) {
    lines.push("## Coming back", "");
    for (const row of next.slice(0, 10)) lines.push(`- ${reviewDate(row)} — #${row.number} ${row.label} ${row.priority}`);
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * The handover sheet: one static page for someone who was not there. A maintainer view and a manager
 * view of the same records, built from the records alone, so it can be attached to a handover or read
 * by a parent, a lead, or whoever picks the queue up next.
 */
export function handoverPage(records, issues = [], today = new Date().toISOString().slice(0, 10)) {
  const esc = (value) => String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const seen = new Map();
  for (const row of records) seen.set(row.number, (seen.get(row.number) ?? 0) + 1);
  const repeated = [...seen.entries()].filter(([, count]) => count > 1).map(([number]) => number);
  const covered = records.length;
  const open = Math.max(0, issues.length - covered);
  const byPriority = ["P0", "P1", "P2", "P3"].map((p) => [p, records.filter((r) => r.priority === p).length]);
  const rows = records
    .slice()
    .sort((a, b) => a.priority.localeCompare(b.priority) || a.number - b.number)
    .map((r) => `<tr><td>#${esc(r.number)}</td><td>${esc(r.label)}</td><td>${esc(r.priority)}</td><td>${esc(r.note)}</td><td>${esc(reviewDate(r))}</td></tr>`)
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Night shift handover</title>
<style>
 body{font:16px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem;color:#111}
 h1{font-size:1.5rem;margin-bottom:.25rem} .big{font-size:2.5rem;font-weight:700;margin:.5rem 0}
 table{border-collapse:collapse;width:100%;margin:1rem 0} th,td{border-bottom:1px solid #ddd;padding:.4rem;text-align:left;font-size:.9rem}
 td:last-child,th:last-child{white-space:nowrap;width:6.5rem}
 .muted{color:#666} .two{display:flex;gap:2rem;flex-wrap:wrap} .two>div{flex:1 1 18rem}
</style></head><body>
<h1>Night shift handover</h1>
<p class="muted">Built from the run's own records on ${esc(today)}. No model wrote this page.</p>
<div class="big">${covered} triaged · ${open} still open</div>
<div class="two">
 <div><h2>For the maintainer</h2><p>${repeated.length ? `Triaged more than once: ${repeated.map((n) => `#${esc(n)}`).join(", ")}` : "Nothing was triaged twice."}</p>
 <p>${open ? `${open} issues in the queue have no record yet.` : "Every issue in the queue has a record."}</p></div>
 <div><h2>For whoever asks how it is going</h2><p>${byPriority.map(([p, n]) => `${p}: ${n}`).join(" · ")}</p>
 <p>${records.filter((r) => reviewDate(r) <= today).length} due for review today.</p></div>
</div>
<table><thead><tr><th>Issue</th><th>Label</th><th>Priority</th><th>What it is</th><th>Review</th></tr></thead>
<tbody>
${rows}
</tbody></table>
</body></html>
`;
}

/**
 * The quality gate, read the way a maintainer would read it before trusting the night's work.
 * Public project, so no token is involved; a failure here is reported, never thrown, because the
 * morning report is worth more than the gate line it is missing.
 */
export async function sonarGate(projectKey = process.env.SONAR_PROJECT_KEY || "Akshayfounder_night-shift-crew", fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(`https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`);
    if (!response.ok) return `Quality gate: could not be read (HTTP ${response.status}).`;
    const body = await response.json();
    const status = body?.projectStatus?.status;
    const failed = (body?.projectStatus?.conditions ?? []).filter((row) => row.status === "ERROR").map((row) => row.metricKey);
    if (status === "OK") return "Quality gate: **Passed** on main.";
    if (!status) return "Quality gate: could not be read (no status in the response).";
    return `Quality gate: **${status}** on main${failed.length ? `, failing: ${failed.join(", ")}` : ""}. This needs you before the next shift.`;
  } catch (error) {
    return `Quality gate: could not be read (${error.message}).`;
  }
}
