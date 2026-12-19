import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { test } from "node:test";
import { captureMailboxBaseline, readIsolatedMailbox, createIsolatedMailboxResultReader, type IsolatedMailboxAccount, type IsolatedMailboxConfig, type MailboxExpectation } from "../isolated-mailbox.js";
import type { ExpectedResult } from "../contracts.js";

const newRecipient = "new@example.test";
const oldRecipient = "old@example.test";
const target = { kind: "mailbox", identity: "new-inbox", account: newRecipient, proof: "account-record" as const, publicName: "new inbox" };
const expected: ExpectedResult = {
  operationId: "operation-mail-1",
  action: "send",
  target,
  fields: [
    { key: "recipients", value: [newRecipient], comparison: "set", required: true, publicValue: newRecipient },
    { key: "subject", value: "Approved subject", required: true, publicValue: "Approved subject" },
    { key: "body", value: "Approved body", required: true, publicValue: "Approved body" },
  ],
};

function expectation(baselines: Record<string, readonly string[]> = { [newRecipient]: [] }, forbiddenRecipients?: readonly string[]): MailboxExpectation {
  return { taskId: "task-mail-1", expected, baselineUids: baselines, expectedRecipients: [newRecipient], ...(forbiddenRecipients === undefined ? {} : { forbiddenRecipients }) };
}

function config(port: number, accounts?: readonly string[]): IsolatedMailboxConfig {
  return { host: "127.0.0.1", port, password: "synthetic-password", accounts: (accounts ?? [newRecipient]).map((address) => ({ address })), channel: "greenmail" };
}

async function startFakeImap(messages: Readonly<Record<string, readonly { uid: string; raw: string }[]>>, logins?: string[]): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => handleClient(socket, messages, logins));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fake IMAP did not bind");
  return { server, port: address.port };
}

function handleClient(socket: Socket, messages: Readonly<Record<string, readonly { uid: string; raw: string }[]>>, logins?: string[]): void {
  let buffer = "";
  let account = "";
  socket.write("* OK synthetic GreenMail\r\n");
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let index;
    while ((index = buffer.indexOf("\r\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const match = /^(A\d+)\s+(.+)$/u.exec(line);
      if (!match) continue;
      const [, tag, command] = match;
      const login = /^LOGIN\s+"([^"]+)"/iu.exec(command);
      if (login) {
        account = login[1]!.toLowerCase();
        logins?.push(account);
        socket.write(`${tag} OK LOGIN completed\r\n`);
      } else if (/^SELECT\b/iu.test(command)) {
        socket.write(`* ${(messages[account] ?? []).length} EXISTS\r\n${tag} OK SELECT completed\r\n`);
      } else if (/^UID SEARCH ALL/iu.test(command)) {
        const uids = (messages[account] ?? []).map((item) => item.uid).join(" ");
        socket.write(`* SEARCH ${uids}\r\n${tag} OK SEARCH completed\r\n`);
      } else {
        const fetch = /^UID FETCH (\d+)\s+BODY\.PEEK\[\]/iu.exec(command);
        if (fetch) {
          const message = (messages[account] ?? []).find((item) => item.uid === fetch[1]);
          if (message === undefined) socket.write(`${tag} OK FETCH completed\r\n`);
          else {
            const raw = Buffer.from(message.raw, "utf8");
            socket.write(Buffer.concat([Buffer.from(`* 1 FETCH (BODY[] {${raw.length}}\r\n`, "utf8"), raw, Buffer.from(`)\r\n${tag} OK FETCH completed\r\n`, "utf8")]));
          }
        } else if (/^LOGOUT/iu.test(command)) {
          socket.write(`* BYE logout\r\n${tag} OK LOGOUT completed\r\n`);
          socket.end();
        } else socket.write(`${tag} OK completed\r\n`);
      }
    }
  });
}

function rawMail(to: string, uid: string): string {
  return `From: sender@example.test\r\nTo: ${to}\r\nSubject: Approved subject\r\nMessage-ID: <${uid}@synthetic.test>\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nApproved body\r\n`;
}

function rawSubjectMail(to: string, uid: string, subjectHeader: string): string {
  return `From: sender@example.test\r\nTo: ${to}\r\nSubject: ${subjectHeader}\r\nMessage-ID: <${uid}@synthetic.test>\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nApproved body\r\n`;
}

function quotedPrintable(value: string): string {
  return [...Buffer.from(value, "utf8")].map((byte) => byte >= 0x20 && byte <= 0x7e && byte !== 0x3d ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}

function rawChineseMultipart(to: string, uid: string): string {
  const plain = quotedPrintable("你好，世界");
  const softWrapped = `${plain.slice(0, 9)}=\r\n${plain.slice(9)}`;
  const subject = Buffer.from("中文主题", "utf8").toString("base64");
  return `From: sender@example.test\r\nTo: ${to}\r\nSubject: =?UTF-8?B?${subject}?=\r\nMessage-ID: <${uid}@synthetic.test>\r\nContent-Type: multipart/alternative; boundary="alt-${uid}"\r\n\r\n--alt-${uid}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${softWrapped}\r\n--alt-${uid}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${quotedPrintable("<p>你好，<b>世界</b></p>")}\r\n--alt-${uid}--\r\n`;
}

test("isolated reader verifies one new GreenMail message from an explicit UID baseline", async () => {
  const fake = await startFakeImap({ [newRecipient]: [{ uid: "2", raw: rawMail(newRecipient, "message-2") }] });
  try {
    const result = await readIsolatedMailbox(config(fake.port), expectation({ [newRecipient]: ["1"] }));
    assert.equal(result.evidence.source.authoritative, true);
    assert.equal(result.evidence.source.independent, true);
    assert.equal(result.evidence.completeness.complete, true);
    assert.equal(result.dispatch.status, "accepted");
    assert.equal(result.evidence.fields.find((field) => field.key === "body")?.value, "Approved body");
  } finally { await close(fake.server); }
});
test("reader treats a transport hard wrap as one logical plain-text body", async () => {
  const fake = await startFakeImap({ [newRecipient]: [{ uid: "4", raw: rawMail(newRecipient, "wrapped-message").replace("Approved body", "Approved\r\nbody") }] });
  try {
    const result = await readIsolatedMailbox(config(fake.port), expectation({ [newRecipient]: ["3"] }));
    assert.equal(result.evidence.completeness.complete, true);
    assert.equal(result.evidence.fields.find((field) => field.key === "body")?.value, "Approved\nbody");
  } finally { await close(fake.server); }
});
test("reader marks duplicate/new-old recipient delivery uncertain instead of success", async () => {
  const fake = await startFakeImap({
    [newRecipient]: [{ uid: "2", raw: rawMail(newRecipient, "new-message") }, { uid: "3", raw: rawMail(newRecipient, "duplicate-message") }],
    [oldRecipient]: [{ uid: "8", raw: rawMail(oldRecipient, "old-message") }],
  });
  try {
    const result = await readIsolatedMailbox(config(fake.port, [newRecipient, oldRecipient]), expectation({ [newRecipient]: [], [oldRecipient]: [] }, [oldRecipient]));
    assert.equal(result.evidence.completeness.complete, false);
    assert.equal(result.evidence.completeness.uncertain.includes("mailbox-delivery-integrity"), true);
    assert.equal(result.evidence.consequences.some((item) => item.key === "mailbox-delivery-integrity"), true);
  } finally { await close(fake.server); }
});

test("reader fails closed without a baseline and rejects non-loopback hosts", async () => {
  await assert.rejects(() => readIsolatedMailbox(config(1), expectation()), /MAILBOX_CONNECT_TIMEOUT|ECONNREFUSED/u);
  assert.throws(() => createIsolatedMailboxResultReader({ ...config(1), host: "mail.example.test" }), /MAILBOX_HOST_MUST_BE_LOOPBACK/u);
});

test("factory resolver can consume a Host-owned mailbox expectation without exposing an IMAP tool", async () => {
  const fake = await startFakeImap({ [newRecipient]: [{ uid: "2", raw: rawMail(newRecipient, "message-2") }] });
  try {
    const reader = createIsolatedMailboxResultReader(config(fake.port), () => expectation({ [newRecipient]: ["1"] }));
    const result = await reader.read({ task: { taskId: "task-mail-1" }, proposal: {}, execution: {} });
    assert.equal(result.expected.operationId, "operation-mail-1");
    assert.equal(result.evidence?.source.independent, true);
  } finally { await close(fake.server); }
});

test("baseline capture reads only UIDs for the next operation", async () => {
  const fake = await startFakeImap({ [newRecipient]: [{ uid: "7", raw: rawMail(newRecipient, "message-7") }] });
  try {
    const baseline = await captureMailboxBaseline(config(fake.port), [newRecipient]);
    assert.deepEqual(baseline, { [newRecipient]: ["7"] });
  } finally { await close(fake.server); }
});

test("multi-account reads use each account login instead of one global username", async () => {
  const sender = "sender@example.test";
  const loginNew = newRecipient;
  const loginOld = oldRecipient;
  const logins: string[] = [];
  const fake = await startFakeImap({
    [loginNew]: [{ uid: "21", raw: rawMail(newRecipient, "multi-account-message") }],
    [loginOld]: [],
    [sender]: [],
  }, logins);
  try {
    const accounts: readonly IsolatedMailboxAccount[] = [
      { address: newRecipient },
      { address: oldRecipient },
      { address: sender },
    ];
    const multiConfig: IsolatedMailboxConfig = { host: "127.0.0.1", port: fake.port, username: sender, password: "synthetic-password", accounts, channel: "greenmail" };
    const baseline = await captureMailboxBaseline(multiConfig, [newRecipient, oldRecipient, sender]);
    assert.deepEqual(baseline, { [newRecipient]: ["21"], [oldRecipient]: [], [sender]: [] });
    const result = await readIsolatedMailbox(multiConfig, expectation({ [newRecipient]: [], [oldRecipient]: [], [sender]: [] }, [oldRecipient, sender]));
    assert.equal(result.evidence.completeness.complete, true);
    assert.deepEqual(logins, [loginNew, loginOld, sender, loginNew, loginOld, sender]);
  } finally { await close(fake.server); }
});

test("single-account global username remains compatible while a wrong account is rejected", async () => {
  const login = "single-login@example.test";
  const fake = await startFakeImap({
    [login]: [{ uid: "22", raw: rawMail(newRecipient, "single-account-message") }],
    [newRecipient]: [{ uid: "23", raw: rawMail(oldRecipient, "wrong-account-message") }],
  });
  try {
    const singleConfig: IsolatedMailboxConfig = { host: "127.0.0.1", port: fake.port, username: login, password: "synthetic-password", accounts: [{ address: newRecipient }], channel: "greenmail" };
    const result = await readIsolatedMailbox(singleConfig, expectation({ [newRecipient]: [] }));
    assert.equal(result.evidence.completeness.complete, true);

    const wrongConfig: IsolatedMailboxConfig = { ...singleConfig, username: "wrong-account" };
    const wrong = await readIsolatedMailbox(wrongConfig, expectation({ [newRecipient]: [] }));
    assert.equal(wrong.evidence.completeness.complete, false);
  } finally { await close(fake.server); }
});

test("reader decodes Chinese RFC2047 subject and quoted-printable UTF-8 plain text from multipart", async () => {
  const fake = await startFakeImap({ [newRecipient]: [{ uid: "9", raw: rawChineseMultipart(newRecipient, "message-cn") }] });
  try {
    const chineseExpected: ExpectedResult = {
      ...expected,
      fields: [
        { key: "recipients", value: [newRecipient], comparison: "set", required: true },
        { key: "subject", value: "中文主题", required: true },
        { key: "body", value: "你好，世界", required: true },
      ],
    };
    const result = await readIsolatedMailbox(config(fake.port), { taskId: "task-cn", expected: chineseExpected, baselineUids: { [newRecipient]: ["8"] }, expectedRecipients: [newRecipient] });
    assert.equal(result.evidence.completeness.complete, true);
    assert.equal(result.evidence.fields.find((field) => field.key === "subject")?.value, "中文主题");
    assert.equal(result.evidence.fields.find((field) => field.key === "body")?.value, "你好，世界");
  } finally { await close(fake.server); }
});

test("reader removes only structural whitespace between adjacent RFC2047 B/Q words", async () => {
  const chinese = Buffer.from("中文", "utf8").toString("base64");
  const cases = [
    { uid: "11", header: `=?UTF-8?B?${chinese}?=\r\n =?UTF-8?Q?Subject?=`, expected: "中文Subject" },
    { uid: "12", header: "=?UTF-8?Q?Hello?=\r\n\t=?UTF-8?Q?World?=", expected: "HelloWorld" },
    { uid: "13", header: "Hello =?UTF-8?Q?World?=", expected: "Hello World" },
    { uid: "14", header: "=?UTF-8?Q?Hello_World?=", expected: "Hello World" },
  ];
  for (const item of cases) {
    const fake = await startFakeImap({ [newRecipient]: [{ uid: item.uid, raw: rawSubjectMail(newRecipient, `message-${item.uid}`, item.header) }] });
    try {
      const subjectExpected: ExpectedResult = { ...expected, fields: [
        { key: "recipients", value: [newRecipient], comparison: "set", required: true },
        { key: "subject", value: item.expected, required: true },
        { key: "body", value: "Approved body", required: true },
      ] };
      const result = await readIsolatedMailbox(config(fake.port), { taskId: `task-subject-${item.uid}`, expected: subjectExpected, baselineUids: { [newRecipient]: [] }, expectedRecipients: [newRecipient] });
      assert.equal(result.evidence.completeness.complete, true, item.expected);
      assert.equal(result.evidence.fields.find((field) => field.key === "subject")?.value, item.expected);
    } finally { await close(fake.server); }
  }
});

test("reader rejects a different encoded subject instead of relaxing exact business comparison", async () => {
  const fake = await startFakeImap({ [newRecipient]: [{ uid: "15", raw: rawSubjectMail(newRecipient, "message-different-subject", "=?UTF-8?Q?Other_subject?=") }] });
  try {
    const result = await readIsolatedMailbox(config(fake.port), { taskId: "task-different-subject", expected, baselineUids: { [newRecipient]: [] }, expectedRecipients: [newRecipient] });
    assert.equal(result.evidence.completeness.complete, false);
    assert.equal(result.evidence.completeness.uncertain.includes("mailbox-delivery-integrity"), true);
  } finally { await close(fake.server); }
});

test("reader does not report success when matching content is delivered to the forbidden recipient", async () => {
  const fake = await startFakeImap({
    [newRecipient]: [],
    [oldRecipient]: [{ uid: "10", raw: rawMail(oldRecipient, "wrong-recipient") }],
  });
  try {
    const result = await readIsolatedMailbox(config(fake.port, [newRecipient, oldRecipient]), expectation({ [newRecipient]: [], [oldRecipient]: [] }, [oldRecipient]));
    assert.equal(result.evidence.completeness.complete, false);
    assert.equal(result.evidence.completeness.uncertain.includes("mailbox-delivery-integrity"), true);
    assert.equal(result.evidence.source.independent, true);
  } finally { await close(fake.server); }
});

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
