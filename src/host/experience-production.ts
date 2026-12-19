import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ExperienceCore } from "../experience/core.js";
import type { ExperienceMethodInfo } from "../experience/contracts.js";
import { FileExperienceStore } from "../experience/store.js";
import type { HostConfig } from "./config.js";
import { createExperienceAdapter } from "./experience-adapter.js";
import type { ExperiencePort, ExperienceScopeKey } from "./experience-port.js";
import { createTrustedExperienceManagement, ExperienceManagementError, type TrustedExperienceManagement, type TrustedExperienceStore, type PublicExperienceSnapshot } from "./experience-management.js";

/** Optional config surface owned by Host composition. Defaults stay disabled. */
interface ExperienceHostSettings {
  readonly experienceEnabled?: boolean;
  readonly experienceDataDir?: string;
  readonly experienceSubject?: string;
  readonly experienceSource?: string;
}

interface PersistedExperienceProfile {
  readonly version: 1;
  readonly subject: string;
  readonly source?: string;
}

type PairingResolver = (pairingId: string) => boolean | Promise<boolean>;

export interface ProductionExperience {
  readonly port: ExperiencePort;
  readonly management: TrustedExperienceManagement;
  readonly snapshot: () => Promise<PublicExperienceSnapshot>;
  /** Attach the live pairing authority after the Host composes the phone bridge. */
  readonly setPairingResolver: (resolver: PairingResolver) => void;
}

/**
 * Build the one production experience instance. `main.ts` passes the same
 * port to HostServices and the same management object to the loopback page;
 * no second in-memory learning path is created.
 */
export async function createProductionExperience(config: HostConfig): Promise<ProductionExperience> {
  const configured = config as HostConfig & ExperienceHostSettings;
  const directory = resolve(configured.experienceDataDir ?? join(config.dataDir, "experience"));
  const methods = new FileExperienceStore(directory);
  const core = new ExperienceCore(methods);
  const state = await readExperienceState(directory, configured.experienceEnabled === true);
  const profile = await readExperienceProfile(directory);
  // Explicit settings remain supported for embedders. The normal product path
  // gets a stable private subject and a source from the configured browser URL
  // once the operator authorizes a live paired device in /manage.
  const subject = cleanIdentity(configured.experienceSubject) ?? profile?.subject ?? randomUUID();
  // A profile is a durable local identity, not a source grant. Always derive
  // the source from this startup's explicit browser permission; an old profile
  // source must never authorize retrieval after the browser URL changes.
  const source = publicOrigin(config.browserUrl)
    ?? publicOrigin(configured.experienceSource);
  // Pairing ids are granted only by the live management action. Nothing from
  // a previous process start is accepted as a pairing authority.
  const allowedPairings = new Set<string>();
  const backendId = cleanIdentity(config.backend ?? "edge") ?? "edge";
  const manager = new ProductionExperienceManager(core, directory, state.enabled, subject, source, allowedPairings);
  // Rewrite legacy profile metadata without carrying forward any temporary
  // pairing authority. A failed local cleanup must not block ordinary Host
  // startup or queries.
  await manager.persistProfile().catch(() => undefined);
  const port = createExperienceAdapter({
    core: {
      learn: (input) => manager.learn(input),
      retrieve: (input) => manager.retrieve(input),
    },
    enabled: () => manager.enabled,
    generation: () => manager.generation,
    resolveScope: async ({ pairingId }) => {
      if (!manager.enabled || subject === undefined || source === undefined) return undefined;
      if (!(await manager.isPairingUsable(pairingId))) return undefined;
      return { authorizationSubject: subject, backendId, sourceId: source } satisfies ExperienceScopeKey;
    },
  });
  const management = createTrustedExperienceManagement(manager);
  return { port, management, snapshot: () => manager.getSnapshot(), setPairingResolver: (resolver) => manager.setPairingResolver(resolver) };
}

class ProductionExperienceManager implements TrustedExperienceStore {
  private pending: Promise<void> = Promise.resolve();
  private pairingResolver: PairingResolver | undefined;

  public constructor(
    private readonly core: ExperienceCore,
    private readonly directory: string,
    public enabled: boolean,
    private readonly subject: string,
    private readonly source: string | undefined,
    private readonly pairingHashes: Set<string>,
  ) {}

  public generation = 0;
  /** Raw pairing ids are process-local only and let the manager prune stale sessions. */
  private readonly pairingIds = new Map<string, string>();

  public async learn(input: Parameters<ExperienceCore["learn"]>[0]): ReturnType<ExperienceCore["learn"]> {
    const generation = this.generation;
    return this.serial(async () => {
      if (!this.enabled || generation !== this.generation) return { status: "rejected" as const, reason: "experience_disabled" };
      // Adapter validation happens before this queued write. Re-check the
      // session inside the same serial lane so a revoke queued in between
      // cannot still commit an old task's learning result.
      const sessionId = cleanIdentity(input.sessionId);
      if (sessionId === undefined || !(await this.isPairingUsable(sessionId))) {
        return { status: "rejected" as const, reason: "pairing_not_active" };
      }
      const result = await this.core.learn(input);
      return generation === this.generation ? result : { status: "rejected" as const, reason: "experience_generation_changed" };
    });
  }

  public async retrieve(input: Parameters<ExperienceCore["retrieve"]>[0]): ReturnType<ExperienceCore["retrieve"]> {
    const generation = this.generation;
    return this.serial(async () => {
      if (!this.enabled || generation !== this.generation) return [];
      const result = await this.core.retrieve(input);
      return generation === this.generation && this.enabled ? result : [];
    });
  }

  public async getSnapshot(): Promise<PublicExperienceSnapshot> {
    return this.serial(() => this.snapshotUnsafe());
  }

  public async setEnabled(enabled: boolean, pairingId?: string): Promise<PublicExperienceSnapshot> {
    ++this.generation;
    return this.serial(async () => {
      if (enabled) {
        if (pairingId === undefined && this.pairingResolver !== undefined) {
          throw new ExperienceManagementError("EXPERIENCE_PAIRING_NOT_ACTIVE", "请先选择一台当前已配对的手机，明确授权它使用本机经验。" );
        }
        if (pairingId !== undefined) await this.bindPairingUnsafe(pairingId);
        if (this.pairingHashes.size === 0) throw new ExperienceManagementError("EXPERIENCE_PAIRING_NOT_ACTIVE", "请先在本机管理页选择一台已配对的手机，明确授权它使用本机经验。" );
        if (this.source === undefined) throw new ExperienceManagementError("EXPERIENCE_PROFILE_NOT_READY", "当前浏览器来源尚未确认；请先从 Host 打开一个受信网页后再启用本机经验。" );
      }
      if (this.enabled !== enabled) this.generation += 1;
      this.enabled = enabled;
      await this.core.setEnabled(enabled);
      await this.persistState();
      await this.persistProfile();
      return this.snapshotUnsafe();
    });
  }

  public async clear(): Promise<PublicExperienceSnapshot> {
    return this.clearAndDisable();
  }

  public async clearAndDisable(): Promise<PublicExperienceSnapshot> {
    ++this.generation;
    return this.serial(async () => {
      await this.core.clear();
      this.enabled = false;
      this.pairingHashes.clear();
      this.pairingIds.clear();
      await this.persistState();
      await this.persistProfile();
      return this.snapshotUnsafe();
    });
  }

  public async bindPairing(pairingId: string): Promise<PublicExperienceSnapshot> {
    ++this.generation;
    return this.serial(async () => {
      await this.bindPairingUnsafe(pairingId);
      await this.persistProfile();
      return this.snapshotUnsafe();
    });
  }

  public setPairingResolver(resolver: PairingResolver): void {
    this.pairingResolver = resolver;
  }

  public isPairingAuthorized(pairingId: string): boolean {
    return this.pairingHashes.has(pairingHash(pairingId));
  }

  public async isPairingUsable(pairingId: string): Promise<boolean> {
    const hash = pairingHash(pairingId);
    const authorized = this.pairingHashes.has(hash);
    const raw = this.pairingIds.get(hash);
    if (!authorized || raw === undefined || this.pairingResolver === undefined) return false;
    const usable = await this.pairingResolver(raw);
    if (!usable) this.forgetPairing(hash);
    return usable;
  }

  private async bindPairingUnsafe(pairingId: string): Promise<void> {
    const clean = cleanIdentity(pairingId);
    if (clean === undefined) throw new ExperienceManagementError("EXPERIENCE_PAIRING_NOT_ACTIVE", "请选择一台仍处于已配对状态的手机。" );
    if (this.pairingResolver !== undefined && !(await this.pairingResolver(clean))) {
      throw new ExperienceManagementError("EXPERIENCE_PAIRING_NOT_ACTIVE", "这台手机当前没有有效配对；请刷新已连接手机后重新选择。" );
    }
    // The computer page exposes one selected device. Rebinding atomically
    // replaces the previous device; a revoked non-selected phone therefore
    // cannot disturb the selected one, while the selected phone's revoke
    // leaves the manager visibly unbound.
    this.pairingHashes.clear();
    this.pairingIds.clear();
    const hash = pairingHash(clean);
    this.pairingHashes.add(hash);
    this.pairingIds.set(hash, clean);
  }

  private async snapshotUnsafe(): Promise<PublicExperienceSnapshot> {
    await this.pruneInactivePairings();
    const entries = await this.core.list(true);
    return {
      enabled: this.enabled,
      items: entries.map((entry, index) => publicMethod(entry, index)),
      ...(entries.length ? { updatedAt: new Date(Math.max(...entries.map((entry) => entry.updatedAt))).toISOString() } : {}),
      binding: {
        authorized: this.pairingHashes.size > 0,
        ready: this.source !== undefined,
        message: this.pairingHashes.size === 0
          ? "未授权任何当前配对设备；新访客不会自动继承本机经验。"
          : this.source === undefined
            ? "已授权设备，但当前网页来源尚未确认；经验暂不参与任务。"
            : "已明确授权当前配对设备；重新配对后仍需再次确认。",
      },
    };
  }

  private async pruneInactivePairings(): Promise<void> {
    if (this.pairingResolver === undefined) {
      this.pairingHashes.clear();
      this.pairingIds.clear();
      return;
    }
    for (const [hash, pairingId] of [...this.pairingIds.entries()]) {
      if (!(await this.pairingResolver(pairingId))) this.forgetPairing(hash);
    }
    // No persisted pairing ids are accepted. This also drops any legacy hash
    // that somehow entered the in-memory set without a live raw id.
    for (const hash of [...this.pairingHashes]) if (!this.pairingIds.has(hash)) this.pairingHashes.delete(hash);
  }

  private forgetPairing(hash: string): void {
    this.pairingHashes.delete(hash);
    this.pairingIds.delete(hash);
  }

  private async persistState(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await writeFile(join(this.directory, "experience-settings.json"), `${JSON.stringify({ enabled: this.enabled })}\n`, { encoding: "utf8", mode: 0o600 });
  }

  public async persistProfile(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const profile: PersistedExperienceProfile = {
      version: 1,
      subject: this.subject,
      ...(this.source === undefined ? {} : { source: this.source }),
    };
    await writeFile(join(this.directory, "experience-profile.json"), `${JSON.stringify(profile)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  private async serial<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.pending;
    let release!: () => void;
    this.pending = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }
}

async function readExperienceState(directory: string, initialEnabled: boolean): Promise<{ enabled: boolean }> {
  try {
    const value = JSON.parse(await readFile(join(directory, "experience-settings.json"), "utf8")) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value) && (value as { enabled?: unknown }).enabled === true) return { enabled: true };
    return { enabled: false };
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return { enabled: initialEnabled };
    return { enabled: false };
  }
}

async function readExperienceProfile(directory: string): Promise<PersistedExperienceProfile | undefined> {
  try {
    const value = JSON.parse(await readFile(join(directory, "experience-profile.json"), "utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    const subject = cleanIdentity(record.subject);
    const source = cleanIdentity(record.source);
    if (record.version !== 1 || subject === undefined) return undefined;
    return { version: 1, subject, ...(source === undefined ? {} : { source }) };
  } catch (error) {
    return isNodeError(error, "ENOENT") ? undefined : undefined;
  }
}

function publicMethod(method: ExperienceMethodInfo, index: number) {
  const stages = method.stages.map((stage) => publicStage(stage.action)).join(" → ");
  return {
    // The durable hash id is private storage detail; expose only a local
    // ordinal so the computer page never shows an opaque method fingerprint.
    id: `experience-${index + 1}`,
    title: "公开页面查询",
    summary: stages || "观察当前公开页面并核对结果；每一步仍需现场复查。",
    learnedAt: new Date(method.updatedAt).toISOString(),
    readOnlyTaskCount: method.evidenceCount,
  };
}

function publicStage(action: string): string {
  switch (action) {
    case "find": return "定位相关内容";
    case "scroll": return "滚动到相关内容";
    case "open": return "打开页面";
    case "read": return "核对结果";
    default: return "观察当前页面";
  }
}

function pairingHash(pairingId: string): string {
  return createHash("sha256").update(`lightspeaker-experience-pairing:v1:${pairingId}`, "utf8").digest("hex");
}

function publicOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function cleanIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > 512 || /[\u0000-\u001f\u007f]/u.test(text)) return undefined;
  return text;
}

function isNodeError(value: unknown, code: string): boolean {
  return typeof value === "object" && value !== null && (value as { code?: unknown }).code === code;
}
