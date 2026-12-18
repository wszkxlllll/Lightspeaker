import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMailIntegration } from "../mail-integration.js";

const evidence = {
  fields: [
    { key: "recipients", value: ["lin@exhibit.test"] },
    { key: "subject", value: "中文主题" },
    { key: "body", value: "中文正文" },
  ],
};

async function fakeImap(): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => {
    let buffer = "";
    socket.write("* OK recovery-test\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const match = /^(A\d+)\s+(.+)$/u.exec(line);
        if (!match) continue;
        const tag = match[1]!; const command = match[2]!;
        if (/^LOGIN\b/iu.test(command)) socket.write(`${tag} OK LOGIN\r\n`);
        else if (/^SELECT\b/iu.test(command)) socket.write(`* OK [UIDVALIDITY 7] selected\r\n${tag} OK SELECT\r\n`);
        else if (/^UID SEARCH\b/iu.test(command)) socket.write(`* SEARCH\r\n${tag} OK SEARCH\r\n`);
        else if (/^LOGOUT\b/iu.test(command)) { socket.write(`* BYE\r\n${tag} OK LOGOUT\r\n`); socket.end(); }
        else socket.write(`${tag} OK\r\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake IMAP did not bind");
  return { server, port: address.port };
}

test("mail integration refuses a baseline failure before Review authorize can consume a permit", async () => {
  const integration = createMailIntegration({ host: "127.0.0.1", port: 1, password: "synthetic-password", accounts: [{ address: "lin@exhibit.test" }], channel: "greenmail", recoveryFile: join(tmpdir(), "mail-recovery-failure.json"), recoveryKey: "protected-test-key" });
  const result = await integration.prepare({ task: { taskId: "task-mail-integration" }, step: { id: "operation-mail-integration" }, evidence });
  assert.equal(result.prepared, false);
  assert.match(result.reason ?? "", /MAILBOX_BASELINE_UNAVAILABLE/u);
});

test("mail integration recognizes Chinese mail fields and rejects incomplete expectations", async () => {
  const integration = createMailIntegration({ host: "127.0.0.1", port: 1, password: "synthetic-password", accounts: [{ address: "lin@exhibit.test" }], channel: "greenmail" });
  const result = await integration.prepare({
    task: { taskId: "task-mail-integration" },
    step: { id: "operation-mail-integration" },
    evidence: { fields: [{ key: "收件人", value: ["lin@exhibit.test"] }, { key: "主题", value: "中文主题" }] },
  });
  assert.equal(result.prepared, false);
  assert.equal(result.reason, "MAILBOX_EXPECTATION_INCOMPLETE");
});

test("mail integration recognizes Roundcube's unnamed recipient combobox", async () => {
  const integration = createMailIntegration({ host: "127.0.0.1", port: 1, password: "synthetic-password", accounts: [{ address: "lin@exhibit.test" }], channel: "greenmail", recoveryFile: join(tmpdir(), "mail-recovery-combobox.json"), recoveryKey: "protected-test-key" });
  const result = await integration.prepare({
    task: { taskId: "task-roundcube-combobox" },
    step: { id: "operation-roundcube-combobox" },
    evidence: { fields: [{ key: "control:43", label: "combobox", value: "lin@exhibit.test" }, { key: "control:45", label: "主题", value: "subject" }, { key: "control:46", label: "邮件正文", value: "body" }] },
  });
  assert.equal(result.prepared, false);
  assert.match(result.reason ?? "", /MAILBOX_BASELINE_UNAVAILABLE/u);
});

test("ordinary non-mail forms do not require a mailbox baseline", async () => {
  const integration = createMailIntegration({ host: "127.0.0.1", port: 1, password: "synthetic-password", accounts: [{ address: "lin@exhibit.test" }], channel: "greenmail" });
  const result = await integration.prepare({ task: { taskId: "task-form" }, step: { id: "operation-form" }, evidence: { fields: [{ key: "name", value: "Ada" }] } });
  assert.equal(result.prepared, true);
});

test("mail expectation recovery persists encrypted business values and reloads only for verification", async () => {
  const fake = await fakeImap();
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-mail-recovery-"));
  const recoveryFile = join(directory, "mail-recovery.json");
  const config = { host: "127.0.0.1", port: fake.port, password: "synthetic-password", accounts: [{ address: "lin@exhibit.test" }], channel: "greenmail" as const, recoveryFile, recoveryKey: "protected-test-key" };
  try {
    const first = createMailIntegration(config);
    const prepared = await first.prepare({ task: { taskId: "task-recovery" }, step: { id: "operation-recovery" }, evidence });
    assert.equal(prepared.prepared, true);
    const stored = readFileSync(recoveryFile, "utf8");
    assert.equal(stored.includes("中文正文"), false);
    assert.equal(stored.includes("secret-token"), false);
    assert.equal(stored.includes("UIDVALIDITY"), false);

    const restarted = createMailIntegration(config);
    const result = await restarted.reader.read({ task: { taskId: "task-recovery" }, proposal: { action: { steps: [{ id: "operation-recovery" }] } }, execution: {} });
    assert.equal(result.expected.fields.find((field) => field.key === "body")?.value, "中文正文");
    assert.equal(result.evidence?.completeness.complete, false, "no new message is unknown, never a resend");
  } finally {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
