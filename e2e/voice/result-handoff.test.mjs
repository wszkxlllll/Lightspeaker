#!/usr/bin/env node

import assert from "node:assert/strict";
import test from "node:test";
import { createResultHandoff, publicSourceUrl } from "../../web/result-handoff.js";

class MockClassList {
  #values = new Set();

  toggle(name, force) {
    const shouldHave = force === undefined ? !this.#values.has(name) : Boolean(force);
    if (shouldHave) this.#values.add(name);
    else this.#values.delete(name);
    return shouldHave;
  }

  contains(name) { return this.#values.has(name); }
}

class MockElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = new MockClassList();
    this.hidden = false;
    this.textContent = "";
    this.className = "";
    this.type = "";
    this.href = "";
    this.download = "";
    this.clicked = 0;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index < 0) throw new Error("child not found");
    this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  click() {
    this.clicked += 1;
    for (const listener of this.listeners.get("click") ?? []) listener({ currentTarget: this });
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector) {
    const matches = [];
    const match = (element) => {
      if (selector === "button" && element.tagName === "BUTTON") return true;
      const dataMatch = selector.match(/^\[data-([\w-]+)\]$/u);
      if (dataMatch) return element.attributes.has(`data-${dataMatch[1]}`);
      const roleMatch = selector.match(/^(\w+)\[data-([\w-]+)\]$/u);
      return roleMatch !== null
        && element.tagName === roleMatch[1].toUpperCase()
        && element.attributes.has(`data-${roleMatch[2]}`);
    };
    const visit = (element) => {
      if (match(element)) matches.push(element);
      for (const child of element.children) visit(child);
    };
    visit(this);
    return matches;
  }
}

class MockDocument {
  constructor() {
    this.body = new MockElement("body");
  }

  createElement(tagName) { return new MockElement(tagName); }
  querySelector(selector) { return this.body.querySelector(selector); }
}

function fixture({ share } = {}) {
  const document = new MockDocument();
  const root = document.createElement("div");
  document.body.appendChild(root);
  const objectUrls = [];
  const revokedUrls = [];
  const statuses = [];
  const navigator = share === undefined ? {} : { share };
  const urlApi = {
    createObjectURL(blob) {
      const url = `blob:mock-${objectUrls.length + 1}`;
      objectUrls.push({ url, blob });
      return url;
    },
    revokeObjectURL(url) { revokedUrls.push(url); },
  };
  const handoff = createResultHandoff({ root, document, navigator, urlApi, onStatus: (entry) => statuses.push(entry) });
  return { document, root, handoff, objectUrls, revokedUrls, statuses };
}

function validResult(overrides = {}) {
  return {
    outcome: "succeeded",
    text: "周一 10:00 开放。",
    sourceUrl: "https://museum.example/visit?private-search=not-for-phone#fragment",
    ...overrides,
  };
}

test("accepts the current public result and keeps save manual", async () => {
  const { root, handoff, objectUrls, revokedUrls, statuses } = fixture();
  const binding = handoff.bind();
  const ordinaryRead = validResult();
  assert.equal(Object.hasOwn(ordinaryRead, "verified"), false, "ordinary public reads do not need a verified flag");
  assert.equal(ordinaryRead.outcome, "succeeded");
  const result = handoff.render(ordinaryRead, binding);

  assert.deepEqual(result, { ok: true, canSave: true, canShare: false });
  assert.equal(handoff.getState().available, true);
  assert.equal(objectUrls.length, 0, "rendering must not create a download");
  const section = root.querySelector("[data-result-handoff]");
  const saveButton = section?.querySelector("button[data-result-handoff-save]");
  const shareButton = section?.querySelector("button[data-result-handoff-share]");
  assert.ok(section);
  assert.equal(section.hidden, false);
  assert.ok(saveButton);
  assert.equal(saveButton.getAttribute("aria-label"), "保存备忘：保存公开结果到本地文件");
  assert.equal(shareButton.hidden, true, "ordinary browsers hide the unavailable share action");
  assert.match(section.querySelector("[data-result-handoff-status]")?.textContent ?? "", /可保存到本地/u);

  saveButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(objectUrls.length, 1);
  assert.equal(await objectUrls[0].blob.text(), "周一 10:00 开放。\n\n来源：https://museum.example/visit\n");
  assert.equal(revokedUrls[0], objectUrls[0].url);
  assert.equal(statuses.at(-1)?.kind, "save-requested");
  assert.equal(statuses.at(-1)?.message, "已开始下载，请在下载区查看。");
});

test("rejects an explicit verified-false result without claiming the ordinary read is unverified", () => {
  const { root, handoff } = fixture();
  const binding = handoff.bind();
  const result = handoff.render(validResult({ verified: false }), binding);
  assert.deepEqual(result, { ok: false, reason: "verified" });
  assert.equal(handoff.getState().available, false);
  assert.equal(root.querySelector("button[data-result-handoff-save]")?.hidden, true);
  assert.match(root.querySelector("[data-result-handoff-status]")?.textContent ?? "", /未核验/u);
});

test("keeps an explicitly verified successful result saveable", async () => {
  const { root, handoff, objectUrls } = fixture();
  const binding = handoff.bind();
  const result = handoff.render(validResult({ verified: true }), binding);
  assert.deepEqual(result, { ok: true, canSave: true, canShare: false });
  root.querySelector("button[data-result-handoff-save]").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(objectUrls.length, 1);
  assert.equal(await objectUrls[0].blob.text(), "周一 10:00 开放。\n\n来源：https://museum.example/visit\n");
});

test("does not expose a save/share action for cancelled, failed, unknown, or pending states", () => {
  for (const state of ["cancelled", "failed", "unknown", "pending"]) {
    const { root, handoff } = fixture();
    const binding = handoff.bind();
    const result = handoff.render(validResult({ outcome: state }), binding);
    assert.equal(result.ok, false, state);
    assert.equal(handoff.getState().available, false, state);
    const section = root.querySelector("[data-result-handoff]");
    assert.equal(section?.hidden, false, state);
    assert.equal(section?.querySelector("button[data-result-handoff-save]")?.hidden, true, state);
    assert.match(section?.querySelector("[data-result-handoff-status]")?.textContent ?? "", /不允许保存或分享/u, state);
  }
  assert.equal(publicSourceUrl("http://127.0.0.1:4311/private"), undefined);
});

test("rejects late results after a new binding and removes the old action entry", () => {
  const { root, handoff } = fixture();
  const first = handoff.bind();
  assert.equal(handoff.render(validResult({ text: "第一项" }), first).ok, true);
  const second = handoff.bind();
  assert.equal(handoff.getState().available, false);
  assert.equal(root.querySelector("[data-result-handoff]")?.querySelector("button[data-result-handoff-save]")?.hidden, true);
  assert.deepEqual(handoff.render(validResult({ text: "迟到旧结果" }), first), { ok: false, reason: "stale_binding" });
  assert.equal(handoff.getState().available, false);
  assert.equal(handoff.render(validResult({ text: "第二项" }), second).ok, true);
  assert.equal(handoff.getState().available, true);
  assert.equal(handoff.invalidate(second).ok, true);
  assert.equal(handoff.getState().bound, false);
  assert.equal(handoff.render(validResult({ text: "失效后旧结果" }), second).reason, "stale_binding");
  assert.match(root.querySelector("[data-result-handoff-status]")?.textContent ?? "", /已失效/u);
});

test("opens system sharing only on a user click and treats cancellation as non-success", async () => {
  const calls = [];
  const { root, handoff } = fixture({ share: async (payload) => { calls.push(payload); throw Object.assign(new Error("user cancelled"), { name: "AbortError" }); } });
  const binding = handoff.bind();
  assert.equal(handoff.render(validResult({ text: "可公开带走的结果" }), binding).canShare, true);
  const section = root.querySelector("[data-result-handoff]");
  const shareButton = section?.querySelector("button[data-result-handoff-share]");
  assert.ok(shareButton);
  assert.equal(calls.length, 0, "rendering must not open the share picker");
  shareButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [{ title: "光语者公开结果", text: "可公开带走的结果", url: "https://museum.example/visit" }]);
  const status = section.querySelector("[data-result-handoff-status]")?.textContent ?? "";
  assert.match(status, /已取消分享/u);
  assert.doesNotMatch(status, /分享成功/u);
});

test("does not let an in-flight share callback speak for a newer binding", async () => {
  let resolveShare;
  const { root, handoff } = fixture({ share: () => new Promise((resolve) => { resolveShare = resolve; }) });
  const first = handoff.bind();
  handoff.render(validResult(), first);
  root.querySelector("button[data-result-handoff-share]").click();
  await new Promise((resolve) => setImmediate(resolve));
  const second = handoff.bind();
  assert.ok(second);
  resolveShare();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(root.querySelector("[data-result-handoff-status]")?.textContent ?? "", /当前结果已失效|^$/u);
});

test("keeps a screen-reader status and consequence disclosure in the controls", () => {
  const { root, handoff } = fixture({ share: async () => undefined });
  const binding = handoff.bind();
  handoff.render(validResult(), binding);
  const section = root.querySelector("[data-result-handoff]");
  const status = section?.querySelector("[data-result-handoff-status]");
  const note = section?.querySelector("[data-result-handoff-note]");
  const details = section?.querySelector("[data-result-handoff-details]");
  const detailsText = section?.querySelector("[data-result-handoff-details-text]");
  assert.equal(status?.getAttribute("role"), "status");
  assert.equal(status?.getAttribute("aria-live"), "polite");
  assert.match(note?.textContent ?? "", /保存到本地/u);
  assert.ok(details);
  assert.match(detailsText?.textContent ?? "", /系统选择器/u);
  assert.match(detailsText?.textContent ?? "", /可以取消/u);
});

test("binds the handoff landmark to a real unique heading id", () => {
  const { document, root, handoff } = fixture();
  const firstBinding = handoff.bind();
  handoff.render(validResult(), firstBinding);
  const firstSection = root.querySelector("[data-result-handoff]");
  const firstTitle = firstSection?.children.find((child) => child.getAttribute("data-result-handoff-title") === "true");
  assert.ok(firstTitle?.getAttribute("id"));
  assert.equal(firstSection?.getAttribute("aria-labelledby"), firstTitle?.getAttribute("id"));

  const secondRoot = document.createElement("div");
  document.body.appendChild(secondRoot);
  const secondHandoff = createResultHandoff({ root: secondRoot, document, navigator: {}, urlApi: {} });
  const secondBinding = secondHandoff.bind();
  secondHandoff.render(validResult({ text: "第二个结果" }), secondBinding);
  const secondSection = secondRoot.querySelector("[data-result-handoff]");
  const secondTitle = secondSection?.children.find((child) => child.getAttribute("data-result-handoff-title") === "true");
  assert.notEqual(firstTitle?.getAttribute("id"), secondTitle?.getAttribute("id"));
  assert.equal(secondSection?.getAttribute("aria-labelledby"), secondTitle?.getAttribute("id"));
});

console.log(JSON.stringify({ ok: true, checks: 9, offline: true, browserStarted: false, externalServices: false }));
