#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const [html, css] = await Promise.all([
  readFile(join(projectRoot, "web", "index.html"), "utf8"),
  readFile(join(projectRoot, "web", "styles.css"), "utf8"),
]);

function recordingButtonMarkup(id) {
  const match = html.match(new RegExp(`<button[^>]+id="${id}"[\\s\\S]*?<\\/button>`, "u"));
  assert.ok(match, `${id} must remain in the phone page`);
  return match[0];
}

test("recording buttons expose distinct idle and active icons", () => {
  for (const id of ["micButton", "followupMicButton"]) {
    const markup = recordingButtonMarkup(id);
    assert.match(markup, /class="voice-icon-idle"/u, `${id} keeps the microphone icon`);
    assert.match(markup, /class="voice-icon-active"/u, `${id} has a stop icon while recording`);
    assert.equal((markup.match(/class="voice-icon-idle"/gu) || []).length, 1, `${id} has one idle icon`);
    assert.equal((markup.match(/class="voice-icon-active"/gu) || []).length, 1, `${id} has one active icon`);
  }
});

test("aria-pressed is the single CSS switch for recording icon feedback", () => {
  assert.match(css, /\.voice-button\[aria-pressed="true"\] \.voice-icon-idle/u);
  assert.match(css, /\.voice-button\[aria-pressed="true"\] \.voice-icon-active/u);
  assert.match(css, /\.followup-mic\[aria-pressed="true"\] \.voice-icon-idle/u);
  assert.match(css, /\.followup-mic\[aria-pressed="true"\] \.voice-icon-active/u);
});

console.log(JSON.stringify({ ok: true, checks: ["recording-button-icons", "aria-pressed-icon-switch"] }));
