import type { AgentObservation } from "../agent/contracts.js";
import type { ActProposal, ActStepProposal, GuiBackendCapabilities, JsonObject, JsonValue } from "../provider/contracts.js";
import type { TaskView } from "./contracts.js";
import {
  decodeNativeControlReference,
  encodeNativeControlReference,
  nativeElementFingerprint,
  type NativeControlReference,
  type NativeUiaBackend,
  type NativeUiaObservation,
  type NativeUiaObserveOptions,
  type NativeUiaOperationResult,
  type NativeUiaScope,
} from "../native/contracts.js";

interface NativeObservationBinding {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly observation: NativeUiaObservation;
}

export interface NativeHostExecutionResult {
  readonly status: "executed" | "uncertain" | "blocked";
  readonly observation?: NativeUiaObservation;
  readonly receipt: JsonObject;
  readonly reason?: string;
}

/**
 * Host projection for the native UIA backend. It deliberately names fields
 * `native:*` and exposes RuntimeId references only as opaque short-lived
 * tokens; no DOM tags, CSS selectors, HWNDs, or PIDs reach the Agent.
 */
export class NativeHostFacade {
  private readonly observations = new Map<string, NativeObservationBinding>();

  public constructor(private readonly backend: NativeUiaBackend) {}

  public capabilities(): GuiBackendCapabilities {
    return this.backend.capabilities();
  }

  public async observeForAgent(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">, signal: AbortSignal): Promise<AgentObservation> {
    return this.observeRequestForAgent(task, {}, signal);
  }

  /** Host-local raw observation path used by the generic ExecutionPort adapter. */
  public async observeRaw(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    request: unknown,
    signal: AbortSignal,
  ): Promise<NativeUiaObservation> {
    const options = parseObserveRequest(request);
    const observation = await this.backend.observe(options, signal);
    this.rememberObservation(task, observation);
    return observation;
  }

  public async observeRequestForAgent(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    request: unknown,
    signal: AbortSignal,
  ): Promise<AgentObservation> {
    const observation = await this.observeRaw(task, request, signal);
    return this.projectObservation(observation);
  }

  public projectObservation(observation: NativeUiaObservation): AgentObservation {
    const fields: Record<string, JsonValue> = {};
    fields["native:text"] = {
      value: observation.text.slice(0, 16_000),
      source: "Windows UI Automation TextPattern/ValuePattern",
      complete: observation.textComplete,
    };
    fields["native:window"] = {
      application: observation.target.displayName ?? observation.target.applicationId,
      backend: "windows-ui-automation",
      scope: observation.scope,
      complete: observation.complete,
    };
    fields["native:viewport"] = {
      query: observation.query ?? null,
      resultOffset: observation.resultOffset,
      resultLimit: observation.resultLimit,
      totalCandidateCount: observation.totalCandidateCount,
      matchingCandidateCount: observation.matchingCandidateCount,
      returnedCandidateCount: observation.returnedCandidateCount,
      hasMore: observation.hasMore,
      complete: observation.complete,
      ...(observation.scroll === undefined ? {} : {
        horizontalPercent: observation.scroll.horizontalPercent ?? null,
        verticalPercent: observation.scroll.verticalPercent ?? null,
      }),
      ...(observation.hasMore ? { nextOffset: observation.resultOffset + observation.returnedCandidateCount } : {}),
    };
    observation.elements.forEach((element, index) => {
      const reference = encodeNativeControlReference({
        observationId: observation.observationId,
        runtimeId: element.runtimeId,
        fingerprint: nativeElementFingerprint(element),
        offscreen: element.offscreen,
        focused: element.focused,
      });
      const control: Record<string, JsonValue> = {
        reference,
        role: element.role,
        enabled: element.enabled,
        offscreen: element.offscreen,
        focused: element.focused,
        actions: element.actions,
      };
      if (element.name !== undefined) control.name = element.name;
      if (element.automationId !== undefined) control.automationId = element.automationId;
      if (element.value !== undefined && element.sensitive !== true) control.value = element.value;
      if (element.selectedText !== undefined && element.sensitive !== true) control.selectedText = element.selectedText;
      if (element.rect !== undefined) control.rect = {
        x: element.rect.x,
        y: element.rect.y,
        width: element.rect.width,
        height: element.rect.height,
      };
      if (element.sensitive === true) control.sensitive = true;
      fields[`native:control:${index}`] = control;
    });
    const queryText = observation.query === undefined ? "" : ` · query ${observation.query}${observation.hasMore ? ` · results ${observation.resultOffset}+${observation.returnedCandidateCount}` : ""}`;
    const summary = `${observation.title || observation.target.displayName || observation.target.applicationId} · Windows UIA · ${observation.elements.length} bounded controls${queryText}${observation.complete ? "" : " · observation bounded"}`;
    return {
      id: observation.observationId,
      summary,
      complete: observation.complete,
      fields,
    };
  }

  public rememberObservation(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">, observation: NativeUiaObservation): void {
    this.observations.set(task.taskId, { taskId: task.taskId, revision: task.revision, controlGeneration: task.controlGeneration, observation });
    while (this.observations.size > 32) {
      const oldest = this.observations.keys().next().value;
      if (typeof oldest !== "string") break;
      this.observations.delete(oldest);
    }
  }

  public rememberObservationForTaskId(taskId: string, observation: NativeUiaObservation): void {
    const previous = this.observations.get(taskId);
    this.observations.set(taskId, {
      taskId,
      revision: previous?.revision ?? 0,
      controlGeneration: previous?.controlGeneration ?? 0,
      observation,
    });
  }

  /**
   * Adapter entry used by the generic backend hub. All steps are checked here
   * before reaching the backend; the backend repeats the target grant check.
   */
  public async execute(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">, proposal: ActProposal, signal: AbortSignal): Promise<NativeHostExecutionResult> {
    const binding = this.observations.get(task.taskId);
    if (binding === undefined) return blockedExecution("native observation is not bound to this task");
    if (binding.revision !== task.revision || binding.controlGeneration !== task.controlGeneration) return blockedExecution("native observation belongs to an older task revision or control generation");
    if (!Array.isArray(proposal.steps) || proposal.steps.length === 0) return blockedExecution("no native UIA step was proposed");
    const receipts: JsonValue[] = [];
    let latest = binding.observation;
    for (const step of proposal.steps) {
      if (step.effect !== "read") return blockedExecution("native UIA exposes read-only actions only", receipts);
      const target = readTargetReference(step);
      if (target === undefined) return blockedExecution("native UIA action requires a current observed control reference", receipts);
      if (target.observationId !== latest.observationId) return blockedExecution("native UIA target reference belongs to an older observation", receipts);
      const result = await this.executeStep(step, target, latest, signal);
      receipts.push(result.receipt);
      if (result.observation !== undefined) {
        latest = result.observation;
        this.rememberObservation({ ...task }, latest);
      }
      if (result.status !== "executed") {
        return {
          status: result.status,
          ...(latest === undefined ? {} : { observation: latest }),
          receipt: { kind: "native-uia-batch", status: result.status, receipts },
          ...(result.reason === undefined ? {} : { reason: result.reason }),
        };
      }
    }
    return { status: "executed", observation: latest, receipt: { kind: "native-uia-batch", status: "completed", receipts } };
  }

  /** Alias used by hubs that call proposal execution explicitly. */
  public executeProposal = this.execute.bind(this);

  public async close(): Promise<void> {
    this.observations.clear();
    await this.backend.close();
  }

  public async health(): Promise<Record<string, unknown>> {
    return {
      available: true,
      backendId: "lightspeaker-native-uia",
      environmentId: this.backend.environmentId,
      applicationId: this.backend.target.applicationId,
      // Do not expose HWND/PID through health; they are Host-local identity.
    };
  }

  private async executeStep(step: ActStepProposal, target: NativeControlReference, observation: NativeUiaObservation, signal: AbortSignal): Promise<NativeHostExecutionResult> {
    if (step.action === "scroll") {
      const args = objectArguments(step.arguments);
      const result = await this.backend.scroll({
        observationId: target.observationId,
        runtimeId: target.runtimeId,
        fingerprint: target.fingerprint,
        deltaX: numberArgument(args.deltaX),
        deltaY: numberArgument(args.deltaY),
        intoView: booleanArgument(args.intoView),
      }, signal);
      return operationExecution(result, observation, this.projectObservation.bind(this));
    }
    if (step.action === "selectText") {
      const args = objectArguments(step.arguments);
      const text = args.text === undefined ? undefined : stringArgument(args.text, 512);
      if (text === null) return blockedExecution("native text selection must be a bounded string");
      const result = await this.backend.selectText({ observationId: target.observationId, runtimeId: target.runtimeId, fingerprint: target.fingerprint, ...(text === undefined ? {} : { text }) }, signal);
      return operationExecution(result, observation, this.projectObservation.bind(this));
    }
    return blockedExecution(`native UIA action is not supported: ${step.action}`);
  }
}

function parseObserveRequest(value: unknown): NativeUiaObserveOptions {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object") throw new Error("native observe request must be an object");
  const record = value as Record<string, unknown>;
  const scope = record.scope === "focused" || record.scope === "window" || record.scope === "page"
    ? record.scope === "page" ? "window" : record.scope
    : undefined;
  if (record.scope !== undefined && scope === undefined) throw new Error("native observe scope is unsupported");
  if (record.query !== undefined && typeof record.query !== "string") throw new Error("native observe query must be text");
  if (record.offset !== undefined && (!Number.isSafeInteger(record.offset) || (record.offset as number) < 0)) throw new Error("native observe offset is invalid");
  if (record.limit !== undefined && (!Number.isSafeInteger(record.limit) || (record.limit as number) < 1)) throw new Error("native observe limit is invalid");
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(record.query === undefined ? {} : { query: record.query as string }),
    ...(record.offset === undefined ? {} : { offset: record.offset as number }),
    ...(record.limit === undefined ? {} : { limit: record.limit as number }),
  };
}

function readTargetReference(step: ActStepProposal): NativeControlReference | undefined {
  const reference = step.target && typeof step.target.reference === "string" ? decodeNativeControlReference(step.target.reference) : undefined;
  return reference;
}

function objectArguments(value: JsonObject): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function numberArgument(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanArgument(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArgument(value: unknown, max: number): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
  return value;
}

function operationExecution(
  result: NativeUiaOperationResult,
  previous: NativeUiaObservation,
  project: (observation: NativeUiaObservation) => AgentObservation,
): NativeHostExecutionResult {
  const observation = result.after ?? result.before;
  const receipt: JsonObject = {
    operation: result.operation,
    status: result.status,
    dispatched: result.status !== "blocked",
    ...(result.observationId === undefined ? {} : { observationId: result.observationId }),
    ...(result.selectedText === undefined ? {} : { selectedText: result.selectedText }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  };
  // Keep the projected observation on the Host result for the next Agent turn;
  // the projection is deliberately not placed in the durable receipt.
  if (result.status === "performed") return { status: "executed", ...(observation === undefined ? { observation: previous } : { observation }), receipt };
  if (result.status === "possibly-dispatched") return { status: "uncertain", ...(observation === undefined ? { observation: previous } : { observation }), receipt, reason: result.reason ?? "native read-only action delivery is uncertain" };
  return { status: "blocked", ...(observation === undefined ? { observation: previous } : { observation }), receipt, reason: result.reason ?? "native read-only action was blocked" };
}

function blockedExecution(reason: string, receipts: readonly JsonValue[] = []): NativeHostExecutionResult {
  return { status: "blocked", receipt: { kind: "native-uia-batch", status: "blocked", receipts }, reason };
}
