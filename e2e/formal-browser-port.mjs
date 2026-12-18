#!/usr/bin/env node

/** Formal Host execution-port regression against the same isolated Browser core. */
import { createServer } from "node:http";
import { once } from "node:events";
import { ManagedBrowserHost } from "../dist/src/browser/index.js";
import { BrowserExecutionPort } from "../dist/src/execution/port.js";
import { HostBrowserFacade } from "../dist/src/host/browser-port.js";
import { BrowserReviewPort } from "../dist/src/host/review-port.js";

let receipt;
const html = `<!doctype html><meta charset="utf-8"><form id="form" method="post"><input id="recipient" name="recipient" value="alpha"><button id="send" type="submit">Send</button><button id="toggle" type="button">Toggle</button></form><a id="mail-link" role="button" href="/mail" onclick="return window.location.href='/mail'">Open mailbox</a><script>
form.addEventListener("submit", event => { event.preventDefault(); fetch("/receipt", { method: "POST", body: JSON.stringify({ value: recipient.value, trusted: event.isTrusted }) }); });
</script>`;
const server = createServer((request, response) => {
  if (request.url === "/receipt" && request.method === "POST") {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => { receipt = JSON.parse(Buffer.concat(chunks).toString("utf8")); response.writeHead(204).end(); });
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(html);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const task = { taskId: "formal-task", status: "running", revision: 0, controlGeneration: 0, scope: { maxEffect: "commit", allowCommit: true, explicit: true }, userRequest: "edit and send" };
const visible = process.argv.includes("--visible");
const config = { browserMode: visible ? "visible" : "headless", browserUrl: `${origin}/`, approvedOrigins: [origin], allowCommit: true, phoneOrigin: origin };
const execution = new BrowserExecutionPort(config, {
  registerIntent: async () => ({ accepted: true }),
});
const facade = new HostBrowserFacade(execution);
const review = new BrowserReviewPort(facade, config);
execution.setSafetyHooks(facade.executionHooks({
  registerIntent: async () => ({ accepted: true }),
}));
const signal = new AbortController().signal;
try {
  const draft = await execution.execute({
    task,
    proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "edit", action: "input_text", arguments: { text: "beta" }, effect: "draft", target: { reference: "css:#recipient" } }] } },
    signal,
  });
  if (draft.status !== "executed") throw new Error(`ordinary input was blocked: ${JSON.stringify(draft)}`);
  const observed = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal });
  const toggle = observed.observation?.elements?.find((element) => element.id === "toggle");
  if (!toggle) throw new Error("coordinate target was not observed");
  const coordinateClick = await execution.execute({
    task,
    proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "toggle", action: "click", arguments: {}, effect: "read", target: { coordinates: [toggle.rect.x + toggle.rect.width / 2, toggle.rect.y + toggle.rect.height / 2] } }] } },
    signal,
  });
  if (coordinateClick.status !== "executed") throw new Error(`coordinate click was blocked: ${JSON.stringify(coordinateClick)}`);
  const writeProposal = { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "send", action: "click", arguments: {}, effect: "commit", target: { reference: "css:#send" } }] } };
  const firstReview = await review.evaluate({ task, proposal: writeProposal });
  if (firstReview.kind !== "approval") throw new Error(`real Review did not request approval: ${JSON.stringify(firstReview)}`);
  const decided = await review.decide({ task, approvalId: firstReview.approval.approvalId, decision: "approve", channel: "button", readback: { playbackId: "formal-review", completed: true } });
  if (!decided.accepted) throw new Error(`real Review decision was rejected: ${JSON.stringify(decided)}`);
  const authorizedReview = await review.evaluate({ task, proposal: writeProposal });
  if (authorizedReview.kind !== "allow" || authorizedReview.permit === undefined) throw new Error(`real Review did not return a permit: ${JSON.stringify(authorizedReview)}`);
  execution.setSafetyHooks(facade.executionHooks({
    registerIntent: async () => ({ accepted: true }),
    authorize: (input) => review.authorize(input),
  }));
  const write = await execution.execute({
    task,
    permit: authorizedReview.permit,
    proposal: writeProposal,
    signal,
  });
  if (write.status !== "executed") throw new Error(`authorized write was blocked: ${JSON.stringify(write)}`);
  for (let attempt = 0; attempt < 250 && receipt === undefined; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  if (receipt?.value !== "beta" || receipt?.trusted !== true) throw new Error(`form receipt mismatch: ${JSON.stringify(receipt)}`);
  const toggleEvidence = await facade.evidenceFor({ action: "click", target: { reference: "css:#toggle" } }, task);
  if (toggleEvidence.facts.observed !== "unknown" || toggleEvidence.facts.submitBoundary !== "unknown") throw new Error(`POST-adjacent button was overclassified: ${JSON.stringify(toggleEvidence.facts)}`);
  const navigationEvidence = await facade.evidenceFor({ action: "click", effect: "read", arguments: {}, target: { reference: "css:#mail-link" } }, task);
  if (navigationEvidence.facts.observed !== "read" || navigationEvidence.facts.submitBoundary !== "absent") throw new Error(`same-origin navigation was not read evidence: ${JSON.stringify(navigationEvidence.facts)}`);
  const navigationProposal = { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "mail-navigation", action: "click", arguments: {}, effect: "read", target: { reference: "css:#mail-link" } }] } };
  const navigationReview = await review.evaluate({ task, proposal: navigationProposal });
  if (navigationReview.kind !== "allow") throw new Error(`formal Review stopped safe navigation: ${JSON.stringify(navigationReview)}`);
  const navigation = await execution.execute({ task, proposal: navigationProposal, signal });
  const navigationAfter = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal });
  if (navigation.status !== "executed" || !navigationAfter.observation?.url.endsWith("/mail")) throw new Error(`formal safe navigation did not complete: ${JSON.stringify({ navigation, url: navigationAfter.observation?.url })}`);
  console.log(JSON.stringify({ visible, draft: draft.status, coordinateClick: coordinateClick.status, write: write.status, trusted: receipt.trusted, toggleObserved: toggleEvidence.facts.observed, toggleBoundary: toggleEvidence.facts.submitBoundary, navigationObserved: navigationEvidence.facts.observed, navigationReview: navigationReview.kind, navigation: navigation.status, navigationUrl: navigationAfter.observation?.url }));
} finally {
  await execution.close();
  server.close();
}

