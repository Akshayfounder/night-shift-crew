/**
 * A local OpenAI-compatible server used by `--dry-run` and the tests.
 *
 * It answers like a careful but unimaginative triage model: it reads the issue out of the prompt,
 * picks a label and priority from keywords, and asks for record_triage. It exists so the whole night
 * can be exercised, including the kill-and-resume path, with no key, no network and no quota.
 */
import { createServer } from "node:http";

const RULES = [
  [/password|token|secret|auth bypass|xss|injection|leak/i, "security", "P0"],
  [/data loss|corrupt|deleted|crash on start|lost my/i, "bug", "P0"],
  [/fails|broken|wrong|error|exception|500|does not work/i, "bug", "P1"],
  [/slow|timeout|memory|latency|takes \d+ (seconds|minutes)/i, "performance", "P2"],
  [/flaky|intermittent|sometimes/i, "tests", "P2"],
  [/upgrade|dependency|version|deprecated|cve/i, "deps", "P2"],
  [/typo|readme|docs|documentation|example/i, "docs", "P3"],
  [/how do i|question|is it possible/i, "question", "P3"]
];

export function decide(text) {
  for (const [pattern, label, priority] of RULES) {
    if (pattern.test(text)) return { label, priority };
  }
  return { label: "bug", priority: "P2" };
}

function firstLine(text) {
  return String(text).split("\n")[0].slice(0, 90);
}

/** The reply for one chat-completions request. */
export function reply(body) {
  const messages = body.messages ?? [];
  const last = messages.at(-1) ?? {};
  const system = messages.find((m) => m.role === "system")?.content ?? "";
  const isReporter = /^You write the morning report/m.test(system);

  if (isReporter) {
    const facts = String(last.content ?? "").split("\n").filter((line) => line.startsWith("#"));
    const urgent = facts.filter((line) => / P0:| P1:/.test(line));
    const counts = facts.reduce((acc, line) => {
      const label = line.split(" ")[1];
      acc[label] = (acc[label] ?? 0) + 1;
      return acc;
    }, {});
    const tally = Object.entries(counts).map(([label, n]) => `${n} ${label}`).join(", ");
    return {
      content:
        `Overnight the crew triaged ${facts.length} issues: ${tally}.\n\n` +
        `Needs you today:\n${urgent.map((line) => `- ${line.replace(/^#/, "issue #")}`).join("\n") || "- nothing urgent"}`,
      usage: { inputTokens: 400, outputTokens: 120 }
    };
  }

  const hasToolResult = messages.some((m) => m.role === "tool");
  if (hasToolResult) {
    return { content: "Recorded.", usage: { inputTokens: 120, outputTokens: 4 } };
  }

  const prompt = String(last.content ?? "");
  const { label, priority } = decide(prompt);
  const note = firstLine(prompt.replace(/^Issue #\d+: /, ""));
  const number = Number((prompt.match(/^Issue #(\d+)/) ?? [])[1] ?? 0);
  return {
    content: "",
    toolCalls: [
      {
        id: `call_${number}`,
        name: "record_triage",
        arguments: { number, label, priority, note: `${priority} ${label}: ${note}` }
      }
    ],
    usage: { inputTokens: 180, outputTokens: 40 }
  };
}

export async function startScriptedServer(port = 0) {
  const server = createServer((request, response) => {
    if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const answer = reply(body);
      const payload = {
        id: "chatcmpl-scripted",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? "scripted",
        choices: [{ index: 0, message: { role: "assistant", ...answer }, finish_reason: answer.toolCalls ? "tool_calls" : "stop" }],
        usage: {
          prompt_tokens: answer.usage?.inputTokens ?? 0,
          completion_tokens: answer.usage?.outputTokens ?? 0,
          total_tokens: (answer.usage?.inputTokens ?? 0) + (answer.usage?.outputTokens ?? 0)
        }
      };
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const delta = answer.toolCalls
          ? { tool_calls: answer.toolCalls.map((call, index) => ({ index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) }
          : { content: answer.content };
        const chunk = {
          id: payload.id,
          object: "chat.completion.chunk",
          created: payload.created,
          model: payload.model,
          choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: answer.toolCalls ? "tool_calls" : "stop" }],
          usage: payload.usage
        };
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        response.write("data: [DONE]\n\n");
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: bound } = server.address();
  return { baseUrl: `http://127.0.0.1:${bound}/v1`, close: () => new Promise((resolve) => server.close(resolve)) };
}
