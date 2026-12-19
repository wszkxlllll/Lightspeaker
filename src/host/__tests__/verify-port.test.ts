import assert from "node:assert/strict";
import { test } from "node:test";
import { adaptMailboxResult } from "../../verify/adapters.js";
import type { ExpectedResult, ResultEvidence } from "../../verify/contracts.js";
import { GenericVerifierPort } from "../verify-port.js";
import type { AgentProposal, ExecutionResult, TaskView } from "../contracts.js";

const task: TaskView = { taskId: "task-verify-port", status: "active", revision: 1, controlGeneration: 0 };
const commitProposal: Extract<AgentProposal, { kind: "act" }> = {
  kind: "act",
  taskId: task.taskId,
  revision: task.revision,
  generation: task.controlGeneration,
  action: { steps: [{ id: "send-1", action: "send", arguments: {}, effect: "commit", target: {} }] },
};
const target = { kind: "mailbox", identity: "person-inbox", account: "person@example.test", proof: "account-record" as const, publicName: "person inbox" };
const expected: ExpectedResult = {
  operationId: "send-1",
  action: "send",
  target,
  fields: [
    { key: "recipients", value: ["person@example.test"], comparison: "set", required: true, publicValue: "person@example.test" },
    { key: "subject", value: "Meeting", required: true, publicValue: "Meeting" },
    { key: "body", value: "hello", required: true, publicValue: "hello" },
  ],
};

function evidence(): ResultEvidence {
  return adaptMailboxResult({
    operationId: expected.operationId,
    channel: "greenmail",
    authoritative: true,
    independent: true,
    target,
    account: "person@example.test",
    message: {
      messageId: "message-1",
      from: "sender@example.test",
      recipients: ["person@example.test"],
      cc: [],
      bcc: [],
      replyTo: [],
      followupTo: [],
      subject: "Meeting",
      body: "hello",
      attachments: [],
    },
  });
}

test("GenericVerifier does not turn a protected write receipt into success", async () => {
  const execution: ExecutionResult = { status: "executed", receipt: { status: "performed" } };
  const result = await new GenericVerifierPort().verify({ task, proposal: commitProposal, execution });
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.missing?.includes("independent business result is required"), true);
});

test("GenericVerifier consumes an attached independent mailbox result and maps verified status", async () => {
  const execution: ExecutionResult = {
    status: "executed",
    observation: { expectedResult: expected, resultEvidence: evidence(), dispatch: { status: "accepted", receiptId: "receipt-1" } },
    receipt: { status: "performed" },
  };
  const result = await new GenericVerifierPort().verify({ task, proposal: commitProposal, execution });
  assert.equal(result.status, "confirmed");
  assert.equal((result.result as { canReportSuccess?: boolean }).canReportSuccess, true);
});

test("GenericVerifier can obtain an uncertain result from an injected isolated reader", async () => {
  const port = new GenericVerifierPort({ read: async () => ({ expected, evidence: evidence(), dispatch: { status: "possibly_dispatched" } }) });
  const execution: ExecutionResult = { status: "uncertain", reason: "transport closed after input" };
  const result = await port.verify({ task, proposal: commitProposal, execution });
  assert.equal(result.status, "confirmed");
});

test("a mailbox reader baseline failure remains unconfirmed and cannot invite a retry", async () => {
  const port = new GenericVerifierPort({ read: async () => { throw new Error("MAILBOX_BASELINE_REQUIRED"); } });
  const result = await port.verify({ task, proposal: commitProposal, execution: { status: "executed", receipt: { status: "performed" } } });
  assert.equal(result.status, "unconfirmed");
  assert.match(result.missing?.[0] ?? "", /MAILBOX_BASELINE_REQUIRED/u);
});

test("ordinary read progress is distinguishable from a verified business write", async () => {
  const proposal: Extract<AgentProposal, { kind: "act" }> = { ...commitProposal, action: { steps: [{ id: "read-1", action: "read", arguments: {}, effect: "read", target: {} }] } };
  const result = await new GenericVerifierPort().verify({ task, proposal, execution: { status: "executed", receipt: { status: "performed" } } });
  assert.equal(result.status, "confirmed");
  assert.equal((result.result as { businessVerified?: boolean }).businessVerified, false);
});

test("GenericVerifier refuses a stale task version before independent checking", async () => {
  const result = await new GenericVerifierPort({ read: async () => ({ expected, evidence: evidence() }) }).verify({
    task: { ...task, revision: 2 },
    proposal: commitProposal,
    execution: { status: "uncertain", reason: "late receipt" },
  });
  assert.equal(result.status, "unconfirmed");
  assert.match(result.missing?.[0] ?? "", /stale task revision/u);
});

test("GenericVerifier refuses a result expectation bound to another operation", async () => {
  const other = { ...expected, operationId: "other-operation" };
  const result = await new GenericVerifierPort({ read: async () => ({ expected: other, evidence: evidence() }) }).verify({ task, proposal: commitProposal, execution: { status: "uncertain" } });
  assert.equal(result.status, "unconfirmed");
  assert.match(result.missing?.[0] ?? "", /different operation/u);
});
