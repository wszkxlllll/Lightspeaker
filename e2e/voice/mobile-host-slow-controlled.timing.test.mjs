#!/usr/bin/env node

import assert from "node:assert/strict";
import { waitForUnansweredRequest } from "../support/controlled-responses.mjs";

const requests = [];
setTimeout(() => requests.push({ index: 1, responseSent: false }), 40);
const first = await waitForUnansweredRequest(requests, 1_000, 10);
assert.equal(first.index, 1);
assert.equal(first.responseSent, false);
requests[0].responseSent = true;
await assert.rejects(() => waitForUnansweredRequest(requests, 80, 10), /voice gate timeout/u);
console.log(JSON.stringify({ ok: true, checks: ["waits-for-received-unanswered-request", "rejects-after-response-is-already-sent"] }));
