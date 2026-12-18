import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  auditProductionWiring,
  jsonBytes,
  runProductionAgentComparison,
  runProductionPreparationBehavior,
  runExecutorBenchmark,
  runHostBenchmark,
  summarizeSamples,
} from "./acceptance.mjs";

test("performance metric helpers use UTF-8 bytes and do not claim stability", () => {
  assert.equal(jsonBytes({ value: "中文" }), Buffer.byteLength(JSON.stringify({ value: "中文" }), "utf8"));
  const summary = summarizeSamples([
    { continuous: { elapsedMs: 10 }, stepwise: { totalElapsedMs: 20 } },
    { continuous: { elapsedMs: 12 }, stepwise: { totalElapsedMs: 18 } },
  ]);
  assert.equal(summary.sampleCount, 2);
  assert.equal(summary.continuousMedianMs, 11);
  assert.equal(summary.stepwiseMedianMs, 19);
  assert.equal(summary.stabilityClaim, false);
});

test("production wiring audit does not confuse provider telemetry with wired read prefetch", async () => {
  const wiring = await auditProductionWiring();
  assert.equal(wiring.productionImport.importsProductionHostPort, true);
  assert.equal(wiring.productionAgent.file, "src/agent/host-port.ts");
  assert.equal(wiring.provider.candidateTelemetryLine > 0, true);
  assert.equal(wiring.executionPrepareRead.implemented, true);
  assert.equal(wiring.defaultServicesProviderOptions.readOnlyPreparationWired, true);
  assert.equal(wiring.candidatePrefetch.productionWired, true);
});

test("production default-services invokes read-only preparation and keeps unsafe stream cases inert", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "lightspeaker-preparation-test-"));
  try {
    const result = await runProductionPreparationBehavior({ outputDir });
    assert.equal(result.comparison.streamCandidatePrepared, true);
    assert.equal(result.candidatePreparation.streamValid.candidatePreparationBeforeProposalReturned, true);
    assert.equal(result.comparison.nonstreamCandidatePrepared, false);
    assert.equal(result.comparison.streamDispatchDelta, 1);
    assert.equal(result.comparison.nonstreamDispatchDelta, 1);
    assert.equal(result.comparison.truncatedNoDispatch, true);
    assert.equal(result.comparison.revisionAbortNoDispatch, true);
    assert.equal(result.comparison.noApprovalBypass, true);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test("formal executor measures legal continuous and stepwise actions on isolated Edge", async () => {
  const result = await runExecutorBenchmark({ iterations: 1 });
  assert.equal(result.source, "formal_execution_port_isolated_edge");
  assert.equal(result.samples.length, 1);
  assert.equal(result.samples[0].continuous.status, "executed");
  assert.equal(result.samples[0].continuous.receiptCount, 3);
  assert.equal(result.samples[0].stepwise.totalReceiptCount, 3);
  assert.ok(result.observationSizes[0].full.responseBytes > 0);
  assert.ok(result.observationSizes[0].focused.responseBytes > 0);
});

test("production HostAgentPort compares one multi-step act with two single-step model turns", async () => {
  const result = await runProductionAgentComparison({ iterations: 1 });
  assert.equal(result.source, "production_agent_port_formal_execution_port_isolated_edge");
  assert.equal(result.comparison.multiStepRoundTrips[0], 1);
  assert.equal(result.comparison.stepwiseRoundTrips[0], 2);
  assert.equal(result.comparison.allResultsEqual, true);
  assert.deepEqual(result.samples[0].multi.finalValues, { first: "one", second: "two", third: "gamma" });
  assert.deepEqual(result.samples[0].stepwise.finalValues, result.samples[0].multi.finalValues);
});

test("formal Host records model-busy control and revision timing without upstream calls", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "lightspeaker-performance-test-"));
  try {
    const result = await runHostBenchmark({ outputDir });
    assert.equal(result.source, "formal_host_loopback_port");
    assert.equal(result.upstreamApiCalls, 0);
    assert.equal(result.scenarios.modelBusyPause.finalStatus, "paused");
    assert.equal(result.scenarios.modelBusyPause.taskStartRoute, "reservation");
    assert.equal(result.scenarios.modelBusySpeech.finalStatus, "paused");
    assert.equal(result.scenarios.modelBusySpeech.controlKind, "speech_onset");
    assert.ok(["working", "completed"].includes(result.scenarios.modelBusyRevision.finalStatus));
    assert.equal(result.scenarios.modelBusyRevision.taskStartRoute, "reservation");
    assert.equal(result.scenarios.modelBusyRevision.initialRevision, 0);
    assert.equal(result.scenarios.modelBusyRevision.revisionCommandBaseRevision, 0);
    assert.equal(result.scenarios.modelBusyRevision.finalRevision, 1);
    assert.equal(result.scenarios.modelBusyRevision.storeStatus, "completed");
    assert.equal(result.scenarios.modelBusyRevision.storeRevision, 1);
    const reservation = result.counterexamples.newReservationFirstText;
    assert.equal(reservation.route, "tasks/new -> first text");
    assert.equal(reservation.initialRevision, 0);
    assert.equal(reservation.activeStoreRevision, 0);
    if (!reservation.passed) assert.match(String(reservation.rootCause), /pending|首条/u);
    const resume = result.counterexamples.stateSynchronization;
    assert.equal(resume.resumeAccepted, true);
    assert.equal(resume.storeStatus, "completed");
    assert.ok(result.scenarios.modelBusyPause.pauseCommandReceiptMs >= 0);
    assert.ok(result.scenarios.modelBusyRevision.revisionCommandReceiptMs >= 0);
    assert.ok(result.controlledModel.usage.length >= 1);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});
