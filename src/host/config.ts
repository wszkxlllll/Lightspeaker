import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createSecureEntry, type SecureEntry } from "./secure-entry.js";

export interface HostConfig {
  /** Host backend registry key. Defaults to the explicitly built-in Edge path. */
  backend?: string;
  host: string;
  port: number;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  /** Optional redacted JSONL usage sink; it never contains prompts or keys. */
  modelUsageFile?: string;
  /** Optional redacted Host-agent trace with request/response timing metadata. */
  agentTraceFile?: string;
  envFile?: string;
  dataDir: string;
  browserMode: "headless" | "visible";
  /** Explicit opt-in for isolated synthetic login fields; defaults off. */
  allowSensitiveFields?: boolean;
  /** Optional self-owned managed-browser profile, used for a pre-authenticated isolated session. */
  browserProfileRoot?: string;
  maxTurns: number;
  openBrowser: boolean;
  checkOnly: boolean;
  approvedOrigins: readonly string[];
  phoneAllowedOrigins?: readonly string[];
  browserUrl?: string;
  /** Explicit loopback browser-level CDP websocket for remote-cdp. */
  browserCdpEndpoint?: string;
  phoneOrigin: string;
  allowCommit: boolean;
  secureEntry?: SecureEntry;
  mailbox?: { host: string; port: number; username?: string; password: string; mailbox?: string; channel?: "greenmail" | "roundcube" | "mailbox"; accounts?: readonly string[] };
}
const allowedEnvKeys = new Set([
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "LIGHTSPEAKER_MODEL_USAGE_FILE",
  "LIGHTSPEAKER_AGENT_TRACE_FILE",
  "LIGHTSPEAKER_MODEL",
  "LIGHTSPEAKER_BACKEND",
  "LIGHTSPEAKER_PORT",
  "LIGHTSPEAKER_HOST",
  "LIGHTSPEAKER_DATA_DIR",
  "LIGHTSPEAKER_APPROVED_ORIGINS",
  "LIGHTSPEAKER_PHONE_ALLOWED_ORIGINS",
  "LIGHTSPEAKER_ALLOW_COMMIT",
  "LIGHTSPEAKER_BROWSER_URL",
  "LIGHTSPEAKER_BROWSER_CDP_ENDPOINT",
  "LIGHTSPEAKER_BROWSER_PROFILE_ROOT",
  "LIGHTSPEAKER_ALLOW_SENSITIVE_FIELDS",
  "LIGHTSPEAKER_PHONE_ORIGIN",
  "LIGHTSPEAKER_PHONE_MODE",
  "LIGHTSPEAKER_BIND_HOST",
  "LIGHTSPEAKER_TLS_CERT",
  "LIGHTSPEAKER_TLS_KEY",
  "LIGHTSPEAKER_TLS_CA",
  "LIGHTSPEAKER_MAIL_IMAP_HOST",
  "LIGHTSPEAKER_MAIL_IMAP_PORT",
  "LIGHTSPEAKER_MAIL_USERNAME",
  "LIGHTSPEAKER_MAIL_PASSWORD",
  "LIGHTSPEAKER_MAIL_MAILBOX",
  "LIGHTSPEAKER_MAIL_CHANNEL",
  "LIGHTSPEAKER_MAIL_ACCOUNTS",
  "MAIL_LAB_PASSWORD",
  "MAIL_LAB_IMAP_PORT",
]);

/**
 * Read only the explicitly requested provider settings.  In particular, the
 * product never copies a complete .env into a child process, static page or
 * diagnostic output.
 */
export function loadHostConfig(args: readonly string[], cwd = process.cwd()): HostConfig {
  const values = parseArgs(args);
  const envValues = values.envFile ? readSelectedEnv(values.envFile) : {};
  const env = (key: string): string | undefined => values[key] ?? envValues[key] ?? process.env[key];
  const configuredBackend = env("LIGHTSPEAKER_BACKEND");
  const backend = (configuredBackend ?? "edge").trim().toLowerCase();
  if (!backend) throw new Error("LIGHTSPEAKER_BACKEND must not be empty");
  const portValue = env("LIGHTSPEAKER_PORT") ?? "4780";
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid --port/LIGHTSPEAKER_PORT");
  const dataDir = path.resolve(cwd, env("LIGHTSPEAKER_DATA_DIR") ?? "acceptance-data");
  const approvedOrigins = (env("LIGHTSPEAKER_APPROVED_ORIGINS") ?? values["approved-origin"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const phoneAllowedOrigins = (env("LIGHTSPEAKER_PHONE_ALLOWED_ORIGINS") ?? values["phone-allowed-origin"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const bindHost = env("LIGHTSPEAKER_BIND_HOST") ?? env("LIGHTSPEAKER_HOST") ?? "127.0.0.1";
  const phoneMode = (env("LIGHTSPEAKER_PHONE_MODE") ?? "loopback") as "loopback" | "lan-https";
  const secureEntry = createSecureEntry({
    mode: phoneMode,
    port,
    bindHost,
    publicOrigin: env("LIGHTSPEAKER_PHONE_ORIGIN") ?? `${phoneMode === "lan-https" ? "https" : "http"}://${bindHost}:${port}`,
    allowedOrigins: phoneAllowedOrigins,
    ...((env("LIGHTSPEAKER_TLS_CERT") && env("LIGHTSPEAKER_TLS_KEY")) ? { tls: { certPath: env("LIGHTSPEAKER_TLS_CERT")!, keyPath: env("LIGHTSPEAKER_TLS_KEY")!, ...(env("LIGHTSPEAKER_TLS_CA") ? { caPath: env("LIGHTSPEAKER_TLS_CA") } : {}) } } : {}),
  });
  const mailboxPassword = env("LIGHTSPEAKER_MAIL_PASSWORD") ?? env("MAIL_LAB_PASSWORD");
  const mailboxPortValue = env("LIGHTSPEAKER_MAIL_IMAP_PORT") ?? env("MAIL_LAB_IMAP_PORT");
  const mailboxPort = mailboxPortValue === undefined ? undefined : Number(mailboxPortValue);
  const mailboxAccounts = (env("LIGHTSPEAKER_MAIL_ACCOUNTS") ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const mailbox = mailboxPassword && mailboxPort !== undefined && Number.isInteger(mailboxPort) && mailboxPort > 0 && mailboxPort <= 65_535
    ? { host: env("LIGHTSPEAKER_MAIL_IMAP_HOST") ?? "127.0.0.1", port: mailboxPort, password: mailboxPassword, ...(env("LIGHTSPEAKER_MAIL_USERNAME") ? { username: env("LIGHTSPEAKER_MAIL_USERNAME") } : {}), ...(env("LIGHTSPEAKER_MAIL_MAILBOX") ? { mailbox: env("LIGHTSPEAKER_MAIL_MAILBOX") } : {}), channel: (env("LIGHTSPEAKER_MAIL_CHANNEL") ?? "greenmail") as "greenmail" | "roundcube" | "mailbox", ...(mailboxAccounts.length ? { accounts: mailboxAccounts } : {}) }
    : undefined;
  return {
    backend,
    host: env("LIGHTSPEAKER_HOST") ?? "127.0.0.1",
    port,
    model: env("LIGHTSPEAKER_MODEL") ?? "gpt-6.1-terra",
    apiKey: env("OPENAI_API_KEY"),
    baseUrl: env("OPENAI_BASE_URL"),
    modelUsageFile: env("LIGHTSPEAKER_MODEL_USAGE_FILE") ? path.resolve(env("LIGHTSPEAKER_MODEL_USAGE_FILE")!) : undefined,
    agentTraceFile: env("LIGHTSPEAKER_AGENT_TRACE_FILE") ? path.resolve(env("LIGHTSPEAKER_AGENT_TRACE_FILE")!) : undefined,
    envFile: values.envFile,
    dataDir,
    browserMode: values.visible === "true" ? "visible" : "headless",
    allowSensitiveFields: values["allow-sensitive-fields"] === "true" || env("LIGHTSPEAKER_ALLOW_SENSITIVE_FIELDS") === "true",
    browserProfileRoot: env("LIGHTSPEAKER_BROWSER_PROFILE_ROOT") ? path.resolve(env("LIGHTSPEAKER_BROWSER_PROFILE_ROOT")!) : values["browser-profile-root"] ? path.resolve(values["browser-profile-root"]) : undefined,
    maxTurns: Number(values.maxTurns ?? "80"),
    openBrowser: values.open === "true",
    checkOnly: values.check === "true",
    approvedOrigins,
    phoneAllowedOrigins,
    allowCommit: values["allow-commit"] === "true" || env("LIGHTSPEAKER_ALLOW_COMMIT") === "true",
    browserUrl: env("LIGHTSPEAKER_BROWSER_URL") ?? values["browser-url"],
    ...(env("LIGHTSPEAKER_BROWSER_CDP_ENDPOINT") ? { browserCdpEndpoint: env("LIGHTSPEAKER_BROWSER_CDP_ENDPOINT") } : {}),
    phoneOrigin: secureEntry.origin,
    secureEntry,
    mailbox,
  };
}

export function parseArgs(args: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const item = args[i];
    if (!item.startsWith("--")) throw new Error(`Unexpected argument: ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) {
      values[item.slice(2, equal)] = item.slice(equal + 1);
      continue;
    }
    const name = item.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) values[name] = "true";
    else {
      values[name] = next;
      i += 1;
    }
  }
  if (values.port !== undefined) values.LIGHTSPEAKER_PORT = values.port;
  if (values.host !== undefined) values.LIGHTSPEAKER_HOST = values.host;
  if (values.model !== undefined) values.LIGHTSPEAKER_MODEL = values.model;
  if (values.backend !== undefined) values.LIGHTSPEAKER_BACKEND = values.backend;
  if (values["model-usage-file"] !== undefined) values.LIGHTSPEAKER_MODEL_USAGE_FILE = values["model-usage-file"];
  if (values["agent-trace-file"] !== undefined) values.LIGHTSPEAKER_AGENT_TRACE_FILE = values["agent-trace-file"];
  if (values["data-dir"] !== undefined) values.LIGHTSPEAKER_DATA_DIR = values["data-dir"];
  if (values["approved-origin"] !== undefined) values["approved-origin"] = values["approved-origin"];
  if (values["phone-allowed-origin"] !== undefined) values.LIGHTSPEAKER_PHONE_ALLOWED_ORIGINS = values["phone-allowed-origin"];
  if (values["browser-url"] !== undefined) values["browser-url"] = values["browser-url"];
  if (values["browser-cdp-endpoint"] !== undefined) values.LIGHTSPEAKER_BROWSER_CDP_ENDPOINT = values["browser-cdp-endpoint"];
  if (values["browser-profile-root"] !== undefined) values["browser-profile-root"] = values["browser-profile-root"];
  if (values["allow-sensitive-fields"] !== undefined) values["allow-sensitive-fields"] = values["allow-sensitive-fields"];
  if (values["phone-origin"] !== undefined) values.LIGHTSPEAKER_PHONE_ORIGIN = values["phone-origin"];
  if (values["phone-mode"] !== undefined) values.LIGHTSPEAKER_PHONE_MODE = values["phone-mode"];
  if (values["bind-host"] !== undefined) values.LIGHTSPEAKER_BIND_HOST = values["bind-host"];
  if (values["tls-cert"] !== undefined) values.LIGHTSPEAKER_TLS_CERT = path.resolve(values["tls-cert"]);
  if (values["tls-key"] !== undefined) values.LIGHTSPEAKER_TLS_KEY = path.resolve(values["tls-key"]);
  if (values["tls-ca"] !== undefined) values.LIGHTSPEAKER_TLS_CA = path.resolve(values["tls-ca"]);
  if (values["env-file"] !== undefined) values.envFile = path.resolve(values["env-file"]);
  if (values["max-turns"] !== undefined) values.maxTurns = values["max-turns"];
  if (values.visible === "true") values.visible = "true";
  if (values.open === undefined && values["no-open"] === "true") values.open = "false";
  if (values.check === "true") values.check = "true";
  return values;
}

function readSelectedEnv(file: string): Record<string, string> {
  const resolved = path.resolve(file);
  if (!existsSync(resolved)) throw new Error(`Env file not found: ${resolved}`);
  const selected: Record<string, string> = {};
  const text = readFileSync(resolved, "utf8");
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!match || !allowedEnvKeys.has(match[1])) continue;
    const value = stripQuotes(match[2]);
    if (value) selected[match[1]] = value;
  }
  return selected;
}

function stripQuotes(value: string): string {
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}
