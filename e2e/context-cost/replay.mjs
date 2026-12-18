#!/usr/bin/env node

/**
 * Replays only redacted trace/usage metadata. It never prints model text,
 * browser fields, mailbox data, images, credentials, or raw receipts.
 *
 * Usage:
 *   node e2e/context-cost/replay.mjs <agent-trace.jsonl> <model-usage.jsonl>
 */
import { readFile } from "node:fs/promises";

const [tracePath, usagePath] = process.argv.slice(2);
if (!tracePath || !usagePath) throw new Error("usage: replay.mjs <agent-trace.jsonl> <model-usage.jsonl>");

const trace = await readJsonLines(tracePath);
const usage = await readJsonLines(usagePath);
const requests = trace.filter((entry) => entry.type === "model.request");
const responses = trace.filter((entry) => entry.type === "model.response");
const feedback = trace.filter((entry) => entry.type === "execution.feedback");
const requestInputs = usage.map((entry) => entry.usage?.inputTokens ?? 0);
const outputTokens = usage.map((entry) => entry.usage?.outputTokens ?? 0);

console.log(JSON.stringify({
  traceBytes: Buffer.byteLength(await readFile(tracePath)),
  usageBytes: Buffer.byteLength(await readFile(usagePath)),
  modelRequests: requests.length,
  modelResponses: responses.length,
  maxHistoryItems: Math.max(0, ...requests.map((entry) => Number(entry.historyItems ?? 0))),
  observationTextLengths: requests.map((entry) => Number(entry.observation?.textLength ?? 0)),
  observationFieldCounts: requests.map((entry) => Array.isArray(entry.observation?.fieldKeys) ? entry.observation.fieldKeys.length : 0),
  rawFeedbackBytes: feedback.map((entry) => JSON.stringify(entry.result ?? null).length),
  maxRawFeedbackBytes: Math.max(0, ...feedback.map((entry) => JSON.stringify(entry.result ?? null).length)),
  inputTokens: requestInputs.reduce((sum, value) => sum + value, 0),
  outputTokens: outputTokens.reduce((sum, value) => sum + value, 0),
  maxInputTokens: Math.max(0, ...requestInputs),
}, null, 2));

async function readJsonLines(path) {
  const text = await readFile(path, "utf8");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
