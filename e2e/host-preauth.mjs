#!/usr/bin/env node

/**
 * Test-only isolated mailbox precondition. It performs only the initial local
 * Roundcube login and leaves a self-owned Edge profile for the formal Host.
 * The password is process-local and never enters a model task, trace, receipt,
 * or output. All business work starts afterwards through Host observe/act.
 */

import { BrowserExecutionPort } from "../dist/src/execution/port.js";
import { unlink } from "node:fs/promises";
import { join } from "node:path";

const args = parseArgs(process.argv.slice(2));
const browserUrl = String(args["browser-url"] ?? "").trim();
const profileRoot = String(args["profile-root"] ?? "").trim();
const password = process.env.MAIL_LAB_PASSWORD ?? process.env.LIGHTSPEAKER_MAIL_PASSWORD;
const username = String(args.username ?? "sender@exhibit.test").trim().toLowerCase();
if (!browserUrl || !profileRoot) fail("Pass --browser-url and an isolated --profile-root.");
if (!password) fail("MAIL_LAB_PASSWORD is required only for this isolated precondition process.");
if (!username.endsWith("@exhibit.test")) fail("The pre-auth username must be a synthetic exhibit.test account.");
const parsedUrl = parseLoopbackUrl(browserUrl);
const origin = parsedUrl.origin;
const task = { taskId: "isolated-preauth", status: "running", revision: 0, controlGeneration: 0, userRequest: "test-only isolated mailbox login precondition" };
const signal = new AbortController().signal;
const execution = new BrowserExecutionPort({
  browserMode: args.visible === true ? "visible" : "headless",
  browserUrl,
  browserOrigins: [origin],
  browserProfileRoot: profileRoot,
  allowSensitiveFields: true,
});

try {
  let observation = await observe();
  const user = findLoginUser(observation);
  const pass = findLoginPassword(observation);
  if (user === undefined || pass === undefined) {
    console.log(JSON.stringify({ precondition: "isolated_login", performedBy: "already_authenticated_profile", authenticated: true, url: safeUrl(observation.url), title: observation.title }));
    process.exit(0);
  }
  const userResult = await execute([{ id: "preauth-user", action: "input_text", effect: "draft", arguments: { text: username }, target: cssTarget(user.id) }]);
  if (userResult.status !== "executed") fail("isolated username precondition was not accepted");
  const passwordResult = await execute([{ id: "preauth-password", action: "input_text", effect: "draft", arguments: { text: password }, target: cssTarget(pass.id) }]);
  if (passwordResult.status !== "executed") fail("isolated password precondition was not accepted");
  observation = await observe();
  const submit = observation.elements.find((element) => element.id === "rcmloginsubmit" || element.type === "submit");
  if (submit?.id === undefined) fail("isolated Roundcube login submit control was not found");
  const loginResult = await execute([{ id: "preauth-submit", action: "click", effect: "read", arguments: {}, target: cssTarget(submit.id) }]);
  if (loginResult.status !== "executed") fail("isolated login submit was not accepted");
  let authenticated;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    authenticated = await observe();
    if (findLoginUser(authenticated) === undefined) break;
  }
  if (authenticated === undefined || findLoginUser(authenticated) !== undefined) fail("isolated login did not reach an authenticated page");
  console.log(JSON.stringify({ precondition: "isolated_login", performedBy: "test_only_precondition", authenticated: true, url: safeUrl(authenticated.url), title: authenticated.title, profileRoot }));
} finally {
  await execution.close();
  // ManagedBrowserHost intentionally preserves a caller-owned profile. Edge
  // leaves this advisory lock file behind after a clean shutdown, so remove
  // only that exact file before the formal Host reopens the same profile.
  await unlink(join(profileRoot, "DevToolsActivePort")).catch(() => undefined);
}

async function observe() {
  const result = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal });
  if (result.status !== "executed" || !result.observation || typeof result.observation !== "object") fail("isolated browser observation failed");
  return result.observation;
}

async function execute(steps) {
  return execution.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps } }, signal });
}

function findLoginUser(observation) {
  return observation.elements.find((element) => element.id === "rcmloginuser" || element.fieldName === "_user");
}

function findLoginPassword(observation) {
  return observation.elements.find((element) => element.id === "rcmloginpwd" || element.fieldName === "_pass");
}

function cssTarget(id) {
  return { reference: `css:#${id}` };
}

function parseLoopbackUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { fail("browser URL is invalid"); }
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || !["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) fail("pre-auth accepts only a loopback browser URL");
  return parsed;
}

function safeUrl(value) {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "loopback-url-unavailable";
  }
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`Unexpected argument: ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) result[item.slice(2, equal)] = item.slice(equal + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) result[item.slice(2)] = argv[++index];
    else result[item.slice(2)] = true;
  }
  return result;
}

function fail(message) {
  throw new Error(`host-preauth: ${message}`);
}
