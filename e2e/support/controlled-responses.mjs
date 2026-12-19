export const CONTROLLED_RESPONSES_PATH = "/responses";
export const CONTROLLED_OPENAI_KEY = "lightspeaker-controlled-local-key";
export const CONTROLLED_SAMPLE_FACTS = Object.freeze({
  place: "故宫博物院",
  schedule: "周二至周日 08:30-17:00",
  entrance: "午门",
});

export function controlledResponsesEndpoint(origin) {
  const url = new URL(origin);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("controlled Responses origin must be HTTP(S)");
  url.pathname = CONTROLLED_RESPONSES_PATH;
  url.search = "";
  url.hash = "";
  return url.href;
}

export function controlledModelEnvironment(baseEnvironment, selectedEnvironment, origin) {
  return { ...baseEnvironment, ...selectedEnvironment, OPENAI_API_KEY: CONTROLLED_OPENAI_KEY, OPENAI_BASE_URL: origin };
}

export function readSelectedEnvironment(text, names) {
  const selected = {};
  const allowed = new Set(names);
  for (const line of String(text).split(/\r?\n/u)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!match || !allowed.has(match[1])) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/u, "$2").trim();
    if (value) selected[match[1]] = value;
  }
  return selected;
}

export function summarizeProcessOutput(value) {
  const text = String(value ?? "");
  const errorCodes = [...text.matchAll(/\b(?:OPENAI_HTTP_\d{3}|HTTP\s+\d{3}|OPENAI_[A-Z0-9_]+|provider_[a-z0-9_]+)\b/giu)]
    .map((match) => match[0])
    .filter((item, index, all) => all.indexOf(item) === index)
    .slice(-12);
  return { lineCount: text ? text.split(/\r?\n/u).filter(Boolean).length : 0, hasOutput: text.trim().length > 0, errorCodes };
}

export function summarizeErrorMessage(error) {
  return String(error instanceof Error ? error.message : error)
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, "[redacted-key]")
    .replace(/file:\/\/\/[^\s)]+/giu, "[path]")
    .replace(/[A-Za-z]:[\\/][^\s)]+/gu, "[path]")
    .slice(0, 500);
}

export async function waitForUnansweredRequest(requests, timeoutMs, delayMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (requests.length > 0 && requests[0]?.responseSent === false) return requests[0];
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error("first controlled Responses request was not received before the voice gate timeout");
}

export function inspectControlledContext(input) {
  const text = collectStrings(input).join(" ");
  const normalized = text.replace(/\s+/gu, " ");
  return {
    hasRevisionRequirement: normalized.includes(CONTROLLED_SAMPLE_FACTS.place) && normalized.includes("参观") && normalized.includes("安排"),
    hasObservationFacts: normalized.includes(CONTROLLED_SAMPLE_FACTS.place)
      && normalized.includes(CONTROLLED_SAMPLE_FACTS.schedule)
      && normalized.includes(CONTROLLED_SAMPLE_FACTS.entrance),
  };
}

export function controlledAnswerForContext(context) {
  if (!context?.hasRevisionRequirement || !context?.hasObservationFacts) return undefined;
  return "故宫博物院的受控示例安排是周二至周日 08:30 到 17:00，参观请从午门进入。";
}

function collectStrings(value, output = []) {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, output);
  else if (value && typeof value === "object") for (const item of Object.values(value)) collectStrings(item, output);
  return output;
}

export function summarizeHostReadyOutput(value) {
  const lines = String(value ?? "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  return lines.flatMap((line) => {
    if (line.startsWith("Lightspeaker Host ready")) return ["Lightspeaker Host ready"];
    if (line.startsWith("Browser:")) return [line.replace(/;\s*model:.*$/u, "; model: [configured]")];
    if (line.startsWith("Model usage record:")) return [line.startsWith("Model usage record: disabled") ? "Model usage record: disabled" : "Model usage record: configured"];
    if (line.startsWith("Agent trace:")) return [line.startsWith("Agent trace: disabled") ? "Agent trace: disabled" : "Agent trace: configured"];
    return [];
  });
}
