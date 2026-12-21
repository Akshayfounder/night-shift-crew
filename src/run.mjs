#!/usr/bin/env node
/**
 * The night shift.
 *
 * Reads the issue inbox, triages one issue every INTERVAL_MINUTES for DURATION_HOURS, and writes a
 * timestamped line to runs/night-shift.log for every step. Progress lives in state/progress.json and
 * a workflow checkpoint per issue, both written before the next issue starts, so a process that is
 * killed halfway through the night picks up at the issue it was on rather than starting over.
 *
 *   node src/run.mjs                 # the real night: OpenRouter free model, one issue per interval
 *   node src/run.mjs --once          # a single issue, for a quick look
 *   node src/run.mjs --dry-run       # a local scripted server, no key, no network, for tests
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildReport, handoverPage, openRouterModel, sonarGate, triageOne } from "./crew.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const RUNS = join(ROOT, "runs");
const STATE = join(ROOT, "state");
const LOG = join(RUNS, process.env.LOG_FILE || "night-shift.log");
const PROGRESS = join(STATE, "progress.json");
const TRIAGE = join(STATE, "triage.jsonl");

const argv = new Set(process.argv.slice(2));
const dryRun = argv.has("--dry-run");
const once = argv.has("--once");
const reportOnly = argv.has("--report-only");

function env(name, fallback) {
  if (process.env[name]) return process.env[name];
  const file = join(ROOT, ".env");
  if (existsSync(file)) {
    const line = readFileSync(file, "utf8").split("\n").find((row) => row.startsWith(`${name}=`));
    if (line) return line.slice(name.length + 1).trim();
  }
  return fallback;
}

function log(message) {
  mkdirSync(RUNS, { recursive: true });
  const stamp = new Date().toISOString();
  const line = `${stamp} ${message}`;
  appendFileSync(LOG, `${line}\n`);
  process.stdout.write(`${line}\n`);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file}.tmp`, file);
}

const loadInbox = () => readJson(join(ROOT, "issues", "inbox.json"), { issues: [] }).issues;
const loadRecords = () =>
  existsSync(TRIAGE)
    ? readFileSync(TRIAGE, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];

/** The model: the real endpoint, or a local scripted one for --dry-run. */
async function pickModel() {
  if (!dryRun) {
    const keyFile = env("OMEGA_MODEL_API_KEY_FILE", "");
    const apiKey = keyFile && existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : undefined;
    if (!apiKey) throw new Error("no model key: set OMEGA_MODEL_API_KEY_FILE to the vault file for this run");
    return {
      model: openRouterModel({
        baseUrl: env("OMEGA_MODEL_BASE_URL", "https://openrouter.ai/api/v1"),
        model: env("OMEGA_MODEL", "scaledown/toolcall-fast:free"),
        apiKey
      })
    };
  }
  const { startScriptedServer } = await import("./scripted-server.mjs");
  const { baseUrl, close } = await startScriptedServer();
  return { model: openRouterModel({ baseUrl, model: "scripted" }), close };
}

/** Checkpoint handler: write each checkpoint to disk before the next superstep runs. */
function checkpointSaver(issueNumber) {
  const file = join(STATE, `checkpoint-${issueNumber}.json`);
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    writeJsonAtomic(file, { workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
  };
}

async function main() {
  mkdirSync(RUNS, { recursive: true });
  mkdirSync(STATE, { recursive: true });

  const issues = loadInbox();
  const queue = reportOnly ? [] : issues;
  const intervalMs = Number(env("INTERVAL_MINUTES", "10")) * 60_000;
  const durationMs = Number(env("DURATION_HOURS", "6")) * 3_600_000;
  const startedAt = Date.now();
  const progress = readJson(PROGRESS, { nextIndex: 0, startedAt: new Date().toISOString() });

  // --report-only builds the report from the records, so it must not need a model or a key at all.
  const { model, close } = reportOnly ? { model: null, close: null } : await pickModel();
  log(`start nextIndex=${progress.nextIndex} of ${queue.length} interval=${intervalMs / 60_000}m dryRun=${dryRun}`);

  try {
    for (let index = progress.nextIndex; index < queue.length; index += 1) {
      if (!once && Date.now() - startedAt > durationMs) {
        log(`duration reached after ${issues[index - 1] ? `#${issues[index - 1].number}` : "no issue"}`);
        break;
      }
      const issue = queue[index];
      const checkpointFile = join(STATE, `checkpoint-${issue.number}.json`);
      const resume = existsSync(checkpointFile) ? readJson(checkpointFile, null) : null;
      if (resume) log(`resume #${issue.number} from checkpoint superstep=${resume.checkpoint?.superstep ?? "?"}`);

      try {
        await triageOne({ model, issue, stateDir: STATE, onEvent: checkpointSaver(issue.number), resumeCheckpoint: resume?.checkpoint });
        const recorded = loadRecords().some((row) => row.number === issue.number);
        if (!recorded) throw new Error("no triage record was written: the model finished without calling record_triage");
        writeJsonAtomic(PROGRESS, { nextIndex: index + 1, startedAt: progress.startedAt });
        log(`done #${issue.number} (${index + 1}/${queue.length})`);
      } catch (error) {
        log(`fail #${issue.number}: ${error.message}`);
        if (once) throw error;
      }
      if (once) break;
      if (index < queue.length - 1) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    const records = loadRecords();
    if (records.length > 0) {
      const gate = reportOnly || !dryRun ? await sonarGate() : null;
      writeFileSync(join(RUNS, "morning-report.md"), `${buildReport(records, new Date().toISOString().slice(0, 10), gate)}\n`);
      writeFileSync(join(RUNS, "handover.html"), handoverPage(records, issues));
      log(`morning report and handover sheet written for ${records.length} issues`);
    }
  } finally {
    if (close) await close();
  }
}

main().catch((error) => {
  log(`fatal ${error.message}`);
  process.exitCode = 1;
});
