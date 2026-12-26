#!/usr/bin/env node

/**
 * Isolated phone regression for three consecutive voice-created tasks.  The
 * fixture keeps the Host ceiling at commit, requires an explicit
 * ask-before-commit choice for each round, interleaves state polling, and
 * exercises pause -> cancel without treating a pending receipt as success.
 * It uses the production phone page and a local HTTP fixture only.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManagedBrowserHost } from "../../dist/src/browser/index.js";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const files = new Map([
  ["/", "index.html"], ["/index.html", "index.html"], ["/styles.css", "styles.css"],
  ["/app.js", "app.js"], ["/mobile-feedback.js", "mobile-feedback.js"],
  ["/mobile-feedback-presenter.js", "mobile-feedback-presenter.js"], ["/voice-confirmation.js", "voice-confirmation.js"],
  ["/mobile-recap.js", "mobile-recap.js"], ["/result-handoff.js", "result-handoff.js"], ["/saved-methods.js", "saved-methods.js"],
]);

const commands = [];
let taskRound = 0;
let currentTaskId = "default";
let currentSnapshot = {
  taskId: "default", status: "idle", connection: "connected", revision: 0,
  controlGeneration: 0, controlPending: false, eventSequence: 0,
};
let pausePending = false;
let cancelPending = false;
let statePolls = 0;

function snapshot() {
  return { ...currentSnapshot };
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") {
    return json(response, 200, {
      pairingRequired: false,
      voice: { available: false },
      scope: { maxEffect: "commit", allowCommit: true, explicit: true },
    });
  }
  if (url.pathname === "/api/phone/state") {
    statePolls += 1;
    return json(response, 200, { snapshot: snapshot(), events: [] });
  }
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    if (command.kind === "speech_final") {
      taskRound += 1;
      if (taskRound === 4) {
        return json(response, 409, { error: { code: "TASK_SCOPE_CONFLICT", message: "这项隔离任务拒绝了本次权限选择" } });
      }
      currentTaskId = `voice-task-${taskRound}`;
      currentSnapshot = {
        taskId: currentTaskId,
        status: "working",
        connection: "connected",
        revision: 0,
        controlGeneration: 0,
        controlPending: false,
        eventSequence: taskRound,
        scope: { mode: command.scope?.mode, maxEffect: "commit", allowCommit: true, explicit: true },
      };
      if (taskRound !== 2) {
        setTimeout(() => {
          if (currentSnapshot.taskId !== currentTaskId || currentSnapshot.status !== "working") return;
          currentSnapshot = {
            ...currentSnapshot,
            status: "completed",
            // The phone must retain the Host-wide commit ceiling even if the
            // latest terminal projection only exposes a read result.
            scope: { mode: "read", maxEffect: "read", allowCommit: false, explicit: true },
            result: { outcome: "succeeded", text: `第${taskRound}轮已完成`, verified: true },
            eventSequence: taskRound + 10,
          };
        }, 260);
      }
      return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "已受理新任务" }, snapshot: snapshot(), events: [] });
    }
    if (command.kind === "urgent_stop") {
      pausePending = true;
      currentSnapshot = { ...currentSnapshot, controlPending: true, latestNotice: "正在暂停电脑操作，收到确认前不会继续提交。" };
      setTimeout(() => {
        if (!pausePending) return;
        pausePending = false;
        currentSnapshot = { ...currentSnapshot, status: "paused", controlPending: false, controlGeneration: currentSnapshot.controlGeneration + 1, latestNotice: "任务已暂停。" };
      }, 260);
      return json(response, 200, { receipt: { commandId: command.commandId, status: "accepted", message: "已收到暂停请求" }, snapshot: snapshot(), events: [] });
    }
    if (command.kind === "cancel") {
      cancelPending = true;
      currentSnapshot = { ...currentSnapshot, controlPending: true, latestNotice: "正在结束任务，收到电脑确认前不会结束。" };
      setTimeout(() => {
        if (!cancelPending) return;
        cancelPending = false;
        currentSnapshot = { ...currentSnapshot, status: "cancelled", controlPending: false, scope: { mode: "read", maxEffect: "read", allowCommit: false, explicit: true }, latestNotice: "任务已取消，电脑不会再继续操作。" };
      }, 260);
      return json(response, 200, { receipt: { commandId: command.commandId, status: "accepted", message: "已收到结束请求" }, snapshot: snapshot(), events: [] });
    }
    return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "已收到命令" }, snapshot: snapshot(), events: [] });
  }
  const file = files.get(url.pathname);
  if (!file) return response.writeHead(404).end();
  const body = await readFile(join(root, "web", file));
  const extension = extname(file);
  const contentType = extension === ".css" ? "text/css; charset=utf-8" : extension === ".js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
  response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
});

await once(server.listen(0, "127.0.0.1"), "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await ManagedBrowserHost.start({ url: `${origin}/`, approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  const cdp = browser.page.options.cdp;
  await cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    window.LIGHTSPEAKER_CONFIG = { storageNamespace: "continuous-scope-e2e", voiceTranscriptConfirmation: true };
    sessionStorage.setItem("lightspeaker.phone.session.v1:continuous-scope-e2e", JSON.stringify({ sessionToken: "fixture", csrfToken: "fixture", deviceId: "fixture-device", sessionId: "fixture-session" }));
    sessionStorage.setItem("lightspeaker.phone.task.v1:continuous-scope-e2e", "default");
    window.confirm = () => true;
    class MockRecognition {
      constructor() { window.__mockRecognition = this; }
      start() { this.onstart?.(); }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    window.SpeechRecognition = MockRecognition;
    window.webkitSpeechRecognition = MockRecognition;
    Object.defineProperty(window, "speechSynthesis", { configurable: true, value: {
      speak(utterance) { utterance.onstart?.(); queueMicrotask(() => utterance.onend?.()); },
      cancel() {}, getVoices() { return []; },
    } });
  })()` });
  await cdp.command("Page.reload", { ignoreCache: true });
  await cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(cdp, "document.querySelector('#phoneApp')?.dataset.taskState === 'idle'", "initial idle page");

  for (let round = 1; round <= 3; round += 1) {
    if (round > 1) {
      await waitFor(cdp, "document.querySelector('#nextTaskButton') && !document.querySelector('#nextTaskButton').disabled", `round ${round} new-task control`);
      await evaluate(cdp, "document.querySelector('#nextTaskButton').click()");
      await waitFor(cdp, "document.querySelector('#taskScope') && !document.querySelector('#taskScope').disabled", `round ${round} scope selector`);
    }
    const commitOptionEnabled = await evaluate(cdp, "!document.querySelector('#taskScope option[value=\\\"ask_before_commit\\\"]')?.disabled");
    assert.equal(commitOptionEnabled, true, `round ${round} must expose the Host commit ceiling for an explicit choice`);
    await evaluate(cdp, `(() => { const scope = document.querySelector('#taskScope'); scope.value = 'ask_before_commit'; scope.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#micButton').click(); })()`);
    await waitFor(cdp, "window.__mockRecognition !== undefined && window.__mockRecognition.onresult !== undefined", `round ${round} voice capture`);
    await evaluate(cdp, `window.__mockRecognition.onspeechstart?.(); window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '第${round}轮明确任务' }, isFinal: true }] });`);
    await waitFor(cdp, "!document.querySelector('#delegationCard')?.classList.contains('hidden')", `round ${round} transcript confirmation card`);
    const scopeLabel = await evaluate(cdp, "document.querySelector('#delegationStateLabel')?.textContent || ''");
    assert.match(String(scopeLabel), /本项权限：提交前问我/u, `round ${round} must show selected permission`);
    await evaluate(cdp, "document.querySelector('#delegationConfirmButton').click()");
    await waitFor(() => commands.filter((command) => command.kind === "speech_final").length === round, `round ${round} speech command`);
    assert.equal(commands.at(-1)?.scope?.mode, "ask_before_commit", `round ${round} must carry explicit commit scope`);
    if (round === 2) {
      await waitFor(cdp, "document.querySelector('#stopButton') && !document.querySelector('#stopButton').disabled", "pause control");
      await evaluate(cdp, "document.querySelector('#stopButton').click()");
      await waitFor(cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('正在暂停电脑操作')", "pending pause status");
      assert.doesNotMatch(String(await evaluate(cdp, "document.querySelector('#taskStatus')?.textContent || ''")), /任务已暂停，/u, "pending pause must not announce success");
      await waitFor(cdp, "document.querySelector('#cancelButton') && !document.querySelector('#cancelButton').disabled", "cancel escape while pause is pending");
      await evaluate(cdp, "document.querySelector('#cancelButton').click()");
      await waitFor(cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('正在结束任务')", "pending cancel status");
      assert.doesNotMatch(String(await evaluate(cdp, "document.querySelector('#taskStatus')?.textContent || ''")), /任务已取消/u, "pending cancel must not announce success");
      await waitFor(cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('任务已取消')", "durable cancelled status");
    } else {
      await waitFor(cdp, "document.querySelector('#nextTaskButton') && !document.querySelector('#nextTaskButton').disabled", `round ${round} terminal result`);
    }
  }

  assert.equal(commands.filter((command) => command.kind === "speech_final").length, 3);
  await waitFor(cdp, "document.querySelector('#nextTaskButton') && !document.querySelector('#nextTaskButton').disabled", "rejected-start setup");
  await evaluate(cdp, "document.querySelector('#nextTaskButton').click()");
  await waitFor(cdp, "document.querySelector('#taskScope') && !document.querySelector('#taskScope').disabled", "rejected-start scope selector");
  await evaluate(cdp, "(() => { const scope = document.querySelector('#taskScope'); scope.value = 'ask_before_commit'; scope.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#micButton').click(); })()");
  await waitFor(cdp, "window.__mockRecognition !== undefined && window.__mockRecognition.onresult !== undefined", "rejected-start voice capture");
  await evaluate(cdp, "window.__mockRecognition.onspeechstart?.(); window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '被拒绝的任务' }, isFinal: true }] });");
  await waitFor(cdp, "!document.querySelector('#delegationCard')?.classList.contains('hidden')", "rejected-start confirmation card");
  await evaluate(cdp, "document.querySelector('#delegationConfirmButton').click()");
  await waitFor(() => commands.filter((command) => command.kind === "speech_final").length === 4, "rejected-start speech command");
  await waitFor(cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('这项委托没有开始')", "rejected-start visible failure");
  const pollsBeforeFailureCheck = statePolls;
  await delay(1_100);
  assert.ok(statePolls > pollsBeforeFailureCheck, "a rejected initial voice command must release the local pending-task gate");
  assert.match(String(await evaluate(cdp, "document.querySelector('#taskStatus')?.textContent || ''")), /这项委托没有开始/u, "polling must not erase the rejected-start feedback");
  assert.ok(statePolls >= 4, `expected interleaved state polling, got ${statePolls}`);
  console.log(JSON.stringify({ ok: true, testId: "mobile-continuous-scope-e2e-v1", viewport: { width: 390, height: 844 }, checks: ["three-explicit-commit-scope-voice-rounds", "permission-visible-in-transcript-confirmation", "polling-between-rounds", "pending-pause-not-success", "pending-cancel-not-success", "cancelled-terminal-enables-next-task", "rejected-start-releases-pending-and-preserves-feedback"], speechCommands: commands.filter((command) => command.kind === "speech_final").length, statePolls }));
} finally {
  await browser?.close();
  await new Promise((resolveClose) => server.close(resolveClose));
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function waitFor(clientOrRead, expressionOrLabel, maybeLabel) {
  const read = typeof clientOrRead === "function" ? clientOrRead : () => evaluate(clientOrRead, expressionOrLabel);
  const label = typeof clientOrRead === "function" ? expressionOrLabel : maybeLabel;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function delay(ms) { return new Promise((resolveDelay) => setTimeout(resolveDelay, ms)); }
