#!/usr/bin/env node

import assert from "node:assert/strict";
import { cleanFeedbackText } from "../../web/mobile-feedback-presenter.js";
import { recapViewModel } from "../../web/mobile-recap.js";
import { normalizePublicResult } from "../../web/result-handoff.js";

const empty = recapViewModel({ taskId: "task-1", status: "working" });
assert.equal(empty.showProgress, false);
assert.equal(empty.showPrevious, false);

const recap = recapViewModel({
  taskId: "task-1",
  status: "working",
  revision: 2,
  recap: { stage: "正在核对上一轮结果。", previousAnswer: "上一轮公开答案", sourceUrl: "https://example.test/public" },
});
assert.equal(recap.showProgress, true);
assert.equal(recap.showPrevious, true);

const approval = recapViewModel({ taskId: "task-1", status: "waiting_user", approval: { approvalId: "approval-1" }, recap: { stage: "不要打断确认。", previousAnswer: "旧答案" } });
assert.equal(approval.showProgress, false);
assert.equal(approval.showPrevious, false);

assert.equal(normalizePublicResult({ outcome: "succeeded", verified: true, text: "公开答案", sourceUrl: "https://example.test/public?private=query" }).ok, true);
assert.equal(normalizePublicResult({ status: "completed", outcome: "succeeded", text: "普通读取答案", sourceUrl: "https://example.test/public" }).ok, true);
assert.equal(normalizePublicResult({ outcome: "partial", verified: true, text: "不完整", sourceUrl: "https://example.test/public" }).ok, false);
assert.equal(normalizePublicResult({ outcome: "succeeded", verified: false, text: "未核验", sourceUrl: "https://example.test/public" }).ok, false);
assert.equal(normalizePublicResult({ outcome: "succeeded", verified: true, text: "内网答案", sourceUrl: "http://127.0.0.1/private" }).ok, false);
assert.equal(cleanFeedbackText("**公开答案** [来源](https://example.test/public)"), "公开答案 来源");
console.log(JSON.stringify({ ok: true, checks: ["recap-data-gating", "approval-precedence", "handoff-public-result-gating"] }));
