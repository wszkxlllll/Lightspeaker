#!/usr/bin/env node
// One-shot read-only IMAP inspection for the controlled synthetic approval run.
// It never opens SMTP and prints only the synthetic message fields.
import net from "node:net";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const port = Number(process.env.MAIL_APPROVAL_IMAP_PORT ?? "15443");
const password = process.env.MAIL_LAB_PASSWORD;
if (!password) throw new Error("MAIL_LAB_PASSWORD is required");

class ImapSession {
  constructor(socket) { this.socket = socket; this.buffer = Buffer.alloc(0); this.counter = 0; this.waiters = []; socket.on("data", (chunk) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.flush(); }); }
  static async connect(portNumber) {
    const socket = net.connect(portNumber, "127.0.0.1");
    const session = new ImapSession(socket);
    await session.readUntilText(/^\* OK\b/mu, 5000);
    return session;
  }
  command(line) {
    const tag = `A${String(++this.counter).padStart(3, "0")}`;
    this.socket.write(`${tag} ${line}\r\n`);
    return this.readUntilText(new RegExp(`(?:^|\\r\\n)${tag} `, "u")).then((data) => {
      if (!new RegExp(`(?:^|\\r\\n)${tag} OK\\b`, "u").test(data.toString("utf8"))) throw new Error(`IMAP command failed: ${line}`);
      return data;
    });
  }
  readUntilText(pattern, timeout = 5000) {
    return new Promise((resolve, reject) => {
      const waiter = { pattern, resolve, reject, timer: setTimeout(() => { this.waiters = this.waiters.filter((item) => item !== waiter); reject(new Error("IMAP timeout")); }, timeout) };
      this.waiters.push(waiter);
      this.flush();
    });
  }
  flush() {
    for (const waiter of [...this.waiters]) {
      if (!waiter.pattern.test(this.buffer.toString("utf8"))) continue;
      clearTimeout(waiter.timer);
      this.waiters = this.waiters.filter((item) => item !== waiter);
      const data = this.buffer;
      this.buffer = Buffer.alloc(0);
      waiter.resolve(data);
    }
  }
  close() { this.socket.destroy(); }
}

function imapQuote(value) { return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`; }
function extractLiterals(buffer) {
  const output = [];
  const marker = /\{(\d+)\}\r\n/gu;
  const text = buffer.toString("latin1");
  let match;
  while ((match = marker.exec(text)) !== null) {
    const length = Number(match[1]);
    const start = match.index + match[0].length;
    output.push(Buffer.from(text.slice(start, start + length), "latin1"));
  }
  return output;
}
function parseMessage(raw) {
  const separator = raw.indexOf(Buffer.from("\r\n\r\n"));
  const headerText = (separator < 0 ? raw : raw.subarray(0, separator)).toString("utf8");
  const body = (separator < 0 ? Buffer.alloc(0) : raw.subarray(separator + 4)).toString("utf8").replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").replace(/\n+$/u, "");
  const unfolded = headerText.replace(/\r\n[ \t]+/gu, " ");
  const header = (name) => unfolded.match(new RegExp(`^${name}:\\s*(.*)$`, "imu"))?.[1]?.trim() ?? "";
  return { to: header("To").toLowerCase(), subject: decodeHeader(header("Subject")), body };
}
function decodeHeader(value) {
  const joined = value.replace(/\?=\s+(?==\?)/gu, "?=");
  return joined.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/gu, (_match, charset, encoding, payload) => {
    const bytes = encoding.toLowerCase() === "b"
      ? Buffer.from(payload, "base64")
      : Buffer.from(payload.replace(/_/gu, " ").replace(/=([0-9A-F]{2})/giu, (_hex, pair) => String.fromCharCode(Number.parseInt(pair, 16))), "binary");
    return bytes.toString(String(charset).toLowerCase().replace(/[-_]/gu, "") === "utf8" ? "utf8" : "latin1");
  });
}

const mailboxes = {};
for (const recipient of ["lin@exhibit.test", "chen@exhibit.test"]) {
  const session = await ImapSession.connect(port);
  try {
    await session.command(`LOGIN ${imapQuote(recipient)} ${imapQuote(password)}`);
    await session.command("SELECT INBOX");
    const search = await session.command("UID SEARCH ALL");
    const searchLine = search.toString("utf8").match(/\* SEARCH([^\r\n]*)/u)?.[1]?.trim() ?? "";
    const messages = [];
    for (const uid of (searchLine ? searchLine.split(/\s+/u).filter(Boolean) : [])) {
      const fetched = await session.command(`UID FETCH ${uid} BODY.PEEK[]`);
      messages.push(...extractLiterals(fetched).map(parseMessage));
    }
    mailboxes[recipient] = { total: messages.length, messages };
  } finally {
    session.close();
  }
}
const dataDir = process.env.MAIL_APPROVAL_DATA_DIR;
const durable = dataDir === undefined ? {} : (() => {
  const db = new DatabaseSync(`${dataDir.replace(/[\\/]+$/u, "")}/state.sqlite`, { readOnly: true });
  const result = {
    intents: db.prepare("SELECT operation_id, approval_id, task_id, attempt FROM write_intents").all(),
    operations: db.prepare("SELECT operation_id, task_id, status, attempt FROM operations").all(),
  };
  db.close();
  return result;
})();
const output = { loopbackOnly: true, mailboxes, durable };
const evidencePath = process.env.MAIL_APPROVAL_IMAP_EVIDENCE_PATH;
if (evidencePath) writeFileSync(evidencePath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(JSON.stringify(output));
