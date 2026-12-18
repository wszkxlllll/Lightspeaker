#!/usr/bin/env node

/**
 * Test-only local SMTP seed for the isolated mail lab. It creates one incoming
 * notification before a formal Host task; it never calls the model or browser.
 * The recipient and sender are restricted to the synthetic exhibit.test lab.
 */

import net from "node:net";

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const host = String(args.host ?? "127.0.0.1");
  const port = Number(args.port ?? process.env.MAIL_LAB_SMTP_PORT ?? 15225);
  const from = String(args.from ?? "lin@exhibit.test").trim().toLowerCase();
  const to = String(args.to ?? "sender@exhibit.test").trim().toLowerCase();
  const subject = String(args.subject ?? "Synthetic isolated notice").trim();
  const body = String(args.body ?? "This is a local notification for the model to read through the formal Host.").trim();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") fail("mail preseed accepts only a loopback SMTP host");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail("SMTP port is invalid");
  for (const address of [from, to]) if (!/^[^@\s]+@exhibit\.test$/u.test(address)) fail("sender and recipient must be synthetic exhibit.test accounts");
  if (!subject || !body) fail("subject and body must be non-empty");

  const socket = net.connect({ host, port });
  const reader = new SmtpReader(socket);
  try {
    await reader.expect(220);
    await reader.command(`EHLO lightspeaker-preseed`, 250);
    await reader.command(`MAIL FROM:<${from}>`, 250);
    await reader.command(`RCPT TO:<${to}>`, 250);
    await reader.command("DATA", 354);
    reader.writeData(message({ from, to, subject, body }));
    await reader.expect(250);
    await reader.command("QUIT", 221);
    console.log(JSON.stringify({ seeded: true, channel: "loopback-smtp", from, to, subject, bodyChars: body.length }));
  } finally {
    socket.destroy();
  }
}

function message(values) {
  return [
    `From: ${values.from}`,
    `To: ${values.to}`,
    `Subject: ${values.subject}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    values.body.replace(/\r?\n/gu, "\r\n"),
    ".",
    "",
  ].join("\r\n");
}

class SmtpReader {
  #buffer = "";
  #waiters = [];
  constructor(socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => this.#onData(chunk));
  }
  command(command, code) {
    this.socket.write(`${command}\r\n`);
    return this.expect(code);
  }
  writeData(data) {
    this.socket.write(data);
  }
  async expect(code) {
    const lines = [];
    while (true) {
      const line = await this.#line();
      lines.push(line);
      if (/^\d{3} /u.test(line)) break;
    }
    const actual = Number(lines.at(-1)?.slice(0, 3));
    if (actual !== code) fail(`SMTP returned ${actual} while expecting ${code}`);
    return lines;
  }
  #line() {
    const existing = this.#takeLine();
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }
  #takeLine() {
    const index = this.#buffer.indexOf("\n");
    if (index < 0) return undefined;
    const line = this.#buffer.slice(0, index).replace(/\r$/u, "");
    this.#buffer = this.#buffer.slice(index + 1);
    return line;
  }
  #onData(chunk) {
    this.#buffer += chunk;
    while (this.#waiters.length) {
      const line = this.#takeLine();
      if (line === undefined) return;
      this.#waiters.shift().resolve(line);
    }
  }
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`Unexpected argument: ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) result[item.slice(2, equal)] = item.slice(equal + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) result[item.slice(2)] = argv[++index];
    else result[item.slice(2)] = true;
  }
  return result;
}

function fail(message) {
  throw new Error(`mail-preseed: ${message}`);
}

await run();
