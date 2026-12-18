import { decodeBrowserControlReference, encodeBrowserControlReference, type BrowserControlReference, type BrowserObservation, type BrowserElementSnapshot } from "../browser/types.js";
import { adaptSurfaceEvidence } from "../review/adapters.js";
import type { SurfaceEvidence } from "../review/contracts.js";
import type { AgentObservation } from "../agent/contracts.js";
import type { GuiBackendCapabilities } from "../provider/contracts.js";
import type { ActStepProposal } from "../provider/contracts.js";
import type { BrowserExecutionHooks } from "../execution/port.js";
import { stableDigest } from "../shared/ids.js";
import type { AgentProposal, ExecutionPort, ExecutionResult, TaskView } from "./contracts.js";

/** Host-side browser view projection. Dispatch remains owned by execution/port.ts. */
export class HostBrowserFacade {
  public constructor(private readonly execution: ExecutionPort) {}

  public capabilities(): GuiBackendCapabilities {
    return {
      backendId: "lightspeaker-managed-edge",
      version: "v2",
      observe: { scopes: ["focused", "page"], supportsText: true, supportsStructured: true, supportsScreenshot: true, screenshotDescription: "The current isolated Edge page only." },
      actions: [
        { name: "click", description: "Click one currently observed control using its reference; temporary anonymous-control references expire after a page rebuild and must be re-observed.", effects: ["read", "draft", "commit", "unknown"], target: "either", inputSchema: { type: "object" } },
        { name: "type", description: "Replace text in one currently observed editable field using its reference; never use a bare control index across observations.", effects: ["draft", "unknown"], target: "either", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
        { name: "press", description: "Press one key on one currently observed target using its current reference; re-observe if the target was rebuilt or obscured.", effects: ["read", "draft", "commit", "unknown"], target: "either", inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } },
      ],
    };
  }

  public async observeForAgent(task: TaskView, signal: AbortSignal): Promise<AgentObservation> {
    const result = await this.observeExecution(task, signal);
    if (result.status !== "executed" || !isObservation(result.observation)) throw new Error(result.reason ?? "BROWSER_OBSERVE_FAILED");
    return this.projectObservation(result.observation);
  }

  public projectObservation(observation: BrowserObservation): AgentObservation {
    const pageText = observation.text ?? "";
    const fields = Object.fromEntries([
      ["page:text", { value: pageText.slice(0, 16_000), visible: true, source: "body.innerText" }],
      ...observation.elements.filter((element) => !isSensitiveField(element)).slice(0, 160).map((element) => [
      `control:${element.index}`,
      {
        reference: referenceFor(observation, element),
        ...(element.role === undefined ? {} : { role: element.role }),
        ...(element.name === undefined ? {} : { name: element.name }),
        ...(element.id === undefined ? {} : { id: element.id }),
        ...(element.type === undefined ? {} : { type: element.type }),
        ...(element.value === undefined ? {} : { value: element.value.slice(0, 400) }),
        editable: element.editable,
        visible: element.visible,
        obstructed: element.obstructed,
        focused: isFocused(observation, element),
      },
    ] as const),
    ]);
    const capture = observation as BrowserObservation & { readonly screenshot?: { readonly mediaType: string; readonly dataBase64: string } };
    return { id: observation.observationId, summary: `${observation.title || "Untitled page"} · ${observation.url} · ${observation.elements.length} controls · ${pageText.slice(0, 180)}`, complete: observation.complete, fields, ...(capture.screenshot === undefined ? {} : { image: capture.screenshot }) };
  }

  public async evidenceFor(step: any, task: TaskView, signal = new AbortController().signal): Promise<SurfaceEvidence> {
    const result = await this.observeExecution(task, signal);
    if (result.status !== "executed" || !isObservation(result.observation)) throw new Error(result.reason ?? "BROWSER_OBSERVE_FAILED");
    const observation = result.observation;
    const element = resolveElement(step, observation);
    if (!element) throw new Error("TARGET_REFERENCE_NOT_FOUND");
    const form = observation.forms.find((candidate) => candidate.controls.includes(element.index));
    const controls = form ? observation.elements.filter((candidate) => form.controls.includes(candidate.index)) : [element];
    const editing = step.action === "input_text" || step.action === "type";
    const submit = isSubmit(step, element, form, observation);
    const customButton = !editing && !submit && (element.role === "button" || element.tag === "button");
    const controlKind = editing ? "draft" : submit ? "submit" : "read";
    const observed = submit ? "commit" : editing ? "draft" : customButton ? "unknown" : "read";
    const automaticPersistence = editing && !isSensitiveField(element) ? automaticPersistenceFor(element, form, observation) : "absent";
    // Password input is an isolated credential handoff, not a business field:
    // the browser backend accepts it only with an explicit synthetic-login
    // opt-in, and its value remains absent from evidence/model history.
    const requiredCandidates = editing && isBusinessField(element) ? [element] : controls.filter((candidate) => isBusinessField(candidate) && (candidate.visible || !hasVisibleEquivalent(candidate, controls)));
    return adaptSurfaceEvidence({
      kind: "generic",
      surface: { sessionId: observation.pageId, generation: pageGenerationOf(observation.observationId), origin: observation.origin, path: safePath(observation.url), revision: businessFingerprint(observation) },
      target: { kind: form ? "form" : "control", displayName: element.name ?? element.id ?? element.role ?? "current control", identity: element.fingerprint, proof: form ? "form-instance" : "unknown" },
      // Keep the complete observed value in Host-local evidence. Review owns
      // privacy filtering and 320-character segmentation; a 300-character
      // preview here would look complete and could authorize the wrong text.
      fields: controls.filter(isBusinessField).map((candidate) => ({ key: `control:${candidate.index}`, label: candidate.name ?? candidate.id ?? candidate.role, value: candidate.value, publicValue: candidate.value, visibility: "private" as const, required: true, stable: true })),
      requiredFields: requiredCandidates.map((candidate) => `control:${candidate.index}`),
      control: { kind: controlKind, enabled: !element.disabled && element.visible && !element.obstructed, located: !element.obstructed, activation: step.action === "press" ? "keypress" : "click" },
      facts: { observed, submitBoundary: submit ? "confirmed" : customButton ? "unknown" : "absent", automaticPersistence, consequences: [] },
      source: { kind: "accessibility", direct: true, authoritative: true },
    });
  }

  /**
   * Wire the Host-owned live evidence reader into the single execution gate.
   * The callback supplied by Review must only compare/consume its permit; it
   * must never call the browser driver or create a second dispatch path.
   */
  public executionHooks(options: Pick<BrowserExecutionHooks, "authorize" | "registerIntent" | "recordReceipt"> = {}): BrowserExecutionHooks {
    return {
      captureEvidence: async ({ task, step, signal }) => this.evidenceFor(step as ActStepProposal, task, signal),
      ...(options.authorize === undefined ? {} : { authorize: options.authorize }),
      ...(options.registerIntent === undefined ? {} : { registerIntent: options.registerIntent }),
      ...(options.recordReceipt === undefined ? {} : { recordReceipt: options.recordReceipt }),
    };
  }

  private async observeExecution(task: TaskView, signal: AbortSignal): Promise<ExecutionResult> {
    if (!this.execution.observe) throw new Error("BROWSER_OBSERVE_UNAVAILABLE");
    return this.execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, request: { scope: "page" } }, signal });
  }
}

function isObservation(value: unknown): value is BrowserObservation {
  return Boolean(value && typeof value === "object" && Array.isArray((value as BrowserObservation).elements) && typeof (value as BrowserObservation).url === "string");
}

function referenceFor(observation: BrowserObservation, element: BrowserElementSnapshot): string {
  const sameRoleName = element.role && element.name
    ? observation.elements.filter((candidate) => candidate.role === element.role && candidate.name === element.name)
    : [];
  const sameId = element.id === undefined ? [] : observation.elements.filter((candidate) => candidate.id === element.id);
  if (element.id && sameId.length === 1) return `css:#${element.id}`;
  // A label-derived name on an editable element can change while the user is
  // typing (rich text is a common case). Prefer the observation-bound token
  // unless the control also exposes a stable field name; duplicate names are
  // temporary as well so the executor cannot guess between them.
  if (element.role && element.name && sameRoleName.length === 1 && (!element.editable || element.fieldName !== undefined)) return `role:${element.role}|${element.name}`;
  const focused = isFocused(observation, element);
  const reference: BrowserControlReference = {
    observationId: observation.observationId,
    index: element.index,
    fingerprint: element.fingerprint,
    ...(observation.domMutationVersion === undefined ? {} : { domMutationVersion: observation.domMutationVersion }),
    visible: element.visible,
    obstructed: element.obstructed,
    focused,
  };
  return encodeBrowserControlReference(reference);
}

function resolveElement(step: any, observation: BrowserObservation): BrowserElementSnapshot | undefined {
  const target = step.target ?? {};
  if (Array.isArray(target.coordinates) && target.coordinates.length === 2) {
    const [x, y] = target.coordinates.map(Number);
    const candidates = observation.elements.filter((element) => x >= element.rect.x && x <= element.rect.x + element.rect.width && y >= element.rect.y && y <= element.rect.y + element.rect.height);
    return candidates.filter((element) => !element.obstructed).sort((left, right) => left.rect.width * left.rect.height - right.rect.width * right.rect.height)[0] ?? candidates[0];
  }
  const reference = typeof target.reference === "string" ? target.reference.trim() : "";
  const temporary = decodeBrowserControlReference(reference);
  if (temporary !== undefined) {
    if (!sameObservationGeneration(temporary.observationId, observation.observationId) || temporary.domMutationVersion !== undefined && temporary.domMutationVersion !== observation.domMutationVersion) return undefined;
    return observation.elements.find((candidate) => candidate.fingerprint === temporary.fingerprint);
  }
  const control = /^control:(\d+)$/u.exec(reference);
  if (control) return observation.elements[Number(control[1])];
  if (reference.startsWith("role:")) {
    const [role, ...names] = reference.slice(5).split("|");
    return observation.elements.find((element) => element.role === role && (!names.length || element.name === names.join("|")));
  }
  if (reference.startsWith("css:#")) return observation.elements.find((element) => element.id === reference.slice(5));
  if (/^element:\d+$/u.test(reference)) return observation.elements[Number(reference.slice("element:".length))];
  return undefined;
}

function isSubmit(step: any, element: BrowserElementSnapshot, form: BrowserObservation["forms"][number] | undefined, observation: BrowserObservation): boolean {
  if (element.type === "submit" || hasCommitSignal(element)) return true;
  const key = typeof step.arguments?.key === "string" ? step.arguments.key.toLowerCase() : "";
  if (step.action === "press" && (key === "enter" || key === "return") && form?.method.toLowerCase() === "post") {
    return form.controls.some((index) => observation.elements[index]?.type === "submit");
  }
  return false;
}

function hasCommitSignal(element: BrowserElementSnapshot): boolean {
  // This is an observed application command/form action, not a label-only
  // guess. Review still owns approval; the signal only prevents a real send,
  // save, publish, or submit control from being treated as an ordinary read.
  const signals = element.actionSignals ?? [];
  const commitVerb = /(?:^|[=:\s.'"/])(?:send|share|submit|save|publish|delete|post)(?:$|[\s'"/?#(])/iu;
  if (signals
    .filter((signal) => /^(?:command|data-command|data-action|data-event|onclick|formaction|data-content-button)=/iu.test(signal))
    .some((signal) => commitVerb.test(signal))) return true;
  // An anchor can be the application's send/share control without a native
  // submit type. Only an explicit observed href whose path/query names a
  // write action qualifies; visible text, id, or a generic class never does.
  return signals.some((signal) => /^href=/iu.test(signal) && /(?:^|[/?#&=_-])(?:send|share|submit|save|publish|delete|post)(?:$|[/?#&=_-])/iu.test(signal.slice("href=".length)));
}

function isBusinessField(element: BrowserElementSnapshot): boolean {
  if (isSensitiveField(element) || element.type === "submit" || element.role === "button" || element.tag === "button") return false;
  return element.editable;
}

function isSensitiveField(element: BrowserElementSnapshot): boolean {
  if (element.type === "password") return true;
  const identity = `${element.fieldName ?? ""} ${element.id ?? ""} ${element.name ?? ""} ${element.type ?? ""}`;
  return /password|passcode|secret|token|credential|authorization|csrf|密码|(?:^|[_\-\s])pass(?:word|code)?(?:$|[_\-\s])/iu.test(identity);
}

function isFocused(observation: BrowserObservation, element: BrowserElementSnapshot): boolean {
  const focused = observation.focused;
  if (focused === undefined || focused.tag !== element.tag) return false;
  if (focused.id !== undefined || element.id !== undefined) return focused.id !== undefined && focused.id === element.id;
  if (focused.fieldName !== undefined || element.fieldName !== undefined) return focused.fieldName !== undefined && focused.fieldName === element.fieldName;
  return focused.value !== undefined && focused.value === element.value;
}

function sameObservationGeneration(left: string, right: string): boolean {
  const leftParts = left.split(":");
  const rightParts = right.split(":");
  return leftParts.length >= 2 && rightParts.length >= 2 && leftParts[0] === rightParts[0] && leftParts[1] === rightParts[1];
}

function automaticPersistenceFor(element: BrowserElementSnapshot, form: BrowserObservation["forms"][number] | undefined, observation: BrowserObservation): "absent" | "possible" | "unknown" {
  if ((element.autoSaveSignals?.length ?? 0) > 0) return "possible";
  const controls = form ? form.controls.map((index) => observation.elements[index]).filter((item): item is BrowserElementSnapshot => item !== undefined) : [];
  if (controls.some((item) => (item.autoSaveSignals?.length ?? 0) > 0)) return "possible";
  // A plain native editable control has no browser-side persistence boundary;
  // the form's POST only occurs through a later submit action. Custom
  // controls without observable persistence markers remain unknown above.
  if (element.editable && ["input", "textarea", "select"].includes(element.tag)) return "absent";
  return "unknown";
}

function hasVisibleEquivalent(element: BrowserElementSnapshot, controls: readonly BrowserElementSnapshot[]): boolean {
  if (element.visible) return false;
  return controls.some((candidate) => candidate.index !== element.index && candidate.visible && candidate.editable && candidate.role === element.role);
}

function safePath(url: string): string {
  try { return new URL(url).pathname; } catch { return "/"; }
}

function pageGenerationOf(observationId: string): string {
  const parts = observationId.split(":");
  return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : observationId;
}

function businessFingerprint(observation: BrowserObservation): string {
  return stableDigest({
    pageId: observation.pageId,
    origin: observation.origin,
    url: observation.url,
    title: observation.title,
    elements: observation.elements.map((element) => ({ index: element.index, tag: element.tag, role: element.role, name: element.name, id: element.id, fieldName: element.fieldName, type: element.type, value: element.value, checked: element.checked, selected: element.selected, disabled: element.disabled, editable: element.editable, autoSaveSignals: element.autoSaveSignals })),
    forms: observation.forms.map((form) => ({ id: form.id, name: form.name, action: form.action, method: form.method, controls: form.controls })),
  });
}

