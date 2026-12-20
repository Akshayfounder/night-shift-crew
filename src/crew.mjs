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
      const row = { number, label, priority, note, at: new Date().toISOString() };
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
