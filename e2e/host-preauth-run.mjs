#!/usr/bin/env node

/**
 * Formal Host runner for acceptance environments where the operator has
 * already authenticated the isolated mailbox. The login step is a test-only
 * precondition on the same managed browser session; all business work after
 * the Host starts is still driven by the real phone protocol and Terra.
 */

import { loadHostConfig } from "../dist/src/host/config.js";
import { HostRuntime } from "../dist/src/host/runtime.js";
import { loadHostServices } from "../dist/src/host/wiring.js";
import { startHostServer } from "../dist/src/host/server.js";
import { createPhoneBridge } from "../dist/src/host/phone-bridge.js";

const rawArgs = process.argv.slice(2);
const password = process.env.MAIL_LAB_PASSWORD ?? process.env.LIGHTSPEAKER_MAIL_PASSWORD;
if (!password) fail("MAIL_LAB_PASSWORD is required only for the isolated login precondition.");
const config = loadHostConfig([...rawArgs, "--allow-sensitive-fields"]);
const services = await loadHostServices(config);
await services.task.recover?.();
const runtime = new HostRuntime(services, { maxTurns: config.maxTurns });
const bridge = createPhoneBridge({ runtime, services, config });
let host;
try {
  await preAuthenticate(services.execution, password);
  host = await startHostServer(runtime, config, bridge.interaction, (pathname) => bridge.staticAsset(pathname));
  const phoneUrl = `${config.secureEntry.origin}${host.pairingUrlPath}`;
  const managementUrl = `${host.managementOrigin ?? config.secureEntry.origin}/manage`;
  process.stdout.write("Lightspeaker Host ready (isolated login precondition completed)\n");
  process.stdout.write(`Phone pairing: ${phoneUrl}\n`);
  process.stdout.write(`Computer management: ${managementUrl}\n`);
  process.stdout.write(`Pairing code: ${host.pairingCode}\n`);
  process.stdout.write(`Browser: ${config.browserMode}; model: ${config.model} (${config.apiKey ? "configured" : "not configured"})\n`);
  process.stdout.write("Precondition: synthetic mailbox login was performed outside the model on this isolated Host browser session.\n");
  process.stdout.write("Sensitive isolated-login fields: enabled only for the precondition; do not put credentials in a task.\n");
  process.stdout.write(`Independent mailbox verification: ${config.mailbox ? "configured for the selected loopback lab" : "not configured"}\n`);
  process.stdout.write("Stop: Ctrl+C or the phone's immediate pause/stop control.\n");
} catch (error) {
  await host?.close().catch(() => undefined);
  await runtime.close().catch(() => undefined);
  throw error;
}

const shutdown = async () => {
  await host.close().catch(() => undefined);
  await runtime.close().catch(() => undefined);
};
process.once("SIGINT", () => { void shutdown().finally(() => process.exit(0)); });
process.once("SIGTERM", () => { void shutdown().finally(() => process.exit(0)); });

async function preAuthenticate(execution, passwordValue) {
  const task = { taskId: "isolated-login-precondition", status: "running", revision: 0, controlGeneration: 0, userRequest: "test-only isolated mailbox login precondition" };
  const signal = new AbortController().signal;
  const observationResult = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal });
  if (observationResult.status !== "executed" || !observationResult.observation || typeof observationResult.observation !== "object") throw new Error(observationResult.reason ?? "PREAUTH_OBSERVE_FAILED");
  const observation = observationResult.observation;
  const user = observation.elements.find((element) => element.id === "rcmloginuser" || element.fieldName === "_user");
  const pass = observation.elements.find((element) => element.id === "rcmloginpwd" || element.fieldName === "_pass");
  if (user === undefined || pass === undefined) {
    if (!/登录|login/iu.test(`${observation.title} ${observation.text ?? ""}`)) return;
    throw new Error("PREAUTH_LOGIN_CONTROLS_MISSING");
  }
  const execute = (steps) => execution.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps } }, signal });
  const usernameResult = await execute([{ id: "preauth-user", action: "input_text", effect: "draft", arguments: { text: "sender@exhibit.test" }, target: { reference: `css:#${user.id}` } }]);
  if (usernameResult.status !== "executed") throw new Error(`PREAUTH_USERNAME_FAILED:${resultReason(usernameResult)}`);
  const passwordResult = await execute([{ id: "preauth-password", action: "input_text", effect: "draft", arguments: { text: passwordValue }, target: { reference: `css:#${pass.id}` } }]);
  if (passwordResult.status !== "executed") throw new Error(`PREAUTH_PASSWORD_FAILED:${resultReason(passwordResult)}`);
  const afterCredentials = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal });
  const submit = afterCredentials.observation?.elements?.find((element) => element.id === "rcmloginsubmit" || element.type === "submit");
  if (submit?.id === undefined) throw new Error("PREAUTH_SUBMIT_MISSING");
  const submitResult = await execute([{ id: "preauth-submit", action: "click", effect: "read", arguments: {}, target: { reference: `css:#${submit.id}` } }]);
  const submitReason = submitResult.status === "executed" ? undefined : resultReason(submitResult);
  for (let attempt = 0; attempt < 80; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const next = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal });
    const stillLogin = next.observation?.elements?.some((element) => element.id === "rcmloginuser" || element.fieldName === "_user");
    if (!stillLogin) return;
  }
  throw new Error(`PREAUTH_SUBMIT_FAILED:${submitReason ?? "PREAUTH_DID_NOT_REACH_AUTHENTICATED_PAGE"}`);
}

function fail(message) {
  throw new Error(`host-preauth-run: ${message}`);
}

function resultReason(result) {
  return typeof result?.reason === "string" ? result.reason.slice(0, 240) : "no-execution-reason";
}
