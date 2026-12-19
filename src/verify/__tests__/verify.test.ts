import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Verifier,
  adaptFormResult,
  adaptMailboxResult,
  adaptReceipt,
  createVerifierPort,
  type ExpectedResult,
  type ResultEvidence,
} from "../index.js";

const target = { kind: "mailbox", identity: "inbox-person", account: "person@example.test", proof: "account-record" as const, publicName: "person inbox" };
const expected: ExpectedResult = {
  operationId: "operation-1",
  action: "send",
  target,
  fields: [
    { key: "recipients", label: "recipients", value: ["person@example.test"], comparison: "set", publicValue: "person@example.test", required: true },
    { key: "subject", label: "subject", value: "Meeting", publicValue: "Meeting", required: true },
    { key: "body", label: "body", value: "The meeting is at 15:20.", publicValue: "The meeting is at 15:20.", required: true },
    { key: "attachments", label: "attachments", value: [], comparison: "set", publicValue: "none", required: true },
  ],
  consequences: [{ kind: "notification", label: "notify participants", value: false, publicValue: "no", required: true }],
};

function mailbox(overrides: Partial<Parameters<typeof adaptMailboxResult>[0]> = {}): ResultEvidence {
  return adaptMailboxResult({
    operationId: "operation-1",
    channel: "greenmail",
    authoritative: true,
    independent: true,
    target,
    account: "person@example.test",
    message: {
      messageId: "message-1",
      from: "sender@mail.test",
      recipients: ["person@example.test"],
      cc: [],
      bcc: [],
      replyTo: [],
      followupTo: [],
      subject: "Meeting",
      body: "The meeting is at 15:20.",
      attachments: [],
    },
    consequences: [{ kind: "notification", label: "notify participants", value: false, publicValue: "no", status: "confirmed", source: "mailbox" }],
    ...overrides,
  });
}

test("independent mailbox evidence verifies every business field and consequence", () => {
  const result = new Verifier().verify({ expected, evidence: mailbox(), dispatch: { status: "accepted", receiptId: "receipt-1" } });
  assert.equal(result.public.status, "verified");
  assert.equal(result.public.canReportSuccess, true);
  assert.equal(result.public.items.every((item) => item.status === "verified"), true);
  assert.equal(result.public.summary, "Business result verified.");
});

test("a 500-character Chinese mailbox body compares privately while public verification stays summarized", () => {
  const longBody = "中文正文".repeat(125);
  const longExpected: ExpectedResult = {
    ...expected,
    fields: expected.fields.map((field) => field.key === "body" ? { ...field, value: longBody, publicValue: `${Array.from(longBody).slice(0, 320).join("")}…（内容过长，已分段查证）` } : field),
  };
  const longEvidence = mailbox({ message: {
    messageId: "message-long-cn",
    from: "sender@mail.test",
    recipients: ["person@example.test"],
    cc: [],
    bcc: [],
    replyTo: [],
    followupTo: [],
    subject: "Meeting",
    body: longBody,
    attachments: [],
  } });
  const result = new Verifier().verify({ expected: longExpected, evidence: longEvidence, dispatch: { status: "accepted" } });
  assert.equal(result.public.status, "verified");
  const publicBody = result.public.items.find((item) => item.key === "body");
  assert.match(publicBody?.actual ?? "", /内容过长/u);
  assert.equal((publicBody?.actual ?? "").includes(longBody), false);
});

test("ordinary transport receipt cannot report success and must not invite a retry", () => {
  const receipt = adaptReceipt({ operationId: "operation-1", target, receiptId: "receipt-1", status: "accepted" });
  const result = new Verifier().verify({ expected, evidence: receipt, dispatch: { status: "accepted", receiptId: "receipt-1" } });
  assert.equal(result.public.status, "sent_unverified");
  assert.equal(result.public.canReportSuccess, false);
  assert.ok(/do not submit it again/u.test(result.public.summary));
});

test("a matching readback cannot turn an explicitly not-dispatched operation into success", () => {
  const result = new Verifier().verify({ expected, evidence: mailbox(), dispatch: { status: "not_dispatched" } });
  assert.equal(result.public.status, "unknown");
  assert.equal(result.public.canReportSuccess, false);
});

test("missing result, wrong recipient, and partial readback remain non-success states", () => {
  const verifier = new Verifier();
  const absent = verifier.verify({ expected, dispatch: { status: "possibly_dispatched", receiptId: "receipt-2" } });
  assert.equal(absent.public.status, "sent_unverified");
  assert.equal(absent.public.canReportSuccess, false);

  const wrong = verifier.verify({ expected, evidence: mailbox({ message: {
    messageId: "message-2",
    from: "sender@mail.test",
    recipients: ["other@example.test"],
    cc: [],
    bcc: [],
    replyTo: [],
    followupTo: [],
    subject: "Other",
    body: "The meeting is at 15:20.",
    attachments: [],
  } }) });
  assert.equal(wrong.public.status, "mismatch");
  assert.equal(wrong.public.canReportSuccess, false);

  const partial = verifier.verify({ expected, evidence: mailbox({ independent: false }) });
  assert.equal(partial.public.status, "partial");
  assert.equal(partial.public.canReportSuccess, false);
});

test("generic form result works without site-specific selectors and distinguishes hidden missing data", () => {
  const formExpected: ExpectedResult = {
    operationId: "form-op",
    action: "save",
    target: { kind: "appointment", identity: "appointment-1", account: "test-user", proof: "stable-record", publicName: "appointment" },
    fields: [
      { key: "date", label: "date", value: "2026-12-20", publicValue: "2026-12-20", required: true },
      { key: "location", label: "location", value: "west hall", publicValue: "west hall", required: true },
      { key: "notify", label: "notify", value: false, publicValue: "no", required: true },
    ],
  };
  const form = adaptFormResult({
    kind: "form",
    operationId: "form-op",
    channel: "application",
    authoritative: true,
    independent: false,
    target: formExpected.target,
    fields: [
      { key: "date", label: "date", value: "2026-12-20", publicValue: "2026-12-20", required: true, source: "application" },
      { key: "location", label: "location", value: "west hall", publicValue: "west hall", required: true, source: "application" },
      { key: "notify", label: "notify", value: false, publicValue: "no", required: true, source: "application" },
    ],
  });
  assert.equal(new Verifier().verify({ expected: formExpected, evidence: form }).public.status, "verified");

  const incomplete = adaptFormResult({
    kind: "form",
    operationId: "form-op",
    channel: "application",
    authoritative: true,
    independent: false,
    target: formExpected.target,
    fields: [{ key: "date", value: "2026-12-20", required: true }],
    missing: ["location", "notify"],
  });
  const result = new Verifier().verify({ expected: formExpected, evidence: incomplete });
  assert.equal(result.public.status, "partial");
  assert.equal(result.public.canReportSuccess, false);
});

test("result linkage and target identity are checked before field equality", () => {
  const wrongOperation = new Verifier().verify({ expected, evidence: mailbox({ operationId: "different-operation" }) });
  assert.equal(wrongOperation.public.status, "mismatch");
  assert.equal(wrongOperation.public.canReportSuccess, false);

  const wrongTarget = new Verifier().verify({ expected, evidence: mailbox({ target: { ...target, identity: "another-inbox" } }) });
  assert.equal(wrongTarget.public.status, "mismatch");
  assert.equal(wrongTarget.public.canReportSuccess, false);
});

test("consequence matching uses a stable key rather than a display label", () => {
  const keyedExpected: ExpectedResult = {
    ...expected,
    consequences: [{ kind: "notification", key: "notify-participants", label: "notification choice", value: false, publicValue: "no", required: true }],
  };
  const keyedResult = mailbox({ consequences: [{ kind: "notification", key: "notify-participants", label: "different UI wording", value: false, publicValue: "no", status: "confirmed", source: "mailbox" }] });
  const result = new Verifier().verify({ expected: keyedExpected, evidence: keyedResult });
  assert.equal(result.public.status, "verified");
  assert.equal(result.public.canReportSuccess, true);
});

test("an unexpected confirmed side effect prevents a success claim", () => {
  const result = new Verifier().verify({ expected, evidence: mailbox({ consequences: [
    { kind: "notification", label: "notify participants", value: false, publicValue: "no", status: "confirmed", source: "mailbox" },
    { kind: "external-disclosure", label: "unexpected copy", value: "third-party", publicValue: "third party", status: "confirmed", source: "mailbox" },
  ] }) });
  assert.equal(result.public.status, "mismatch");
  assert.equal(result.public.canReportSuccess, false);
});

test("the Host verifier factory never fabricates a result without expected business evidence", async () => {
  const port = createVerifierPort();
  const result = await port.verify({ execution: { status: "executed", receipt: { status: "performed" } } });
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.missing?.length, 1);
});

