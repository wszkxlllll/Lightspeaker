import type { AgentObservation } from "../agent/contracts.js";
import type { ActStepProposal, GuiActionCapability, GuiBackendCapabilities } from "../provider/contracts.js";
import type { TaskView } from "../host/contracts.js";
import {
  isDesktopObservation,
  projectDesktopObservation,
  validateDesktopTarget,
  type DesktopActionResult,
  type DesktopDriver,
  type DesktopInspection,
  type DesktopObserveRequest,
  type DesktopObservation,
  type DesktopTaskIdentity,
  type DesktopVerification,
} from "./contracts.js";
import { resizeScreenshot, type ConfirmationImage } from "./screenshot-crop.js";

interface ObservationBinding {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly observation: DesktopObservation;
}

/**
 * Host-local adapter around one concrete desktop driver.  It owns short-lived
 * observation bindings; CUA/E2B never receive a model proposal without this
 * task/revision/target check having happened first.
 */
export class DesktopHostFacade {
  private readonly observations = new Map<string, ObservationBinding>();

  public constructor(private readonly driver: DesktopDriver) {}

  public capabilities(): GuiBackendCapabilities {
    return this.driver.capabilities();
  }

  public async observeRaw(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    request: unknown,
    signal: AbortSignal,
    internal?: { readonly postAction?: boolean },
  ): Promise<DesktopObservation> {
    const parsed = parseObserveRequest(request);
    if (parsed.includeScreenshot === true && !this.capabilities().observe.supportsScreenshot) throw new Error("DESKTOP_SCREENSHOT_UNAVAILABLE");
    const observation = await this.driver.observe({
      task: {
        taskId: task.taskId,
        revision: task.revision,
        controlGeneration: task.controlGeneration,
      },
      ...parsed,
      ...(internal?.postAction === true ? { postAction: true } : {}),
    }, signal);
    if (!isDesktopObservation(observation)) throw new Error("DESKTOP_OBSERVATION_INVALID");
    if (observation.environmentId !== this.driver.environmentId) throw new Error("DESKTOP_OBSERVATION_ENVIRONMENT_MISMATCH");
    this.rememberObservation(task, observation);
    return observation;
  }

  public async observeForAgent(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    request: unknown,
    signal: AbortSignal,
  ): Promise<AgentObservation> {
    return projectDesktopObservation(await this.observeRaw(task, request, signal));
  }

  public rememberObservation(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    observation: DesktopObservation,
  ): void {
    this.rememberObservationInternal(task.taskId, observation, task.revision, task.controlGeneration);
  }

  public rememberObservationForTaskId(taskId: string, observation: unknown): void {
    if (!isDesktopObservation(observation)) return;
    const previous = this.observations.get(taskId);
    this.rememberObservationInternal(taskId, observation, previous?.revision ?? 0, previous?.controlGeneration ?? 0);
  }

  public projectObservation(observation: unknown): AgentObservation | undefined {
    return isDesktopObservation(observation) ? projectDesktopObservation(observation) : undefined;
  }

  public validateTarget(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    step: ActStepProposal,
    capability: GuiActionCapability,
  ): string | undefined {
    const binding = this.observations.get(task.taskId);
    if (binding === undefined) return "DESKTOP_OBSERVATION_REQUIRED";
    if (binding.revision !== task.revision || binding.controlGeneration !== task.controlGeneration) return "DESKTOP_OBSERVATION_STALE_TASK";
    return validateDesktopTarget(step, capability.target, binding.observation, this.driver.safety.coordinateMode, this.driver.safety.coordinateSpace);
  }

  public async inspect(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    step: ActStepProposal,
    signal: AbortSignal,
    options?: { readonly forceFresh?: boolean },
  ): Promise<DesktopInspection> {
    let binding = this.observations.get(task.taskId);
    if (binding === undefined) return { observationId: "", live: false, reason: "DESKTOP_OBSERVATION_REQUIRED" };
    if (binding.revision !== task.revision || binding.controlGeneration !== task.controlGeneration) {
      return { observationId: binding.observation.observationId, live: false, reason: "DESKTOP_OBSERVATION_STALE_TASK" };
    }
    if (options?.forceFresh === true) {
      const refreshed = await this.observeRaw(task, {
        scope: binding.observation.scope,
        includeScreenshot: true,
      }, signal);
      binding = this.observations.get(task.taskId);
      if (binding === undefined || binding.observation.observationId !== refreshed.observationId) return { observationId: refreshed.observationId, live: false, reason: "DESKTOP_FRESH_OBSERVATION_BINDING_FAILED" };
    }
    const inspection = await this.driver.inspect({
      task: identityOf(task),
      step,
      observation: binding.observation,
      ...(options?.forceFresh === true ? { forceFresh: true } : {}),
    }, signal);
    if (inspection.observationId !== binding.observation.observationId) {
      return { ...inspection, live: false, reason: inspection.reason ?? "DESKTOP_INSPECTION_OBSERVATION_MISMATCH" };
    }
    return inspection;
  }

  /**
   * Derive a bounded, proportionally resized confirmation image from the
   * exact observation already bound to this task. This never re-captures the
   * desktop and never returns the original high-resolution frame.
   */
  public async confirmationImage(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration"> & { readonly observationId?: string },
    signal?: AbortSignal,
  ): Promise<ConfirmationImage | undefined> {
    if (this.driver.safety.targeting !== "authorized-desktop") return undefined;
    const binding = this.observations.get(task.taskId);
    if (binding === undefined || binding.revision !== task.revision || binding.controlGeneration !== task.controlGeneration || (task.observationId !== undefined && binding.observation.observationId !== task.observationId)) return undefined;
    const screenshot = binding.observation.screenshot;
    if (screenshot === undefined || screenshot.width === undefined || screenshot.height === undefined) return undefined;
    if (binding.observation.viewport !== undefined
      && (binding.observation.viewport.width !== screenshot.width || binding.observation.viewport.height !== screenshot.height)) return undefined;
    return resizeScreenshot({
      mediaType: screenshot.mediaType,
      dataBase64: screenshot.dataBase64,
      width: screenshot.width,
      height: screenshot.height,
    }, signal);
  }

  /**
   * Capture a fresh frame after an action when the concrete driver did not
   * return one. This keeps a later step in the same Host batch bound to the
   * post-action state instead of silently reusing the pre-action target.
   */
  public async refreshObservation(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    includeScreenshot: boolean,
    signal: AbortSignal,
  ): Promise<DesktopObservation> {
    const binding = this.observations.get(task.taskId);
    if (binding === undefined) throw new Error("DESKTOP_OBSERVATION_REQUIRED");
    if (binding.revision !== task.revision || binding.controlGeneration !== task.controlGeneration) throw new Error("DESKTOP_OBSERVATION_STALE_TASK");
    const supportedScopes = this.capabilities().observe.scopes;
    const scope = supportedScopes.includes(binding.observation.scope)
      ? binding.observation.scope
      : supportedScopes.includes("window")
        ? "window"
        : supportedScopes.includes("workspace")
          ? "workspace"
          : "focused";
    return this.observeRaw(task, { scope, includeScreenshot: includeScreenshot || binding.observation.screenshot !== undefined }, signal, { postAction: true });
  }

  public async execute(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    step: ActStepProposal,
    inspection: DesktopInspection,
    permit: unknown,
    signal: AbortSignal,
  ): Promise<DesktopActionResult> {
    const binding = this.observations.get(task.taskId);
    if (binding === undefined) return blockedAction(inspection.observationId, "DESKTOP_OBSERVATION_REQUIRED");
    if (binding.revision !== task.revision || binding.controlGeneration !== task.controlGeneration) return blockedAction(binding.observation.observationId, "DESKTOP_OBSERVATION_STALE_TASK");
    if (!inspection.live || inspection.observationId !== binding.observation.observationId) return blockedAction(binding.observation.observationId, inspection.reason ?? "DESKTOP_INSPECTION_NOT_LIVE");
    const result = await this.driver.execute({
      task: identityOf(task),
      step,
      observation: binding.observation,
      inspection,
      ...(permit === undefined ? {} : { permit }),
    }, signal);
    if (!result || typeof result !== "object" || typeof result.status !== "string" || typeof result.observationId !== "string" || !result.receipt || typeof result.receipt !== "object") {
      return blockedAction(binding.observation.observationId, "DESKTOP_ACTION_RESULT_INVALID");
    }
    if (result.observationId !== binding.observation.observationId) {
      return { ...result, status: "possibly-dispatched", reason: "DESKTOP_ACTION_OBSERVATION_MISMATCH" };
    }
    if (result.after !== undefined && isDesktopObservation(result.after)) this.rememberObservation(task, result.after);
    return result;
  }

  public async verify(
    task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">,
    step: ActStepProposal,
    execution: DesktopActionResult,
    signal: AbortSignal,
  ): Promise<DesktopVerification> {
    return this.driver.verify({ task: identityOf(task), step, execution }, signal);
  }

  public async stop(taskId: string, controlGeneration: number): Promise<{ confirmed: boolean; reason?: string }> {
    return this.driver.stop(taskId, controlGeneration);
  }

  public async close(): Promise<void> {
    this.observations.clear();
    await this.driver.close();
  }

  public async health(): Promise<Record<string, unknown>> {
    return {
      available: true,
      backendId: this.capabilities().backendId,
      environmentId: this.driver.environmentId,
      isolation: this.driver.safety.isolation,
      targeting: this.driver.safety.targeting,
      coordinateMode: this.driver.safety.coordinateMode,
    };
  }

  private rememberObservationInternal(taskId: string, observation: DesktopObservation, revision: number, controlGeneration: number): void {
    this.observations.set(taskId, { taskId, revision, controlGeneration, observation });
    while (this.observations.size > 32) {
      const oldest = this.observations.keys().next().value;
      if (typeof oldest !== "string") break;
      this.observations.delete(oldest);
    }
  }
}

function identityOf(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">): DesktopTaskIdentity {
  return { taskId: task.taskId, revision: task.revision, controlGeneration: task.controlGeneration };
}

function parseObserveRequest(value: unknown): Omit<DesktopObserveRequest, "task"> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("DESKTOP_OBSERVE_REQUEST_INVALID");
  const record = value as Record<string, unknown>;
  const scope = record.scope === undefined ? undefined : record.scope === "focused" || record.scope === "window" || record.scope === "workspace" ? record.scope : undefined;
  if (record.scope !== undefined && scope === undefined) throw new Error("DESKTOP_OBSERVE_SCOPE_INVALID");
  if (record.query !== undefined && typeof record.query !== "string") throw new Error("DESKTOP_OBSERVE_QUERY_INVALID");
  if (record.offset !== undefined && (!Number.isSafeInteger(record.offset) || Number(record.offset) < 0)) throw new Error("DESKTOP_OBSERVE_OFFSET_INVALID");
  if (record.includeScreenshot !== undefined && typeof record.includeScreenshot !== "boolean") throw new Error("DESKTOP_OBSERVE_SCREENSHOT_INVALID");
  if (record.screenshotReason !== undefined && typeof record.screenshotReason !== "string") throw new Error("DESKTOP_OBSERVE_SCREENSHOT_REASON_INVALID");
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(record.query === undefined ? {} : { query: record.query as string }),
    ...(record.offset === undefined ? {} : { offset: record.offset as number }),
    ...(record.includeScreenshot === undefined ? {} : { includeScreenshot: record.includeScreenshot as boolean }),
    ...(record.screenshotReason === undefined ? {} : { screenshotReason: record.screenshotReason as string }),
  };
}

function blockedAction(observationId: string, reason: string): DesktopActionResult {
  return {
    status: "not-dispatched",
    observationId,
    receipt: { kind: "desktop-action", status: "not-dispatched", dispatched: false, reason },
    reason,
  };
}
