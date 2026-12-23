import { existsSync, mkdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadHostConfig } from "./config.js";
import { HostRuntime } from "./runtime.js";
import { startHostServer } from "./server.js";
import { loadHostServices } from "./wiring.js";
import { createPhoneBridge } from "./phone-bridge.js";
import { createProductionExperience } from "./experience-production.js";

interface IpcShutdownProcess {
  readonly send?: unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
}

function isShutdownMessage(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { readonly type?: unknown }).type === "lightspeaker.shutdown";
}

/**
 * Install the narrow Node IPC control used by a parent/e2e runner.  It is
 * intentionally inactive for ordinary Host processes, and it never creates a
 * network control endpoint.
 */
export function installIpcShutdownHandlers(
  onShutdown: () => Promise<void>,
  target: IpcShutdownProcess = process as unknown as IpcShutdownProcess,
  exit: () => void = () => process.exit(0),
): () => void {
  if (typeof target.send !== "function") return () => undefined;
  let requested = false;
  const requestShutdown = () => {
    if (requested) return;
    requested = true;
    void Promise.resolve().then(onShutdown).catch(() => undefined).finally(exit);
  };
  const onMessage = (message: unknown) => {
    if (isShutdownMessage(message)) requestShutdown();
  };
  const onDisconnect = () => requestShutdown();
  target.on("message", onMessage);
  target.once("disconnect", onDisconnect);
  return () => {
    target.off?.("message", onMessage);
    target.off?.("disconnect", onDisconnect);
  };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const config = loadHostConfig(argv);
  mkdirSync(config.dataDir, { recursive: true });
  if (config.checkOnly) {
    process.stdout.write(`${JSON.stringify(await preflight(config), null, 2)}\n`);
    return;
  }

  // Compose one durable experience instance before the backend and phone
  // bridge. The same port goes into Runtime and the same management adapter
  // goes into the loopback page; no second in-memory learning path exists.
  const experience = await createProductionExperience(config);
  const services = await loadHostServices(config, { experience: experience.port });
  const runtime = new HostRuntime(services, {
    maxTurns: config.maxTurns,
    ...(config.modelSoftDeadlineMs === undefined ? {} : { modelSoftDeadlineMs: config.modelSoftDeadlineMs }),
  });
  const bridge = createPhoneBridge({ runtime, services, config });
  experience.setPairingResolver((pairingId) => {
    const sessions = bridge.interaction.pairing?.sessionsList?.() ?? [];
    return sessions.some((session) => isPairingSession(session) && session.deviceId === pairingId);
  });
  const host = await startHostServer(runtime, config, bridge.interaction, (pathname) => bridge.staticAsset(pathname), experience.management);
  // In LAN mode the phone listener is intentionally isolated from the local
  // management surface.  Keep the two addresses explicit so an operator does
  // not accidentally open a phone origin for computer-only controls.
  const managementUrl = `${host.managementOrigin ?? config.secureEntry!.origin}/manage`;
  const pairingPage = config.secureEntry!.pairingOrigin().replace(/\/$/u, "") + "/";
  process.stdout.write("Lightspeaker Host ready\n");
  process.stdout.write(`Phone pairing page: ${pairingPage}\n`);
  process.stdout.write(`Computer management: ${managementUrl}\n`);
  process.stdout.write("Pairing token and code are shown only in the local computer management page.\n");
  process.stdout.write(`Browser: ${config.browserMode}; model: ${config.model} (${config.apiKey ? "configured" : "not configured"})\n`);
  process.stdout.write(`Browser profile: ${config.browserProfileRoot ?? "ephemeral isolated profile"}\n`);
  process.stdout.write(`Sensitive isolated-login fields: ${config.allowSensitiveFields === true ? "enabled by explicit opt-in" : "disabled"}\n`);
  process.stdout.write(`Model usage record: ${config.modelUsageFile ?? "disabled (set --model-usage-file for redacted JSONL)"}\n`);
  process.stdout.write(`Agent trace: ${config.agentTraceFile ?? "disabled (set --agent-trace-file for redacted JSONL)"}\n`);
  process.stdout.write(`Independent mailbox verification: ${config.mailbox ? "configured for the selected loopback lab" : "not configured"}\n`);
  process.stdout.write("Stop: Ctrl+C or the phone's immediate pause/stop control.\n");
  if (config.openBrowser) openBrowser(managementUrl);

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) return shutdownPromise;
    shutdownPromise = (async () => {
      await host.close().catch(() => undefined);
      await runtime.close().catch(() => undefined);
    })();
    return shutdownPromise;
  };
  const stop = () => {
    void shutdown().finally(() => process.exit(0));
  };
  installIpcShutdownHandlers(shutdown, process as unknown as IpcShutdownProcess, () => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

function isPairingSession(value: unknown): value is { readonly deviceId: string } {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as { deviceId?: unknown }).deviceId === "string";
}
export async function preflight(config: ReturnType<typeof loadHostConfig>): Promise<Record<string, unknown>> {
  const edgeCandidates = [
    process.env.LIGHTSPEAKER_EDGE_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((value): value is string => Boolean(value));
  const edgePath = edgeCandidates.find((candidate) => existsSync(candidate));
  return {
    ok: true,
    host: config.host,
    port: config.port,
    browserMode: config.browserMode,
    model: config.model,
    modelConfigured: Boolean(config.apiKey),
    envFile: config.envFile ?? null,
    dataDir: path.resolve(config.dataDir),
    browserProfile: config.browserProfileRoot ? { configured: true, path: path.resolve(config.browserProfileRoot) } : { configured: false },
    edge: edgePath ? { available: true, path: edgePath } : { available: false },
    note: "Preflight does not contact the model, open a browser, or send email.",
  };
}

function displayAddress(host: string): string {
  if (host !== "0.0.0.0" && host !== "::") return host === "::1" ? "[::1]" : host;
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return "127.0.0.1";
}

function openBrowser(url: string): void {
  const edge = process.env.LIGHTSPEAKER_EDGE_PATH ?? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  if (!existsSync(edge)) return;
  const child = spawn(edge, ["--new-window", url], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error: unknown) => {
    process.stderr.write(`Lightspeaker Host failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
