import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Script } from "node:vm";
import { test } from "node:test";

const TASK_KEY = "lightspeaker.phone.task.v1:loopback";

class FakeElement {
  public textContent = "";
  public value = "";
  public disabled = false;
  public open = false;
  public href = "";
  public tabIndex = 0;
  public className = "";
  public readonly dataset: Record<string, string> = {};
  public readonly options: Array<{ value: string; disabled?: boolean }> = [];
  public readonly children: FakeElement[] = [];
  public readonly listeners = new Map<string, (...args: any[]) => unknown>();
  private readonly classNames = new Set<string>();
  public readonly classList = {
    add: (...names: string[]) => names.forEach((name) => this.classNames.add(name)),
    remove: (...names: string[]) => names.forEach((name) => this.classNames.delete(name)),
    contains: (name: string) => this.classNames.has(name),
    toggle: (name: string, force?: boolean) => {
      const next = force === undefined ? !this.classNames.has(name) : force;
      if (next) this.classNames.add(name); else this.classNames.delete(name);
      return next;
    },
  };

  public addEventListener(type: string, listener: (...args: any[]) => unknown): void {
    this.listeners.set(type, listener);
  }

  public setAttribute(name: string, value: string): void {
    this.dataset[`attr-${name}`] = value;
  }

  public removeAttribute(name: string): void {
    delete this.dataset[`attr-${name}`];
  }

  public append(...items: unknown[]): void {
    for (const item of items) if (item instanceof FakeElement) this.children.push(item);
  }

  public prepend(...items: unknown[]): void {
    const next = items.filter((item): item is FakeElement => item instanceof FakeElement);
    this.children.unshift(...next);
  }

  public replaceChildren(...items: unknown[]): void {
    this.children.length = 0;
    this.append(...items);
  }

  public querySelector(_selector: string): FakeElement | null { return null; }
  public remove(): void { /* no parent tree is needed by this fixture */ }
  public focus(): void { /* focus is not part of the assertion */ }
  public scrollIntoView(): void { /* no layout in the memory fixture */ }
}

class FakeStorage {
  private readonly values = new Map<string, string>();

  public constructor(initial: Record<string, string>) {
    for (const [key, value] of Object.entries(initial)) this.values.set(key, value);
  }

  public getItem(key: string): string | null { return this.values.get(key) ?? null; }
  public setItem(key: string, value: string): void { this.values.set(key, String(value)); }
  public removeItem(key: string): void { this.values.delete(key); }
}

function createPhoneContext(kind: "text" | "speech_final") {
  const elements = new Map<string, FakeElement>();
  const body = new FakeElement();
  const document = {
    body,
    activeElement: body,
    title: "",
    querySelector(selector: string): FakeElement {
      let element = elements.get(selector);
      if (!element) {
        element = new FakeElement();
        elements.set(selector, element);
      }
      return element;
    },
    createElement: () => new FakeElement(),
    createTextNode: (text: string) => ({ textContent: text }),
  };
  const sessionStorage = new FakeStorage({
    ["lightspeaker.phone.session.v1:loopback"]: JSON.stringify({
      sessionToken: "session-token",
      csrfToken: "csrf-token",
      sessionId: "session-id",
      deviceId: "device-id",
    }),
  });
  const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  const canonicalTaskId = kind === "text" ? "canonical-text-task" : "canonical-speech-task";
  const approval = {
    approvalId: `approval-${kind}`,
    operationId: `operation-${kind}`,
    title: "Confirm the prepared operation",
    consequence: "The operation will be reviewed before it can take effect.",
    fields: [],
    differences: [],
    consequences: [],
    speechComplete: true,
    buttonAvailable: true,
    voiceAvailable: false,
    expiresAt: Date.now() + 60_000,
  };
  const snapshot = {
    taskId: canonicalTaskId,
    status: "waiting_user",
    connection: "connected",
    revision: 0,
    controlGeneration: 0,
    eventSequence: 1,
    scope: { mode: "read", allowCommit: false },
    approval,
  };
  const response = (payload: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });
  const fetch = async (input: unknown, options: { method?: string; body?: string } = {}) => {
    const parsed = new URL(String(input), "https://phone.test");
    const body = options.body ? JSON.parse(options.body) as Record<string, unknown> : undefined;
    calls.push({ path: parsed.pathname, method: options.method ?? "GET", body });
    if (parsed.pathname === "/api/phone/bootstrap") {
      return response({ pairingRequired: false, scope: { maxEffect: "read", allowCommit: false }, voice: { available: false } });
    }
    if (parsed.pathname === "/api/phone/state") {
      return response({ error: { code: "TASK_NOT_FOUND", message: "no durable default task" } }, 404);
    }
    if (parsed.pathname === "/api/phone/commands") {
      return response({
        receipt: { commandId: body?.commandId, status: "accepted", message: "accepted" },
        snapshot,
        events: [{ sequence: 1, at: Date.now(), type: "approval.issued", data: {} }],
      });
    }
    throw new Error(`unexpected phone route: ${parsed.pathname}`);
  };
  const windowObject: Record<string, unknown> = {
    LIGHTSPEAKER_CONFIG: {},
    isSecureContext: true,
    confirm: () => true,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
    AudioContext: undefined,
    webkitAudioContext: undefined,
    AudioWorkletNode: undefined,
    SpeechRecognition: undefined,
    webkitSpeechRecognition: undefined,
  };
  const uuid = (() => {
    let sequence = 0;
    return () => `test-command-${++sequence}`;
  })();
  const context: Record<string, unknown> = {
    window: windowObject,
    document,
    sessionStorage,
    location: { hostname: "localhost", pathname: "/phone", search: "" },
    navigator: { platform: "memory-test", mediaDevices: undefined },
    crypto: { randomUUID: uuid },
    fetch,
    Headers,
    URL,
    URLSearchParams,
    performance,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    setInterval: () => 1,
    clearInterval: () => undefined,
    dynamicImport: () => Promise.reject(new Error("dynamic import disabled in memory test")),
    console,
  };
  const prelude = `
class MobileFeedback {
  constructor() {}
  hasAudioOutput() { return false; }
  unlockAudio() {}
  clear() {}
  stop() {}
  setMode() {}
  invalidate() {}
  cancelByPrefix() {}
  enqueue() {}
  enqueueEvent() {}
  playPlayback() {}
}
function normalizeFeedbackMode(value) { return value === "screen-reader" || value === "silent" ? value : "app"; }
class MobileFeedbackPresenter {
  constructor() {}
  enqueue() {}
  enqueueEvent() {}
  enqueueSnapshot() {}
  showControlReceipt() {}
  invalidateCurrentPlayback() { return false; }
  playPlayback() {}
  announceRecapProgress() {}
  announcePreviousAnswer() {}
}
function cleanFeedbackText(value) { return String(value ?? ""); }
function decisionButtonsDisabled() { return { approve: false, reject: false, pending: false }; }
function isLocalReplayCommand() { return false; }
function publicApprovalTargetText(target) { return String(target?.label || target?.kind || ""); }
function replayPauseNotice() { return ""; }
function taskHeadingText(snapshot) { return String(snapshot?.taskId || "Lightspeaker"); }
`;
  const appSource = readFileSync(join(process.cwd(), "web", "app.js"), "utf8")
    .split(/\r?\n/u)
    .filter((line) => !line.trimStart().startsWith("import "))
    .join("\n")
    .replace(/\bimport\(/gu, "dynamicImport(");
  const source = `${prelude}\n${appSource}`;
  const script = new Script(source, { filename: "web/app.js", importModuleDynamically: () => Promise.reject(new Error("dynamic import disabled in memory test")) } as any);
  script.runInNewContext(context, { timeout: 5_000 });
  return { context, document, elements, sessionStorage, calls, canonicalTaskId };
}

async function flushApp(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function runInitialCommand(kind: "text" | "speech_final") {
  const fixture = createPhoneContext(kind);
  await flushApp();
  assert.equal(fixture.sessionStorage.getItem(TASK_KEY), null);
  assert.ok(fixture.calls.some((call) => call.path === "/api/phone/state"));
  if (kind === "text") {
    const form = fixture.elements.get("#taskForm")!;
    const input = fixture.elements.get("#taskInput")!;
    input.value = "initial text request";
    await form.listeners.get("submit")!({ preventDefault() {} });
  } else {
    await new Script("sendCommand('speech_final', { text: 'initial speech request', utteranceId: 'utterance-1', scope: { mode: 'read', allowCommit: false, explicit: true } })").runInNewContext(fixture.context);
  }
  return fixture;
}

test("phone entry accepts a canonical task after an empty default bootstrap for text", async () => {
  const fixture = await runInitialCommand("text");
  assert.equal(fixture.sessionStorage.getItem(TASK_KEY), fixture.canonicalTaskId);
  assert.equal(fixture.elements.get("#approvalCard")?.classList.contains("hidden"), false);
  assert.ok(fixture.calls.some((call) => call.path === "/api/phone/commands" && call.body?.kind === "text"));
});

test("phone entry accepts a canonical task after an empty default bootstrap for speech final", async () => {
  const fixture = await runInitialCommand("speech_final");
  assert.equal(fixture.sessionStorage.getItem(TASK_KEY), fixture.canonicalTaskId);
  assert.equal(fixture.elements.get("#approvalCard")?.classList.contains("hidden"), false);
  assert.ok(fixture.calls.some((call) => call.path === "/api/phone/commands" && call.body?.kind === "speech_final"));
});

test("approval image is eager so a hidden confirmation card does not deadlock image decoding", () => {
  const html = readFileSync(join(process.cwd(), "web", "index.html"), "utf8");
  assert.match(html, /<img[^>]+id="approvalImage"[^>]+loading="eager"/u);
  assert.doesNotMatch(html, /<img[^>]+id="approvalImage"[^>]+loading="lazy"/u);
});

test("approval image fetch is keyed once while the current image is still decoding", async () => {
  const fixture = createPhoneContext("text");
  await flushApp();
  let imageRequests = 0;
  fixture.context.fetch = async (input: unknown) => {
    const parsed = new URL(String(input), "https://phone.test");
    if (parsed.pathname === "/api/phone/approval-image") {
      imageRequests += 1;
      return { ok: true, status: 200, json: async () => ({ mediaType: "image/jpeg", dataBase64: "/9j/AA==", width: 800, height: 533 }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const approval = {
    approvalId: "approval-image-test",
    operationId: "operation-image-test",
    revision: 0,
    title: "确认这一步",
    consequence: "请确认当前操作。",
    fields: [],
    differences: [],
    consequences: [],
    speechComplete: true,
    buttonAvailable: true,
    voiceAvailable: false,
    expiresAt: Date.now() + 60_000,
    screenImage: { available: true, label: "请求确认时的画面" },
  };
  const snapshot = { taskId: fixture.canonicalTaskId, status: "waiting_user", connection: "connected", revision: 0, controlGeneration: 0, eventSequence: 1, scope: { mode: "ask_before_commit", allowCommit: true }, approval };
  (fixture.context as any).renderSnapshot(snapshot);
  await flushApp();
  (fixture.context as any).renderSnapshot(snapshot);
  await flushApp();
  assert.equal(imageRequests, 1);
});

test("unknown resume receipts stay queryable and require an explicit retry", async () => {
  const fixture = createPhoneContext("text");
  await flushApp();
  const posts: Array<Record<string, unknown>> = [];
  let receiptQueries = 0;
  const pausedSnapshot = {
    taskId: fixture.canonicalTaskId,
    status: "paused",
    connection: "connected",
    revision: 0,
    controlGeneration: 0,
    eventSequence: 2,
    scope: { mode: "read", allowCommit: false },
    controlPending: true,
  };
  const response = (payload: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });
  fixture.context.fetch = async (input: unknown, options: { method?: string; body?: string } = {}) => {
    const parsed = new URL(String(input), "https://phone.test");
    if (parsed.pathname === "/api/phone/commands" && options.method === "POST") {
      const body = JSON.parse(options.body || "{}") as Record<string, unknown>;
      posts.push(body);
      const applied = posts.length > 1;
      return response({
        receipt: { commandId: body.commandId, status: applied ? "applied" : "outcome_unknown", message: applied ? "继续" : "仍未确认" },
        snapshot: applied ? { ...pausedSnapshot, status: "working", controlPending: false, controlGeneration: 1, eventSequence: 3 } : pausedSnapshot,
        events: [],
      });
    }
    if (parsed.pathname.startsWith("/api/phone/commands/") && (options.method ?? "GET") === "GET") {
      receiptQueries += 1;
      return response({ receipt: { commandId: "old-resume", status: "outcome_unknown", message: "仍未确认" }, snapshot: pausedSnapshot, events: [] });
    }
    throw new Error(`unexpected resume route: ${parsed.pathname}`);
  };

  const initialPaused = { ...pausedSnapshot, controlPending: false };
  new Script(`state.taskId = ${JSON.stringify(fixture.canonicalTaskId)}; sessionStorage.setItem(${JSON.stringify(TASK_KEY)}, ${JSON.stringify(fixture.canonicalTaskId)});`).runInNewContext(fixture.context);
  (fixture.context as any).renderSnapshot(initialPaused);
  await new Script("sendCommand('resume', { revision: 0, controlGeneration: 0 })").runInNewContext(fixture.context);
  await flushApp();
  assert.equal(posts.length, 1);
  assert.equal(new Script("state.pendingCommands.size").runInNewContext(fixture.context), 1);

  await new Script("syncPendingReceipts()").runInNewContext(fixture.context);
  await flushApp();
  assert.equal(receiptQueries, 1);
  assert.equal(new Script("state.pendingCommands.size").runInNewContext(fixture.context), 1);
  assert.equal(fixture.elements.get("#resumeButton")?.classList.contains("hidden"), false);

  await new Script("resumeTask()").runInNewContext(fixture.context);
  await flushApp();
  assert.equal(posts.length, 2);
  assert.notEqual(posts[0].commandId, posts[1].commandId);
  assert.equal(new Script("state.pendingCommands.size").runInNewContext(fixture.context), 0);
  assert.equal(fixture.elements.get("#resumeButton")?.classList.contains("hidden"), true);
});

test("result speech keeps an existing source or link without appending a duplicate URL", async () => {
  const fixture = createPhoneContext("text");
  await flushApp();
  const announcement = (result: Record<string, unknown>) => {
    fixture.context.__resultFixture = result;
    return new Script("resultAnnouncementText({ result: globalThis.__resultFixture })").runInNewContext(fixture.context) as string;
  };
  assert.equal(
    announcement({ text: "卢浮宫每周二闭馆。来源：卢浮宫官网参观信息。", sourceUrl: "https://www.louvre.fr" }),
    "任务结果：卢浮宫每周二闭馆。来源：卢浮宫官网参观信息。",
  );
  assert.equal(
    announcement({ text: "请打开 https://www.louvre.fr/visit", sourceUrl: "https://www.louvre.fr" }),
    "任务结果：请打开 https://www.louvre.fr/visit",
  );
  assert.equal(
    announcement({ text: "答案。", sourceUrl: "https://example.test/page" }),
    "任务结果：答案。",
  );
  assert.equal(
    announcement({ text: "答案。来源：", sourceUrl: "https://example.test/page" }),
    "任务结果：答案。来源：",
  );
});
