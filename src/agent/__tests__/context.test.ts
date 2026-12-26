import assert from "node:assert/strict";
import { test } from "node:test";
import { applyModelState, buildProviderRequest, compactModelCallForHistory, compactModelContinuationForHistory, projectTaskMemory } from "../context.js";
import { projectFactsForModel } from "../fact-projection.js";
import type { JsonObject } from "../../provider/contracts.js";
import type { AgentTaskInput } from "../contracts.js";

const capabilities = {
  observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
  actions: [{ name: "readText", description: "Read visible text", inputSchema: { type: "object" }, effects: ["read"], target: "reference" }],
} as const;

test("decision instructions route write approval through commit act and Review", () => {
  const request = buildProviderRequest({
    taskId: "task-write-instructions",
    revision: 1,
    controlGeneration: 1,
    userRequest: "send the prepared message",
    facts: [],
    observations: [{ id: "obs-write-instructions", summary: "Compose page", complete: true, fields: { "page:text": { value: "send" } } }],
    capabilities,
  }, [], "request-write-instructions");
  assert.match(request.instructions, /Never use a clarify decision to ask for approval/u);
  assert.match(request.instructions, /effect=commit/u);
  assert.match(request.instructions, /permission ceiling is not a request to submit/u);
  assert.match(request.instructions, /A plain user reply never approves a write/u);
  const act = request.tools.find((tool) => tool.name === "act");
  assert.match(act?.description ?? "", /Review owns the approval card/u);
});

test("experience guidance is added only when a projected hint is present", () => {
  const baseInput: AgentTaskInput = {
    taskId: "task-experience-guidance",
    revision: 1,
    controlGeneration: 1,
    userRequest: "read the official hours",
    facts: [],
    observations: [{ id: "obs-experience-guidance", summary: "Public page", complete: true, fields: { "page:text": { value: "Monday regular hours are 09:00 to 18:00." } } }],
    capabilities,
  };
  const withoutHint = buildProviderRequest(baseInput, [], "request-experience-guidance-none");
  assert.equal(withoutHint.instructions.includes("Experience hints, when present"), false);

  const withHint = buildProviderRequest({
    ...baseInput,
    experienceHints: [{ intent: "official hours", method: "open the public hours page", sourceOrigin: "https://example.test/private?session=redacted" }],
  }, [], "request-experience-guidance-present");
  assert.match(withHint.instructions, /Experience hints, when present/u);
  assert.equal(JSON.stringify(withHint).includes("session=redacted"), false);
});

test("real query continuation uses returned count and survives the compact model envelope", () => {
  const request = buildProviderRequest({
    taskId: "task-query-continuation",
    revision: 1,
    controlGeneration: 1,
    userRequest: "find the next result",
    facts: [],
    observations: [{
      id: "obs-query-continuation",
      summary: "Results · https://example.test · query item",
      complete: true,
      fields: {
        "page:viewport": {
          query: "item",
          resultOffset: 0,
          resultLimit: 160,
          returnedCandidateCount: 17,
          hasMore: true,
          nextOffset: 17,
          canContinue: true,
        },
      },
    }],
    capabilities,
  }, [], "request-query-continuation");
  assert.match(request.instructions, /continue that exact query with offset=nextOffset/u);
  assert.match(request.instructions, /never the page capacity or resultLimit/u);
  const content = request.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { observations?: readonly { fields?: { [key: string]: { nextOffset?: number; resultLimit?: number } } }[] };
  assert.equal(envelope.observations?.[0]?.fields?.["page:viewport"]?.nextOffset, 17);
  assert.equal(envelope.observations?.[0]?.fields?.["page:viewport"]?.resultLimit, 160);
});

test("model fact projection keeps bounded source proof and drops raw/private Task payloads", () => {
  const input: AgentTaskInput = {
    taskId: "task-fact-projection",
    revision: 2,
    controlGeneration: 1,
    userRequest: "read the official hours",
    facts: [{
      key: "read.post_action",
      source: "browser",
      value: {
        taskId: "task-fact-projection",
        observationId: "page:1:2",
        pageId: "page",
        url: "https://example.test/page?session=private",
        title: "Public page",
        status: "executed",
        text: "RAW_FACT_TEXT_SENTINEL_".repeat(2_000),
        csrfToken: "PRIVATE_TOKEN_SENTINEL",
        fields: { "control:1": { reference: "control:1", role: "textbox", name: "Email", value: "private@example.test" } },
        receipt: { status: "performed", receipts: [{ browser: { before: { text: "RAW_RECEIPT_SENTINEL", elements: [{ index: 1 }] }, after: { text: "RAW_RECEIPT_SENTINEL", elements: [{ index: 1 }] } } }] },
        sourceExcerpts: ["Monday regular hours are 09:00 to 18:00."],
      },
    }],
    observations: [{ id: "obs-current", summary: "Page · https://example.test/page", complete: true, fields: { "page:text": { value: "Monday regular hours are 09:00 to 18:00." } } }],
    capabilities,
  };
  const request = buildProviderRequest(input, [], "request-fact-projection");
  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes("RAW_FACT_TEXT_SENTINEL"), false);
  assert.equal(serialized.includes("RAW_RECEIPT_SENTINEL"), false);
  assert.equal(serialized.includes("PRIVATE_TOKEN_SENTINEL"), false);
  assert.equal(serialized.includes("private@example.test"), false);
  assert.equal(serialized.includes("Monday regular hours are 09:00 to 18:00."), true);
  assert.equal(serialized.includes("sourceExcerpts"), true);
  const latestContent = request.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(latestContent?.type === "text" ? latestContent.text : "") as { facts?: unknown };
  const projectedFactsSize = JSON.stringify(envelope.facts ?? []).length;
  assert.ok(projectedFactsSize < 10_000, `fact projection unexpectedly large: ${projectedFactsSize}`);
});

test("model fact projection never promotes raw read text based on a browser-visible source", () => {
  const projected = projectFactsForModel([
    {
      key: "read.observation",
      source: "browser",
      value: {
        observationId: "observation-private-page",
        pageId: "page-private",
        source: "browser-visible-page",
        url: "https://example.test/login?session=private",
        title: "登录页",
        complete: true,
        text: "RAW_OBSERVATION_BODY_SENTINEL 登录后可见的私密正文",
        fields: { "control:1": { reference: "expired-control", name: "旧按钮", value: "private@example.test" } },
        sourceExcerpts: ["Approved handoff excerpt is retained separately."],
      },
    },
    {
      key: "read.post_action",
      source: "browser",
      value: {
        observationId: "post-action-private-page",
        pageId: "page-private",
        source: "browser-visible-page",
        url: "https://example.test/account?session=private",
        title: "账户页",
        complete: true,
        text: "RAW_POST_ACTION_BODY_SENTINEL 账户正文不应从事实旁路进入模型",
        sourceExcerpts: ["Bounded source excerpt remains available."],
      },
    },
    {
      key: "agent.goals",
      source: "agent",
      value: { revision: 0, controlGeneration: 0, goals: ["查开放时间", "写入记事本文档"], remaining: ["写入记事本文档"] },
    },
  ]);
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes("RAW_OBSERVATION_BODY_SENTINEL"), false);
  assert.equal(serialized.includes("RAW_POST_ACTION_BODY_SENTINEL"), false);
  assert.equal(serialized.includes("login"), true);
  assert.equal(serialized.includes("Approved handoff excerpt is retained separately."), true);
  assert.equal(serialized.includes("Bounded source excerpt remains available."), true);
  assert.equal(serialized.includes("写入记事本文档"), true);
  assert.equal(serialized.includes("private@example.test"), false);
});

test("model fact projection preserves only the newest trusted clarification answer", () => {
  const facts = [
    { key: "clarification.answer", source: "paired-user", value: { questionId: "question-current", text: "OLD_USER_SENTINEL old@example.test" } },
    { key: "clarification.answer", source: "browser", value: { questionId: "question-current", text: "BROWSER_SENTINEL" } },
    { key: "user.answer", source: "paired-user", value: { questionId: "question-current", text: "MISLABELLED_SENTINEL" } },
    { key: "clarification.answer", source: "paired-user", value: { questionId: "question-current", text: "DUPLICATE_OLD_SENTINEL" } },
    { key: "clarification.answer", source: "paired-user", value: { questionId: "question-current", text: "请查 2026-12-19，并把结果发给 recipient@example.test；password=SECRET_SENTINEL；Authorization: Bearer AUTH_SENTINEL" } },
    { key: "clarification.answer", source: "paired-user", value: { questionId: "question-invalid", text: 42 } },
    ...Array.from({ length: 40 }, (_, index) => ({ key: `read.fact.${index}`, source: "browser", value: { status: "observed", index } })),
  ] as const;
  const projected = projectFactsForModel(facts);
  const answers = projected.filter((fact) => fact.key === "clarification.answer");
  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0]?.value, {
    questionId: "question-current",
    text: "请查 2026-12-19，并把结果发给 recipient@example.test；password=[redacted]；Authorization: [redacted]",
  });

  const input: AgentTaskInput = {
    taskId: "task-clarification-answer",
    revision: 3,
    controlGeneration: 2,
    userRequest: "查官网并报告",
    facts,
    observations: [{ id: "obs-current", summary: "Page · https://example.test", complete: true, fields: { "page:text": { value: "当前页面" } } }],
    capabilities,
  };
  const request = buildProviderRequest(input, [], "request-clarification-answer");
  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes("2026-12-19"), true);
  assert.equal(serialized.includes("recipient@example.test"), true);
  assert.equal(serialized.includes("OLD_USER_SENTINEL"), false);
  assert.equal(serialized.includes("BROWSER_SENTINEL"), false);
  assert.equal(serialized.includes("MISLABELLED_SENTINEL"), false);
  assert.equal(serialized.includes("DUPLICATE_OLD_SENTINEL"), false);
  assert.equal(serialized.includes("SECRET_SENTINEL"), false);
  assert.equal(serialized.includes("AUTH_SENTINEL"), false);
});

test("model facts do not replay a stale pending-verification event", () => {
  const projected = projectFactsForModel([
    { key: "verification.pending", source: "verifier", value: { operationId: "old-operation", status: "unconfirmed", next: "waiting_verification" } },
    { key: "execution", source: "host", value: { executionStatus: "executed", verificationStatus: "unconfirmed", operationId: "old-operation" } },
  ]);
  assert.equal(projected.some((fact) => fact.key === "verification.pending"), false);
  const execution = projected.find((fact) => fact.key === "execution");
  assert.equal(JSON.stringify(execution).includes("verificationStatus"), false);
});

test("trusted clarification redacts common credential sentences but keeps ordinary user details", () => {
  const cases = [
    ["密码是 CHINESE_PASSWORD_SENTINEL", "密码是 [redacted]"],
    ["令牌为 TOKEN_SENTINEL", "令牌为 [redacted]"],
    ["密钥 KEY_SENTINEL", "密钥 [redacted]"],
    ["password is ENGLISH_PASSWORD_SENTINEL", "password is [redacted]"],
    ["password is SPACE PASSWORD SENTINEL", "password is [redacted]"],
    ["password is\nNEWLINE_PASSWORD_SENTINEL", "password is\n[redacted]"],
    ["忘记密码怎么办？请查 2026-12-19 并发给 recipient@example.test", "忘记密码怎么办？请查 2026-12-19 并发给 recipient@example.test"],
  ] as const;
  for (const [input, expected] of cases) {
    const projected = projectFactsForModel([{
      key: "clarification.answer",
      source: "paired-user",
      value: { questionId: "question-credential", text: input },
    }]);
    const value = projected[0]?.value;
    assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
    assert.equal((value as { text?: unknown }).text, expected);
    assert.equal((value as { text?: unknown }).text?.toString().includes("SENTINEL"), false);
  }
});

test("task memory is compact, source-bound, and available for a revised follow-up", () => {
  const memory = projectTaskMemory({
    originalRequest: "找官网上的会议列表",
    previousRequests: ["帮我列出最近三个会议", "刚才第一个，其他不变；token=MEMORY_TOKEN_SENTINEL；password BARE_PASSWORD_SENTINEL"],
    latestAnswer: {
      status: "success",
      summary: "最近三个会议是 A、B、C；来源为当前官网。",
      revision: 1,
      observationId: "page:1:2",
      sourceUrl: "https://example.test/calendar?session=private",
      sourceKind: "body",
    },
    latestProgress: "已完成列表读取。",
  }, "第二个，其他不变");
  assert.deepEqual(memory, {
    originalRequest: "找官网上的会议列表",
    previousRequests: ["帮我列出最近三个会议", "刚才第一个，其他不变；token=[redacted]；password [redacted]"],
    latestAnswer: {
      status: "success",
      summary: "最近三个会议是 A、B、C；来源为当前官网。",
      revision: 1,
      observationId: "page:1:2",
      sourceUrl: "https://example.test/calendar",
      sourceKind: "body",
    },
    latestProgress: "已完成列表读取。",
  });

  const request = buildProviderRequest({
    taskId: "task-memory",
    revision: 2,
    controlGeneration: 2,
    userRequest: "第二个，其他不变",
    facts: [],
    observations: [{ id: "obs-memory", summary: "Calendar · https://example.test/calendar", complete: true, fields: { "page:text": { value: "A\nB\nC" } } }],
    capabilities,
    memory: {
      originalRequest: "找官网上的会议列表",
      latestAnswer: { status: "success", summary: "最近三个会议是 A、B、C。", revision: 1, sourceKind: "body" },
    },
  }, [], "request-memory");
  const content = request.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { memory?: { originalRequest?: string; latestAnswer?: { summary?: string } } };
  assert.equal(envelope.memory?.originalRequest, "找官网上的会议列表");
  assert.equal(envelope.memory?.latestAnswer?.summary, "最近三个会议是 A、B、C。");
});

test("source follow-ups prioritize the current same-session source before navigation", () => {
  const request = buildProviderRequest({
    taskId: "task-source-follow-up",
    revision: 0,
    controlGeneration: 0,
    userRequest: "刚才的答案来源是哪一个页面？",
    facts: [],
    observations: [{
      id: "obs-source-follow-up",
      summary: "开放时间 · https://example.test/guide/hours",
      complete: true,
      fields: { "page:text": { value: "周一 10:00 开放。" } },
    }],
    capabilities,
    memory: {
      latestAnswer: {
        status: "success",
        summary: "周一 10:00 开放。",
        revision: 0,
        sourceKind: "body",
        sourceUrl: "https://example.test",
      },
    },
  }, [], "request-source-follow-up");

  assert.match(request.instructions, /source\/provenance follow-ups/u);
  assert.match(request.instructions, /current same-session observation/u);
  assert.match(request.instructions, /without back-and-forth navigation/u);
  const content = request.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as {
    memory?: { latestAnswer?: { sourceUrl?: string; summary?: string } };
    observations?: readonly { summary?: string }[];
  };
  assert.equal(envelope.memory?.latestAnswer?.sourceUrl, "https://example.test");
  assert.equal(envelope.memory?.latestAnswer?.summary, "周一 10:00 开放。");
  assert.match(envelope.observations?.[0]?.summary ?? "", /https:\/\/example\.test\/guide\/hours/u);
});

test("task memory projects step outcomes without targets, receipts, or permission", () => {
  const memory = projectTaskMemory({
    originalRequest: "整理页面上的两项信息",
    progress: {
      revision: 4,
      executed: [{ revision: 3, label: "click (read)", effect: "read" }],
      unverified: [{ revision: 3, label: "click (commit)", effect: "commit" }],
      notDone: [{ revision: 4, label: "type (draft)", effect: "draft" }],
      next: "verify",
    },
  }, "继续");
  assert.deepEqual(memory, {
    originalRequest: "整理页面上的两项信息",
    progress: {
      revision: 4,
      executed: [{ revision: 3, label: "click (read)", effect: "read" }],
      unverified: [{ revision: 3, label: "click (commit)", effect: "commit" }],
      notDone: [{ revision: 4, label: "type (draft)", effect: "draft" }],
      next: "verify",
    },
  });
  const serialized = JSON.stringify(memory);
  assert.equal(serialized.includes("reference"), false);
  assert.equal(serialized.includes("approval"), false);
  assert.equal(serialized.includes("coordinates"), false);
});

test("model can update a bounded plan and memory in one GUI turn", () => {
  const state = applyModelState(undefined, {
    mode: "replace",
    goal: "查资料并整理到桌面文档",
    current: "读取公开来源",
    steps: [{ id: "read", label: "读取来源", status: "active" }, { id: "write", label: "整理草稿", status: "pending" }],
    remaining: ["整理草稿"],
  }, {
    entries: [
      { id: "hours", kind: "excerpt", text: "周末 09:00—16:00", source: "https://example.test/hours?private=session", sourceKind: "approved" },
      { id: "credential", kind: "note", text: "password=MODEL_MEMORY_SECRET", sourceKind: "model" },
    ],
  });
  const projected = projectTaskMemory(state, "继续整理");
  assert.equal(projected?.plan && typeof projected.plan === "object", true);
  assert.equal(JSON.stringify(projected).includes("周末 09:00—16:00"), true);
  assert.equal(JSON.stringify(projected).includes("MODEL_MEMORY_SECRET"), false);
  assert.equal(JSON.stringify(projected).includes("private=session"), false);

  const request = buildProviderRequest({
    taskId: "task-model-state",
    revision: 2,
    controlGeneration: 3,
    userRequest: "继续整理",
    facts: [],
    observations: [{ id: "obs-model-state", summary: "Desktop", complete: true, fields: {} }],
    capabilities,
    memory: state,
  }, [], "request-model-state");
  const content = request.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { memory?: { plan?: { current?: string }; entries?: readonly { id?: string }[] } };
  assert.equal(envelope.memory?.plan?.current, "读取公开来源");
  assert.equal(envelope.memory?.entries?.some((entry) => entry.id === "hours"), true);
});

test("model replacement can clear stale plan and memory without touching task history", () => {
  const replaced = applyModelState({
    originalRequest: "collect details",
    plan: { goal: "old", steps: [{ id: "old", label: "stale" }] },
    entries: [{ id: "old", text: "stale note" }],
  }, { mode: "replace" }, { mode: "replace" });
  assert.deepEqual(replaced, { originalRequest: "collect details" });
});

test("old GUI history keeps action/effect facts but drops private values, controls, and coordinates", () => {
  const compacted = compactModelCallForHistory({
    id: "call-private-history",
    name: "act",
    arguments: {
      observationNote: "文档显示下周二下午两点去巴黎卢浮宫。",
      steps: [{ id: "old-private-control", action: "type", effect: "draft", arguments: { text: "private@example.test", token: "PRIVATE_TOKEN_SENTINEL" }, target: { description: "文档显示下周二下午两点去巴黎卢浮宫。", reference: "expired-control", coordinates: [91, 37] } }],
    },
  });
  const serialized = JSON.stringify(compacted);
  const step = (compacted.arguments.steps as readonly { action?: string; effect?: string; arguments?: { backend?: string } }[])[0];
  assert.equal(step?.action, "type");
  assert.equal(step?.effect, "draft");
  assert.equal(step?.arguments?.backend, undefined);
  assert.equal(serialized.includes("文档显示下周二下午两点去巴黎卢浮宫。"), true);
  assert.equal(serialized.includes("private@example.test"), false);
  assert.equal(serialized.includes("PRIVATE_TOKEN_SENTINEL"), false);
  assert.equal(serialized.includes("expired-control"), false);
  assert.equal(serialized.includes("91"), false);
  assert.equal(serialized.includes("old-private-control"), false);

  const route = compactModelCallForHistory({
    id: "call-route-history",
    name: "act",
    arguments: { steps: [{ action: "switch_app", effect: "read", arguments: { backend: "edge", app: "document" }, target: { description: "继续查公开页面", reference: "expired-route" } }] },
  });
  const routeStep = (route.arguments.steps as readonly { arguments?: { backend?: string } }[])[0];
  assert.equal(routeStep?.arguments?.backend, "edge");

});

test("GUI history distinguishes navigation and find shortcuts without retaining typed characters", () => {
  const inputs: JsonObject[] = [
    { key: "f", modifiers: ["ctrl"] }, { key: "Escape" }, { keys: ["ctrl", "end"] },
    { key: "s" }, { key: "Z", modifiers: ["shift"] }, { key: "private" }, { key: "x", modifiers: ["secret"] },
  ];
  const compact = compactModelCallForHistory({ id: "press", name: "act", arguments: {
    steps: inputs.map((args, i) => ({ id: String(i), action: "press", arguments: args, effect: "read", target: {} })),
  } });
  const fields = (compact.arguments.steps as { arguments: unknown }[]).map(step => step.arguments);
  assert.deepEqual(fields, [inputs[0], inputs[1], inputs[2], {}, {}, {}, {}]);
});

test("continuation history keeps tool pairing and opaque reasoning but drops old plaintext output", () => {
  const compacted = compactModelContinuationForHistory([
    { type: "function_call", id: "fc-1", call_id: "call-1", name: "act", arguments: JSON.stringify({ observationNote: "当前文档显示下周二下午两点去巴黎卢浮宫。", steps: [{ id: "old", action: "type", effect: "draft", arguments: { text: "PRIVATE_CONTINUATION_SENTINEL" }, target: { description: "当前文档显示下周二下午两点去巴黎卢浮宫。", reference: "expired-control", coordinates: [3, 4] } }] }) },
    { type: "message", content: [{ type: "output_text", text: "PRIVATE_OUTPUT_TEXT_SENTINEL" }] },
    { type: "reasoning", id: "reason-plain", summary: [{ type: "summary_text", text: "PRIVATE_REASONING_SUMMARY_SENTINEL" }] },
    { type: "reasoning", id: "reason-opaque", summary: [{ type: "summary_text", text: "PRIVATE_REASONING_SUMMARY_SENTINEL" }], encrypted_content: "opaque-reasoning-token" },
  ]);
  const serialized = JSON.stringify(compacted);
  assert.equal(compacted.length, 2);
  assert.equal(compacted[0]?.type, "function_call");
  assert.equal(compacted[1]?.type, "reasoning");
  assert.equal(serialized.includes("当前文档显示下周二下午两点去巴黎卢浮宫。"), true);
  assert.equal(serialized.includes("PRIVATE_CONTINUATION_SENTINEL"), false);
  assert.equal(serialized.includes("PRIVATE_OUTPUT_TEXT_SENTINEL"), false);
  assert.equal(serialized.includes("PRIVATE_REASONING_SUMMARY_SENTINEL"), false);
  assert.equal(serialized.includes("opaque-reasoning-token"), true);
});

test("current screenshot is attached as model content and coordinate actions stay capability-bound", () => {
  const request = buildProviderRequest({
    taskId: "task-visual",
    revision: 1,
    controlGeneration: 1,
    userRequest: "看一下画面",
    facts: [],
    observations: [{ id: "obs-visual", summary: "visual page", complete: true, fields: {}, image: { mediaType: "image/png", dataBase64: "cGl4ZWw=" } }],
    capabilities: {
      observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: true },
      actions: [{ name: "click", description: "click by coordinate", inputSchema: { type: "object" }, effects: ["read"], target: "coordinates" }],
    },
  }, [], "request-visual");
  const current = request.input.at(-1)?.content ?? [];
  assert.equal(current.some((block) => block.type === "image" && block.dataBase64 === "cGl4ZWw="), true);
  assert.equal(request.instructions.includes("Screenshots are available on request"), true);
});
