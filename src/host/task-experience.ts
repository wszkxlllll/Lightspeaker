import type { TaskView, AgentProposal, ExecutionResult, VerifierPort } from "./contracts.js";
import type { ExperienceHint } from "../shared/experience.js";
import type { ExperiencePort, ExperienceScopeKey, ExperienceStageEvidence, ExperienceRecordResult } from "./experience-port.js";

interface TaskExperienceRecord {
  readonly taskId: string;
  readonly pairingId: string;
  readonly scope: ExperienceScopeKey;
  revision: number;
  controlGeneration: number;
  hints?: readonly ExperienceHint[];
  hintRevision?: number;
  hintGeneration?: number;
  stages: ExperienceStageEvidence[];
  recording: boolean;
  recorded: boolean;
}

export interface TaskExperienceHooks {
  readonly experience?: ExperiencePort;
  readonly emit?: (type: string, taskId: string, data?: unknown) => void;
}

/**
 * Keeps all optional long-term experience state in one per-task lifecycle
 * record. HostRuntime remains the only task loop; this coordinator only
 * validates scope, projects hints, appends redacted evidence, and persists a
 * terminal read-only success asynchronously.
 */
export class TaskExperienceCoordinator {
  private readonly records = new Map<string, TaskExperienceRecord>();
  private closed = false;

  public constructor(private readonly hooks: TaskExperienceHooks) {}

  public async bindTask(task: TaskView, pairingId: string | undefined): Promise<void> {
    const experience = this.hooks.experience;
    const cleanPairing = pairingId?.trim();
    if (this.closed || !experience || experience.enabled !== true || !cleanPairing || experience.bindTask === undefined || experience.resolveScope === undefined) return;
    try {
      const scope = await experience.resolveScope({ taskId: task.taskId, pairingId: cleanPairing, task });
      if (!isExperienceScope(scope)) {
        this.emit("experience.task.unbound", task.taskId, { reason: "PERSISTENT_PROFILE_REQUIRED" });
        return;
      }
      const record: TaskExperienceRecord = {
        taskId: task.taskId,
        pairingId: cleanPairing,
        scope,
        revision: task.revision,
        controlGeneration: task.controlGeneration,
        stages: [],
        recording: false,
        recorded: false,
      };
      this.records.set(task.taskId, record);
      await experience.bindTask({ taskId: task.taskId, pairingId: cleanPairing, subjectKey: scope.authorizationSubject, scope });
      this.emit("experience.task.bound", task.taskId, { enabled: true, backendId: scope.backendId, sourceId: scope.sourceId });
    } catch (error) {
      this.records.delete(task.taskId);
      this.emit("experience.task.bind_failed", task.taskId, { reason: safeError(error) });
    }
  }

  public revise(taskId: string, task: TaskView): void {
    const record = this.records.get(taskId);
    if (!record) return;
    record.revision = task.revision;
    record.controlGeneration = task.controlGeneration;
    record.hints = undefined;
    record.hintRevision = undefined;
    record.hintGeneration = undefined;
    record.stages = [];
    record.recorded = false;
  }

  public appendStage(task: TaskView, stage: ExperienceStageEvidence): void {
    const record = this.records.get(task.taskId);
    if (!record || record.revision !== task.revision || record.controlGeneration !== task.controlGeneration || record.recording || record.recorded) return;
    record.stages.push(stage);
  }

  public async hintsFor(task: TaskView, signal: AbortSignal): Promise<readonly ExperienceHint[] | undefined> {
    const experience = this.hooks.experience;
    const record = this.records.get(task.taskId);
    if (this.closed || !experience || experience.enabled !== true || experience.hintsForTask === undefined || !record) return undefined;
    if (signal.aborted) return undefined;
    const generation = experience.generation;
    if (record.hints !== undefined && record.hintRevision === task.revision && record.hintGeneration === generation) {
      if (await this.valid(record, task, signal, generation)) return record.hints;
      record.hints = undefined;
      record.hintRevision = undefined;
      record.hintGeneration = undefined;
      return undefined;
    }
    if (!(await this.valid(record, task, signal, generation))) return undefined;
    this.emit("experience.hints.requested", task.taskId, { revision: task.revision, backendId: record.scope.backendId, sourceId: record.scope.sourceId });
    try {
      const received = await experience.hintsForTask({ task, signal, pairingId: record.pairingId, scope: record.scope });
      if (!(await this.valid(record, task, signal, generation))) {
        this.emit("experience.hints.discarded", task.taskId, { revision: task.revision, reason: "EXPERIENCE_LIFECYCLE_CHANGED" });
        return undefined;
      }
      const hints = received.filter(isExperienceHint).slice(0, 4);
      record.hints = hints;
      record.hintRevision = task.revision;
      record.hintGeneration = generation;
      this.emit("experience.hints.loaded", task.taskId, { revision: task.revision, count: hints.length });
      return hints;
    } catch (error) {
      this.emit("experience.hints.failed", task.taskId, { revision: task.revision, reason: safeError(error) });
      return [];
    }
  }

  public async finish(task: TaskView): Promise<void> {
    const experience = this.hooks.experience;
    const record = this.records.get(task.taskId);
    if (!record) return;
    if (this.closed || !experience || experience.enabled !== true || experience.recordSuccess === undefined) {
      this.records.delete(task.taskId);
      return;
    }
    if (!experienceEligible(task)) {
      this.records.delete(task.taskId);
      return;
    }
    if (record.recording || record.recorded) return;
    if (record.revision !== task.revision || record.controlGeneration !== task.controlGeneration || record.stages.length === 0) {
      this.emit("experience.record.skipped", task.taskId, { reason: "verified_read_stages_missing" });
      this.records.delete(task.taskId);
      return;
    }
    const generation = experience.generation;
    if (!(await this.valid(record, task, new AbortController().signal, generation))) {
      this.emit("experience.record.skipped", task.taskId, { reason: "PAIRING_NOT_ACTIVE" });
      this.records.delete(task.taskId);
      return;
    }
    record.recording = true;
    const sourceOrigin = publicSourceOrigin(asRecord(task.lastResult)?.sourceUrl);
    this.emit("experience.record.requested", task.taskId, { sourceOrigin, backendId: record.scope.backendId, sourceId: record.scope.sourceId, stageCount: record.stages.length });
    try {
      const learned = await experience.recordSuccess({
        task,
        pairingId: record.pairingId,
        scope: record.scope,
        stages: record.stages,
        ...(sourceOrigin === undefined ? {} : { sourceOrigin }),
        ...(generation === undefined ? {} : { generation }),
      });
      const status = recordStatus(learned);
      if (status === "stored" || status === "updated") {
        record.recorded = true;
        this.emit("experience.recorded", task.taskId, { sourceOrigin, status });
      } else {
        this.emit("experience.record.skipped", task.taskId, { sourceOrigin, status, reason: recordReason(learned) });
      }
    } catch (error) {
      this.emit("experience.record.failed", task.taskId, { reason: safeError(error), sourceOrigin });
    } finally {
      record.recording = false;
      this.records.delete(task.taskId);
    }
  }

  public terminal(task: TaskView): void {
    if (!terminalTask(task.status)) return;
    const record = this.records.get(task.taskId);
    if (!record || record.recording) return;
    this.records.delete(task.taskId);
  }

  public close(): void {
    this.closed = true;
    this.records.clear();
  }

  public size(): number {
    return this.records.size;
  }

  private async valid(record: TaskExperienceRecord, task: TaskView, signal: AbortSignal, generation: number | undefined): Promise<boolean> {
    const experience = this.hooks.experience;
    if (signal.aborted || this.closed || !experience || experience.enabled !== true) return false;
    if (record.revision !== task.revision || record.controlGeneration !== task.controlGeneration) return false;
    if (generation !== undefined && experience.generation !== generation) return false;
    if (experience.validateTask === undefined) return true;
    try {
      return await experience.validateTask({ taskId: task.taskId, pairingId: record.pairingId, task, scope: record.scope });
    } catch (error) {
      this.emit("experience.validation.failed", task.taskId, { reason: safeError(error) });
      return false;
    }
  }

  private emit(type: string, taskId: string, data?: unknown): void {
    this.hooks.emit?.(type, taskId, data);
  }
}

export function actualStageEvidence(
  proposed: { action: string; effect: string },
  result: { readonly status: string; readonly receipt?: unknown },
  verificationStatus: string,
): ExperienceStageEvidence {
  const receipt = lastExecutionReceipt(result.receipt);
  const receiptStatus = typeof receipt?.status === "string" ? receipt.status : undefined;
  const action = typeof receipt?.actionKind === "string" && receipt.actionKind.trim() ? receipt.actionKind.trim() : proposed.action;
  const status = receiptStatus === "performed" ? "executed" : result.status;
  return {
    action,
    effect: proposed.effect,
    status,
    dispatched: receipt?.dispatched === true || result.status === "executed" || result.status === "uncertain",
    verified: status === "executed" && verificationStatus === "confirmed",
  };
}

function lastExecutionReceipt(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.receipts)) {
    const last = record.receipts.at(-1);
    return last && typeof last === "object" && !Array.isArray(last) ? last as Record<string, unknown> : undefined;
  }
  return record;
}

function isExperienceScope(value: unknown): value is ExperienceScopeKey {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return ["authorizationSubject", "backendId", "sourceId"].every((key) => {
    const item = record[key];
    return typeof item === "string" && item.trim().length > 0 && item.length <= 300 && !/[\u0000-\u001f\u007f]/u.test(item);
  });
}

function isExperienceHint(value: unknown): value is ExperienceHint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.intent === "string" && record.intent.trim().length > 0
    && typeof record.method === "string" && record.method.trim().length > 0
    && (record.sourceOrigin === undefined || publicSourceOrigin(record.sourceOrigin) !== undefined);
}

function experienceEligible(task: TaskView): boolean {
  if (task.scope?.maxEffect !== "read") return false;
  if (!["succeeded", "completed"].includes(task.status.toLowerCase())) return false;
  return asRecord(task.lastResult)?.outcome === "succeeded";
}

function terminalTask(status: string): boolean {
  return ["succeeded", "completed", "failed", "cancelled", "canceled"].includes(status.toLowerCase());
}

function publicSourceOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function recordStatus(value: unknown): string {
  const status = asRecord(value)?.status;
  return typeof status === "string" ? status : "skipped";
}

function recordReason(value: unknown): string | undefined {
  const reason = asRecord(value)?.reason;
  return typeof reason === "string" ? reason.slice(0, 500) : undefined;
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
