import assert from "node:assert/strict";
import test from "node:test";
import type { ActStepProposal, JsonObject } from "../../../provider/contracts.js";
import type { HostConfig } from "../../../host/config.js";
import type { TaskPort, TaskView } from "../../../host/contracts.js";
import { createDesktopBackendSession } from "../../../host/desktop-backend.js";
import { DesktopHostFacade } from "../../facade.js";
import { DesktopReviewPort } from "../../review.js";
import { validateDesktopDriverContract, type DesktopActionResult, type DesktopExecuteRequest, type DesktopObservation, type DesktopTaskIdentity } from "../../contracts.js";
import { E2bDesktopDriverImpl } from "../facade.js";
import type { E2bComputerAction, E2bComputerActionReceipt, E2bComputerLike, E2bComputerObservationCapture, E2bComputerSession, E2bAllowedApplication } from "../contracts.js";

const task: DesktopTaskIdentity = { taskId: "task-1", revision: 0, controlGeneration: 0 };

test("E2B construction is lazy and the advertised capabilities stay within the shared desktop contract", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment" });
  validateDesktopDriverContract(driver, "per-run-sandbox");
  assert.equal(fake.openCalls, 0);
  assert.equal((await driver.health()).started, false);
  assert.deepEqual(driver.capabilities().actions.map(action => action.name), ["type", "press", "scroll", "hover", "drag", "switch"]);
  assert.ok(driver.capabilities().actions.some(action => action.name === "press" && action.description.includes("Alt+Tab")));
  assert.ok(driver.capabilities().actions.every(action => !/shell|command|file|script/iu.test(action.name)));
  await driver.close();
  assert.equal(fake.disposeCalls, 1);
});

test("E2B model schema publishes only dispatchable click and press effects", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-schema-grant", authorizeCoordinateClick: () => "allow" });
  const click = driver.capabilities().actions.find(action => action.name === "click");
  const press = driver.capabilities().actions.find(action => action.name === "press");
  assert.deepEqual(click?.effects, ["read", "draft"]);
  assert.equal(click?.effects.includes("commit"), false);
  assert.match(click?.description ?? "", /commit is not a model capability/iu);
  assert.deepEqual(press?.effects, ["read", "draft"]);
  assert.equal(press?.effects.includes("commit"), false);
  assert.match(press?.description ?? "", /Ctrl\+S/u);
  assert.match(press?.description ?? "", /unknown.*not directly dispatched/iu);
});

test("observe opens one isolated session, projects only a screenshot, and does not expose sandbox identity", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1", "obs-2") });
  const observation = await driver.observe({ task, includeScreenshot: true }, new AbortController().signal);
  assert.equal(fake.openCalls, 1);
  assert.equal(observation.environmentId, "e2b-test-environment");
  assert.equal(observation.observationId, "obs-1");
  assert.equal(observation.viewport?.coordinateSpace, "physical-screenshot-pixels");
  assert.ok(observation.screenshot?.dataBase64);
  assert.equal((observation as unknown as { sandboxId?: unknown }).sandboxId, undefined);
  assert.equal(observation.fields["desktop:viewport"] && typeof observation.fields["desktop:viewport"] === "object", true);
  await driver.close();
  assert.equal(fake.closeCalls, 1);
});

test("Host-selected initial application starts before the first model-visible observe", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-initial-app", initialApplication: "libreoffice-writer" });
  await driver.observe({ task, includeScreenshot: true }, new AbortController().signal);
  assert.deepEqual(fake.events.slice(0, 2), ["launch:libreoffice-writer", "observe"]);
});

test("failed initial application startup cleans up the allocated E2B session", async () => {
  const fake = new FakeComputer();
  fake.failLaunch = true;
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-initial-app-failure", initialApplication: "libreoffice-writer" });
  await assert.rejects(() => driver.observe({ task }, new AbortController().signal), /E2B initial application unavailable/u);
  assert.equal(fake.disposeCalls, 1);
  assert.equal(driver.sessionState, undefined);
});

test("inspect and execute use the same bound observation, then capture a fresh post-action frame", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1", "after-1") });
  const before = await driver.observe({ task, includeScreenshot: true }, new AbortController().signal);
  const step = clickStep("click-1", [0, 0]);
  const inspection = await driver.inspect({ task, step, observation: before }, new AbortController().signal);
  assert.equal(inspection.live, true);
  const result = await driver.execute(executeRequest(task, step, before, inspection), new AbortController().signal);
  assert.equal(result.status, "performed");
  assert.equal(fake.actions[0]?.kind, "click");
  assert.deepEqual(fake.actions[0] && "point" in fake.actions[0] ? fake.actions[0].point : undefined, { x: 0, y: 0 });
  assert.equal(result.after?.observationId, "after-1");
  assert.equal(result.observationId, "obs-1");
});

test("the SDK-backed action set maps literal text, chords, scrolling, hover, middle-click, dragging, and controlled Alt+Tab", async () => {
  const fake = new FakeComputer();
  const ids = sequence("obs-1", "after-type", "after-press", "after-scroll", "after-hover", "after-middle", "after-drag", "after-switch");
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: ids });
  let current = await driver.observe({ task }, new AbortController().signal);
  current = await perform(driver, task, typeStep("type-1", "你好\nworld"), current);
  current = await perform(driver, task, pressStep("press-1", "s", ["CTRL"]), current);
  current = await perform(driver, task, scrollStep("scroll-1", [10, 20]), current);
  current = await perform(driver, task, { id: "hover-1", action: "hover", arguments: {}, effect: "read", target: { coordinates: [12, 22] } }, current);
  current = await perform(driver, task, clickStep("middle-1", [15, 25], { button: "middle" }), current);
  current = await perform(driver, task, dragStep("drag-1", [1, 2], [30, 40]), current);
  current = await perform(driver, task, { id: "switch-1", action: "switch", arguments: {}, effect: "read", target: {} }, current);
  assert.deepEqual(fake.actions.map(action => action.kind), ["type", "keypress", "scroll", "hover", "middle_click", "drag", "keypress"]);
  assert.equal(fake.actions[0]?.kind === "type" ? fake.actions[0].text : undefined, "你好\nworld");
  assert.deepEqual(fake.actions[1]?.kind === "keypress" ? fake.actions[1].keys : undefined, ["ctrl", "s"]);
  assert.deepEqual(fake.actions[6]?.kind === "keypress" ? fake.actions[6].keys : undefined, ["alt", "tab"]);
  assert.equal(current.observationId, "after-switch");
});

test("horizontal scroll and out-of-viewport coordinates are refused before SDK input", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1") });
  const before = await driver.observe({ task }, new AbortController().signal);
  for (const step of [
    scrollStep("horizontal", [20, 20], { direction: "left" }),
    clickStep("outside", [1280, 0]),
  ]) {
    const inspection = await driver.inspect({ task, step, observation: before }, new AbortController().signal);
    assert.equal(inspection.live, false);
  }
  assert.equal(fake.actions.length, 0);
});

test("a stale observation cannot dispatch after a newer frame is captured", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1", "obs-2") });
  const first = await driver.observe({ task }, new AbortController().signal);
  await driver.observe({ task }, new AbortController().signal);
  const step = clickStep("stale", [10, 10]);
  const result = await driver.execute(executeRequest(task, step, first, { observationId: first.observationId, live: true }), new AbortController().signal);
  assert.equal(result.status, "not-dispatched");
  assert.equal(fake.actions.length, 0);
});

test("dispatch de-duplication is task/revision scoped, so equal step ids in sequential tasks do not collide", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("task-a-observation", "task-a-after", "task-b-observation", "task-b-after") });
  const taskA: DesktopTaskIdentity = { taskId: "task-a", revision: 0, controlGeneration: 0 };
  const taskB: DesktopTaskIdentity = { taskId: "task-b", revision: 0, controlGeneration: 0 };
  const sameStep = clickStep("same-step-id", [10, 10]);
  const beforeA = await driver.observe({ task: taskA }, new AbortController().signal);
  const inspectionA = await driver.inspect({ task: taskA, step: sameStep, observation: beforeA }, new AbortController().signal);
  assert.equal((await driver.execute(executeRequest(taskA, sameStep, beforeA, inspectionA), new AbortController().signal)).status, "performed");
  const beforeB = await driver.observe({ task: taskB }, new AbortController().signal);
  const inspectionB = await driver.inspect({ task: taskB, step: sameStep, observation: beforeB }, new AbortController().signal);
  assert.equal((await driver.execute(executeRequest(taskB, sameStep, beforeB, inspectionB), new AbortController().signal)).status, "performed");
  assert.equal(fake.actions.length, 2);
  assert.notEqual(fake.actions[0]?.actionId, fake.actions[1]?.actionId);
});

test("an uncertain remote receipt is never retried and is reported as possibly dispatched", async () => {
  const fake = new FakeComputer();
  fake.nextReceipt = { status: "partial", driverCode: "E2B_ACTION_OUTCOME_UNKNOWN", message: "remote timeout" };
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1", "recovery-1") });
  const before = await driver.observe({ task }, new AbortController().signal);
  const step = clickStep("uncertain", [3, 4]);
  const inspection = await driver.inspect({ task, step, observation: before }, new AbortController().signal);
  const result = await driver.execute(executeRequest(task, step, before, inspection), new AbortController().signal);
  assert.equal(result.status, "possibly-dispatched");
  assert.equal(fake.actions.length, 1);
  const replay = await driver.execute(executeRequest(task, step, result.after ?? before, { observationId: result.after?.observationId ?? before.observationId, live: true }), new AbortController().signal);
  assert.equal(replay.status, "not-dispatched");
  assert.equal(fake.actions.length, 1);
});

test("a cancelled receipt after dispatch remains possibly dispatched and is never replayed", async () => {
  const fake = new FakeComputer();
  fake.nextReceipt = { status: "cancelled", driverCode: "E2B_ACTION_CANCELLED", message: "stop requested" };
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1", "after-1") });
  const before = await driver.observe({ task }, new AbortController().signal);
  const step = clickStep("cancelled", [3, 4]);
  const inspection = await driver.inspect({ task, step, observation: before }, new AbortController().signal);
  const result = await driver.execute(executeRequest(task, step, before, inspection), new AbortController().signal);
  assert.equal(result.status, "possibly-dispatched");
  const replay = await driver.execute(executeRequest(task, step, result.after ?? before, { observationId: result.after?.observationId ?? before.observationId, live: true }), new AbortController().signal);
  assert.equal(replay.status, "not-dispatched");
  assert.equal(fake.actions.length, 1);
});

test("stop reports unconfirmed while an E2B operation is in flight", async () => {
  const fake = new FakeComputer();
  const gate = fake.blockNextExecute();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1", "after-1") });
  const before = await driver.observe({ task }, new AbortController().signal);
  const step = clickStep("stop-race", [3, 4]);
  const inspection = await driver.inspect({ task, step, observation: before }, new AbortController().signal);
  const running = driver.execute(executeRequest(task, step, before, inspection), new AbortController().signal);
  await gate.started;
  const stopped = await driver.stop(task.taskId, task.controlGeneration);
  assert.equal(stopped.confirmed, false);
  assert.match(stopped.reason ?? "", /in-flight operation/u);
  gate.release();
  const result = await running;
  assert.equal(result.status, "possibly-dispatched");
});

test("an SDK exception after the dispatch boundary is uncertain rather than a safe failed result", async () => {
  const fake = new FakeComputer();
  fake.throwOnExecute = new Error("remote request timed out after input");
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1") });
  const before = await driver.observe({ task }, new AbortController().signal);
  const step = clickStep("throws-after-dispatch", [5, 6]);
  const inspection = await driver.inspect({ task, step, observation: before }, new AbortController().signal);
  const result = await driver.execute(executeRequest(task, step, before, inspection), new AbortController().signal);
  assert.equal(result.status, "possibly-dispatched");
  assert.match(result.reason ?? "", /unknown after the dispatch boundary/u);
});

test("independent verification captures a fresh frame without invalidating the next action binding", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-test-environment", observationIdFactory: sequence("obs-1", "after-1") });
  const before = await driver.observe({ task }, new AbortController().signal);
  const firstStep = clickStep("first", [1, 1]);
  const firstInspection = await driver.inspect({ task, step: firstStep, observation: before }, new AbortController().signal);
  const first = await driver.execute(executeRequest(task, firstStep, before, firstInspection), new AbortController().signal);
  assert.ok(first.after);
  const verification = await driver.verify({ task, step: firstStep, execution: first }, new AbortController().signal);
  assert.equal(verification.status, "partial");
  assert.equal(verification.observation?.observationId, first.after?.observationId);
  const nextStep = clickStep("second", [2, 2]);
  const nextInspection = await driver.inspect({ task, step: nextStep, observation: first.after! }, new AbortController().signal);
  const next = await driver.execute(executeRequest(task, nextStep, first.after!, nextInspection), new AbortController().signal);
  assert.equal(next.status, "performed");
});

test("E2B inspection evidence admits safe read/draft through Host Review and keeps unknown key effects blocked", async () => {
  const fake = new FakeComputer();
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-review-environment", observationIdFactory: sequence("obs-1", "inspect-type", "inspect-scroll", "inspect-press") });
  const facade = new DesktopHostFacade(driver);
  const review = new DesktopReviewPort(facade, reviewConfig());
  const hostTask: TaskView = {
    taskId: task.taskId,
    status: "running",
    revision: task.revision,
    controlGeneration: task.controlGeneration,
    scope: { maxEffect: "draft", allowCommit: false, explicit: true },
    facts: [],
  };
  await facade.observeRaw(hostTask, { includeScreenshot: true }, new AbortController().signal);
  const typeStep = typeStepForReview("review-type", "draft text");
  const typeDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, typeStep), signal: new AbortController().signal });
  assert.equal(typeDecision.kind, "allow");
  const scrollStepValue = scrollStep("review-scroll", [10, 20]);
  const scrollDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, scrollStepValue), signal: new AbortController().signal });
  assert.equal(scrollDecision.kind, "allow");
  const draftPress = pressStep("review-draft-press", "a", ["CTRL"]);
  const draftPressDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, draftPress), signal: new AbortController().signal });
  assert.equal(draftPressDecision.kind, "allow");
  const focusPress = pressStep("review-focus-press", "TAB", []);
  const focusPressDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, focusPress), signal: new AbortController().signal });
  assert.equal(focusPressDecision.kind, "allow");
  const unsafePress = pressStep("review-unsafe-press", "s", ["CTRL"]);
  const unsafePressDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, unsafePress), signal: new AbortController().signal });
  assert.notEqual(unsafePressDecision.kind, "allow");
  const enterPress = pressStep("review-enter-press", "ENTER", []);
  const enterPressDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, enterPress), signal: new AbortController().signal });
  assert.equal(enterPressDecision.kind, "allow");
  const draftEnter = { ...enterPress, effect: "draft" as const, id: "review-draft-enter" };
  const draftEnterDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, draftEnter), signal: new AbortController().signal });
  assert.equal(draftEnterDecision.kind, "allow");
  const commitEnter = { ...enterPress, effect: "commit" as const, id: "review-commit-enter" };
  const commitEnterDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, commitEnter), signal: new AbortController().signal });
  assert.notEqual(commitEnterDecision.kind, "allow");
  const ctrlEnter = pressStep("review-ctrl-enter", "ENTER", ["CTRL"]);
  const ctrlEnterDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, ctrlEnter), signal: new AbortController().signal });
  assert.notEqual(ctrlEnterDecision.kind, "allow");
  const commitType = { ...typeStepForReview("review-commit-type", "must not downgrade"), effect: "commit" as const };
  const commitTypeDecision = await review.evaluate({ task: hostTask, proposal: proposalFor(hostTask, commitType), signal: new AbortController().signal });
  assert.notEqual(commitTypeDecision.kind, "allow");
});

test("formal DesktopReview allows a Host-authorized coordinate focus click", async () => {
  const fake = new FakeComputer();
  const taskValue: TaskView = { ...hostReviewTask("click-allow", "read"), scope: { maxEffect: "read", allowCommit: false, explicit: true } };
  const authorizer = ({ task: current, observation, point, button, clickCount }: Parameters<NonNullable<import("../contracts.js").E2bDesktopDriverOptions["authorizeCoordinateClick"]>>[0]) =>
    current.taskId === taskValue.taskId
      && observation.screenshot !== undefined
      && point.x === 120
      && point.y === 80
      && button === "left"
      && clickCount === 1
      ? "allow" as const
      : "deny" as const;
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-click-allow", observationIdFactory: sequence("click-observation") , authorizeCoordinateClick: authorizer });
  assert.ok(driver.capabilities().actions.some(action => action.name === "click"));
  const session = await createDesktopBackendSession({ config: reviewConfig(), task: taskPortFor(taskValue) }, driver, { id: "lightspeaker-e2b-desktop", version: "v1", kind: "cloud" }, "per-run-sandbox");
  try {
    await session.agentBrowser.observeForAgent(taskValue, new AbortController().signal);
    const step = clickStep("focus-editor", [120, 80]);
    const proposal = proposalFor(taskValue, step);
    const decision = await session.review.evaluate({ task: taskValue, proposal, signal: new AbortController().signal });
    assert.equal(decision.kind, "allow");
    const execution = await session.execution.execute({ task: taskValue, proposal, permit: decision.kind === "allow" ? decision.permit : undefined, signal: new AbortController().signal });
    assert.equal(execution.status, "executed");
    assert.equal(fake.actions[0]?.kind, "click");
  } finally {
    await session.close();
  }
});

test("formal DesktopReview and Execution dispatch a Host-authorized draft drag with two live endpoints", async () => {
  const fake = new FakeComputer();
  const taskValue: TaskView = { ...hostReviewTask("drag-allow", "draft"), scope: { maxEffect: "draft", allowCommit: false, explicit: true } };
  const allowedPoints = new Set(["120,80", "220,80"]);
  const authorizer = ({ task: current, observation, point, button, clickCount }: Parameters<NonNullable<import("../contracts.js").E2bDesktopDriverOptions["authorizeCoordinateClick"]>>[0]) =>
    current.taskId === taskValue.taskId
      && observation.screenshot !== undefined
      && button === "left"
      && clickCount === 1
      && allowedPoints.has(`${point.x},${point.y}`)
      ? "allow" as const
      : "deny" as const;
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-drag-allow", observationIdFactory: sequence("drag-observation"), authorizeCoordinateClick: authorizer });
  const session = await createDesktopBackendSession({ config: reviewConfig(), task: taskPortFor(taskValue) }, driver, { id: "lightspeaker-e2b-desktop", version: "v1", kind: "cloud" }, "per-run-sandbox");
  try {
    await session.agentBrowser.observeForAgent(taskValue, new AbortController().signal);
    const step = dragStep("draft-drag", [120, 80], [220, 80]);
    const proposal = proposalFor(taskValue, step);
    const decision = await session.review.evaluate({ task: taskValue, proposal, signal: new AbortController().signal });
    assert.equal(decision.kind, "allow");
    assert.equal(decision.effect, "draft");
    const execution = await session.execution.execute({ task: taskValue, proposal, permit: decision.kind === "allow" ? decision.permit : undefined, signal: new AbortController().signal });
    assert.equal(execution.status, "executed");
    assert.equal(fake.actions[0]?.kind, "drag");
    assert.deepEqual(fake.actions[0]?.kind === "drag" ? fake.actions[0].from : undefined, { x: 120, y: 80 });
    assert.deepEqual(fake.actions[0]?.kind === "drag" ? fake.actions[0].to : undefined, { x: 220, y: 80 });
  } finally {
    await session.close();
  }
});

test("formal DesktopReview keeps an unknown drag outside the ordinary draft path", async () => {
  const fake = new FakeComputer();
  const taskValue: TaskView = { ...hostReviewTask("drag-unknown", "draft"), scope: { maxEffect: "draft", allowCommit: false, explicit: true } };
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-drag-unknown", observationIdFactory: sequence("drag-unknown-observation"), authorizeCoordinateClick: () => "allow" });
  const session = await createDesktopBackendSession({ config: reviewConfig(), task: taskPortFor(taskValue) }, driver, { id: "lightspeaker-e2b-desktop", version: "v1", kind: "cloud" }, "per-run-sandbox");
  try {
    await session.agentBrowser.observeForAgent(taskValue, new AbortController().signal);
    const step = { ...dragStep("unknown-drag", [120, 80], [220, 80]), effect: "unknown" as const };
    const proposal = proposalFor(taskValue, step);
    const decision = await session.review.evaluate({ task: taskValue, proposal, signal: new AbortController().signal });
    assert.notEqual(decision.kind, "allow");
    assert.equal(fake.actions.length, 0);
  } finally {
    await session.close();
  }
});

test("coordinate click authorization rejects occluded, stale, out-of-viewport, and commit clicks", async () => {
  const fake = new FakeComputer();
  let expectedObservationId = "";
  const authorizer = ({ observation, point, button, clickCount }: Parameters<NonNullable<import("../contracts.js").E2bDesktopDriverOptions["authorizeCoordinateClick"]>>[0]) =>
    observation.observationId === expectedObservationId
      && observation.screenshot !== undefined
      && point.x === 120
      && point.y === 80
      && button === "left"
      && clickCount === 1
      ? "allow" as const
      : "deny" as const;
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-click-negative", observationIdFactory: sequence("click-observation-1", "click-observation-2", "click-observation-3"), authorizeCoordinateClick: authorizer });
  const facade = new DesktopHostFacade(driver);
  const taskValue = hostReviewTask("click-negative", "read");
  const review = new DesktopReviewPort(facade, reviewConfig());
  const first = await facade.observeRaw(taskValue, { includeScreenshot: true }, new AbortController().signal);
  expectedObservationId = first.observationId;
  const allowed = await review.evaluate({ task: taskValue, proposal: proposalFor(taskValue, clickStep("safe", [120, 80])), signal: new AbortController().signal });
  assert.equal(allowed.kind, "allow");
  const occluded = await review.evaluate({ task: taskValue, proposal: proposalFor(taskValue, clickStep("occluded", [121, 80])), signal: new AbortController().signal });
  assert.notEqual(occluded.kind, "allow");
  await facade.observeRaw(taskValue, { includeScreenshot: true }, new AbortController().signal);
  const stale = await review.evaluate({ task: taskValue, proposal: proposalFor(taskValue, clickStep("stale", [120, 80])), signal: new AbortController().signal });
  assert.notEqual(stale.kind, "allow");
  const outOfViewport = await review.evaluate({ task: taskValue, proposal: proposalFor(taskValue, clickStep("outside", [1280, 80])), signal: new AbortController().signal });
  assert.notEqual(outOfViewport.kind, "allow");
  expectedObservationId = "click-observation-2";
  const commit = await new DesktopReviewPort(facade, reviewConfig(true)).evaluate({ task: { ...taskValue, scope: { maxEffect: "commit", allowCommit: true, explicit: true } }, proposal: proposalFor({ ...taskValue, scope: { maxEffect: "commit", allowCommit: true, explicit: true } }, { ...clickStep("commit", [120, 80]), effect: "commit" }), signal: new AbortController().signal });
  assert.notEqual(commit.kind, "allow");
  assert.equal(fake.actions.length, 0);
});

function executeRequest(taskIdentity: DesktopTaskIdentity, step: ActStepProposal, observation: DesktopObservation, inspection: { observationId: string; live: boolean }): DesktopExecuteRequest {
  return { task: taskIdentity, step, observation, inspection };
}

async function perform(driver: E2bDesktopDriverImpl, taskIdentity: DesktopTaskIdentity, step: any, observation: DesktopObservation): Promise<DesktopObservation> {
  const inspection = await driver.inspect({ task: taskIdentity, step, observation }, new AbortController().signal);
  assert.equal(inspection.live, true);
  const result = await driver.execute(executeRequest(taskIdentity, step, observation, inspection), new AbortController().signal);
  assert.equal(result.status, "performed");
  assert.ok(result.after);
  return result.after!;
}

function clickStep(id: string, coordinates: readonly [number, number], overrides: Record<string, unknown> = {}): ActStepProposal {
  return { id, action: "click", arguments: overrides as JsonObject, effect: "read" as const, target: { coordinates } };
}

function typeStep(id: string, text: string): ActStepProposal {
  return { id, action: "type", arguments: { text }, effect: "draft" as const, target: {} };
}

function pressStep(id: string, key: string, modifiers: readonly string[]): ActStepProposal {
  return { id, action: "press", arguments: { key, modifiers }, effect: "read" as const, target: { coordinates: [0, 0] as const } };
}

function typeStepForReview(id: string, text: string): ActStepProposal {
  return { id, action: "type", arguments: { text }, effect: "draft", target: {} };
}

function proposalFor(hostTask: TaskView, step: ActStepProposal): { kind: "act"; taskId: string; revision: number; generation: number; action: { steps: readonly ActStepProposal[] } } {
  return { kind: "act", taskId: hostTask.taskId, revision: hostTask.revision, generation: hostTask.controlGeneration, action: { steps: [step] } };
}

function hostReviewTask(taskId: string, maxEffect: "read" | "draft" | "commit"): TaskView {
  return {
    taskId,
    status: "running",
    revision: 0,
    controlGeneration: 0,
    userRequest: "在隔离桌面中进行受限 GUI 操作",
    scope: { maxEffect, allowCommit: maxEffect === "commit", explicit: true },
    facts: [],
  };
}

function taskPortFor(current: TaskView): TaskPort {
  return {
    async create() { return current; },
    async view() { return current; },
    async command() { return { accepted: true, view: current }; },
  };
}

function reviewConfig(allowCommit = false): HostConfig {
  return {
    host: "127.0.0.1",
    port: 4780,
    model: "test",
    dataDir: "E:\\Lightspeaker-Acceptance-20261220\\e2b-review",
    browserMode: "headless",
    maxTurns: 1,
    openBrowser: false,
    checkOnly: true,
    approvedOrigins: [],
    phoneOrigin: "http://127.0.0.1:4780",
    allowCommit,
  };
}

function scrollStep(id: string, coordinates: readonly [number, number], overrides: Record<string, unknown> = {}): ActStepProposal {
  return { id, action: "scroll", arguments: { direction: "down", ticks: 2, ...overrides } as JsonObject, effect: "read" as const, target: { coordinates } };
}

function dragStep(id: string, from: readonly [number, number], to: readonly [number, number]): ActStepProposal {
  return { id, action: "drag", arguments: {}, effect: "draft" as const, target: { from: { coordinates: from }, to: { coordinates: to } } };
}

function sequence(...ids: string[]): () => string {
  let index = 0;
  return () => ids[index++] ?? `unexpected-${index}`;
}

class FakeComputer implements E2bComputerLike {
  public readonly session: E2bComputerSession = { id: "computer-session-1", backend: "e2b-desktop", viewport: { width: 1280, height: 800, coordinateSpace: "physical" }, openedAt: "2026-12-20T00:00:00.000Z" };
  public readonly events: string[] = [];
  public failLaunch = false;
  public readonly host = { launchApplication: async (_session: E2bComputerSession, application: E2bAllowedApplication, _signal: AbortSignal) => { this.events.push(`launch:${application}`); if (this.failLaunch) throw new Error("E2B initial application unavailable"); } };
  public openCalls = 0;
  public closeCalls = 0;
  public disposeCalls = 0;
  public actions: E2bComputerAction[] = [];
  public nextReceipt: Partial<E2bComputerActionReceipt> | undefined;
  public throwOnExecute: Error | undefined;
  private executeGate: { readonly started: () => void; readonly released: Promise<void> } | undefined;
  private frame = 0;

  public blockNextExecute(): { readonly started: Promise<void>; readonly release: () => void } {
    let startedResolve!: () => void;
    let releaseResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    const released = new Promise<void>((resolve) => { releaseResolve = resolve; });
    this.executeGate = { started: startedResolve, released };
    return { started, release: releaseResolve };
  }

  public async open(): Promise<E2bComputerSession> {
    this.openCalls += 1;
    return this.session;
  }

  public async observe(_session: E2bComputerSession, _observationId: string, _signal: AbortSignal): Promise<E2bComputerObservationCapture> {
    this.events.push("observe");
    this.frame += 1;
    return { capturedAt: `2026-12-20T00:00:0${this.frame}.000Z`, viewport: this.session.viewport, screenshot: { mediaType: "image/png", data: png(1280, 800, this.frame) } };
  }

  public async execute(_session: E2bComputerSession, action: E2bComputerAction, signal: AbortSignal): Promise<E2bComputerActionReceipt> {
    this.actions.push(action);
    const gate = this.executeGate;
    if (gate !== undefined) {
      this.executeGate = undefined;
      gate.started();
      await gate.released;
      if (signal.aborted) return { actionId: action.actionId, status: "cancelled", driverCode: "E2B_ACTION_CANCELLED" };
    }
    if (this.throwOnExecute !== undefined) throw this.throwOnExecute;
    const next = this.nextReceipt;
    this.nextReceipt = undefined;
    return { actionId: action.actionId, status: next?.status ?? "completed", ...(next?.driverCode === undefined ? {} : { driverCode: next.driverCode }), ...(next?.message === undefined ? {} : { message: next.message }) };
  }

  public async close(): Promise<void> { this.closeCalls += 1; }
  public async dispose(): Promise<void> { this.disposeCalls += 1; }
}

function png(width: number, height: number, marker: number): Uint8Array {
  const bytes = new Uint8Array(28);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  view.setUint32(24, marker);
  return bytes;
}
