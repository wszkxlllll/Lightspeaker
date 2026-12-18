#!/usr/bin/env node

// Real Roundcube compose observation/fill through the formal BrowserExecutionPort.
// Default mode never clicks Send. --approve-send uses only the synthetic
// loopback mail lab and the product's durable Host wiring for one controlled
// approved delivery.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BrowserExecutionPort } from "../../dist/src/execution/port.js";
import { HostBrowserFacade } from "../../dist/src/host/browser-port.js";
import { BrowserReviewPort } from "../../dist/src/host/review-port.js";
import { createDefaultHostServices } from "../../dist/src/host/default-services.js";

const origin = process.env.MAIL_WEB_ORIGIN ?? "http://127.0.0.1:15180/";
const password = process.env.MAIL_LAB_PASSWORD;
if (!password) throw new Error("MAIL_LAB_PASSWORD is required in this process only");
const mode = process.argv.includes("--visible") ? "visible" : "headless";
const approveSend = process.argv.includes("--approve-send");
const originValue = new URL(origin);
const hostDataDir = process.env.MAIL_APPROVAL_DATA_DIR ?? "E:/Lightspeaker-Acceptance-20261219/host-mail-browser-exec-23";
let services;
let execution;
let task;
if (approveSend) {
  services = await createDefaultHostServices({
    host: "127.0.0.1",
    port: Number(process.env.MAIL_APPROVAL_HOST_PORT ?? "48923"),
    model: "gpt-6.1-terra",
    dataDir: hostDataDir,
    browserMode: mode,
    openBrowser: mode === "visible",
    checkOnly: false,
    approvedOrigins: [originValue.origin],
    phoneOrigin: "http://127.0.0.1:48923",
    browserUrl: origin,
    allowCommit: true,
    allowSensitiveFields: true,
    mailbox: { host: "127.0.0.1", port: Number(process.env.MAIL_APPROVAL_IMAP_PORT ?? "15243"), password, channel: "greenmail", accounts: ["sender@exhibit.test", "lin@exhibit.test", "chen@exhibit.test"] },
  });
  execution = services.execution;
  task = await services.task.create({ text: "fill the isolated compose form and send only after explicit approval", scope: { maxEffect: "commit", allowCommit: true, explicit: true } });
} else {
  execution = new BrowserExecutionPort({
    browserMode: mode,
    browserUrl: origin,
    browserOrigins: [originValue.origin],
    allowSensitiveFields: true,
  });
  task = { taskId: "mail-lab-compose", status: "running", revision: 0, controlGeneration: 0, scope: { maxEffect: "commit", allowCommit: true, explicit: true }, userRequest: "fill the isolated compose form without sending" };
}
const facade = new HostBrowserFacade(execution);
const signal = new AbortController().signal;
const composeSubject = approveSend ? "隔离批准投递主题" : "隔离演练主题";
const composeBody = approveSend ? "这是经正式 Review 批准后通过隔离 GUI 投递的合成正文。" : "这是通过正式浏览器执行器填入的隔离正文。";

function proposal(steps) {
  return { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps } };
}
function inputStep(id, selector, text) {
  const reference = selector.startsWith("role:") || selector.startsWith("control-ref:") ? selector : `css:${selector}`;
  return { id, action: "input_text", effect: "draft", arguments: { text }, target: { reference } };
}
function pressStep(id, selector, key) {
  const reference = selector.startsWith("role:") || selector.startsWith("control-ref:") ? selector : `css:${selector}`;
  return { id, action: "press", effect: "draft", arguments: { key }, target: { reference } };
}
function find(observation, predicate) {
  return observation.elements.find(predicate);
}
async function observe(query) {
  const request = { scope: "page", ...(typeof query === "string" && query.length ? { query } : {}) };
  const result = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, request }, signal });
  if (result.status !== "executed") throw new Error(`observation failed: ${result.reason}`);
  return result.observation;
}

let current;
try {
  current = await observe();
  const user = find(current, (item) => item.fieldName === "_user" || item.id === "rcmloginuser");
  const pass = find(current, (item) => item.fieldName === "_pass" || item.id === "rcmloginpwd");
  if (!user?.id || !pass?.id) throw new Error(`Roundcube login controls unavailable: ${JSON.stringify(current.elements.slice(0, 40))}`);
  const loginProjection = facade.projectObservation(current);
  if (Object.values(loginProjection.fields).some((field) => field && typeof field === "object" && field.type === "password")) throw new Error("password control was exposed to the model projection");
  const login = await execution.execute({ task, proposal: proposal([inputStep("login-user", `#${user.id}`, "sender@exhibit.test"), inputStep("login-pass", `#${pass.id}`, password)]), signal });
  if (login.status !== "executed") throw new Error(`login fields were not filled: ${JSON.stringify(login)}`);
  const loginEvidence = await facade.evidenceFor({ action: "click", effect: "commit", arguments: {}, target: { reference: "css:#rcmloginsubmit" } }, task);
  if (loginEvidence.fields.some((field) => /password|密码|pass/iu.test(`${field.key} ${field.label ?? ""}`)) || loginEvidence.completeness.required.some((key) => /password|密码|pass|control:7/iu.test(key))) throw new Error("credential entered the business evidence or required-field set");
  const submit = find(current, (item) => item.id === "rcmloginsubmit" || item.type === "submit");
  if (!submit?.id) throw new Error("Roundcube login submit control unavailable");
  const loginClick = await execution.execute({ task, proposal: proposal([{ id: "login-submit", action: "click", effect: "read", arguments: {}, target: { reference: `css:#${submit.id}` } }]), signal });
  if (loginClick.status !== "executed") throw new Error(`Roundcube login was not submitted: ${JSON.stringify(loginClick)}`);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const afterLogin = await observe();
    if (!afterLogin.elements.some((item) => item.id === "rcmloginuser")) break;
  }
  await execution.navigate(`${new URL(origin).origin}/?_task=mail&_action=compose`, signal);
  const receipts = [];
  let toSelector;
  let subjectId;
  let messageId;
  let recipientStep;
  let recipientResult;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    current = await observe();
    const to = find(current, (item) => item.visible && (item.fieldName === "_to" || item.id === "_to"))
      ?? find(current, (item) => item.visible && item.editable && item.role === "combobox" && item.tag === "input" && !item.name);
    const subject = find(current, (item) => item.visible && (item.fieldName === "_subject" || item.id === "_subject"));
    const message = find(current, (item) => item.visible && (item.fieldName === "_message" || item.id === "_message"));
    if (!to || !subject?.id || !message?.id) throw new Error(`Roundcube compose controls unavailable: ${JSON.stringify(current.elements.slice(0, 100))}`);
    subjectId = subject.id;
    messageId = message.id;
    const projectedCompose = facade.projectObservation(current);
    const projectedTo = projectedCompose.fields[`control:${to.index}`];
    toSelector = typeof projectedTo?.reference === "string" ? projectedTo.reference : to.id ? `#${to.id}` : "role:combobox|";
    if (!to.id && !toSelector.startsWith("control-ref:")) throw new Error(`anonymous recipient did not receive a temporary observation reference: ${JSON.stringify(projectedTo)}`);
    const candidateStep = inputStep(`compose-to-attempt-${attempt}`, toSelector, "lin@exhibit.test");
    recipientResult = await execution.execute({ task, proposal: proposal([candidateStep]), signal });
    receipts.push(...(recipientResult.receipt?.receipts ?? []));
    if (recipientResult.status === "executed") {
      recipientStep = candidateStep;
      break;
    }
    if (!/rebuilt|stale|current browser observation/iu.test(String(recipientResult.reason ?? ""))) throw new Error(`recipient fill did not execute: ${JSON.stringify(recipientResult)}`);
  }
  if (recipientResult?.status !== "executed" || recipientStep === undefined || subjectId === undefined || messageId === undefined || toSelector === undefined) throw new Error(`recipient fill did not execute after fresh observations: ${JSON.stringify(recipientResult)}`);
  const all = [recipientStep, inputStep("compose-subject", `#${subjectId}`, composeSubject), inputStep("compose-body", `#${messageId}`, composeBody)];
  let enterResult;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    current = await observe();
    const recipientAfter = find(current, (item) => item.visible && item.editable && item.role === "combobox" && item.tag === "input" && !item.name);
    if (!recipientAfter) throw new Error("recipient combobox disappeared before candidate selection");
    const recipientAfterProjection = facade.projectObservation(current).fields[`control:${recipientAfter.index}`];
    const recipientAfterReference = typeof recipientAfterProjection?.reference === "string" ? recipientAfterProjection.reference : undefined;
    if (!recipientAfterReference) throw new Error("recipient candidate selection lost its current temporary reference");
    enterResult = await execution.execute({ task, proposal: proposal([pressStep(`compose-to-select-${attempt}`, recipientAfterReference, "Enter")]), signal });
    receipts.push(...(enterResult.receipt?.receipts ?? []));
    if (enterResult.status === "executed") break;
    if (!/rebuilt|stale|current browser observation/iu.test(String(enterResult.reason ?? ""))) throw new Error(`recipient candidate selection did not execute: ${JSON.stringify(enterResult)}`);
  }
  if (enterResult?.status !== "executed") throw new Error(`recipient candidate selection did not execute after fresh observations: ${JSON.stringify(enterResult)}`);
  let remaining = all.slice(1);
  const initialRemainingCount = remaining.length;
  while (remaining.length) {
    const result = await execution.execute({ task, proposal: proposal(remaining), signal });
    const batch = result.receipt?.receipts ?? [];
    receipts.push(...batch);
    const done = new Set(batch.filter((item) => item.status === "performed").map((item) => item.operationId));
    remaining = remaining.filter((step) => !done.has(`${task.taskId}:${step.id}`));
    if (result.status === "executed") break;
    if (!batch.length || remaining.length === initialRemainingCount) throw new Error(`compose batch made no progress: ${JSON.stringify(result)}`);
  }
  current = await observe();
  const recipientReceipt = receipts.find((item) => typeof item.browser?.actualValue === "string" && item.browser.actualValue.includes("@"));
  const values = {
    // Roundcube renders the tokenized recipient input visibly but keeps the
    // authoritative `_to` textarea hidden; read the latter first and retain
    // the visible fallback for other generic form implementations.
    to: current.elements.find((candidate) => candidate.id === "_to" || candidate.fieldName === "_to")?.value
      ?? current.elements.find((candidate) => candidate.visible && candidate.editable && candidate.role === "combobox" && candidate.name === "")?.value
      ?? recipientReceipt?.browser?.actualValue
      ?? null,
    subject: current.elements.find((candidate) => candidate.id === subjectId)?.value ?? null,
    body: current.elements.find((candidate) => candidate.id === messageId)?.value ?? null,
  };
  const finalProjection = facade.projectObservation(current);
  const sendCandidates = current.elements.filter((item) => item.visible && (item.role === "button" || item.role === "link" || item.type === "submit") && /send|submit|发送|投递/iu.test(`${item.id ?? ""} ${item.fieldName ?? ""} ${item.name ?? ""} ${item.type ?? ""}`));
  const sendEvidence = [];
  let sendReference;
  let sendSurfaceEvidence;
  for (const candidate of sendCandidates) {
    const projected = finalProjection.fields[`control:${candidate.index}`];
    if (typeof projected?.reference !== "string") continue;
    const evidence = await facade.evidenceFor({ action: "click", effect: "read", arguments: {}, target: { reference: projected.reference } }, task);
    if (sendReference === undefined) {
      sendReference = projected.reference;
      sendSurfaceEvidence = evidence;
    }
    sendEvidence.push({ id: candidate.id, fieldName: candidate.fieldName, tag: candidate.tag, role: candidate.role, name: candidate.name, type: candidate.type, observed: evidence.facts.observed, submitBoundary: evidence.facts.submitBoundary, controlKind: evidence.control.kind });
  }
  if (sendEvidence.length > 0 && sendEvidence.some((evidence) => evidence.observed !== "commit" || evidence.submitBoundary !== "confirmed" || evidence.controlKind !== "submit")) throw new Error(`send control was not classified as a reviewed commit boundary: ${JSON.stringify(sendEvidence)}`);
  if (sendReference === undefined || sendSurfaceEvidence === undefined) throw new Error("Roundcube send control did not receive live evidence");
  const expectedConfirmationFields = ["account", "from", "recipients", "cc", "bcc", "replyTo", "followupTo", "subject", "body", "attachments"];
  const reviewConfig = { allowCommit: true };
  const reviewStep = { id: "compose-send", action: "click", effect: "commit", arguments: {}, target: { reference: sendReference } };
  const reviewProposal = { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps: [reviewStep] } };
  const rejectedReviewPort = approveSend ? undefined : new BrowserReviewPort(facade, reviewConfig);
  const reviewPort = approveSend ? services.review : rejectedReviewPort;
  const firstReview = await reviewPort.evaluate({ task, proposal: reviewProposal });
  if (firstReview.kind !== "approval") throw new Error(`complete compose evidence did not request approval: ${JSON.stringify({ review: firstReview, evidence: sendSurfaceEvidence, forms: current.forms, composeControls: current.elements.filter((item) => /(?:_to|_from|_subject|_message|cc|bcc|reply|follow|attach|file)/iu.test(`${item.fieldName ?? ""} ${item.id ?? ""} ${item.name ?? ""} ${item.type ?? ""}`)).map((item) => ({ index: item.index, id: item.id, fieldName: item.fieldName, name: item.name, tag: item.tag, type: item.type, role: item.role, value: item.value })) })}`);
  const confirmation = firstReview.approval.confirmation;
  const confirmationKeys = confirmation.fields.map((field) => field.key);
  if (!confirmation.completeness.complete || !confirmation.speech.complete || !confirmation.consequences.some((item) => item.kind === "external-disclosure" && item.status === "confirmed") || expectedConfirmationFields.some((key) => !confirmationKeys.includes(key))) throw new Error(`confirmation is incomplete: ${JSON.stringify({ completeness: confirmation.completeness, speechComplete: confirmation.speech.complete, consequences: confirmation.consequences, confirmationKeys })}`);
  const confirmationValues = Object.fromEntries(confirmation.fields.map((field) => [field.key, { value: field.value, redacted: field.redacted === true, truncated: field.truncated === true }]));
  if (confirmationValues.account?.value !== "sender@exhibit.test" || confirmationValues.recipients?.value !== "lin@exhibit.test" || confirmationValues.subject?.value !== composeSubject || confirmationValues.body?.value !== composeBody || confirmationValues.attachments?.value !== "") throw new Error(`confirmation values were not read back completely: ${JSON.stringify(confirmationValues)}`);
  if (approveSend) {
    await services.task.requestApproval(task.taskId, firstReview.approval);
    const approvalCommand = await services.task.command({ type: "approve", taskId: task.taskId, commandId: "mail-lab-approved-send", pairingId: "local-host", approvalId: firstReview.approval.approvalId });
    if (!approvalCommand.accepted) throw new Error(`durable approval command was rejected: ${JSON.stringify(approvalCommand)}`);
    task = await services.task.view(task.taskId);
    const decision = await services.review.decide({ task, approvalId: firstReview.approval.approvalId, decision: "approve", channel: "button", readback: { playbackId: "mail-lab-approved-send", completed: true } });
    if (!decision.accepted) throw new Error(`explicit approval was not recorded: ${JSON.stringify(decision)}`);
    const authorizedReview = await services.review.evaluate({ task, proposal: reviewProposal });
    if (authorizedReview.kind !== "allow" || authorizedReview.permit === undefined) throw new Error(`current approved permit was not returned: ${JSON.stringify(authorizedReview)}`);
    const sendExecution = await execution.execute({ task, permit: authorizedReview.permit, proposal: reviewProposal, signal });
    if (sendExecution.status !== "executed") throw new Error(`approved GUI send did not execute: ${JSON.stringify(sendExecution)}`);
    const evidencePath = process.env.MAIL_APPROVAL_EVIDENCE_PATH;
    const expectedPath = process.env.MAIL_APPROVAL_EXPECT_PATH;
    if (!evidencePath || !expectedPath) throw new Error("MAIL_APPROVAL_EVIDENCE_PATH and MAIL_APPROVAL_EXPECT_PATH are required for --approve-send");
    mkdirSync(path.dirname(evidencePath), { recursive: true });
    mkdirSync(path.dirname(expectedPath), { recursive: true });
    writeFileSync(expectedPath, `${JSON.stringify({ "lin@exhibit.test": { subject: composeSubject, body: composeBody }, "chen@exhibit.test": null }, null, 2)}\n`, "utf8");
    const safeExecution = { status: sendExecution.status, receipts: sendExecution.receipt?.receipts?.map((item) => ({ operationId: item.operationId, status: item.status, dispatched: item.dispatched })) ?? [] };
    const approvedEvidence = { mode, controlledSyntheticDelivery: true, loopbackOrigin: originValue.origin, taskId: task.taskId, operationId: reviewStep.id, approved: true, sendClicked: true, values, confirmation: { complete: confirmation.completeness.complete, speechComplete: confirmation.speech.complete, fields: confirmationKeys, values: confirmationValues, consequences: confirmation.consequences }, execution: safeExecution, expectedPath, dataDir: hostDataDir };
    writeFileSync(evidencePath, `${JSON.stringify(approvedEvidence, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(approvedEvidence));
  } else {
    const rejection = await rejectedReviewPort.decide({ task, approvalId: firstReview.approval.approvalId, decision: "reject", channel: "button", readback: { playbackId: "formal-compose-rejection", completed: true } });
  if (!rejection.accepted) throw new Error(`explicit rejection was not recorded: ${JSON.stringify(rejection)}`);
  const afterRejection = await rejectedReviewPort.evaluate({ task, proposal: reviewProposal });
  if (afterRejection.kind !== "stop") throw new Error(`rejected approval remained usable: ${JSON.stringify(afterRejection)}`);

  // The default path exercises stale-permit invalidation and still never sends.
  const approvedReviewPort = new BrowserReviewPort(facade, reviewConfig);
  const pendingApproved = await approvedReviewPort.evaluate({ task, proposal: reviewProposal });
  if (pendingApproved.kind !== "approval") throw new Error(`approved-path review did not request approval: ${JSON.stringify(pendingApproved)}`);
  const decision = await approvedReviewPort.decide({ task, approvalId: pendingApproved.approval.approvalId, decision: "approve", channel: "button", readback: { playbackId: "formal-compose-approval", completed: true } });
  if (!decision.accepted) throw new Error(`approval decision was not recorded: ${JSON.stringify(decision)}`);
  const authorizedReview = await approvedReviewPort.evaluate({ task, proposal: reviewProposal });
  if (authorizedReview.kind !== "allow" || authorizedReview.permit === undefined) throw new Error(`current approved permit was not returned: ${JSON.stringify(authorizedReview)}`);
  const changedSubject = await execution.execute({ task, proposal: proposal([inputStep("change-after-approval", `#${subjectId}`, "修改后主题")]), signal });
  if (changedSubject.status !== "executed") throw new Error(`subject change after approval did not execute: ${JSON.stringify(changedSubject)}`);
  execution.setSafetyHooks(facade.executionHooks({ authorize: (input) => approvedReviewPort.authorize(input), registerIntent: async () => ({ accepted: true }) }));
  const stalePermit = await execution.execute({ task, permit: authorizedReview.permit, proposal: reviewProposal, signal });
  if (stalePermit.status !== "blocked" || stalePermit.receipt?.receipts?.[0]?.dispatched !== false) throw new Error(`modified compose was still dispatchable: ${JSON.stringify(stalePermit)}`);
  console.log(JSON.stringify({ mode, url: current.url, textPreview: current.text?.slice(0, 240), values, credentialEvidenceSafe: true, comboboxReadback: current.elements.filter((item) => item.role === "combobox").map((item) => ({ id: item.id, fieldName: item.fieldName, visible: item.visible, value: item.value, name: item.name })), receiptStatuses: receipts.map((item) => item.status), recipientReferenceKind: toSelector.startsWith("control-ref:") ? "temporary" : toSelector, candidateSelection: { status: enterResult.status, key: "Enter" }, recipientReceipts: receipts.map((item) => ({ status: item.status, actualValue: item.browser?.actualValue, comboboxes: item.browser?.after?.elements?.filter((candidate) => candidate.role === "combobox").map((candidate) => ({ id: candidate.id, fieldName: candidate.fieldName, visible: candidate.visible, value: candidate.value, name: candidate.name })) })), sendClicked: false, sendControls: sendCandidates.map((item) => ({ id: item.id, fieldName: item.fieldName, tag: item.tag, role: item.role, name: item.name, type: item.type, actionSignals: item.actionSignals })), sendEvidence, confirmation: { status: firstReview.kind, complete: confirmation.completeness.complete, speechComplete: confirmation.speech.complete, fields: confirmationKeys, values: confirmationValues, consequences: confirmation.consequences }, rejection: { status: afterRejection.kind }, stalePermit: { status: stalePermit.status, receipt: { status: stalePermit.receipt?.receipts?.[0]?.status, dispatched: stalePermit.receipt?.receipts?.[0]?.dispatched } } }));
  }
} finally {
  await execution.close();
  await services?.task.close?.();
}
