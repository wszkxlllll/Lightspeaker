import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createSecureEntry, type SecureEntry } from "./secure-entry.js";

export type HostE2bInitialApplication = "google-chrome" | "firefox" | "libreoffice" | "libreoffice-writer" | "libreoffice-calc" | "libreoffice-impress";

export interface HostConfig {
  /** Host backend registry key. Defaults to the explicitly built-in Edge path. */
  backend?: string;
  /** Allow the runtime to select a backend from the task when explicitly enabled. */
  autoStartBackend?: boolean;
  /** Allow the browser backend to use its public-web policy when explicitly enabled. */
  publicWeb?: boolean;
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
  /** Optional exhibition-only soft upper bound for one pure model request. */
  modelSoftDeadlineMs?: number;
  openBrowser: boolean;
  checkOnly: boolean;
  approvedOrigins: readonly string[];
  phoneAllowedOrigins?: readonly string[];
  browserUrl?: string;
  /** Explicit loopback browser-level CDP websocket for remote-cdp. */
  browserCdpEndpoint?: string;
  /** Optional local CUA driver socket.  The driver owns the actual process. */
  cuaSocket?: string;
  /** Optional local CUA driver executable selected by the operator. */
  cuaDriverPath?: string;
  /** Absolute path to the matching CUA SDK entry point. */
  cuaSdkEntryPath?: string;
  cuaTargetPid?: number;
  cuaTargetWindowId?: number;
  cuaTargetDisplayName?: string;
  cuaDesktopMode?: boolean;
  /** One explicit user grant for coordinate-only CUA input in this run. */
  cuaAllowCoordinateInput?: boolean;
  /** E2B credentials are read-only configuration and are never logged or sent to the phone. */
  e2bApiKey?: string;
  /** Redacted capability flag used by the phone bootstrap; never contains the key. */
  e2bConfigured?: boolean;
  e2bTemplate?: string;
  e2bSandboxTimeoutMs?: number;
  e2bOperationTimeoutMs?: number;
  e2bResolution?: readonly [number, number];
  /** Optional Host-only allowlisted application initialized before first observe. */
  e2bInitialApplication?: HostE2bInitialApplication;
  /** Explicit per-run grant for screenshot-bound E2B coordinate clicks. */
  e2bAllowCoordinateInput?: boolean;
  /** Optional package/module override, normally `@e2b/desktop`. */
  e2bModulePath?: string;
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
  "LIGHTSPEAKER_MODEL_SOFT_DEADLINE_MS",
  "LIGHTSPEAKER_BACKEND",
  "LIGHTSPEAKER_AUTO_START_BACKEND",
  "LIGHTSPEAKER_PUBLIC_WEB",
  "LIGHTSPEAKER_PORT",
  "LIGHTSPEAKER_HOST",
  "LIGHTSPEAKER_DATA_DIR",
  "LIGHTSPEAKER_APPROVED_ORIGINS",
  "LIGHTSPEAKER_PHONE_ALLOWED_ORIGINS",
  "LIGHTSPEAKER_ALLOW_COMMIT",
  "LIGHTSPEAKER_BROWSER_URL",
  "LIGHTSPEAKER_BROWSER_CDP_ENDPOINT",
  "LIGHTSPEAKER_BROWSER_PROFILE_ROOT",
  "LIGHTSPEAKER_CUA_SOCKET",
  "LIGHTSPEAKER_CUA_DRIVER_PATH",
  "LIGHTSPEAKER_CUA_SDK_ENTRY",
  "LIGHTSPEAKER_CUA_TARGET_PID",
  "LIGHTSPEAKER_CUA_TARGET_WINDOW_ID",
  "LIGHTSPEAKER_CUA_TARGET_NAME",
  "LIGHTSPEAKER_CUA_DESKTOP_MODE",
  "LIGHTSPEAKER_CUA_ALLOW_COORDINATE_INPUT",
  "E2B_API_KEY",
  "LIGHTSPEAKER_E2B_TEMPLATE",
  "LIGHTSPEAKER_E2B_SANDBOX_TIMEOUT_MS",
  "LIGHTSPEAKER_E2B_OPERATION_TIMEOUT_MS",
  "LIGHTSPEAKER_E2B_RESOLUTION",
  "LIGHTSPEAKER_E2B_INITIAL_APPLICATION",
  "LIGHTSPEAKER_E2B_ALLOW_COORDINATE_INPUT",
  "LIGHTSPEAKER_E2B_MODULE",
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
const openAiKeySelectorEnv = "LIGHTSPEAKER_OPENAI_KEY_NAME";
const openAiKeyNamePattern = /^OPENAI_API_KEY(?:\d+)?$/u;

/**
 * Read only the explicitly requested provider settings.  In particular, the
 * product never copies a complete .env into a child process, static page or
 * diagnostic output.
 */
export function loadHostConfig(args: readonly string[], cwd = process.cwd()): HostConfig {
  const values = parseArgs(args);
  const selectedOpenAiKeyName = selectOpenAiKeyName(process.env[openAiKeySelectorEnv]);
  if (selectedOpenAiKeyName !== undefined && values.envFile === undefined) {
    throw new Error(`${openAiKeySelectorEnv} requires --env-file so the selected key stays scoped to that file`);
  }
  const envValues = values.envFile ? readSelectedEnv(values.envFile, selectedOpenAiKeyName) : {};
  const env = (key: string): string | undefined => values[key] ?? envValues[key] ?? process.env[key];
  const configuredBackend = env("LIGHTSPEAKER_BACKEND");
  const backend = (configuredBackend ?? "edge").trim().toLowerCase();
  if (!backend) throw new Error("LIGHTSPEAKER_BACKEND must not be empty");
  const autoStartBackend = parseOptionalBoolean(env("LIGHTSPEAKER_AUTO_START_BACKEND"), "LIGHTSPEAKER_AUTO_START_BACKEND");
  const publicWeb = parseOptionalBoolean(env("LIGHTSPEAKER_PUBLIC_WEB"), "LIGHTSPEAKER_PUBLIC_WEB");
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
  const phoneMode = (env("LIGHTSPEAKER_PHONE_MODE") ?? "loopback") as "loopback" | "lan-https" | "public-reverse";
  const secureEntry = createSecureEntry({
    mode: phoneMode,
    port,
    bindHost,
    publicOrigin: env("LIGHTSPEAKER_PHONE_ORIGIN") ?? `${phoneMode === "lan-https" || phoneMode === "public-reverse" ? "https" : "http"}://${bindHost}:${port}`,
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
    ...(autoStartBackend === undefined ? {} : { autoStartBackend }),
    ...(publicWeb === undefined ? {} : { publicWeb }),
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
    ...(parseOptionalBoundedInteger(env("LIGHTSPEAKER_MODEL_SOFT_DEADLINE_MS"), 5_000, 600_000, "model soft deadline") === undefined ? {} : { modelSoftDeadlineMs: parseOptionalBoundedInteger(env("LIGHTSPEAKER_MODEL_SOFT_DEADLINE_MS"), 5_000, 600_000, "model soft deadline") }),
    openBrowser: values.open === "true",
    checkOnly: values.check === "true",
    approvedOrigins,
    phoneAllowedOrigins,
    allowCommit: values["allow-commit"] === "true" || env("LIGHTSPEAKER_ALLOW_COMMIT") === "true",
    browserUrl: env("LIGHTSPEAKER_BROWSER_URL") ?? values["browser-url"],
    ...(env("LIGHTSPEAKER_BROWSER_CDP_ENDPOINT") ? { browserCdpEndpoint: env("LIGHTSPEAKER_BROWSER_CDP_ENDPOINT") } : {}),
    ...(env("LIGHTSPEAKER_CUA_SOCKET") ? { cuaSocket: env("LIGHTSPEAKER_CUA_SOCKET") } : {}),
    ...(env("LIGHTSPEAKER_CUA_DRIVER_PATH") ? { cuaDriverPath: path.resolve(env("LIGHTSPEAKER_CUA_DRIVER_PATH")!) } : {}),
    ...(env("LIGHTSPEAKER_CUA_SDK_ENTRY") ? { cuaSdkEntryPath: path.resolve(env("LIGHTSPEAKER_CUA_SDK_ENTRY")!) } : {}),
    ...(parseOptionalPositiveInteger(env("LIGHTSPEAKER_CUA_TARGET_PID"), "CUA target PID") === undefined ? {} : { cuaTargetPid: parseOptionalPositiveInteger(env("LIGHTSPEAKER_CUA_TARGET_PID"), "CUA target PID") }),
    ...(parseOptionalPositiveInteger(env("LIGHTSPEAKER_CUA_TARGET_WINDOW_ID"), "CUA target window id") === undefined ? {} : { cuaTargetWindowId: parseOptionalPositiveInteger(env("LIGHTSPEAKER_CUA_TARGET_WINDOW_ID"), "CUA target window id") }),
    ...(env("LIGHTSPEAKER_CUA_TARGET_NAME") ? { cuaTargetDisplayName: env("LIGHTSPEAKER_CUA_TARGET_NAME") } : {}),
    cuaDesktopMode: env("LIGHTSPEAKER_CUA_DESKTOP_MODE") === "true" || backend === "cua",
    ...(env("LIGHTSPEAKER_CUA_ALLOW_COORDINATE_INPUT") === undefined ? {} : { cuaAllowCoordinateInput: env("LIGHTSPEAKER_CUA_ALLOW_COORDINATE_INPUT") === "true" }),
    ...(env("E2B_API_KEY") ? { e2bApiKey: env("E2B_API_KEY"), e2bConfigured: true } : {}),
    ...(env("LIGHTSPEAKER_E2B_TEMPLATE") ? { e2bTemplate: env("LIGHTSPEAKER_E2B_TEMPLATE") } : {}),
    ...(parseOptionalBoundedInteger(env("LIGHTSPEAKER_E2B_SANDBOX_TIMEOUT_MS"), 1_000, 3_600_000) === undefined ? {} : { e2bSandboxTimeoutMs: parseOptionalBoundedInteger(env("LIGHTSPEAKER_E2B_SANDBOX_TIMEOUT_MS"), 1_000, 3_600_000) }),
    ...(parseOptionalBoundedInteger(env("LIGHTSPEAKER_E2B_OPERATION_TIMEOUT_MS"), 100, 600_000) === undefined ? {} : { e2bOperationTimeoutMs: parseOptionalBoundedInteger(env("LIGHTSPEAKER_E2B_OPERATION_TIMEOUT_MS"), 100, 600_000) }),
    ...(parseResolution(env("LIGHTSPEAKER_E2B_RESOLUTION")) === undefined ? {} : { e2bResolution: parseResolution(env("LIGHTSPEAKER_E2B_RESOLUTION")) }),
    ...(parseE2bInitialApplication(env("LIGHTSPEAKER_E2B_INITIAL_APPLICATION")) === undefined ? {} : { e2bInitialApplication: parseE2bInitialApplication(env("LIGHTSPEAKER_E2B_INITIAL_APPLICATION")) }),
    ...(env("LIGHTSPEAKER_E2B_ALLOW_COORDINATE_INPUT") === undefined ? {} : { e2bAllowCoordinateInput: env("LIGHTSPEAKER_E2B_ALLOW_COORDINATE_INPUT") === "true" }),
    ...(env("LIGHTSPEAKER_E2B_MODULE") ? { e2bModulePath: env("LIGHTSPEAKER_E2B_MODULE") } : {}),
    // The phone-facing origin includes the fixed public-reverse path prefix;
    // keeping only URL.origin here would make pairing links lose the mounted
    // `/lightspeaker-phone/` route even though SecureEntry validates it.
    phoneOrigin: secureEntry.pairingOrigin(),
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
  if (values["auto-start-backend"] !== undefined) values.LIGHTSPEAKER_AUTO_START_BACKEND = values["auto-start-backend"];
  if (values["public-web"] !== undefined) values.LIGHTSPEAKER_PUBLIC_WEB = values["public-web"];
  if (values["model-usage-file"] !== undefined) values.LIGHTSPEAKER_MODEL_USAGE_FILE = values["model-usage-file"];
  if (values["model-soft-deadline-ms"] !== undefined) values.LIGHTSPEAKER_MODEL_SOFT_DEADLINE_MS = values["model-soft-deadline-ms"];
  if (values["agent-trace-file"] !== undefined) values.LIGHTSPEAKER_AGENT_TRACE_FILE = values["agent-trace-file"];
  if (values["cua-desktop-mode"] !== undefined) values.LIGHTSPEAKER_CUA_DESKTOP_MODE = values["cua-desktop-mode"];
  if (values["data-dir"] !== undefined) values.LIGHTSPEAKER_DATA_DIR = values["data-dir"];
  if (values["approved-origin"] !== undefined) values["approved-origin"] = values["approved-origin"];
  if (values["phone-allowed-origin"] !== undefined) values.LIGHTSPEAKER_PHONE_ALLOWED_ORIGINS = values["phone-allowed-origin"];
  if (values["browser-url"] !== undefined) values["browser-url"] = values["browser-url"];
  if (values["browser-cdp-endpoint"] !== undefined) values.LIGHTSPEAKER_BROWSER_CDP_ENDPOINT = values["browser-cdp-endpoint"];
  if (values["cua-socket"] !== undefined) values.LIGHTSPEAKER_CUA_SOCKET = values["cua-socket"];
  if (values["cua-driver-path"] !== undefined) values.LIGHTSPEAKER_CUA_DRIVER_PATH = values["cua-driver-path"];
  if (values["cua-sdk-entry"] !== undefined) values.LIGHTSPEAKER_CUA_SDK_ENTRY = values["cua-sdk-entry"];
  if (values["cua-pid"] !== undefined) values.LIGHTSPEAKER_CUA_TARGET_PID = values["cua-pid"];
  if (values["cua-window-id"] !== undefined) values.LIGHTSPEAKER_CUA_TARGET_WINDOW_ID = values["cua-window-id"];
  if (values["cua-target-name"] !== undefined) values.LIGHTSPEAKER_CUA_TARGET_NAME = values["cua-target-name"];
  if (values["cua-allow-coordinate"] !== undefined) values.LIGHTSPEAKER_CUA_ALLOW_COORDINATE_INPUT = values["cua-allow-coordinate"];
  if (values["e2b-api-key"] !== undefined) values.E2B_API_KEY = values["e2b-api-key"];
  if (values["e2b-template"] !== undefined) values.LIGHTSPEAKER_E2B_TEMPLATE = values["e2b-template"];
  if (values["e2b-sandbox-timeout-ms"] !== undefined) values.LIGHTSPEAKER_E2B_SANDBOX_TIMEOUT_MS = values["e2b-sandbox-timeout-ms"];
  if (values["e2b-operation-timeout-ms"] !== undefined) values.LIGHTSPEAKER_E2B_OPERATION_TIMEOUT_MS = values["e2b-operation-timeout-ms"];
  if (values["e2b-resolution"] !== undefined) values.LIGHTSPEAKER_E2B_RESOLUTION = values["e2b-resolution"];
  if (values["e2b-initial-application"] !== undefined) values.LIGHTSPEAKER_E2B_INITIAL_APPLICATION = values["e2b-initial-application"];
  if (values["e2b-allow-coordinate"] !== undefined) values.LIGHTSPEAKER_E2B_ALLOW_COORDINATE_INPUT = values["e2b-allow-coordinate"];
  if (values["e2b-module"] !== undefined) values.LIGHTSPEAKER_E2B_MODULE = values["e2b-module"];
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

function readSelectedEnv(file: string, selectedOpenAiKeyName?: string): Record<string, string> {
  const resolved = path.resolve(file);
  if (!existsSync(resolved)) throw new Error(`Env file not found: ${resolved}`);
  const selected: Record<string, string> = {};
  const text = readFileSync(resolved, "utf8");
  let selectedOpenAiKeyValue: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!match) continue;
    if (selectedOpenAiKeyName !== undefined && match[1] === selectedOpenAiKeyName) {
      selectedOpenAiKeyValue = stripQuotes(match[2]);
      continue;
    }
    if (selectedOpenAiKeyName !== undefined && match[1].startsWith("OPENAI_API_KEY")) {
      continue;
    }
    if (!allowedEnvKeys.has(match[1])) continue;
    const value = stripQuotes(match[2]);
    if (value) selected[match[1]] = value;
  }
  if (selectedOpenAiKeyName !== undefined) {
    if (!selectedOpenAiKeyValue) {
      throw new Error(`Selected OpenAI key ${selectedOpenAiKeyName} was not found or is empty in --env-file`);
    }
    selected.OPENAI_API_KEY = selectedOpenAiKeyValue;
  }
  return selected;
}

function selectOpenAiKeyName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const name = value.trim();
  if (!openAiKeyNamePattern.test(name)) {
    throw new Error(`${openAiKeySelectorEnv} must be OPENAI_API_KEY or OPENAI_API_KEY followed by digits`);
  }
  return name;
}

function stripQuotes(value: string): string {
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function parseOptionalBoundedInteger(value: string | undefined, minimum: number, maximum: number, label = "E2B timeout"): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`Invalid ${label}: expected an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function parseOptionalPositiveInteger(value: string | undefined, label: string): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`Invalid ${label}: expected a positive integer`);
  return parsed;
}

function parseOptionalBoolean(value: string | undefined, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized !== "true" && normalized !== "false") throw new Error(`Invalid ${label}: expected true or false`);
  return normalized === "true";
}

function parseResolution(value: string | undefined): readonly [number, number] | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const match = /^(\d{2,5})x(\d{2,5})$/iu.exec(value.trim());
  if (!match) throw new Error("Invalid E2B resolution: expected WIDTHxHEIGHT");
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 320 || height < 240 || width > 8_000 || height > 8_000) {
    throw new Error("Invalid E2B resolution: expected 320x240 through 8000x8000");
  }
  return [width, height];
}

function parseE2bInitialApplication(value: string | undefined): HostE2bInitialApplication | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const normalized = value.trim().toLocaleLowerCase();
  const allowed: readonly HostE2bInitialApplication[] = ["google-chrome", "firefox", "libreoffice", "libreoffice-writer", "libreoffice-calc", "libreoffice-impress"];
  if (!allowed.includes(normalized as HostE2bInitialApplication)) throw new Error("Invalid E2B initial application: expected an allowlisted desktop application");
  return normalized as HostE2bInitialApplication;
}
