#!/usr/bin/env node

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { CONTROLLED_OPENAI_KEY, CONTROLLED_RESPONSES_PATH, CONTROLLED_SAMPLE_FACTS, controlledAnswerForContext, controlledModelEnvironment, controlledResponsesEndpoint, inspectControlledContext, readSelectedEnvironment, summarizeProcessOutput } from "../support/controlled-responses.mjs";

const server = createServer((request, response) => {
  const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (request.method !== "POST" || pathname !== CONTROLLED_RESPONSES_PATH) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "mock-response", status: "completed" }));
});

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const endpoint = controlledResponsesEndpoint(origin);
  assert.equal(new URL(endpoint).pathname, CONTROLLED_RESPONSES_PATH);
  const response = await fetch(endpoint, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(response.status, 200);

  const selected = readSelectedEnvironment("OPENAI_BASE_URL=https://wrong.example/v1\nOPENAI_API_KEY=real-secret\nDASHSCOPE_API_KEY=qwen-key\n", ["DASHSCOPE_API_KEY"]);
  assert.deepEqual(selected, { DASHSCOPE_API_KEY: "qwen-key" });
  const childEnvironment = controlledModelEnvironment({ OPENAI_BASE_URL: "https://wrong.example/v1", OPENAI_API_KEY: "real-secret" }, selected, endpoint);
  assert.equal(childEnvironment.OPENAI_BASE_URL, endpoint);
  assert.equal(childEnvironment.OPENAI_API_KEY, CONTROLLED_OPENAI_KEY);
  assert.notEqual(childEnvironment.OPENAI_API_KEY, "real-secret");
  const context = inspectControlledContext([{ role: "user", content: `请查${CONTROLLED_SAMPLE_FACTS.place}参观安排` }, { role: "user", content: `当前页面：${CONTROLLED_SAMPLE_FACTS.place} ${CONTROLLED_SAMPLE_FACTS.schedule} 入口${CONTROLLED_SAMPLE_FACTS.entrance}` }]);
  assert.equal(context.hasRevisionRequirement, true);
  assert.equal(context.hasObservationFacts, true);
  assert.match(controlledAnswerForContext(context), /故宫博物院/u);
  assert.equal(controlledAnswerForContext({ hasRevisionRequirement: true, hasObservationFacts: false }), undefined);
  assert.deepEqual(summarizeProcessOutput("OpenAI returned HTTP 404.\n/path/private\n"), { lineCount: 2, hasOutput: true, errorCodes: ["HTTP 404"] });
  console.log(JSON.stringify({ ok: true, endpointPath: new URL(endpoint).pathname, status: response.status, selectedKeys: Object.keys(selected), diagnosticsRedacted: true }));
} finally {
  await new Promise((resolvePromise) => server.close(() => resolvePromise()));
}
