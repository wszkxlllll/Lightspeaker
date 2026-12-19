#!/usr/bin/env node

/**
 * Lightspeaker V2 performance acceptance.
 *
 * This file deliberately exercises the formal BrowserExecutionPort and the
 * formal Host/phone HTTP entry point.  It never calls an upstream model by
 * default: the Host scenario points OPENAI_BASE_URL at a loopback Responses
 * server which records only timings, sizes and usage counters.  The browser
 * scenario starts an isolated headless Microsoft Edge profile and serves a
 * synthetic read-only page.  No user profile, microphone, account or
 * external write is touched.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { BrowserExecutionPort } from "../../dist/src/execution/port.js";
import { HostBrowserFacade } from "../../dist/src/host/browser-port.js";
import { OpenAiResponsesProvider } from "../../dist/src/provider/openai-responses.js";
import { createHostAgentPort as createProductionHostAgentPort } from "../../dist/src/agent/host-port.js";
import { createDefaultHostServices } from "../../dist/src/host/default-services.js";
import { requestOwnedHostShutdown, spawnOwnedHost } from "../support/lifecycle.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NODE = process.env.LIGHTSPEAKER_NODE ?? process.execPath;
const DEFAULT_OUTPUT = "E:\\Lightspeaker-Acceptance-20261219\\performance";
const CONTROLLED_KEY = "lightspeaker-controlled-test-key";
const SCHEMA_VERSION = "lightspeaker-performance-v1";

export function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}

export function roundMs(value) {
  return Math.round(value * 100) / 100;
}

export function median(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return roundMs(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

export function summarizeSamples(samples) {
  const continuous = samples.map((sample) => sample.continuous.elapsedMs);
  const stepwise = samples.map((sample) => sample.stepwise.totalElapsedMs);
  const deltas = samples.map((sample) => roundMs(sample.stepwise.totalElapsedMs - sample.continuous.elapsedMs));
  return {
    sampleCount: samples.length,
    continuousMedianMs: median(continuous),
    stepwiseMedianMs: median(stepwise),
    stepwiseMinusContinuousMedianMs: median(deltas),
    stabilityClaim: false,
    note: "描述性样本，不足以宣称稳定节省；需在固定环境下继续重复。",
  };
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) throw new Error(`Unexpected argument: ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) result[item.slice(2, equal)] = item.slice(equal + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) result[item.slice(2)] = argv[++index];
    else result[item.slice(2)] = true;
  }
  return result;
}

function positiveInteger(value, fallback) {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 20) throw new Error("iterations must be an integer from 1 to 20");
  return parsed;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function listen(server, host = "127.0.0.1") {
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object" && typeof address.port === "number");
  return address.port;
}

async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
  return port;
}

function task(taskId) {
  return { taskId, status: "running", revision: 0, controlGeneration: 0, userRequest: "edit the isolated synthetic page" };
}

function step(id, target, text) {
  return {
    id,
    action: "input_text",
    arguments: { text },
    effect: "draft",
    target: { reference: `css:#${target}` },
  };
}

function proposal(taskView, steps) {
  return {
    kind: "act",
    taskId: taskView.taskId,
    revision: taskView.revision,
    generation: taskView.controlGeneration,
    action: { steps },
  };
}

function observeProposal(taskView, request) {
  return {
    kind: "observe",
    taskId: taskView.taskId,
    revision: taskView.revision,
    generation: taskView.controlGeneration,
    request,
  };
}

function syntheticPage() {
  return `<!doctype html>
<meta charset="utf-8">
<title>Lightspeaker isolated performance page</title>
<main>
  <h1>Isolated notice editor</h1>
  <p id="notice">Synthetic read-only acceptance page. No network write is available.</p>
  <form id="work" action="#" method="post">
    <label>First value <input id="first" name="first" value="alpha"></label>
    <label>Second value <input id="second" name="second" value="beta"></label>
    <label>Third value <input id="third" name="third" value="gamma"></label>
    <button id="local-only" type="button">Local-only control</button>
  </form>
</main>
<script>
  const form = document.querySelector("#work");
  form.addEventListener("submit", (event) => event.preventDefault());
</script>`;
}

async function startSyntheticPage() {
  const server = createServer((request, response) => {
    if (request.method !== "GET") {
      response.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      response.end("read-only");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(syntheticPage());
  });
  const port = await listen(server);
  return { server, origin: `http://127.0.0.1:${port}` };
}

async function openExecution(origin) {
  const execution = new BrowserExecutionPort({
    browserMode: "headless",
    browserUrl: `${origin}/`,
    browserOrigins: [origin],
    ...(process.env.LIGHTSPEAKER_EDGE_PATH ? { browserExecutablePath: process.env.LIGHTSPEAKER_EDGE_PATH } : {}),
  });
  const facade = new HostBrowserFacade(execution);
  execution.setSafetyHooks(facade.executionHooks({
    registerIntent: async () => ({ accepted: true }),
  }));
  return { execution, facade };
}

async function warmExecution(execution, taskView) {
  const startedAt = performance.now();
  const result = await execution.observe({
    task: taskView,
    proposal: observeProposal(taskView, { scope: "page" }),
    signal: new AbortController().signal,
  });
  const elapsedMs = roundMs(performance.now() - startedAt);
  assert.equal(result.status, "executed", `formal Edge warm observation failed: ${JSON.stringify(result)}`);
  return {
    elapsedMs,
    responseBytes: jsonBytes(result.observation),
    capturedBytes: Number(result.observation?.capturedBytes ?? 0),
    elementCount: Array.isArray(result.observation?.elements) ? result.observation.elements.length : 0,
  };
}

async function measureExecution(execution, taskView, action) {
  const measuredProposal = proposal(taskView, action);
  const requestBytes = jsonBytes(measuredProposal);
  const startedAt = performance.now();
  const result = await execution.execute({
    task: taskView,
    proposal: measuredProposal,
    signal: new AbortController().signal,
  });
  const elapsedMs = roundMs(performance.now() - startedAt);
  const receipts = Array.isArray(result.receipt?.receipts) ? result.receipt.receipts : [];
  return {
    status: result.status,
    elapsedMs,
    requestBytes,
    receiptBytes: jsonBytes(result.receipt),
    receiptCount: receipts.length,
    receiptStatuses: receipts.map((receipt) => receipt.status),
  };
}

async function measureObservationSizes(origin) {
  const opened = await openExecution(origin);
  const readTask = task("observation-size");
  try {
    const full = await opened.execution.observe({
      task: readTask,
      proposal: observeProposal(readTask, { scope: "page" }),
      signal: new AbortController().signal,
    });
    const focused = await opened.execution.observe({
      task: readTask,
      proposal: observeProposal(readTask, { scope: "focused", query: "Synthetic read-only acceptance page", maxElements: 2 }),
      signal: new AbortController().signal,
    });
    const compact = await opened.execution.observe({
      task: readTask,
      proposal: observeProposal(readTask, { scope: "page", query: "Synthetic read-only acceptance page", maxElements: 2 }),
      signal: new AbortController().signal,
    });
    for (const [name, result] of [["full", full], ["focused", focused], ["compact", compact]]) {
      assert.equal(result.status, "executed", `${name} observation failed: ${JSON.stringify(result)}`);
    }
    return {
      full: observationMetrics(full),
      focused: observationMetrics(focused),
      compact: observationMetrics(compact),
      comparisonBasis: "same fresh isolated page; only observe scope/query/maxElements changed",
    };
  } finally {
    await opened.execution.close();
  }
}

function observationMetrics(result) {
  return {
    responseBytes: jsonBytes(result.observation),
    capturedBytes: Number(result.observation?.capturedBytes ?? 0),
    elementCount: Array.isArray(result.observation?.elements) ? result.observation.elements.length : 0,
    textChars: typeof result.observation?.text === "string" ? result.observation.text.length : 0,
    receiptBytes: jsonBytes(result.receipt),
  };
}

export async function runExecutorBenchmark({ iterations = 3 } = {}) {
  const page = await startSyntheticPage();
  const samples = [];
  const observations = [];
  const actions = [
    step("first", "first", "one"),
    step("second", "second", "two"),
    step("third", "third", "three"),
  ];
  try {
    for (let index = 0; index < iterations; index += 1) {
      const continuousOpened = await openExecution(page.origin);
      const continuousTask = task(`continuous-${index + 1}`);
      let continuous;
      let warmContinuous;
      try {
        warmContinuous = await warmExecution(continuousOpened.execution, continuousTask);
        continuous = await measureExecution(continuousOpened.execution, continuousTask, actions);
      } finally {
        await continuousOpened.execution.close();
      }

      const stepwiseOpened = await openExecution(page.origin);
      const stepwiseTask = task(`stepwise-${index + 1}`);
      const perStep = [];
      let warmStepwise;
      try {
        warmStepwise = await warmExecution(stepwiseOpened.execution, stepwiseTask);
        for (const action of actions) perStep.push(await measureExecution(stepwiseOpened.execution, stepwiseTask, [action]));
      } finally {
        await stepwiseOpened.execution.close();
      }
      assert.equal(continuous.status, "executed", `continuous act was not executed: ${JSON.stringify(continuous)}`);
      assert.equal(continuous.receiptCount, actions.length, "continuous act did not return one receipt per legal step");
      assert.ok(perStep.every((measurement) => measurement.status === "executed"), `stepwise act failed: ${JSON.stringify(perStep)}`);
      samples.push({
        iteration: index + 1,
        continuous,
        stepwise: {
          perStep,
          totalElapsedMs: roundMs(perStep.reduce((total, measurement) => total + measurement.elapsedMs, 0)),
          totalRequestBytes: perStep.reduce((total, measurement) => total + measurement.requestBytes, 0),
          totalReceiptBytes: perStep.reduce((total, measurement) => total + measurement.receiptBytes, 0),
          totalReceiptCount: perStep.reduce((total, measurement) => total + measurement.receiptCount, 0),
        },
        warm: { continuous: warmContinuous, stepwise: warmStepwise },
      });
      observations.push(await measureObservationSizes(page.origin));
    }
  } finally {
    await closeServer(page.server);
  }
  return {
    source: "formal_execution_port_isolated_edge",
    browserMode: "headless Microsoft Edge with a fresh managed profile per port",
    initialState: "same synthetic page and same draft-only legal actions for both arms",
    authorization: "same task revision/control generation; no commit step and no approval bypass",
    samples,
    observationSizes: observations,
    comparison: summarizeSamples(samples),
  };
}

async function verifySyntheticFields(execution, taskView) {
  const startedAt = performance.now();
  const result = await execution.observe({
    task: taskView,
    proposal: observeProposal(taskView, { scope: "page" }),
    signal: new AbortController().signal,
  });
  const elapsedMs = roundMs(performance.now() - startedAt);
  assert.equal(result.status, "executed", `final operation verification failed: ${JSON.stringify(result)}`);
  const values = Object.fromEntries(["first", "second", "third"].map((id) => [
    id,
    result.observation?.elements?.find((element) => element.id === id)?.value ?? null,
  ]));
  return {
    elapsedMs,
    responseBytes: jsonBytes(result.observation),
    receiptBytes: jsonBytes(result.receipt),
    values,
  };
}

function usageTotalsFromRecords(records) {
  return records.reduce((total, record) => {
    total.inputTokens += Number(record.responseUsage?.input_tokens ?? 0);
    total.outputTokens += Number(record.responseUsage?.output_tokens ?? 0);
    total.totalTokens += Number(record.responseUsage?.total_tokens ?? 0);
    total.cachedInputTokens += Number(record.responseUsage?.input_tokens_details?.cached_tokens ?? 0);
    return total;
  }, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 });
}

async function runProductionAgentArm({ origin, model, scenario, taskId }) {
  const opened = await openExecution(origin);
  const provider = new OpenAiResponsesProvider({
    apiKey: CONTROLLED_KEY,
    model: "gpt-6.1-terra",
    endpoint: model.origin,
  });
  const agent = createProductionHostAgentPort({ provider, browser: opened.facade });
  const taskView = {
    taskId,
    status: "running",
    revision: 0,
    controlGeneration: 0,
    userRequest: "Set the first and second synthetic values to the requested values; do not submit.",
    facts: [],
  };
  const expectedTurns = scenario === "agent-multi" ? 1 : 2;
  const turns = [];
  try {
    const warmStartedAt = performance.now();
    const warm = await warmExecution(opened.execution, taskView);
    const initial = await verifySyntheticFields(opened.execution, taskView);
    const initialValues = initial.values;
    assert.deepEqual(initialValues, { first: "alpha", second: "beta", third: "gamma" }, "arms did not start from the same synthetic page state");
    const startedAt = performance.now();
    for (let index = 0; index < expectedTurns; index += 1) {
      const modelStartedAt = performance.now();
      const turn = await agent.next({ task: taskView, signal: new AbortController().signal });
      const modelElapsedMs = roundMs(performance.now() - modelStartedAt);
      assert.equal(turn.proposal.kind, "act", `controlled ${scenario} response was not act: ${JSON.stringify(turn.proposal)}`);
      const steps = turn.proposal.action?.steps;
      assert.ok(Array.isArray(steps), `controlled ${scenario} proposal did not contain steps`);
      const executionStartedAt = performance.now();
      const execution = await opened.execution.execute({
        task: taskView,
        proposal: turn.proposal,
        signal: new AbortController().signal,
      });
      const executionElapsedMs = roundMs(performance.now() - executionStartedAt);
      assert.equal(execution.status, "executed", `controlled ${scenario} execution failed: ${JSON.stringify(execution)}`);
      const receiptCount = Array.isArray(execution.receipt?.receipts) ? execution.receipt.receipts.length : 0;
      agent.record(taskId, { kind: "act", execution });
      turns.push({
        turn: index + 1,
        proposedStepCount: steps.length,
        modelElapsedMs,
        executionElapsedMs,
        requestBytes: model.records[index]?.requestBytes ?? null,
        responseBytes: model.records[index]?.responseBytes ?? null,
        receiptCount,
      });
    }
    const verification = await verifySyntheticFields(opened.execution, taskView);
    const e2eMs = roundMs(performance.now() - startedAt);
    const records = model.snapshot();
    assert.equal(records.length, expectedTurns, `${scenario} expected ${expectedTurns} controlled model round trips, saw ${records.length}`);
    assert.deepEqual(verification.values, { first: "one", second: "two", third: "gamma" }, `${scenario} final operation result did not match expected values`);
    return {
      source: "formal_agent_loop_formal_execution_port_isolated_edge",
      modelSource: "controlled_loopback_responses_server",
      scenario,
      setupMs: roundMs(performance.now() - warmStartedAt),
      warm,
      initialValues,
      turns,
      modelRoundTrips: records.length,
      modelRequests: records,
      usageTotals: usageTotalsFromRecords(records),
      verification,
      e2eMs,
      noHumanWait: true,
      finalValues: verification.values,
    };
  } finally {
    await agent.close();
    await opened.execution.close();
  }
}

export async function runProductionAgentComparison({ iterations = 3 } = {}) {
  const page = await startSyntheticPage();
  const model = await new ControlledResponsesServer().start();
  const samples = [];
  try {
    for (let index = 0; index < iterations; index += 1) {
      model.setScenario("agent-multi");
      const multi = await runProductionAgentArm({ origin: page.origin, model, scenario: "agent-multi", taskId: `agent-multi-${index + 1}` });
      model.setScenario("agent-stepwise");
      const stepwise = await runProductionAgentArm({ origin: page.origin, model, scenario: "agent-stepwise", taskId: `agent-stepwise-${index + 1}` });
      assert.deepEqual(multi.finalValues, stepwise.finalValues, "multi-step and stepwise operation results diverged");
      samples.push({ iteration: index + 1, multi, stepwise, resultEqual: true });
    }
  } finally {
    await closeServer(model.server);
    await closeServer(page.server);
  }
  const multiTimes = samples.map((sample) => sample.multi.e2eMs);
  const stepwiseTimes = samples.map((sample) => sample.stepwise.e2eMs);
  return {
    source: "production_agent_port_formal_execution_port_isolated_edge",
    modelSource: "controlled_loopback_responses_server; not an upstream API",
    productionModule: "src/agent/host-port.ts via src/host/default-services.ts",
    compositionNote: "本对照直接调用 default-services 实际装配的 src/agent/host-port.ts 与 BrowserExecutionPort；HostRuntime 生产路径的 singleStepProposal 另在 Host 章节测量，没有把它误报成一次多步派发。",
    taskCondition: "same synthetic page, same user request, same draft-only authorization and same final field verification",
    samples,
    comparison: {
      sampleCount: samples.length,
      multiStepMedianMs: median(multiTimes),
      stepwiseMedianMs: median(stepwiseTimes),
      stepwiseMinusMultiStepMedianMs: median(samples.map((sample) => roundMs(sample.stepwise.e2eMs - sample.multi.e2eMs))),
      multiStepRoundTrips: samples.map((sample) => sample.multi.modelRoundTrips),
      stepwiseRoundTrips: samples.map((sample) => sample.stepwise.modelRoundTrips),
      allResultsEqual: samples.every((sample) => sample.resultEqual),
      stabilityClaim: false,
      noHumanWait: samples.every((sample) => sample.multi.noHumanWait && sample.stepwise.noHumanWait),
      note: "同一隔离 Edge 初态与同一核验口径的受控模型对照；不代表上游真实 API，也不宣称稳定提速。",
    },
  };
}

async function closeProductionServices(services) {
  await services?.execution?.close?.();
  await services?.agent?.close?.();
  await services?.task?.close?.();
}

async function createPreparationServices(origin, modelOrigin, dataDir, streaming) {
  const previousStream = process.env.LIGHTSPEAKER_MODEL_STREAM;
  process.env.LIGHTSPEAKER_MODEL_STREAM = streaming ? "true" : "false";
  try {
    return await createDefaultHostServices({
      host: "127.0.0.1",
      port: 0,
      model: "gpt-6.1-terra",
      apiKey: CONTROLLED_KEY,
      baseUrl: modelOrigin,
      dataDir,
      browserMode: "headless",
      maxTurns: 8,
      openBrowser: false,
      checkOnly: false,
      approvedOrigins: [origin],
      browserUrl: `${origin}/`,
      phoneOrigin: "http://127.0.0.1:9",
      allowCommit: false,
    });
  } finally {
    if (previousStream === undefined) delete process.env.LIGHTSPEAKER_MODEL_STREAM;
    else process.env.LIGHTSPEAKER_MODEL_STREAM = previousStream;
  }
}

async function runPreparationArm({ services, model, page, mode, preparationCalls, label, executeCandidate }) {
  model.setMode(mode);
  const task = await services.task.create({ text: "Read the synthetic target only; do not submit or write.", pairingId: `performance-${label}` });
  const requestStartedAt = performance.now();
  const prepareStart = preparationCalls.length;
  const beforeNavigations = page.state.readNavigations;
  let turn;
  let error;
  try {
    if (mode === "stream-abort") {
      const controller = new AbortController();
      const pending = services.agent.next({ task, signal: controller.signal });
      await waitFor(() => preparationCalls.length, (value) => value > prepareStart, 5_000, `${label} candidate preparation`);
      services.agent.cancel(task.taskId);
      controller.abort(new Error("controlled revision interruption"));
      try { await pending; } catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
    } else {
      turn = await services.agent.next({ task, signal: new AbortController().signal });
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const proposalReturnedAt = Date.now();
  const calls = preparationCalls.slice(prepareStart).map((call) => ({ ...call }));
  let execution;
  if (executeCandidate && turn?.proposal?.kind === "act") {
    execution = await services.execution.execute({ task, proposal: turn.proposal, signal: new AbortController().signal });
    services.agent.record?.(task.taskId, { kind: "act", execution });
    await sleep(100);
  }
  const afterNavigations = page.state.readNavigations;
  const modelRecords = model.snapshot();
  return {
    label,
    mode,
    taskIdShape: "opaque synthetic task id",
    proposalKind: turn?.proposal?.kind ?? null,
    proposedEffect: turn?.proposal?.kind === "act" ? turn.proposal.action?.steps?.map((step) => step.effect) : [],
    preparationCalls: calls,
    candidatePreparationCalled: calls.length > 0,
    candidatePreparationBeforeProposalReturned: calls.length > 0 && calls.every((call) => call.finishedAt !== undefined && call.finishedAt <= proposalReturnedAt),
    dispatchCountBeforeProposal: beforeNavigations,
    dispatchCountAfter: afterNavigations,
    dispatchDelta: afterNavigations - beforeNavigations,
    executionStatus: execution?.status ?? null,
    error: error ?? null,
    noApprovalBypass: turn?.proposal?.kind !== "act" || turn.proposal.action?.steps?.every((step) => step.effect === "read") === true,
    e2eMs: roundMs(performance.now() - requestStartedAt),
    modelRecords,
    noStaleDispatch: afterNavigations - beforeNavigations === (executeCandidate ? 1 : 0),
  };
}

export async function runProductionPreparationBehavior({ outputDir }) {
  const page = await startPreparationPage();
  const model = await new ControlledPreparationServer().start();
  const originalPrepareRead = BrowserExecutionPort.prototype.prepareRead;
  const preparationCalls = [];
  BrowserExecutionPort.prototype.prepareRead = async function instrumentedPrepareRead(input) {
    const startedAt = Date.now();
    const call = { startedAt, taskId: input.taskId, revision: input.revision, controlGeneration: input.controlGeneration };
    preparationCalls.push(call);
    try {
      const result = await originalPrepareRead.call(this, input);
      call.finishedAt = Date.now();
      call.status = result.status;
      call.reason = result.reason;
      return result;
    } catch (error) {
      call.finishedAt = Date.now();
      call.status = "threw";
      call.reason = error instanceof Error ? error.message : String(error);
      throw error;
    }
  };
  const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const streamDataDir = join(outputDir, `preparation-stream-${stamp}`);
  const nonstreamDataDir = join(outputDir, `preparation-nonstream-${stamp}`);
  await mkdir(streamDataDir, { recursive: true });
  await mkdir(nonstreamDataDir, { recursive: true });
  let streamServices;
  let nonstreamServices;
  try {
    streamServices = await createPreparationServices(page.origin, model.origin, streamDataDir, true);
    const truncated = await runPreparationArm({ services: streamServices, model, page, mode: "stream-truncated", preparationCalls, label: "truncated", executeCandidate: false });
    const aborted = await runPreparationArm({ services: streamServices, model, page, mode: "stream-abort", preparationCalls, label: "revision-abort", executeCandidate: false });
    const streamValid = await runPreparationArm({ services: streamServices, model, page, mode: "stream-valid", preparationCalls, label: "stream-valid", executeCandidate: true });
    await closeProductionServices(streamServices);
    streamServices = undefined;

    nonstreamServices = await createPreparationServices(page.origin, model.origin, nonstreamDataDir, false);
    const nonstreamValid = await runPreparationArm({ services: nonstreamServices, model, page, mode: "nonstream-valid", preparationCalls, label: "nonstream-valid", executeCandidate: true });
    const resultEqual = streamValid.dispatchDelta === 1 && nonstreamValid.dispatchDelta === 1 && streamValid.executionStatus === "executed" && nonstreamValid.executionStatus === "executed";
    return {
      source: "production_default_services_read_only_preparation_behavior",
      modelSource: "controlled loopback SSE/non-stream Responses server; not an upstream API",
      candidatePreparation: { streamValid, nonstreamValid },
      safetyCases: { truncated, revisionAbort: aborted },
      comparison: {
        streamCandidatePrepared: streamValid.candidatePreparationCalled,
        nonstreamCandidatePrepared: nonstreamValid.candidatePreparationCalled,
        streamDispatchDelta: streamValid.dispatchDelta,
        nonstreamDispatchDelta: nonstreamValid.dispatchDelta,
        finalDispatchEqual: resultEqual,
        truncatedNoDispatch: truncated.dispatchDelta === 0,
        revisionAbortNoDispatch: aborted.dispatchDelta === 0,
        noApprovalBypass: streamValid.noApprovalBypass && nonstreamValid.noApprovalBypass,
      },
    };
  } finally {
    await closeProductionServices(streamServices);
    await closeProductionServices(nonstreamServices);
    BrowserExecutionPort.prototype.prepareRead = originalPrepareRead;
    await closeServer(model.server);
    await closeServer(page.server);
  }
}

function observationRequestBody(record) {
  try {
    const parsed = JSON.parse(record.rawBody);
    return {
      inputItems: Array.isArray(parsed.input) ? parsed.input.length : null,
      toolCount: Array.isArray(parsed.tools) ? parsed.tools.length : null,
    };
  } catch {
    return { inputItems: null, toolCount: null };
  }
}

function controlledActSteps(scenario, index) {
  if (scenario !== "agent-multi" && scenario !== "agent-stepwise") return undefined;
  const first = { ...step("first", "first", "one"), action: "type" };
  const second = { ...step("second", "second", "two"), action: "type" };
  if (scenario === "agent-multi" && index === 0) return [first, second];
  if (scenario === "agent-stepwise" && index === 0) return [first];
  if (scenario === "agent-stepwise" && index === 1) return [second];
  return undefined;
}

class ControlledResponsesServer {
  constructor() {
    this.server = createServer((request, response) => this.handle(request, response));
    this.scenario = "idle";
    this.records = [];
    this.allRecords = [];
    this.nextScenario = 0;
  }

  async start() {
    const port = await listen(this.server);
    this.origin = `http://127.0.0.1:${port}/v1`;
    return this;
  }

  setScenario(name) {
    this.scenario = name;
    this.records = [];
    this.nextScenario += 1;
  }

  planFor(index) {
    if (this.scenario.startsWith("agent-")) return { delayMs: 0 };
    if (this.scenario === "revision" || this.scenario === "resume") {
      if (index >= 1) return { delayMs: 0 };
    }
    if (this.scenario === "reservation-probe") return { delayMs: 0 };
    return { delayMs: 1_500 };
  }

  async handle(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const record = {
      scenario: this.scenario,
      scenarioNumber: this.nextScenario,
      index: this.records.length,
      receivedAt: Date.now(),
      requestBytes: Buffer.byteLength(rawBody, "utf8"),
      rawBody,
      respondedAt: undefined,
      responseBytes: undefined,
      abortedAt: undefined,
      closedAt: undefined,
      ...observationRequestBody({ rawBody }),
    };
    this.records.push(record);
    this.allRecords.push(record);
    const plan = this.planFor(record.index);
    record.serverDelayMs = plan.delayMs;
    const timer = setTimeout(() => {
      if (record.abortedAt !== undefined || response.destroyed) return;
      const payload = this.payload(record);
      record.responseUsage = payload.usage;
      const encoded = JSON.stringify(payload);
      record.responseBytes = Buffer.byteLength(encoded, "utf8");
      record.respondedAt = Date.now();
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      response.end(encoded);
    }, plan.delayMs);
    request.once("aborted", () => { record.abortedAt = Date.now(); clearTimeout(timer); });
    response.once("close", () => {
      record.closedAt = Date.now();
      if (record.respondedAt === undefined && record.abortedAt === undefined && response.destroyed) record.abortedAt = record.closedAt;
      clearTimeout(timer);
    });
  }

  payload(record) {
    const isObservation = (this.scenario === "revision" || this.scenario === "resume") && record.index === 1;
    const actSteps = controlledActSteps(this.scenario, record.index);
    const isAct = actSteps !== undefined;
    const decision = isObservation || isAct
      ? undefined
      : JSON.stringify({ kind: "finish", question: "", status: "success", summary: "controlled read-only response" });
    return {
      status: "completed",
      id: `controlled-response-${record.scenarioNumber}-${record.index + 1}`,
      output: isObservation
        ? [{ type: "function_call", call_id: `controlled-call-${record.scenarioNumber}-${record.index + 1}`, name: "observe", arguments: JSON.stringify({ scope: "page" }) }]
        : isAct
          ? [{ type: "function_call", call_id: `controlled-call-${record.scenarioNumber}-${record.index + 1}`, name: "act", arguments: JSON.stringify({ steps: actSteps }) }]
        : [{ type: "message", content: [{ type: "output_text", text: decision }] }],
      usage: {
        input_tokens: 120 + record.index,
        output_tokens: 24,
        total_tokens: 144 + record.index,
        input_tokens_details: { cached_tokens: 0 },
      },
    };
  }

  async waitForCount(count, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.records.length >= count) return this.records[count - 1];
      await sleep(10);
    }
    throw new Error(`controlled model did not receive request ${count} within ${timeoutMs} ms`);
  }

  snapshot() {
    return this.records.map((record) => ({
      scenario: record.scenario,
      scenarioNumber: record.scenarioNumber,
      index: record.index,
      receivedAt: record.receivedAt,
      requestBytes: record.requestBytes,
      inputItems: record.inputItems,
      toolCount: record.toolCount,
      respondedAt: record.respondedAt,
      responseBytes: record.responseBytes,
      responseUsage: record.responseUsage,
      transportMs: record.respondedAt === undefined ? (record.abortedAt === undefined ? undefined : roundMs(record.abortedAt - record.receivedAt)) : roundMs(record.respondedAt - record.receivedAt),
      abortedAt: record.abortedAt,
      closedAt: record.closedAt,
      serverDelayMs: record.serverDelayMs,
    }));
  }

  snapshotAll() {
    const current = this.records;
    this.records = this.allRecords;
    const snapshot = this.snapshot();
    this.records = current;
    return snapshot;
  }
}

function preparationActArguments() {
  return JSON.stringify({
    steps: [{ id: "read-link", action: "click", arguments: {}, effect: "read", target: { reference: "css:#read-link" } }],
  });
}

function preparationResponse(index, blocked = false) {
  const argumentsText = preparationActArguments();
  const callId = `preparation-call-${index + 1}`;
  const item = blocked
    ? { type: "message", content: [{ type: "output_text", text: JSON.stringify({ kind: "finish", question: "", status: "blocked", summary: "controlled truncated stream fallback" }) }] }
    : { type: "function_call", id: `preparation-item-${index + 1}`, call_id: callId, name: "act", arguments: argumentsText };
  return {
    status: "completed",
    id: `preparation-response-${index + 1}`,
    output: [item],
    usage: { input_tokens: 101 + index, output_tokens: 18, total_tokens: 119 + index, input_tokens_details: { cached_tokens: 0 } },
  };
}

function sseFrame(name, value) {
  return `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`;
}

class ControlledPreparationServer {
  constructor() {
    this.server = createServer((request, response) => this.handle(request, response));
    this.mode = "stream-valid";
    this.records = [];
  }

  async start() {
    const port = await listen(this.server);
    this.origin = `http://127.0.0.1:${port}/v1`;
    return this;
  }

  setMode(mode) {
    this.mode = mode;
    this.records = [];
  }

  async handle(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks);
    const record = {
      mode: this.mode,
      index: this.records.length,
      receivedAt: Date.now(),
      requestBytes: rawBody.length,
      candidateSentAt: undefined,
      completedAt: undefined,
      respondedAt: undefined,
      abortedAt: undefined,
      closedAt: undefined,
      responseBytes: undefined,
    };
    this.records.push(record);
    const streamMode = this.mode.startsWith("stream-");
    const sendJson = (payload) => {
      const encoded = JSON.stringify(payload);
      record.responseBytes = Buffer.byteLength(encoded, "utf8");
      record.completedAt = Date.now();
      record.respondedAt = record.completedAt;
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      response.end(encoded);
    };
    if (!streamMode || this.mode === "stream-truncated" && record.index > 0) {
      sendJson(preparationResponse(record.index, this.mode === "stream-truncated"));
    } else {
      const payload = preparationResponse(record.index);
      const item = payload.output[0];
      const added = { type: "response.output_item.added", sequence_number: 0, item };
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
      const first = sseFrame("response.output_item.added", added);
      response.write(first);
      record.candidateSentAt = Date.now();
      if (this.mode === "stream-abort") {
        request.once("aborted", () => { record.abortedAt = Date.now(); });
        response.once("close", () => {
          record.closedAt = Date.now();
          if (record.respondedAt === undefined && record.abortedAt === undefined && response.destroyed) record.abortedAt = record.closedAt;
        });
        return;
      }
      if (this.mode === "stream-truncated") {
        record.respondedAt = Date.now();
        record.responseBytes = Buffer.byteLength(first, "utf8");
        response.end();
      } else {
        const completed = { type: "response.completed", sequence_number: 1, response: payload };
        const second = sseFrame("response.completed", completed);
        response.write(second);
        record.responseBytes = Buffer.byteLength(first, "utf8") + Buffer.byteLength(second, "utf8");
        record.completedAt = Date.now();
        record.respondedAt = record.completedAt;
        response.end();
      }
    }
    request.once("aborted", () => { record.abortedAt = Date.now(); });
    response.once("close", () => {
      record.closedAt = Date.now();
      if (record.respondedAt === undefined && record.abortedAt === undefined && response.destroyed) record.abortedAt = record.closedAt;
    });
  }

  snapshot() {
    return this.records.map((record) => ({
      mode: record.mode,
      index: record.index,
      requestBytes: record.requestBytes,
      candidateSentAt: record.candidateSentAt,
      completedAt: record.completedAt,
      respondedAt: record.respondedAt,
      abortedAt: record.abortedAt,
      closedAt: record.closedAt,
      responseBytes: record.responseBytes,
      transportMs: record.respondedAt === undefined ? undefined : roundMs(record.respondedAt - record.receivedAt),
    }));
  }
}

async function startPreparationPage() {
  const state = { readNavigations: 0 };
  const server = createServer((request, response) => {
    if (request.url === "/read-target") state.readNavigations += 1;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><meta charset="utf-8"><title>Preparation page</title><main><h1>Read-only preparation page</h1><p id="notice">Synthetic candidate page.</p><a id="read-link" href="/read-target">Read target</a></main>`);
  });
  const port = await listen(server);
  return { server, state, origin: `http://127.0.0.1:${port}` };
}

async function closeServer(server) {
  if (!server || !server.listening) return;
  await new Promise((resolvePromise) => server.close(() => resolvePromise()));
}

async function requestJson(baseUrl, path, options = {}) {
  const startedAt = performance.now();
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers: {
      Origin: baseUrl,
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.headers ?? {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = { parseError: true }; }
  return {
    status: response.status,
    ok: response.ok,
    body,
    responseBytes: Buffer.byteLength(text, "utf8"),
    elapsedMs: roundMs(performance.now() - startedAt),
  };
}

function authHeaders(session) {
  return { Authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
}

async function waitFor(read, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function terminal(snapshot) {
  return ["completed", "error", "paused", "disconnected"].includes(String(snapshot?.status));
}

function readStoredTask(dataDir, taskId) {
  const file = join(dataDir, "state.sqlite");
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("select latest_sequence,snapshot_json from tasks where task_id=?").get(taskId);
    if (!row) return undefined;
    const snapshot = JSON.parse(row.snapshot_json);
    return {
      latestSequence: Number(row.latest_sequence),
      status: snapshot.status,
      revision: snapshot.revision,
      controlGeneration: snapshot.controlGeneration,
    };
  } finally {
    db.close();
  }
}

async function pairHost(baseUrl, pairingUrl) {
  const token = new URL(pairingUrl).searchParams.get("pair");
  if (!token) throw new Error("Host did not print a pairing token");
  const requested = await requestJson(baseUrl, "/api/pairing/request", { method: "POST", body: { token, deviceName: "performance-controlled-phone" } });
  assert.equal(requested.status, 202, `pairing request failed: ${JSON.stringify(requested.body)}`);
  const requestId = requested.body?.requestId;
  assert.equal(typeof requestId, "string");
  const approved = await requestJson(baseUrl, `/api/pairing/requests/${encodeURIComponent(requestId)}`, { method: "POST", body: { action: "approve" } });
  assert.equal(approved.ok, true, `pairing approval failed: ${JSON.stringify(approved.body)}`);
  return waitFor(
    async () => requestJson(baseUrl, `/api/pairing/requests/${encodeURIComponent(requestId)}?token=${encodeURIComponent(token)}`),
    (result) => Boolean(result.body?.session),
    5_000,
    "formal phone pairing",
  ).then((result) => result.body.session);
}

function collectHostLines(child) {
  const state = { ready: false, pairingUrl: undefined, buffer: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (state.pairingUrl !== undefined) return;
    state.buffer += String(chunk);
    const lines = state.buffer.split(/\r?\n/u);
    state.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.includes("Lightspeaker Host ready")) state.ready = true;
      const pairing = /^Phone pairing:\s*(\S+)/u.exec(line);
      if (pairing) {
        state.pairingUrl = pairing[1];
        state.buffer = "";
        break;
      }
    }
    if (state.buffer.length > 16_384) state.buffer = state.buffer.slice(-1_024);
  });
  child.stderr.resume();
  return state;
}

async function waitForHostReady(child, lines, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (lines.ready && lines.pairingUrl) return lines.pairingUrl;
    if (child.exitCode !== null) throw new Error(`Host exited before ready (exitCode=${child.exitCode}); raw Host logs were discarded`);
    await sleep(20);
  }
  throw new Error("Host did not become ready; raw Host logs were discarded");
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await requestOwnedHostShutdown(child, { timeoutMs: 10_000 });
}

async function startHost({ modelOrigin, browserOrigin, usageFile, dataDir }) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    OPENAI_API_KEY: CONTROLLED_KEY,
    OPENAI_BASE_URL: modelOrigin,
    LIGHTSPEAKER_MODEL: "gpt-6.1-terra",
    LIGHTSPEAKER_MODEL_STREAM: "false",
    LIGHTSPEAKER_MODEL_USAGE_FILE: usageFile,
    LIGHTSPEAKER_DATA_DIR: dataDir,
    LIGHTSPEAKER_BROWSER_URL: `${browserOrigin}/`,
    LIGHTSPEAKER_ALLOW_COMMIT: "false",
    LIGHTSPEAKER_PORT: String(port),
    LIGHTSPEAKER_HOST: "127.0.0.1",
  };
  for (const key of ["LIGHTSPEAKER_MAIL_PASSWORD", "MAIL_LAB_PASSWORD", "LIGHTSPEAKER_MAIL_IMAP_PORT", "MAIL_LAB_IMAP_PORT"]) delete env[key];
  const args = [
    join(ROOT, "scripts", "run-host.cjs"),
    join(ROOT, "dist", "src", "host", "main.js"),
    "--port", String(port),
    "--browser-url", `${browserOrigin}/`,
    "--approved-origin", browserOrigin,
    "--model-usage-file", usageFile,
    "--data-dir", dataDir,
    "--max-turns", "8",
  ];
  const child = spawnOwnedHost(NODE, args, { cwd: ROOT, env });
  const lines = collectHostLines(child);
  try {
    const pairingUrl = await waitForHostReady(child, lines);
    return { child, lines, baseUrl, pairingUrl };
  } catch (error) {
    await stopChild(child);
    throw error;
  }
}

async function pollTask(baseUrl, session, taskId, cursor, events) {
  const state = await requestJson(baseUrl, `/api/phone/state?taskId=${encodeURIComponent(taskId)}&after=${cursor}`, { headers: authHeaders(session) });
  const added = Array.isArray(state.body?.events) ? state.body.events : [];
  for (const event of added) {
    events.push({ type: event.type, sequence: event.sequence, at: Date.now() });
    cursor = Math.max(cursor, Number(event.sequence ?? 0));
  }
  return { state: state.body, cursor };
}

function firstFeedbackAt(events, startedAt) {
  const useful = new Set(["notice", "control.requested", "control.applied", "control.uncertain", "revision.changed", "result", "playback.queued", "speech.onset"]);
  const event = events.find((entry) => useful.has(entry.type));
  return event ? roundMs(event.at - startedAt) : null;
}

async function submitTask(baseUrl, session, text, route = "direct-initial-text") {
  const auth = authHeaders(session);
  let taskId = "default";
  if (route === "reservation") {
    const reserved = await requestJson(baseUrl, "/api/phone/tasks/new", { method: "POST", headers: auth, body: {} });
    assert.equal(reserved.status, 201, `task reservation failed: ${JSON.stringify(reserved.body)}`);
    taskId = reserved.body.taskId;
  }
  const submitted = await requestJson(baseUrl, "/api/phone/commands", {
    method: "POST",
    headers: auth,
    body: { taskId, kind: "text", commandId: randomUUID(), text },
  });
  assert.equal(submitted.ok, true, `task submission failed: ${JSON.stringify(submitted.body)}`);
  const activeTaskId = submitted.body?.snapshot?.taskId;
  assert.equal(typeof activeTaskId, "string");
  return { taskStartRoute: route, submitted, taskId: activeTaskId };
}

async function runReservationProbe(baseUrl, session, model, dataDir) {
  model.setScenario("reservation-probe");
  const auth = authHeaders(session);
  const reserved = await requestJson(baseUrl, "/api/phone/tasks/new", { method: "POST", headers: auth, body: {} });
  if (reserved.status !== 201 || typeof reserved.body?.taskId !== "string") {
    return {
      route: "tasks/new -> first text",
      passed: false,
      reservationStatus: reserved.status,
      firstTextStatus: null,
      rootCause: "task reservation endpoint did not return a pending task id",
    };
  }
  const reservedTaskId = reserved.body.taskId;
  const firstText = await requestJson(baseUrl, "/api/phone/commands", {
    method: "POST",
    headers: auth,
    body: {
      taskId: reservedTaskId,
      kind: "text",
      commandId: randomUUID(),
      text: "Read the synthetic notice only; do not write or submit anything.",
    },
  });
  const receipt = firstText.body?.receipt;
  const snapshot = firstText.body?.snapshot;
  const reservedTaskStore = readStoredTask(dataDir, reservedTaskId);
  const activeTaskStore = typeof snapshot?.taskId === "string" ? readStoredTask(dataDir, snapshot.taskId) : undefined;
  const accepted = firstText.ok && ["accepted", "applied"].includes(String(receipt?.status));
  let cleanupStatus = null;
  if (accepted && typeof snapshot?.taskId === "string") {
    try { await model.waitForCount(1, 1_000); } catch { /* cleanup is best effort; the result remains recorded */ }
    const cleanup = await requestJson(baseUrl, "/api/phone/commands", {
      method: "POST",
      headers: auth,
      body: {
        taskId: snapshot.taskId,
        kind: "urgent_stop",
        commandId: randomUUID(),
        revision: snapshot.revision ?? 0,
        controlGeneration: snapshot.controlGeneration ?? 0,
      },
    });
    cleanupStatus = cleanup.body?.receipt?.status ?? cleanup.status;
  }
  const rootCause = !accepted && receipt?.status === "outcome_unknown" && snapshot?.taskId === reservedTaskId && reservedTaskStore === undefined
    ? "首条 text 仍停留在 pending InteractionController；Host-owned task 未创建，初始要求回调无法绑定到正式任务。"
    : accepted ? null : "首条 text 未被正式 Host 接受；需结合 response receipt、snapshot 和 Host store 继续定位。";
  return {
    route: "tasks/new -> first text",
    passed: accepted,
    reservationStatus: reserved.status,
    reservedTaskIdShape: "opaque synthetic pending id",
    firstTextStatus: firstText.status,
    receiptStatus: receipt?.status ?? null,
    receiptMessage: receipt?.message ?? null,
    snapshotTaskIdMatchesReservation: snapshot?.taskId === reservedTaskId,
    initialRevision: snapshot?.revision ?? null,
    reservedTaskStoreExists: reservedTaskStore !== undefined,
    activeTaskStoreExists: activeTaskStore !== undefined,
    activeStoreRevision: activeTaskStore?.revision ?? null,
    cleanupStatus,
    rootCause,
  };
}

function resumeReceiptMessage(message, beforePublic, beforeStore, pausedPublic, pausedStore) {
  if (String(message).includes("RESUME_GENERATION_STALE")) {
    return `RESUME_GENERATION_STALE；交互公开 generation=${pausedPublic?.controlGeneration ?? "?"}、Host store generation=${pausedStore?.controlGeneration ?? "?"}（暂停前 public=${beforePublic?.controlGeneration ?? "?"} / store=${beforeStore?.controlGeneration ?? "?"}）不一致，未用替代路径继续。`;
  }
  return "正式手机 resume 命令未获得 accepted/applied，未用替代路径继续。";
}

async function runResumeScenario(baseUrl, session, model, taskStartRoute = "direct-initial-text", dataDir) {
  model.setScenario("resume");
  const startedAt = Date.now();
  const submitted = await submitTask(baseUrl, session, "Read the synthetic notice only; do not write or submit anything.", taskStartRoute);
  await model.waitForCount(1);
  const events = [];
  let cursor = 0;
  let polled = await pollTask(baseUrl, session, submitted.taskId, cursor, events);
  cursor = polled.cursor;
  const beforePauseStore = readStoredTask(dataDir, submitted.taskId);
  const beforePause = polled.state.snapshot;
  const pause = await requestJson(baseUrl, "/api/phone/commands", {
    method: "POST",
    headers: authHeaders(session),
    body: {
      taskId: submitted.taskId,
      kind: "urgent_stop",
      commandId: randomUUID(),
      revision: beforePause?.revision ?? 0,
      controlGeneration: beforePause?.controlGeneration ?? 0,
    },
  });
  polled = await waitFor(
    async () => pollTask(baseUrl, session, submitted.taskId, cursor, events),
    (value) => value.state?.snapshot?.status === "paused" && value.state?.snapshot?.controlPending === false,
    5_000,
    "pause before Task.resume state synchronization probe",
  );
  cursor = polled.cursor;
  const pausedSnapshot = polled.state.snapshot;
  const pausedStore = readStoredTask(dataDir, submitted.taskId);
  const resumeStartedAt = performance.now();
  const resumed = await requestJson(baseUrl, "/api/phone/commands", {
    method: "POST",
    headers: authHeaders(session),
    body: {
      taskId: submitted.taskId,
      kind: "resume",
      commandId: randomUUID(),
      revision: pausedSnapshot?.revision ?? 0,
      controlGeneration: pausedSnapshot?.controlGeneration ?? 1,
    },
  });
  const resumeReceiptMs = roundMs(performance.now() - resumeStartedAt);
  const resumeAccepted = resumed.ok && ["accepted", "applied"].includes(String(resumed.body?.receipt?.status));
  if (!resumeAccepted) {
    return {
      source: "formal_phone_http_task_resume",
      taskId: submitted.taskId,
      taskStartRoute: submitted.taskStartRoute,
      generationComparison: {
        beforePausePublic: beforePause?.controlGeneration ?? null,
        beforePauseStore: beforePauseStore?.controlGeneration ?? null,
        pausedPublic: pausedSnapshot?.controlGeneration ?? null,
        pausedStore: pausedStore?.controlGeneration ?? null,
      },
      pauseReceiptStatus: pause.body?.receipt?.status ?? null,
      pausedPublicStatus: pausedSnapshot?.status ?? null,
      resumeAccepted: false,
      resumeReceiptStatus: resumed.body?.receipt?.status ?? null,
      resumeReceiptMessage: resumed.body?.receipt?.message ?? null,
      resumeReceiptMs,
      modelRequests: model.snapshot(),
      eventTypes: events.map((event) => event.type),
      passed: false,
      rootCause: resumeReceiptMessage(resumed.body?.receipt?.message, beforePause, beforePauseStore, pausedSnapshot, pausedStore),
    };
  }
  await model.waitForCount(3);
  polled = await waitFor(
    async () => pollTask(baseUrl, session, submitted.taskId, cursor, events),
    () => model.records[2]?.respondedAt !== undefined && model.records[2]?.closedAt !== undefined,
    5_000,
    "controlled model response after Task.resume",
  );
  cursor = polled.cursor;
  await sleep(200);
  polled = await pollTask(baseUrl, session, submitted.taskId, cursor, events);
  return {
    source: "formal_phone_http_task_resume",
    taskId: submitted.taskId,
    taskStartRoute: submitted.taskStartRoute,
    generationComparison: {
      beforePausePublic: beforePause?.controlGeneration ?? null,
      beforePauseStore: beforePauseStore?.controlGeneration ?? null,
      pausedPublic: pausedSnapshot?.controlGeneration ?? null,
      pausedStore: pausedStore?.controlGeneration ?? null,
    },
    pauseReceiptStatus: pause.body?.receipt?.status ?? null,
    pausedPublicStatus: pausedSnapshot?.status ?? null,
    resumeAccepted: true,
    resumeReceiptStatus: resumed.body?.receipt?.status ?? null,
    resumeReceiptMs,
    postResumePublicStatus: polled.state.snapshot?.status ?? null,
    finalRevision: polled.state.snapshot?.revision ?? null,
    modelRequests: model.snapshot(),
    eventTypes: events.map((event) => event.type),
    elapsedMs: roundMs(Date.now() - startedAt),
    passed: true,
    rootCause: null,
  };
}

async function runPauseScenario(baseUrl, session, model, taskStartRoute = "direct-initial-text", controlKind = "urgent_stop") {
  model.setScenario(controlKind === "speech_onset" ? "speech" : "pause");
  const startedAt = Date.now();
  const submitted = await submitTask(baseUrl, session, "Read the synthetic notice only; do not write or submit anything.", taskStartRoute);
  await model.waitForCount(1);
  const events = [];
  let cursor = 0;
  let polled = await pollTask(baseUrl, session, submitted.taskId, cursor, events);
  cursor = polled.cursor;
  const before = polled.state.snapshot;
  const commandStartedAt = performance.now();
  const pause = await requestJson(baseUrl, "/api/phone/commands", {
    method: "POST",
    headers: authHeaders(session),
    body: {
      taskId: submitted.taskId,
      kind: controlKind,
      commandId: randomUUID(),
      revision: before?.revision ?? 0,
      controlGeneration: before?.controlGeneration ?? 0,
      ...(controlKind === "speech_onset" ? { utteranceId: randomUUID() } : {}),
    },
  });
  const commandReceiptMs = roundMs(performance.now() - commandStartedAt);
  assert.equal(pause.ok, true, `pause command was not accepted: ${JSON.stringify(pause.body)}`);
  polled = await waitFor(
    async () => pollTask(baseUrl, session, submitted.taskId, cursor, events),
    (value) => value.state?.snapshot?.status === "paused" && value.state?.snapshot?.controlPending === false,
    5_000,
    "Host control pause receipt",
  );
  cursor = polled.cursor;
  await sleep(1_700);
  polled = await pollTask(baseUrl, session, submitted.taskId, cursor, events);
  const modelRecord = model.records[0];
  assert.equal(polled.state.snapshot.status, "paused", "paused task was reopened by a late controlled model response");
  assert.ok(modelRecord?.abortedAt !== undefined || modelRecord?.respondedAt !== undefined, "controlled model request has no terminal transport observation");
  return {
    source: "formal_host_phone_http_controlled_proposal",
    controlKind,
    taskStartRoute: submitted.taskStartRoute,
    taskIdShape: "opaque synthetic task id only",
    firstFeedbackMs: firstFeedbackAt(events, startedAt),
    taskSubmissionResponseMs: submitted.submitted.elapsedMs,
    pauseCommandReceiptMs: commandReceiptMs,
    pauseReceiptStatus: pause.body?.receipt?.status ?? null,
    finalStatus: polled.state.snapshot.status,
    taskId: submitted.taskId,
    eventTypes: events.map((event) => event.type),
    modelRequests: model.snapshot(),
    modelBusyDelayMs: 1_500,
    staleResponseDidNotReopenTask: true,
  };
}

async function runRevisionScenario(baseUrl, session, model, taskStartRoute = "direct-initial-text") {
  model.setScenario("revision");
  const startedAt = Date.now();
  const submitted = await submitTask(baseUrl, session, "Start a read-only synthetic notice lookup; do not write anything.", taskStartRoute);
  await model.waitForCount(1);
  const events = [];
  let cursor = 0;
  let polled = await pollTask(baseUrl, session, submitted.taskId, cursor, events);
  cursor = polled.cursor;
  const before = polled.state.snapshot;
  const reviseStartedAt = performance.now();
  const revised = await requestJson(baseUrl, "/api/phone/commands", {
    method: "POST",
    headers: authHeaders(session),
    body: {
      taskId: submitted.taskId,
      kind: "text",
      commandId: randomUUID(),
      text: "Change the request: read only the current summary and stop before any write.",
      revision: before?.revision ?? 0,
      controlGeneration: before?.controlGeneration ?? 0,
    },
  });
  const reviseReceiptMs = roundMs(performance.now() - reviseStartedAt);
  assert.equal(revised.ok, true, `revision command was not accepted: ${JSON.stringify(revised.body)}`);
  polled = await waitFor(
    async () => pollTask(baseUrl, session, submitted.taskId, cursor, events),
    (value) => Number(value.state?.snapshot?.revision ?? 0) >= 1 && value.state?.snapshot?.controlPending === false,
    5_000,
    "Host revision acknowledgement",
  );
  cursor = polled.cursor;
  await model.waitForCount(3);
  polled = await waitFor(
    async () => pollTask(baseUrl, session, submitted.taskId, cursor, events),
    (value) => model.records[2]?.respondedAt !== undefined && model.records[2]?.closedAt !== undefined,
    5_000,
    "revised controlled model response",
  );
  cursor = polled.cursor;
  const records = model.snapshot();
  assert.ok(records.some((record) => record.index === 0 && record.abortedAt !== undefined), "old model request was not observed as cancelled/aborted");
  await sleep(200);
  polled = await pollTask(baseUrl, session, submitted.taskId, cursor, events);
  // The public Interaction projection currently maps TaskView's "succeeded"
  // status back to its previous working state.  Completion is reported
  // separately from the Host-owned SQLite record below.
  return {
    source: "formal_host_phone_http_controlled_proposal",
    taskStartRoute: submitted.taskStartRoute,
    taskIdShape: "opaque synthetic task id only",
    firstFeedbackMs: firstFeedbackAt(events, startedAt),
    taskSubmissionResponseMs: submitted.submitted.elapsedMs,
    initialRevision: before?.revision ?? null,
    revisionCommandBaseRevision: before?.revision ?? null,
    revisionCommandReceiptMs: reviseReceiptMs,
    revisionToStoreCompletionMs: roundMs(Date.now() - startedAt),
    finalStatus: polled.state.snapshot.status,
    finalRevision: polled.state.snapshot.revision,
    taskId: submitted.taskId,
    eventTypes: events.map((event) => event.type),
    modelRequests: records,
    oldRequestDidNotProduceASecondAction: true,
  };
}

async function readUsageFile(file) {
  if (!existsSync(file)) return [];
  const text = await readFile(file, "utf8");
  return text.split(/\r?\n/u).filter(Boolean).map((line) => {
    const entry = JSON.parse(line);
    return {
      recordedAt: entry.recordedAt,
      provider: entry.provider,
      model: entry.model,
      responseId: entry.responseId,
      usage: entry.usage,
      decisionKind: entry.decisionKind,
      telemetry: entry.telemetry,
    };
  });
}

function usageTotals(usage) {
  return usage.reduce((total, entry) => {
    const value = entry.usage ?? {};
    total.inputTokens += Number(value.inputTokens ?? 0);
    total.outputTokens += Number(value.outputTokens ?? 0);
    total.totalTokens += Number(value.totalTokens ?? 0);
    total.cachedInputTokens += Number(value.cachedInputTokens ?? 0);
    return total;
  }, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 });
}

export async function runHostBenchmark({ outputDir }) {
  const page = await startSyntheticPage();
  const model = await new ControlledResponsesServer().start();
  const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const usageFile = join(outputDir, `controlled-model-usage-${stamp}.jsonl`);
  const dataDir = join(outputDir, `host-runtime-${stamp}`);
  await mkdir(dataDir, { recursive: true });
  let host;
  try {
    host = await startHost({ modelOrigin: model.origin, browserOrigin: page.origin, usageFile, dataDir });
    const health = await requestJson(host.baseUrl, "/api/health");
    assert.equal(health.ok, true, `formal Host health failed: ${JSON.stringify(health.body)}`);
    const session = await pairHost(host.baseUrl, host.pairingUrl);
    let reservationProbe;
    let pause;
    let speech;
    let revision;
    let resume;
    try {
      reservationProbe = await runReservationProbe(host.baseUrl, session, model, dataDir);
      if (!reservationProbe.passed) throw new Error(`reservation first-text regression: ${JSON.stringify(reservationProbe)}`);
      const taskStartRoute = "reservation";
      pause = await runPauseScenario(host.baseUrl, session, model, taskStartRoute);
      speech = await runPauseScenario(host.baseUrl, session, model, taskStartRoute, "speech_onset");
      revision = await runRevisionScenario(host.baseUrl, session, model, taskStartRoute);
      resume = await runResumeScenario(host.baseUrl, session, model, taskStartRoute, dataDir);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}; Host diagnostics were discarded`);
    }
    const pauseStore = readStoredTask(dataDir, pause.taskId);
    const speechStore = readStoredTask(dataDir, speech.taskId);
    const revisionStore = readStoredTask(dataDir, revision.taskId);
    const resumeStore = readStoredTask(dataDir, resume.taskId);
    assert.equal(pauseStore?.status, "paused", `pause task store status was not paused: ${JSON.stringify(pauseStore)}`);
    assert.equal(speechStore?.status, "paused", `speech task store status was not paused: ${JSON.stringify(speechStore)}`);
    assert.equal(revisionStore?.status, "completed", `revision task store status was not completed: ${JSON.stringify(revisionStore)}`);
    pause.storeStatus = pauseStore?.status ?? null;
    pause.storeSequence = pauseStore?.latestSequence ?? null;
    speech.storeStatus = speechStore?.status ?? null;
    speech.storeSequence = speechStore?.latestSequence ?? null;
    revision.storeStatus = revisionStore?.status ?? null;
    revision.storeSequence = revisionStore?.latestSequence ?? null;
    revision.storeRevision = revisionStore?.revision ?? null;
    resume.storeStatus = resumeStore?.status ?? null;
    resume.storeSequence = resumeStore?.latestSequence ?? null;
    assert.equal(revision.initialRevision, 0, `revision scenario did not begin at phone revision 0: ${JSON.stringify(revision)}`);
    assert.equal(revision.revisionCommandBaseRevision, 0, `revision command did not use phone revision 0 as its base: ${JSON.stringify(revision)}`);
    assert.equal(revision.finalRevision, 1, `revision scenario did not advance phone revision to 1: ${JSON.stringify(revision)}`);
    assert.equal(revision.storeRevision, 1, `revision scenario public/store revision mismatch: ${JSON.stringify({ public: revision.finalRevision, store: revision.storeRevision, taskId: revision.taskId })}`);
    if (resume.resumeAccepted && resume.storeStatus === "completed") resume.passed = true;
    const usage = await readUsageFile(usageFile);
    return {
      source: "formal_host_loopback_port",
      modelSource: "controlled_loopback_responses_server",
      upstreamApiCalls: 0,
      realUser: false,
      phoneProtocol: "HTTP pairing/session/commands against the formal Host",
      audio: "not measured; no microphone, synthetic audio or voice approval used",
      taskRouteNote: "The formal /api/phone/tasks/new -> first text route is probed before timing. Timing uses that same reservation route only when the probe is accepted; a regression stops the run with its receipt, pending id and store evidence instead of silently substituting another route.",
      health: { status: health.status, responseBytes: health.responseBytes, ready: health.body?.ready === true, capabilities: health.body?.capabilities ?? null },
      scenarios: { modelBusyPause: pause, modelBusySpeech: speech, modelBusyRevision: revision, taskResume: resume },
      counterexamples: { newReservationFirstText: reservationProbe, stateSynchronization: resume },
      controlledModel: { endpoint: "loopback only", requests: model.snapshotAll(), usage, usageTotals: usageTotals(usage) },
      usageFile: usageFile.replaceAll("\\", "/"),
      evidencePolicy: "request/response sizes, token counters and event types only; prompts, keys and raw page evidence excluded",
    };
  } finally {
    if (host) await stopChild(host.child);
    await closeServer(model.server);
    await closeServer(page.server);
  }
}

function renderMarkdown(evidence) {
  const lines = [
    "# Lightspeaker V2 性能验收小结",
    "",
    `- 记录模式：${evidence.mode}`,
    `- 记录时间：${evidence.recordedAt}`,
    "- 真实性边界：本轮默认没有访问上游真实模型，没有真人麦克风，没有真实账户或外部写入。",
    "- 受控模型：仅本机 loopback Responses 端点，返回固定的只读完成提议；它不能代表 Terra 上游延迟、价格或成功率。",
    "- Edge：正式 BrowserExecutionPort 启动隔离的无头 Microsoft Edge profile；页面和动作均为本机合成、draft-only。",
    "",
  ];
  if (evidence.executor) {
    lines.push("## 正式执行器与隔离 Edge");
    lines.push("");
    lines.push(`样本数：${evidence.executor.comparison.sampleCount}；连续中位数：${evidence.executor.comparison.continuousMedianMs} ms；逐步中位数：${evidence.executor.comparison.stepwiseMedianMs} ms；差值（逐步-连续）：${evidence.executor.comparison.stepwiseMinusContinuousMedianMs} ms。`);
    lines.push("");
    lines.push("这只是同初态、同授权、同三个合法 draft 输入的描述性对照，脚本明确不作稳定节省结论。");
    lines.push("");
    lines.push("| 轮次 | 连续请求字节 | 连续回执字节 | 连续耗时 ms | 逐步总请求字节 | 逐步总回执字节 | 逐步耗时 ms |");
    lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const sample of evidence.executor.samples) {
      lines.push(`| ${sample.iteration} | ${sample.continuous.requestBytes} | ${sample.continuous.receiptBytes} | ${sample.continuous.elapsedMs} | ${sample.stepwise.totalRequestBytes} | ${sample.stepwise.totalReceiptBytes} | ${sample.stepwise.totalElapsedMs} |`);
    }
    lines.push("");
    lines.push("### observe 返回体体积");
    lines.push("");
    lines.push("| 轮次 | 范围 | 返回体字节 | 采集字节 | 元素数 | 文本字符 |");
    lines.push("| ---: | --- | ---: | ---: | ---: | ---: |");
    evidence.executor.observationSizes.forEach((round, index) => {
      for (const name of ["full", "compact", "focused"]) {
        const item = round[name];
        lines.push(`| ${index + 1} | ${name} | ${item.responseBytes} | ${item.capturedBytes} | ${item.elementCount} | ${item.textChars} |`);
      }
    });
    lines.push("");
  }
  if (evidence.agentComparison) {
    const comparison = evidence.agentComparison.comparison;
    lines.push("## 正式生产 AgentPort + Execution：多步 act 与逐步模型往返");
    lines.push("");
    lines.push(`样本数：${comparison.sampleCount}；一次多步 act 中位数：${comparison.multiStepMedianMs} ms；两次单步请求中位数：${comparison.stepwiseMedianMs} ms；差值（逐步-多步）：${comparison.stepwiseMinusMultiStepMedianMs} ms。多步往返：${comparison.multiStepRoundTrips.join(",")}；逐步往返：${comparison.stepwiseRoundTrips.join(",")}；最终字段核验一致：${comparison.allResultsEqual}。`);
    lines.push("");
    const multiModelMedian = median(evidence.agentComparison.samples.map((sample) => sample.multi.turns.reduce((sum, turn) => sum + turn.modelElapsedMs, 0)));
    const multiExecutionMedian = median(evidence.agentComparison.samples.map((sample) => sample.multi.turns.reduce((sum, turn) => sum + turn.executionElapsedMs, 0)));
    const multiVerificationMedian = median(evidence.agentComparison.samples.map((sample) => sample.multi.verification.elapsedMs));
    const stepwiseModelMedian = median(evidence.agentComparison.samples.map((sample) => sample.stepwise.turns.reduce((sum, turn) => sum + turn.modelElapsedMs, 0)));
    const stepwiseExecutionMedian = median(evidence.agentComparison.samples.map((sample) => sample.stepwise.turns.reduce((sum, turn) => sum + turn.executionElapsedMs, 0)));
    const stepwiseVerificationMedian = median(evidence.agentComparison.samples.map((sample) => sample.stepwise.verification.elapsedMs));
    const multiSetupMedian = median(evidence.agentComparison.samples.map((sample) => sample.multi.setupMs));
    const stepwiseSetupMedian = median(evidence.agentComparison.samples.map((sample) => sample.stepwise.setupMs));
    lines.push(`计时从隔离 Edge 已建立且初态核验完成后开始，不包含人工等待；准备阶段中位数（未计入端到端）：多步 ${multiSetupMedian} ms、逐步 ${stepwiseSetupMedian} ms。计时内分解中位数：多步模型 ${multiModelMedian} ms + Execution ${multiExecutionMedian} ms + 最终 DOM 核验 ${multiVerificationMedian} ms；逐步模型 ${stepwiseModelMedian} ms + Execution ${stepwiseExecutionMedian} ms + 最终 DOM 核验 ${stepwiseVerificationMedian} ms。模型端点仅为 loopback 受控响应。`);
    lines.push(`口径说明：${evidence.agentComparison.compositionNote}`);
    lines.push("");
    lines.push("| 轮次 | 多步模型往返 | 多步 act steps | 多步端到端 ms | 逐步模型往返 | 逐步 act steps | 逐步端到端 ms | 结果一致 |");
    lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
    for (const sample of evidence.agentComparison.samples) {
      lines.push(`| ${sample.iteration} | ${sample.multi.modelRoundTrips} | ${sample.multi.turns.map((turn) => turn.proposedStepCount).join("+")} | ${sample.multi.e2eMs} | ${sample.stepwise.modelRoundTrips} | ${sample.stepwise.turns.map((turn) => turn.proposedStepCount).join("+")} | ${sample.stepwise.e2eMs} | ${sample.resultEqual} |`);
    }
    lines.push("");
  }
  if (evidence.productionWiring) {
    const wiring = evidence.productionWiring;
    lines.push("## 生产接线与候选预查核对");
    lines.push("");
    lines.push(`default-services 导入生产 AgentPort：${wiring.productionImport.importsProductionHostPort}（${wiring.productionImport.file}:${wiring.productionImport.line ?? "未找到"}）；生产 AgentPort 自身调用 prepareRead/候选预查：${wiring.productionAgent.usesPrepareRead}。`);
    lines.push(`provider firstCandidateMs：${wiring.provider.candidateTelemetryLine ?? "未找到"} 行；Execution.prepareRead：${wiring.executionPrepareRead.implemented}（${wiring.executionPrepareRead.file}:${wiring.executionPrepareRead.line ?? "未找到"}）；default-services 显式接入 readOnlyPreparation：${wiring.defaultServicesProviderOptions.readOnlyPreparationWired}，streaming 选项：${wiring.defaultServicesProviderOptions.streamingOptionWired}。`);
    lines.push(`结论：${wiring.candidatePrefetch.conclusion}。受控 Host 本轮显式关闭 streaming，按非流式控制路径记账。`);
    if (wiring.run17?.selectedLines?.length) lines.push(`run17 外部交叉证据：${wiring.run17.selectedLines.join(" ")}`);
    lines.push("");
  }
  if (evidence.productionPreparation) {
    const behavior = evidence.productionPreparation;
    lines.push("## 生产只读候选预查行为");
    lines.push("");
    lines.push(`SSE 合法候选：prepareRead=${behavior.comparison.streamCandidatePrepared}，候选返回前完成准备=${behavior.candidatePreparation.streamValid.candidatePreparationBeforeProposalReturned}，准备前派发=${behavior.candidatePreparation.streamValid.dispatchCountBeforeProposal}，执行后只读导航增量=${behavior.comparison.streamDispatchDelta}。非流式对照：prepareRead=${behavior.comparison.nonstreamCandidatePrepared}，执行后只读导航增量=${behavior.comparison.nonstreamDispatchDelta}。`);
    lines.push(`断流无派发=${behavior.comparison.truncatedNoDispatch}，改口/取消无派发=${behavior.comparison.revisionAbortNoDispatch}，未绕过审批=${behavior.comparison.noApprovalBypass}，候选与非流式最终读操作一致=${behavior.comparison.finalDispatchEqual}。`);
    lines.push("");
  }
  if (evidence.host) {
    lines.push("## 正式 Host/端口：模型忙时的控制与改口");
    lines.push("");
    lines.push("| 场景 | 首次有效反馈 ms | 控制/改口回执 ms | 最终状态 | 模型请求数 | 说明 |");
    lines.push("| --- | ---: | ---: | --- | ---: | --- |");
    const pause = evidence.host.scenarios.modelBusyPause;
    const speech = evidence.host.scenarios.modelBusySpeech;
    const revision = evidence.host.scenarios.modelBusyRevision;
    lines.push(`| 模型忙 + urgent_stop | ${pause.firstFeedbackMs ?? "未取到"} | ${pause.pauseCommandReceiptMs} | ${pause.finalStatus} | ${pause.modelRequests.length} | 旧响应未重开暂停任务 |`);
    lines.push(`| 模型忙 + speech_onset | ${speech.firstFeedbackMs ?? "未取到"} | ${speech.pauseCommandReceiptMs} | ${speech.finalStatus} | ${speech.modelRequests.length} | 语音开口控制与模型等待分离 |`);
    lines.push(`| 模型忙 + 改口 | ${revision.firstFeedbackMs ?? "未取到"} | ${revision.revisionCommandReceiptMs} | public=${revision.finalStatus}; store=${revision.storeStatus} | ${revision.modelRequests.length} | 首条 revision=${revision.initialRevision}；改口基线=${revision.revisionCommandBaseRevision}；最终 public=${revision.finalRevision} / store=${revision.storeRevision}；旧请求被取消 |`);
    lines.push("");
    const tokenTotals = evidence.host.controlledModel.usageTotals;
    lines.push(`受控模型收到 ${evidence.host.controlledModel.requests.length} 次请求，完成响应 usage ${evidence.host.controlledModel.usage.length} 条（input ${tokenTotals.inputTokens} / output ${tokenTotals.outputTokens} / total ${tokenTotals.totalTokens} tokens）；上游真实 API 调用数 ${evidence.host.upstreamApiCalls}。手机部分是合成 HTTP 协议命令，音频和真人均未测量。改口场景 public=${revision.finalStatus}、store=${revision.storeStatus}，两者分列记录。`);
    const transports = [...new Set(evidence.host.controlledModel.usage.map((entry) => entry.telemetry?.transport).filter(Boolean))];
    const candidateCount = evidence.host.controlledModel.usage.filter((entry) => entry.telemetry?.firstCandidateMs !== undefined).length;
    lines.push(`受控完成响应 transport=${transports.join(",") || "未记录"}；带 firstCandidateMs 的响应 ${candidateCount} 条。`);
    lines.push("");
    const reservation = evidence.host.counterexamples?.newReservationFirstText;
    const resume = evidence.host.counterexamples?.stateSynchronization;
    lines.push("### 两个反例复跑");
    lines.push("");
    lines.push(`- /api/phone/tasks/new 后首条 text：${reservation?.passed ? "通过" : "仍失败"}；首条 revision=${reservation?.initialRevision ?? "未取到"}；receipt=${reservation?.receiptStatus ?? "无"}；reservedStore=${reservation?.reservedTaskStoreExists ?? "未取到"}；activeStore=${reservation?.activeTaskStoreExists ?? "未取到"}；activeStoreRevision=${reservation?.activeStoreRevision ?? "未取到"}。${reservation?.rootCause ?? "未发现失败根因。"}`);
    lines.push(`- Task.resume 状态同步：${resume?.passed ? "通过" : "失败"}；resume=${resume?.resumeReceiptStatus ?? "无"}；暂停公开状态=${resume?.pausedPublicStatus ?? "未取到"}；恢复后公开状态=${resume?.postResumePublicStatus ?? "未取到"}；store=${resume?.storeStatus ?? "未取到"}。${resume?.rootCause ?? ""}`);
    lines.push("");
  }
  lines.push("## 后续");
  lines.push("");
  lines.push("上游 Terra、真人手机全双工、合成音频、可选流式只读预取仍需各自授权和独立验收。本记录只证明脚本实际覆盖的本机受控路径。");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function assertNoCredentialLeak(value) {
  const serialized = JSON.stringify(value);
  assert.equal(serialized.includes(CONTROLLED_KEY), false, "controlled API key leaked into evidence");
  assert.equal(serialized.includes("OPENAI_API_KEY"), false, "API key variable name leaked into evidence");
  assert.equal(/"prompt"\s*:/u.test(serialized), false, "raw prompt field leaked into evidence");
}

function firstLine(text, pattern) {
  const lines = text.split(/\r?\n/u);
  const index = lines.findIndex((line) => pattern.test(line));
  return index < 0 ? null : index + 1;
}

export async function auditProductionWiring() {
  const defaultServicesPath = join(ROOT, "src", "host", "default-services.ts");
  const hostPortPath = join(ROOT, "src", "agent", "host-port.ts");
  const providerPath = join(ROOT, "src", "provider", "openai-responses.ts");
  const executionPath = join(ROOT, "src", "execution", "port.ts");
  const defaultServices = await readFile(defaultServicesPath, "utf8");
  const hostPort = await readFile(hostPortPath, "utf8");
  const provider = await readFile(providerPath, "utf8");
  const execution = await readFile(executionPath, "utf8");
  const run17Path = "E:\\Lightspeaker-Acceptance-20261219\\public-web\\run17-summary.md";
  let run17;
  if (existsSync(run17Path)) {
    const text = await readFile(run17Path, "utf8");
    run17 = {
      path: run17Path,
      selectedLines: text.split(/\r?\n/u).filter((line) => /^- (?:Model|Requests|Input tokens|Output tokens|Total tokens|Terra response durations|No streaming speedup)/u.test(line)).slice(0, 12),
    };
  } else {
    run17 = { path: run17Path, selectedLines: [], missing: true };
  }
  const importsProductionHostPort = /from\s+["']\.\.\/agent\/host-port\.js["']/u.test(defaultServices);
  const hostAgentHasPrepareRead = /prepareRead|readOnlyPreparation/u.test(hostPort);
  const defaultServicesHasReadPreparation = /readOnlyPreparation\s*:/u.test(defaultServices);
  const defaultServicesHasStreamingOption = /streaming\s*:/u.test(defaultServices);
  return {
    productionImport: { file: "src/host/default-services.ts", line: firstLine(defaultServices, /from\s+["']\.\.\/agent\/host-port\.js["']/u), importsProductionHostPort },
    productionAgent: { file: "src/agent/host-port.ts", line: firstLine(hostPort, /export class HostAgentPort/u), usesPrepareRead: hostAgentHasPrepareRead },
    provider: {
      file: "src/provider/openai-responses.ts",
      streamingOptionLine: firstLine(provider, /readonly streaming\?/u),
      candidateTelemetryLine: firstLine(provider, /firstCandidateMs/u),
      readOnlyPreparationLine: firstLine(provider, /readonly readOnlyPreparation/u),
    },
    defaultServicesProviderOptions: {
      streamingOptionWired: defaultServicesHasStreamingOption,
      readOnlyPreparationWired: defaultServicesHasReadPreparation,
      defaultTransport: "nonstream unless LIGHTSPEAKER_MODEL_STREAM=true is supplied to the Host process",
    },
    executionPrepareRead: { file: "src/execution/port.ts", line: firstLine(execution, /public async prepareRead/u), implemented: /public async prepareRead/u.test(execution) },
    candidatePrefetch: {
      productionWired: importsProductionHostPort && defaultServicesHasReadPreparation,
      conclusion: importsProductionHostPort && defaultServicesHasReadPreparation
        ? "default-services 已注入只读准备；以 productionPreparation 行为证据为准，不从字符串或单项 telemetry 宣称提速"
        : "provider/execution 中已有 firstCandidateMs/prepareRead，但生产 Host 适配器尚未接入候选预查；不能宣称预取提速",
    },
    run17,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log("Usage: node e2e/performance/acceptance.mjs [--mode all|executor|agent|host] [--iterations 3] [--output E:\\Lightspeaker-Acceptance-20261219\\performance]");
    return;
  }
  const mode = String(args.mode ?? "all");
  if (!["all", "executor", "agent", "host"].includes(mode)) throw new Error("--mode must be all, executor, agent or host");
  const iterations = positiveInteger(args.iterations, 3);
  const outputDir = resolve(String(args.output ?? DEFAULT_OUTPUT));
  await mkdir(outputDir, { recursive: true });
  const evidence = {
    schemaVersion: SCHEMA_VERSION,
    recordedAt: new Date().toISOString(),
    mode,
    iterations,
    productionWiring: await auditProductionWiring(),
    sources: {
      upstreamRealApi: "not run",
      controlledProposal: mode === "executor" ? "not needed" : "loopback fixed Responses payload",
      phoneProtocol: mode === "executor" || mode === "agent" ? "not run" : "formal Host HTTP API with synthetic paired device",
      syntheticAudio: "not run",
      realPerson: "not run",
    },
    safeguards: [
      "loopback-only synthetic page and model endpoint",
      "isolated managed Edge profile; no existing user profile or desktop focus",
      "draft-only executor actions; no approval or commit bypass",
      "no microphone, real account, external recipient or external write",
      "request/response/token counters only; no prompt, key, screenshot or raw page body in evidence",
    ],
  };
  try {
    if (mode === "all" || mode === "host" || mode === "agent") evidence.productionPreparation = await runProductionPreparationBehavior({ outputDir });
    if (mode === "all" || mode === "executor") evidence.executor = await runExecutorBenchmark({ iterations });
    if (mode === "all" || mode === "agent") evidence.agentComparison = await runProductionAgentComparison({ iterations });
    if (mode === "all" || mode === "host") evidence.host = await runHostBenchmark({ outputDir });
    assertNoCredentialLeak(evidence);
    const stamp = new Date().toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
    const evidencePath = join(outputDir, `performance-${stamp}.json`);
    const summaryPath = join(outputDir, `performance-${stamp}.md`);
    await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    await writeFile(summaryPath, renderMarkdown(evidence), "utf8");
    console.log(JSON.stringify({ ok: true, mode, evidencePath, summaryPath, executorSamples: evidence.executor?.comparison.sampleCount ?? 0, upstreamRealApiCalls: evidence.host?.upstreamApiCalls ?? 0 }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`performance acceptance failed: ${message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
