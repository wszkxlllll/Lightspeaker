import { BROWSER_NAMED_KEYS, browserActionSignalKind, decodeBrowserControlReference, encodeBrowserControlReference, type BrowserControlReference, type BrowserInspection, type BrowserObservation, type BrowserElementSnapshot, type BrowserKeyModifier, type BrowserTarget } from "../browser/types.js";
import { BROWSER_ALLOWED_KEY_CHORDS, isAllowedBrowserKeyChord } from "../browser/actions.js";
import { queryTerms } from "../browser/query-ranking.js";
import { adaptEmailEvidence, adaptSurfaceEvidence } from "../review/adapters.js";
import type { SurfaceEvidence } from "../review/contracts.js";
import type { AgentHandoff, AgentObservation } from "../agent/contracts.js";
import type { GuiBackendCapabilities } from "../provider/contracts.js";
import type { ActStepProposal } from "../provider/contracts.js";
import type { BrowserExecutionHooks } from "../execution/port.js";
import { stableDigest } from "../shared/ids.js";
import type { AgentProposal, ExecutionPort, ExecutionResult, TaskView } from "./contracts.js";

/** Host-side browser view projection. Dispatch remains owned by execution/port.ts. */
export class HostBrowserFacade {
  private readonly agentObservations = new Map<string, AgentObservationBinding>();
  private readonly approvedOrigins: ReadonlySet<string>;
  private readonly allowSensitiveFields: boolean;
  private readonly handoffEnabled: boolean;
  private readonly publicWeb: boolean;

  public constructor(private readonly execution: ExecutionPort, options: { readonly approvedOrigins?: readonly string[]; readonly allowSensitiveFields?: boolean; readonly handoffEnabled?: boolean; readonly publicWeb?: boolean } = {}) {
    this.approvedOrigins = new Set(options.approvedOrigins ?? []);
    this.allowSensitiveFields = options.allowSensitiveFields === true;
    this.handoffEnabled = options.handoffEnabled !== false;
    this.publicWeb = options.publicWeb === true;
  }

  public capabilities(): GuiBackendCapabilities {
    return {
      backendId: "lightspeaker-managed-edge",
      version: "v2",
      observe: { scopes: ["focused", "page"], supportsText: true, supportsStructured: true, supportsScreenshot: true, screenshotDescription: "The current isolated Edge page only." },
      actions: [
        { name: "click", description: "Click one currently observed control using its reference or coordinates. button=middle/right is sent only as page input; it does not control browser-native menus or switch tabs. Temporary references expire after a page rebuild.", effects: ["read", "draft", "commit", "unknown"], target: "either", inputSchema: { type: "object", additionalProperties: false, properties: { button: { enum: ["left", "middle", "right"] }, clickCount: { type: "integer", minimum: 1, maximum: 2 } } } },
        { name: "type", description: "Edit one currently observed editable field. mode=replace uses the existing safe replacement behavior; append/insert are passed only when the backend supports them.", effects: ["draft", "unknown"], target: "either", inputSchema: { type: "object", additionalProperties: false, properties: { text: { type: "string" }, mode: { enum: ["replace", "append", "insert"] } }, required: ["text"] } },
        { name: "press", description: `Press a key or controlled modifier combination on one current target; named keys include ${BROWSER_NAMED_KEYS.join(", ")}. Page-local modifier combinations are limited to ${BROWSER_ALLOWED_KEY_CHORDS.join(", ")}; other combinations (including Ctrl+Enter/Ctrl+S) remain unknown and are not treated as submit/save. Re-observe if the target was rebuilt or obscured.`, effects: ["read", "draft", "commit", "unknown"], target: "either", inputSchema: { type: "object", additionalProperties: false, properties: { key: { type: "string", description: "One named key, printable key, or a controlled key combination." }, modifiers: { type: "array", items: { enum: ["CTRL", "ALT", "SHIFT", "META"] }, maxItems: 4 } }, required: ["key"] } },
        { name: "scroll", description: "Scroll the current page viewport or an observed target into view. Use target.reference=page:viewport for viewport deltas; never invent a page script or DOM selector.", effects: ["read"], target: "either", inputSchema: { type: "object", additionalProperties: false, properties: { deltaX: { type: "number" }, deltaY: { type: "number" }, intoView: { type: "boolean" } } } },
        { name: "hover", description: "Move the pointer over one current observed target. This is a read-only observation aid; re-observe after scrolling.", effects: ["read"], target: "either", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
        { name: "focus", description: "Focus one current observed target. This is a read-only interaction aid and does not grant write permission; re-observe after scrolling.", effects: ["read"], target: "either", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
        { name: "select", description: "Choose one native select option by label or value on the current observed control. Selection remains a draft/possible side effect and is not a submission.", effects: ["draft", "unknown"], target: "either", inputSchema: { oneOf: [
          { type: "object", additionalProperties: false, properties: { label: { type: "string", minLength: 1 } }, required: ["label"] },
          { type: "object", additionalProperties: false, properties: { value: { type: "string", minLength: 1 } }, required: ["value"] },
        ] } },
        { name: "drag", description: "Drag from one current target to another using two observed endpoints. Drag is never assumed read-only; Review/Execution retain its actual effect.", effects: ["draft", "unknown"], target: "dual", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
        { name: "navigate", description: this.publicWeb ? "Navigate the current public HTTP(S) page. mode=open accepts a user-provided URL, a safe URL freshly observed as a link, or a model-selected public URL after blank cold start; back/forward/reload use current history. Public navigation never grants write permission." : "Navigate the current authorized page viewport. Use mode=open with an explicit user-provided URL, or mode=back/forward/reload without a URL; this never grants a new origin or write permission.", effects: ["read"], target: "reference", inputSchema: { oneOf: [
          { type: "object", additionalProperties: false, properties: { mode: { const: "open" }, url: { type: "string", minLength: 1 } }, required: ["mode", "url"] },
          { type: "object", additionalProperties: false, properties: { mode: { enum: ["back", "forward", "reload"] } }, required: ["mode"] },
        ] } },
      ],
    };
  }

  public async observeForAgent(task: TaskView, signal: AbortSignal): Promise<AgentObservation> {
    const result = await this.observeExecution(task, signal);
    if (result.status !== "executed" || !isObservation(result.observation)) throw new Error(result.reason ?? "BROWSER_OBSERVE_FAILED");
    this.rememberObservation(task, result.observation);
    return this.projectObservation(result.observation);
  }

  /** Keep the Host-local raw observation received by Runtime/Agent. The model
   * only receives projectObservation; Review may use this binding to issue one
   * targeted live re-observation for a queried control. */
  public rememberObservation(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">, observation: BrowserObservation): void {
    this.rememberObservationInternal(task.taskId, observation, task.revision, task.controlGeneration);
  }

  /** Runtime's compact continuation cache has only taskId; retain its raw
   * observation too, while target generation/fingerprint checks remain strict. */
  public rememberObservationForTaskId(taskId: string, observation: BrowserObservation): void {
    const previous = this.agentObservations.get(taskId);
    this.rememberObservationInternal(taskId, observation, previous?.revision, previous?.controlGeneration);
  }

  public projectObservation(observation: BrowserObservation): AgentObservation {
    const pageText = observation.text ?? "";
    const queryMatches = observation.elements.filter((element) => !isSensitiveField(element) && matchesObservationQuery(element, observation.query));
    const ordinaryElements = observation.elements.filter((element) => !isSensitiveField(element) && (isInViewport(element) || isFocused(observation, element) || isModelBusinessField(element)));
    // Query-scoped observations may intentionally contain an off-screen match.
    // Put those controls first so a useful hit is not lost behind the generic
    // 160-control bound; dispatch still requires a live visible target.
    const modelElements = dedupeElements([...queryMatches, ...ordinaryElements]).slice(0, 160);
    const queryMeta = observation.queryMeta;
    const nextOffset = queryNextOffset(queryMeta);
    const screenshotUnavailable = screenshotStatusOf(observation);
    const omittedControlCount = queryMeta?.omittedCandidateCount ?? Math.max(0, observation.elements.length - modelElements.length);
    const textTruncated = observation.textComplete === false || observation.textLength !== undefined && observation.textLength > pageText.length;
    const matchedControlCount = queryMeta?.matchingCandidateCount ?? queryMatches.length;
    const metadata = {
      width: observation.viewport.width,
      height: observation.viewport.height,
      deviceScaleFactor: observation.viewport.deviceScaleFactor,
      zoom: observation.viewport.zoom,
      scrollX: observation.scroll.x,
      scrollY: observation.scroll.y,
      ...(observation.observationMode === undefined ? {} : { observationMode: observation.observationMode }),
      ...(observation.query === undefined ? {} : { query: observation.query }),
      complete: observation.complete,
      textLength: observation.textLength ?? pageText.length,
      textTruncated,
      elementCount: observation.elements.length,
      projectedElementCount: modelElements.length,
      matchedControlCount,
      omittedControlCount,
      hasText: pageText.trim().length > 0,
      ...(screenshotUnavailable === undefined ? {} : { screenshotUnavailable }),
      ...(queryMeta === undefined ? {} : {
        resultOffset: queryMeta.resultOffset,
        resultLimit: queryMeta.resultLimit,
        totalCandidateCount: queryMeta.totalCandidateCount,
        matchingCandidateCount: queryMeta.matchingCandidateCount,
        returnedCandidateCount: queryMeta.returnedCandidateCount,
        omittedCandidateCount: queryMeta.omittedCandidateCount,
        hasMore: queryMeta.hasMore,
        ...(nextOffset === undefined ? {} : { nextOffset }),
        converged: queryMeta.converged,
        textComplete: queryMeta.textComplete,
        projectedTextLength: queryMeta.projectedTextLength,
        textNeighborhoodCount: queryMeta.textNeighborhoodCount,
        textMatchCount: queryMeta.textMatchCount,
        offscreenCandidateCount: queryMeta.offscreenCandidateCount,
        returnedOffscreenCount: queryMeta.returnedOffscreenCount,
        ambiguousNameGroups: queryMeta.ambiguousNameGroups,
        ambiguousNameCandidateCount: queryMeta.ambiguousNameCandidateCount,
      }),
      canContinue: !observation.complete || textTruncated || queryMeta?.hasMore === true || queryMeta?.converged === false,
    };
    const fields = Object.fromEntries([
      ["page:text", { value: pageText.slice(0, 16_000), visible: true, source: "body.innerText" }],
      ["page:viewport", metadata],
      ...modelElements.slice(0, 160).map((element) => {
        const name = modelName(element, pageText);
        const value = modelValue(element, pageText);
        return [
          `control:${element.index}`,
          {
            reference: referenceFor(observation, element),
            ...(element.role === undefined ? {} : { role: element.role }),
            ...(name === undefined ? {} : { name }),
            ...(element.id === undefined ? {} : { id: element.id }),
            ...(element.type === undefined ? {} : { type: element.type }),
            ...(value === undefined ? {} : { value }),
            editable: element.editable,
            visible: element.visible,
            inViewport: isInViewport(element),
            obstructed: element.obstructed,
            focused: isFocused(observation, element),
            ...(queryMatches.includes(element) ? { queryMatch: true } : {}),
            ...(!isInViewport(element) ? { offscreen: true, requiresScroll: true } : {}),
          },
        ] as const;
      }),
    ]);
    const capture = observation as BrowserObservation & { readonly screenshot?: { readonly mediaType: string; readonly dataBase64: string } };
    const summary = `${observation.title || "Untitled page"} · ${observation.url} · ${observation.elements.length} controls · viewport ${observation.viewport.width}x${observation.viewport.height} at ${observation.scroll.x},${observation.scroll.y}${textTruncated ? " · text truncated" : ""}${observation.query === undefined ? "" : ` · query ${observation.query}${queryMeta?.hasMore ? ` · results ${queryMeta.resultOffset}+${queryMeta.returnedCandidateCount}` : ""}`}`;
    return { id: observation.observationId, summary, complete: observation.complete, fields, ...(capture.screenshot === undefined ? {} : { image: capture.screenshot }) };
  }

  /**
   * Produce a small, non-actionable handoff only for an explicitly approved
   * browser origin. Sensitive-field opt-in disables this transfer entirely;
   * controls and references are never included.
   */
  public handoffObservation(observation: AgentObservation): AgentHandoff | undefined {
    if (!this.handoffEnabled || this.allowSensitiveFields || this.approvedOrigins.size === 0) return undefined;
    const sourceUrl = summaryUrl(observation.summary);
    if (sourceUrl === undefined) return undefined;
    let parsed: URL;
    try { parsed = new URL(sourceUrl); } catch { return undefined; }
    if (!this.approvedOrigins.has(parsed.origin)) return undefined;
    if (!isPublicHandoffHost(parsed.hostname)) return undefined;
    const page = observation.fields?.["page:text"];
    if (!page || typeof page !== "object" || Array.isArray(page) || typeof (page as Record<string, unknown>).value !== "string") return undefined;
    const text = (page as Record<string, unknown>).value as string;
    if (!text.trim()) return undefined;
    const title = observation.summary.split(" · ")[0]?.trim();
    return {
      sourceUrl: `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`.slice(0, 500),
      ...(title ? { title: title.slice(0, 240) } : {}),
      // Keep the bounded, privacy-approved source internally so Host can
      // validate a model-selected excerpt from later in a long page after an
      // environment switch. Context projection does not replay this body;
      // only an explicitly selected memory entry may cross the boundary.
      text,
      sourceKind: "approved-public-body",
    };
  }

  public async evidenceFor(step: any, task: TaskView, signal = new AbortController().signal): Promise<SurfaceEvidence> {
    const prepared = await this.observeForEvidence(step, task, signal);
    const result = prepared.result;
    if (result.status !== "executed" || !isObservation(result.observation)) throw new Error(result.reason ?? "BROWSER_OBSERVE_FAILED");
    let observation = result.observation;
    if (prepared.recoverable) return targetRecoveryEvidence(observation);
    if ((step.action === "navigate" || step.action === "scroll") && step.target?.reference === "page:viewport") return navigationEvidence(observation);
    if (step.action === "drag") {
      const from = step.target?.from;
      const to = step.target?.to;
      const source = from ? resolveElement({ target: from }, observation) : undefined;
      const destination = to ? resolveElement({ target: to }, observation) : undefined;
      if (!source || !destination || isSensitiveField(source) || isSensitiveField(destination)) return targetRecoveryEvidence(observation);
      return dragEvidence(observation, source, destination);
    }
    const coordinates = coordinatesForStep(step);
    let element = resolveElement(step, observation);
    if (coordinates !== undefined) {
      // A coordinate is not required to correspond to one of the projected
      // controls. Ask the live browser page for the real elementFromPoint
      // result before classifying its consequence. The same hit-test is still
      // repeated by SerialExecutor immediately before dispatch.
      const hitTest = await inspectCoordinateTarget(this.execution, coordinates, observation, signal);
      if (hitTest.attempted) {
        if (hitTest.inspection === undefined) return targetRecoveryEvidence(observation);
        observation = observationWithInspection(observation, hitTest.inspection);
        element = hitTest.inspection.element;
      }
    }
    if (!element || isSensitiveField(element)) {
      // If the backend cannot expose a live hit-test, a coordinate with a
      // projected control can retain the normal evidence path. A blank or
      // non-semantic point remains unproven rather than being guessed.
      return targetRecoveryEvidence(observation);
    }
    // Some applications place a real submit button outside the native form
    // and invoke the form through an explicit command (Roundcube's Send is
    // `rcmail.command('send', ...)`).  When that command is observed and the
    // page exposes exactly one form, bind the button to that live form so the
    // confirmation includes the actual fields.  This remains evidence-only:
    // Review/Execution still require the current approval and mailbox gate.
    const form = formForElement(element, observation);
    const formControls = form ? observation.elements.filter((candidate) => form.controls.includes(candidate.index)) : [element];
    const editing = step.action === "input_text" || step.action === "type" || step.action === "select";
    const submit = isSubmit(step, element, form, observation);
    const emailEvidence = submit ? emailEvidenceFor(step, element, form, observation) : undefined;
    if (emailEvidence !== undefined) return emailEvidence;
    // Read actions must not inherit unrelated business fields merely because
    // the clicked control happens to sit inside a form. Drafts inspect the
    // whole editor context but only the edited control is required; commit
    // keeps the complete form for its hard missing-field checks.
    const controls = editing || submit ? formControls : [element];
    const safeNavigation = !editing && !submit && isSafeReadNavigation(element, observation, this.publicWeb);
    // A custom trigger has no defensible effect class from its label, role, or
    // arbitrary script marker. Keep it unknown until an application adapter
    // supplies a stable structural fact; never treat opening an editor as a
    // proven non-writing draft transition.
    const displayInteraction = !editing && !submit && isDisplayInteraction(element);
    const readOnlyAid = step.action === "scroll" || step.action === "hover" || step.action === "focus" || step.action === "navigate";
    const ordinaryVisualRead = isOrdinaryVisualRead(step, element, form, observation, editing, submit, readOnlyAid, safeNavigation, displayInteraction);
    const customButton = !ordinaryVisualRead && !editing && !submit && !readOnlyAid && !safeNavigation && !displayInteraction && (element.role === "button" || element.tag === "button");
    const unprovenInteractive = !ordinaryVisualRead && !editing && !submit && !readOnlyAid && !safeNavigation && !displayInteraction && hasUnprovenReadBoundary(element);
    const unknownPressChord = isUnknownPressChord(step);
    const automaticPersistence = editing && !isSensitiveField(element) ? automaticPersistenceFor(element, form, observation) : "absent";
    // A native control in a same-origin GET form is a temporary query input,
    // not a durable edit. This remains fail-closed for autosave markers,
    // sensitive fields, external actions, and real submit boundaries.
    const temporaryQuery = editing && isTemporaryQueryControl(element, form, observation, automaticPersistence);
    const controlKind = temporaryQuery ? "read" : editing ? "draft" : submit ? "submit" : "read";
    const observed = unknownPressChord
      ? "unknown"
      : submit
        ? "commit"
        : temporaryQuery
          ? "read"
          : editing
            ? "draft"
            : readOnlyAid || ordinaryVisualRead || safeNavigation || displayInteraction
              ? "read"
              : customButton || unprovenInteractive
                ? "unknown"
                : "read";
    // A target scroll is the one read-only operation that intentionally starts
    // from a CSS-visible element outside the current viewport. It must still
    // resolve against this observation, but it does not need a viewport
    // hit-test or an enabled control before scrollIntoView runs. Every other
    // control action keeps the normal in-viewport/obstruction gate.
    const scrollIntoView = step.action === "scroll" && step.arguments?.intoView === true;
    const controlEnabled = scrollIntoView
      ? element.visible
      : !element.disabled && isInViewport(element) && !element.obstructed;
    // Password input is an isolated credential handoff, not a business field:
    // the browser backend accepts it only with an explicit synthetic-login
    // opt-in, and its value remains absent from evidence/model history.
    const requiredCandidates = editing && !temporaryQuery && isBusinessField(element)
      ? [element]
      : submit
        ? controls.filter((candidate) => isBusinessField(candidate) && (isInViewport(candidate) || !hasVisibleEquivalent(candidate, controls)))
        : [];
    return adaptSurfaceEvidence({
      kind: "generic",
      surface: { sessionId: observation.pageId, generation: pageGenerationOf(observation.observationId), origin: observation.origin, path: safePath(observation.url), revision: businessFingerprint(observation) },
      target: { kind: form ? "form" : "control", displayName: element.name ?? element.id ?? element.role ?? "current control", identity: element.fingerprint, proof: form ? "form-instance" : "unknown" },
      // Keep the complete observed value in Host-local evidence. Review owns
      // privacy filtering and 320-character segmentation; a 300-character
      // preview here would look complete and could authorize the wrong text.
      fields: controls.filter(isBusinessField).flatMap((candidate) => {
        const selectedTarget = step.action === "select" && candidate.index === element.index && candidate.tag === "select";
        const value = selectedTarget ? selectCurrentValue(candidate, observation) : evidenceValue(candidate, observation);
        const required = requiredCandidates.some((requiredCandidate) => requiredCandidate.index === candidate.index);
        const label = candidate.name ?? candidate.id ?? candidate.role;
        const current = { key: `control:${candidate.index}`, label: selectedTarget && label ? `${label} 当前值` : label, value, publicValue: value, visibility: "private" as const, ...(required ? { required: true } : {}), stable: true };
        if (!selectedTarget) return [current];
        const proposed = selectProposal(step.arguments);
        if (proposed === undefined) return [current];
        const proposedLabel = label === undefined ? "拟选择" : `${label} 拟选择`;
        return [current, { key: `control:${candidate.index}:proposed`, label: proposedLabel, value: proposed.value, publicValue: proposed.value, visibility: "private" as const, stable: false }];
      }),
      requiredFields: requiredCandidates.map((candidate) => `control:${candidate.index}`),
      ...(step.action === "select" && (element.tag !== "select" || selectProposal(step.arguments) === undefined) ? { uncertainFields: [`control:${element.index}:proposed`] } : {}),
      control: { kind: controlKind, enabled: controlEnabled, located: scrollIntoView ? element.visible : !element.obstructed, activation: step.action === "press" ? "keypress" : step.action === "scroll" ? "programmatic" : "click" },
      facts: { observed, submitBoundary: unknownPressChord ? "unknown" : submit ? "confirmed" : customButton || unprovenInteractive ? "unknown" : "absent", automaticPersistence, consequences: [] },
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

  private async observeExecution(task: TaskView, signal: AbortSignal, query?: string): Promise<ExecutionResult> {
    if (!this.execution.observe) throw new Error("BROWSER_OBSERVE_UNAVAILABLE");
    return this.execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, request: { scope: "page", ...(query === undefined ? {} : { query }) } }, signal });
  }

  private async observeForEvidence(step: any, task: TaskView, signal: AbortSignal): Promise<{ readonly result: ExecutionResult; readonly recoverable: boolean }> {
    const binding = this.agentObservations.get(task.taskId);
    const remembered = binding !== undefined
      && (binding.revision === undefined || binding.revision === task.revision)
      && (binding.controlGeneration === undefined || binding.controlGeneration === task.controlGeneration)
      ? binding.observation
      : undefined;
    const local = await this.localEvidenceObservation(step, remembered, signal);
    if (local !== undefined) return { result: { status: "executed", observation: local }, recoverable: false };
    const hint = targetHintForStep(step, remembered);
    if (hint?.invalid === true) {
      return { result: { status: "executed", observation: remembered }, recoverable: true };
    }
    if (hint?.query !== undefined) {
      let result = await this.observeExecution(task, signal, hint.query);
      if (result.status !== "executed" || !isObservation(result.observation)) {
        result = await this.observeExecution(task, signal);
        return { result, recoverable: true };
      }
      const liveObservation = result.observation;
      const allFound = hint.targets.every((target) => targetFoundInObservation(target, liveObservation));
      return { result, recoverable: !allFound };
    }
    return { result: await this.observeExecution(task, signal), recoverable: false };
  }

  /**
   * Reuse the model-bound observation after a real target inspection for
   * ordinary steps. A write-looking control, stale DOM generation, obstruction
   * or ambiguous target deliberately falls back to the existing full evidence
   * observation path.
   */
  private async localEvidenceObservation(step: any, remembered: BrowserObservation | undefined, signal: AbortSignal): Promise<BrowserObservation | undefined> {
    if (remembered === undefined) return undefined;
    if (step.action === "scroll" && step.target?.reference === "page:viewport" && step.effect !== "commit") return remembered;
    if (step.action === "drag") return undefined;
    const editing = step.action === "input_text" || step.action === "type" || step.action === "select";
    if (editing) {
      const cachedElement = resolveElement(step, remembered);
      const cachedForm = cachedElement === undefined ? undefined : formForElement(cachedElement, remembered);
      if (cachedForm === undefined || !cachedForm.controls.every((index) => remembered.elements.some((candidate) => candidate.index === index))) return undefined;
    }
    const target = browserTargetForStep(step, remembered);
    if (target === undefined) return undefined;
    const hint = targetHintForStep(step, remembered);
    if (hint?.invalid === true) return undefined;
    const inspectTarget = (this.execution as BrowserHitTestPort).inspectTarget;
    if (typeof inspectTarget !== "function") return undefined;
    let inspection: BrowserInspection;
    try {
      inspection = await inspectTarget.call(this.execution, target, signal);
    } catch {
      return undefined;
    }
    if (!sameObservationGeneration(inspection.observationId, remembered.observationId)) return undefined;
    const merged = observationWithInspection(remembered, inspection);
    return locallySafeEvidenceStep(step, inspection, merged, this.publicWeb) ? merged : undefined;
  }

  private rememberObservationInternal(taskId: string, observation: BrowserObservation, revision?: number, controlGeneration?: number): void {
    const previous = this.agentObservations.get(taskId);
    if (previous !== undefined && !isNewerObservation(previous.observation, observation)) return;
    this.agentObservations.set(taskId, { observation, ...(revision === undefined ? {} : { revision }), ...(controlGeneration === undefined ? {} : { controlGeneration }) });
  }
}

function isObservation(value: unknown): value is BrowserObservation {
  return Boolean(value && typeof value === "object" && Array.isArray((value as BrowserObservation).elements) && typeof (value as BrowserObservation).url === "string");
}

function summaryUrl(summary: string): string | undefined {
  return /https?:\/\/[^\s·\]]+/iu.exec(summary)?.[0];
}

function isPublicHandoffHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host === "::1") return false;
  if (/^127\./u.test(host) || /^10\./u.test(host) || /^192\.168\./u.test(host) || /^169\.254\./u.test(host)) return false;
  const private172 = /^172\.(\d{1,3})\./u.exec(host);
  if (private172 !== null && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return false;
  return true;
}

function screenshotStatusOf(observation: BrowserObservation): { readonly status: "unavailable"; readonly reason: string; readonly recoverable: true } | undefined {
  const value = (observation as BrowserObservation & { readonly screenshotUnavailable?: unknown }).screenshotUnavailable;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as { readonly status?: unknown; readonly reason?: unknown; readonly recoverable?: unknown };
  return candidate.status === "unavailable" && typeof candidate.reason === "string" && candidate.recoverable === true
    ? { status: "unavailable", reason: candidate.reason, recoverable: true }
    : undefined;
}

interface AgentObservationBinding {
  readonly observation: BrowserObservation;
  readonly revision?: number;
  readonly controlGeneration?: number;
}

function isNewerObservation(previous: BrowserObservation, next: BrowserObservation): boolean {
  if (previous.observationId === next.observationId) return false;
  if (previous.pageId !== next.pageId) return true;
  const previousParts = previous.observationId.split(":");
  const nextParts = next.observationId.split(":");
  const previousGeneration = Number(previousParts.at(-2));
  const nextGeneration = Number(nextParts.at(-2));
  const previousSequence = Number(previousParts.at(-1));
  const nextSequence = Number(nextParts.at(-1));
  if ([previousGeneration, nextGeneration, previousSequence, nextSequence].every(Number.isSafeInteger)) {
    return nextGeneration > previousGeneration || nextGeneration === previousGeneration && nextSequence > previousSequence;
  }
  return true;
}

interface TargetHint {
  readonly fingerprints: readonly string[];
  readonly targets: readonly any[];
  readonly query?: string;
  readonly invalid?: boolean;
}

function targetHintForStep(step: any, remembered: BrowserObservation | undefined): TargetHint | undefined {
  if (step.action === "navigate" && step.target?.reference === "page:viewport") return undefined;
  const targets = step.action === "drag" ? [step.target?.from, step.target?.to] : [step.target];
  if (remembered === undefined) {
    const tokens = targets.map(targetReferenceToken).filter((token): token is string => token !== undefined);
    return tokens.length === targets.length && tokens.length > 0
      ? { fingerprints: [], targets, query: [...new Set(tokens)].join(" ") }
      : undefined;
  }
  if (targets.some((target) => target === undefined)) return { fingerprints: [], targets, invalid: true };
  const elements: BrowserElementSnapshot[] = [];
  for (const target of targets) {
    const resolved = uniqueRememberedTarget(target, remembered);
    if (resolved === "invalid") return { fingerprints: [], targets, invalid: true };
    if (resolved !== undefined) elements.push(resolved);
  }
  if (elements.length !== targets.length) return undefined;
  if (elements.some((element) => isSensitiveField(element))) return { fingerprints: [], targets, invalid: true };
  const tokens = elements.map((element) => stableTargetToken(element, remembered)).filter((token): token is string => token !== undefined);
  if (tokens.length !== elements.length) return { fingerprints: elements.map((element) => element.fingerprint), targets };
  return { fingerprints: elements.map((element) => element.fingerprint), targets, query: [...new Set(tokens)].join(" ") };
}

function targetReferenceToken(target: any): string | undefined {
  const reference = typeof target?.reference === "string" ? target.reference.trim() : "";
  if (reference.startsWith("css:#")) return reference.slice(5).trim() || undefined;
  if (reference.startsWith("role:")) {
    const [, ...nameParts] = reference.slice(5).split("|");
    return nameParts.join("|").trim() || undefined;
  }
  return undefined;
}

function uniqueRememberedTarget(target: any, observation: BrowserObservation): BrowserElementSnapshot | "invalid" | undefined {
  if (!target || typeof target !== "object") return "invalid";
  if (Array.isArray(target.coordinates)) return undefined;
  const reference = typeof target.reference === "string" ? target.reference.trim() : "";
  if (!reference || reference === "page:viewport") return undefined;
  const temporary = decodeBrowserControlReference(reference);
  if (temporary !== undefined) {
    if (!sameObservationGeneration(temporary.observationId, observation.observationId)
      || temporary.domMutationVersion !== undefined && temporary.domMutationVersion !== observation.domMutationVersion) return "invalid";
    const matches = observation.elements.filter((candidate) => candidate.fingerprint === temporary.fingerprint && candidate.index === temporary.index);
    return matches.length === 1 ? matches[0] : "invalid";
  }
  if (reference.startsWith("role:")) {
    const [role, ...nameParts] = reference.slice(5).split("|");
    const matches = observation.elements.filter((candidate) => candidate.role === role && (!nameParts.length || candidate.name === nameParts.join("|")));
    return matches.length === 1 ? matches[0] : "invalid";
  }
  if (reference.startsWith("css:#")) {
    const matches = observation.elements.filter((candidate) => candidate.id === reference.slice(5));
    return matches.length === 1 ? matches[0] : "invalid";
  }
  const indexed = /^(?:control|element):(\d+)$/u.exec(reference);
  if (indexed) {
    const index = Number(indexed[1]);
    const matches = observation.elements.filter((candidate) => candidate.index === index);
    return matches.length === 1 ? matches[0] : "invalid";
  }
  return undefined;
}

function targetFoundInObservation(target: any, observation: BrowserObservation): boolean {
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  if (Array.isArray(target.coordinates)) return false;
  const reference = typeof target.reference === "string" ? target.reference.trim() : "";
  const temporary = decodeBrowserControlReference(reference);
  if (temporary !== undefined) return uniqueRememberedTarget(target, observation) !== undefined && uniqueRememberedTarget(target, observation) !== "invalid";
  if (reference.startsWith("role:")) {
    const [role, ...nameParts] = reference.slice(5).split("|");
    return observation.elements.filter((candidate) => candidate.role === role && (!nameParts.length || candidate.name === nameParts.join("|"))).length === 1;
  }
  if (reference.startsWith("css:#")) return observation.elements.filter((candidate) => candidate.id === reference.slice(5)).length === 1;
  const indexed = /^(?:control|element):(\d+)$/u.exec(reference);
  return indexed ? observation.elements.filter((candidate) => candidate.index === Number(indexed[1])).length === 1 : false;
}

function stableTargetToken(element: BrowserElementSnapshot, observation: BrowserObservation): string | undefined {
  for (const candidate of [element.id, element.fieldName, element.name]) {
    if (typeof candidate !== "string" || !candidate.trim() || queryTerms(candidate).length === 0) continue;
    const matches = observation.elements.filter((item) => item.id === candidate || item.fieldName === candidate || item.name === candidate);
    if (matches.length === 1) return candidate;
  }
  return undefined;
}

function targetRecoveryEvidence(observation: BrowserObservation): SurfaceEvidence {
  return adaptSurfaceEvidence({
    kind: "generic",
    surface: { sessionId: observation.pageId, generation: pageGenerationOf(observation.observationId), origin: observation.origin, path: safePath(observation.url), revision: businessFingerprint(observation) },
    target: { kind: "control", displayName: "current observed control", proof: "unknown" },
    fields: [],
    uncertainFields: ["target"],
    control: { kind: "read", enabled: false, located: false, activation: "other" },
    facts: { observed: "unknown", submitBoundary: "unknown", automaticPersistence: "unknown", consequences: [] },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
}

function isInViewport(element: BrowserElementSnapshot): boolean {
  // Older observation fixtures do not carry the newer geometric fact. Keep
  // their CSS-visible behavior as a compatibility fallback, while all live
  // browser observations use the explicit viewport result.
  return element.inViewport ?? element.visible;
}

function queryNextOffset(queryMeta: BrowserObservation["queryMeta"]): number | undefined {
  if (queryMeta?.hasMore !== true || !Number.isSafeInteger(queryMeta.resultOffset) || queryMeta.resultOffset < 0 || !Number.isSafeInteger(queryMeta.returnedCandidateCount) || queryMeta.returnedCandidateCount <= 0) return undefined;
  const next = queryMeta.resultOffset + queryMeta.returnedCandidateCount;
  return Number.isSafeInteger(next) ? next : undefined;
}

function selectProposal(args: unknown): { readonly kind: "label" | "value"; readonly value: string } | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const nested = record.option && typeof record.option === "object" && !Array.isArray(record.option) ? record.option as Record<string, unknown> : record;
  const label = typeof nested.label === "string" && nested.label.trim() ? nested.label.trim() : undefined;
  const value = typeof nested.value === "string" && nested.value.trim() ? nested.value.trim() : undefined;
  if (label !== undefined && value !== undefined || label === undefined && value === undefined) return undefined;
  return label === undefined ? { kind: "value", value: value! } : { kind: "label", value: label };
}

function selectCurrentValue(element: BrowserElementSnapshot, observation: BrowserObservation): string | undefined {
  return element.selected ?? evidenceValue(element, observation);
}

function pressChord(step: any): { readonly key: string; readonly modifiers: readonly string[] } | undefined {
  if (step.action !== "press" || typeof step.arguments?.key !== "string" || !step.arguments.key.trim()) return undefined;
  const parts = step.arguments.key.trim().split("+").map((part: string) => part.trim()).filter(Boolean);
  const key = parts.at(-1) ?? step.arguments.key.trim();
  const embedded = parts.length > 1 ? parts.slice(0, -1) : [];
  const explicit = step.arguments.modifiers;
  if (explicit !== undefined && (!Array.isArray(explicit) || explicit.some((item: unknown) => typeof item !== "string" || !item.trim()))) return { key, modifiers: ["<invalid>"] };
  return { key, modifiers: [...embedded, ...(Array.isArray(explicit) ? explicit.map((item: string) => item.trim()) : [])] };
}

function hasPressModifiers(step: any): boolean {
  const chord = pressChord(step);
  return chord !== undefined && chord.modifiers.length > 0;
}

function isUnknownPressChord(step: any): boolean {
  const chord = pressChord(step);
  if (chord === undefined || chord.modifiers.length === 0) return false;
  try {
    return !isAllowedBrowserKeyChord(chord.key, chord.modifiers.map((modifier) => modifier.toUpperCase() as BrowserKeyModifier));
  } catch {
    return true;
  }
}

function matchesObservationQuery(element: BrowserElementSnapshot, query: string | undefined): boolean {
  const terms = queryTerms(query);
  if (terms.length === 0) return false;
  const searchable = [element.name, element.id, element.fieldName, element.role, element.type, element.value]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLocaleLowerCase();
  return terms.some((term) => searchable.includes(term));
}

function dedupeElements(elements: readonly BrowserElementSnapshot[]): BrowserElementSnapshot[] {
  const seen = new Set<number>();
  const result: BrowserElementSnapshot[] = [];
  for (const element of elements) {
    if (seen.has(element.index)) continue;
    seen.add(element.index);
    result.push(element);
  }
  return result;
}

function navigationEvidence(observation: BrowserObservation): SurfaceEvidence {
  return adaptSurfaceEvidence({
    kind: "generic",
    surface: { sessionId: observation.pageId, generation: pageGenerationOf(observation.observationId), origin: observation.origin, path: safePath(observation.url), revision: businessFingerprint(observation) },
    target: { kind: "page", displayName: "authorized page", identity: observation.pageId, proof: "stable-record" },
    fields: [],
    requiredFields: [],
    control: { kind: "read", enabled: true, located: true, activation: "programmatic" },
    facts: { observed: "read", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
}

function dragEvidence(observation: BrowserObservation, source: BrowserElementSnapshot, destination: BrowserElementSnapshot): SurfaceEvidence {
  const signals = [...(source.actionSignals ?? []), ...(destination.actionSignals ?? [])].join(" ");
  const persistentSignal = /(?:sort|reorder|move|transfer|drop|upload|attach|save|submit|publish|delete|remove|create|update|assign|kanban|拖动|排序|移动|转移|上传|附件|保存|提交|删除)/iu.test(signals);
  const localEditable = source.editable || destination.editable || source.type === "range" || destination.type === "range" || source.role === "slider" || destination.role === "slider";
  const observed = persistentSignal ? "unknown" : localEditable ? "draft" : "unknown";
  const automaticPersistence = persistentSignal || [source, destination].some((element) => (element.autoSaveSignals?.length ?? 0) > 0) ? "unknown" : "absent";
  return adaptSurfaceEvidence({
    kind: "generic",
    surface: { sessionId: observation.pageId, generation: pageGenerationOf(observation.observationId), origin: observation.origin, path: safePath(observation.url), revision: businessFingerprint(observation) },
    target: { kind: "control", displayName: `${source.name ?? source.role ?? "source"} -> ${destination.name ?? destination.role ?? "drop target"}`, identity: stableDigest({ from: source.fingerprint, to: destination.fingerprint }), proof: "stable-record" },
    fields: [],
    requiredFields: [],
    control: { kind: observed === "draft" ? "draft" : "read", enabled: !source.disabled && !destination.disabled && isInViewport(source) && isInViewport(destination) && !source.obstructed && !destination.obstructed, located: !source.obstructed && !destination.obstructed, activation: "other" },
    facts: { observed, submitBoundary: persistentSignal ? "unknown" : "absent", automaticPersistence, consequences: [] },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
}

function referenceFor(observation: BrowserObservation, element: BrowserElementSnapshot): string {
  const sameRoleName = element.role && element.name
    ? observation.elements.filter((candidate) => candidate.role === element.role && candidate.name === element.name)
    : [];
  const sameId = element.id === undefined ? [] : observation.elements.filter((candidate) => candidate.id === element.id);
  if (element.id && sameId.length === 1 && safeCssId(element.id)) return `css:#${element.id}`;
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
    visible: isInViewport(element),
    obstructed: element.obstructed,
    focused,
  };
  return encodeBrowserControlReference(reference);
}

function safeCssId(id: string): boolean {
  // BrowserPage receives this as a querySelector selector. Keep generated
  // references to the unescaped CSS subset only; punctuation/whitespace must
  // use role/name or the observation-bound control reference instead.
  return /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(id);
}

function resolveElement(step: any, observation: BrowserObservation): BrowserElementSnapshot | undefined {
  const target = step.target ?? {};
  if (step.action === "drag" && target.from !== undefined) return resolveElement({ target: target.from }, observation);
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
  if (control) {
    const index = Number(control[1]);
    return observation.elements.find((element) => element.index === index) ?? observation.elements[index];
  }
  if (reference.startsWith("role:")) {
    const [role, ...names] = reference.slice(5).split("|");
    const matches = observation.elements.filter((element) => element.role === role && (!names.length || element.name === names.join("|")));
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (reference.startsWith("css:#")) return observation.elements.find((element) => element.id === reference.slice(5));
  if (/^element:\d+$/u.test(reference)) return observation.elements[Number(reference.slice("element:".length))];
  return undefined;
}

function isSubmit(step: any, element: BrowserElementSnapshot, form: BrowserObservation["forms"][number] | undefined, observation: BrowserObservation): boolean {
  if (element.type === "submit" || hasCommitSignal(element)) return true;
  const key = pressChord(step)?.key.toLowerCase() ?? "";
  if (step.action === "press" && !hasPressModifiers(step) && (key === "enter" || key === "return") && form?.method.toLowerCase() === "post") {
    return form.controls.some((index) => observation.elements[index]?.type === "submit");
  }
  return false;
}

function isDisplayInteraction(element: BrowserElementSnapshot): boolean {
  const signals = element.actionSignals ?? [];
  const controlsRegion = element.displayRelation === true;
  const stateRelation = signals.some((signal) => /^aria-(?:expanded|selected)=(?:true|false)$/iu.test(signal));
  const conflictingSignal = signals.some((signal) => /^(?:command|data-command|data-event|formaction|href|download|data-content-button)=/iu.test(signal));
  // These are structural disclosure/tab state markers from the live DOM.
  // `data-action`/`onclick` are not themselves proof of a write; an explicit
  // commit signal is handled separately by hasCommitSignal().
  return controlsRegion && stateRelation && !conflictingSignal && (element.role === "button" || element.role === "tab" || element.tag === "button");
}

function isOrdinaryVisualRead(
  step: any,
  element: BrowserElementSnapshot,
  form: BrowserObservation["forms"][number] | undefined,
  observation: BrowserObservation,
  editing: boolean,
  submit: boolean,
  readOnlyAid: boolean,
  safeNavigation: boolean,
  displayInteraction: boolean,
): boolean {
  if (step.effect !== "read" && step.effect !== "unknown" || editing || submit || readOnlyAid || safeNavigation || displayInteraction) return false;
  if (element.role !== "button" && element.tag !== "button") return false;
  if (!element.visible || !isInViewport(element) || element.obstructed || element.disabled) return false;
  // A type=button control inside a POST form is still an ordinary control.
  // A missing type follows HTML's submit default and remains conservative.
  if (form?.method?.toLowerCase() === "post" && element.type !== "button") return false;
  const signals = element.actionSignals ?? [];
  if (signals.some((signal) => /^(?:formaction|download|data-content-button)=/iu.test(signal))) return false;
  if (signals.some((signal) => /^href=/iu.test(signal) && !isSafeReadNavigation(element, observation))) return false;
  if (element.opensNewContext === true) return false;
  if ((element.autoSaveSignals?.length ?? 0) > 0) return false;
  return true;
}

function hasUnprovenReadBoundary(element: BrowserElementSnapshot): boolean {
  const signals = element.actionSignals ?? [];
  const anchorLike = element.tag === "a" || element.role === "link";
  if (anchorLike && signals.length > 0) return true;
  return signals.some((signal) => /^(?:formaction|download)=/iu.test(signal));
}

function coordinatesForStep(step: any): readonly [number, number] | undefined {
  const coordinates = step?.target?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2 || coordinates.some((value: unknown) => typeof value !== "number" || !Number.isFinite(value))) return undefined;
  return [coordinates[0] as number, coordinates[1] as number];
}

function browserTargetForStep(step: any, observation: BrowserObservation): BrowserTarget | undefined {
  const coordinates = coordinatesForStep(step);
  if (coordinates !== undefined) return { locator: { kind: "point", x: coordinates[0], y: coordinates[1] }, expectedPageId: observation.pageId };
  const reference = typeof step?.target?.reference === "string" ? step.target.reference.trim() : "";
  if (!reference || reference === "page:viewport") return undefined;
  const control = decodeBrowserControlReference(reference);
  if (control !== undefined) {
    return {
      locator: { kind: "control", observationId: control.observationId, index: control.index, fingerprint: control.fingerprint },
      expectedPageId: observation.pageId,
      expectedObservationId: control.observationId,
      ...(control.domMutationVersion === undefined ? {} : { expectedDomMutationVersion: control.domMutationVersion }),
      ...(control.focused ? { expectedFocused: true } : {}),
    };
  }
  if (reference.startsWith("css:")) return { locator: { kind: "css", selector: reference.slice(4) }, expectedPageId: observation.pageId };
  if (reference.startsWith("role:")) {
    const [role, ...nameParts] = reference.slice(5).split("|");
    if (!role.trim()) return undefined;
    return { locator: { kind: "role", role: role.trim(), ...(nameParts.length ? { name: nameParts.join("|").trim(), exactName: true } : {}) }, expectedPageId: observation.pageId };
  }
  const indexed = /^(?:control|element):(\d+)$/u.exec(reference);
  if (indexed) {
    const element = observation.elements.find((candidate) => candidate.index === Number(indexed[1])) ?? observation.elements[Number(indexed[1])];
    if (element === undefined) return undefined;
    return { locator: { kind: "control", observationId: observation.observationId, index: element.index, fingerprint: element.fingerprint }, expectedPageId: observation.pageId, expectedObservationId: observation.observationId, ...(observation.domMutationVersion === undefined ? {} : { expectedDomMutationVersion: observation.domMutationVersion }) };
  }
  return undefined;
}

function locallySafeEvidenceStep(step: any, inspection: BrowserInspection, observation: BrowserObservation, publicWeb = false): boolean {
  const element = inspection.element;
  if (!inspection.targetIsTopmost || element.obstructed || element.disabled || !element.visible || element.inViewport === false) return false;
  if (step.effect === "commit") return false;
  if (hasCommitSignal(element) || element.type === "submit" || (element.autoSaveSignals?.length ?? 0) > 0) return false;
  const action = typeof step.action === "string" ? step.action : "";
  const readOnlyAid = action === "scroll" || action === "hover" || action === "focus" || action === "navigate";
  if (readOnlyAid) return true;
  if (action === "press") {
    const chord = pressChord(step);
    if (chord === undefined || chord.modifiers.length > 0 || /^(?:enter|return|space)$/iu.test(chord.key)) return false;
  }
  const form = formForElement(element, observation);
  const editing = action === "input_text" || action === "type" || action === "select";
  // A query-scoped observation may contain the edited control but omit its
  // form or sibling controls. Do not infer absent auto-save markers from that
  // narrow projection: get a complete evidence observation first.
  if (editing && (form === undefined || !form.controls.every((index) => observation.elements.some((candidate) => candidate.index === index)))) return false;
  if (editing && automaticPersistenceFor(element, form, observation) !== "absent") return false;
  if (editing && (step.effect === "draft" || step.effect === "unknown")) return element.editable || action === "select" && element.tag === "select";
  if (step.effect !== "read" && step.effect !== "unknown") return false;
  const submit = isSubmit(step, element, form, observation);
  const safeNavigation = !editing && !submit && isSafeReadNavigation(element, observation, publicWeb);
  const displayInteraction = !editing && !submit && isDisplayInteraction(element);
  return isOrdinaryVisualRead(step, element, form, observation, editing, submit, readOnlyAid, safeNavigation, displayInteraction)
    || safeNavigation
    || displayInteraction;
}

type BrowserHitTestPort = ExecutionPort & {
  inspectTarget?: (target: BrowserTarget, signal: AbortSignal) => Promise<BrowserInspection>;
};

async function inspectCoordinateTarget(
  execution: ExecutionPort,
  coordinates: readonly [number, number],
  observation: BrowserObservation,
  signal: AbortSignal,
): Promise<{ readonly attempted: boolean; readonly inspection?: BrowserInspection }> {
  const inspectTarget = (execution as BrowserHitTestPort).inspectTarget;
  if (typeof inspectTarget !== "function") return { attempted: false };
  const target: BrowserTarget = {
    locator: { kind: "point", x: coordinates[0], y: coordinates[1] },
    expectedPageId: observation.pageId,
  };
  try {
    return { attempted: true, inspection: await inspectTarget.call(execution, target, signal) };
  } catch {
    return { attempted: true };
  }
}

function observationWithInspection(observation: BrowserObservation, inspection: BrowserInspection): BrowserObservation {
  const element = inspection.targetIsTopmost || inspection.element.obstructed
    ? inspection.element
    : { ...inspection.element, obstructed: true };
  return {
    ...observation,
    observationId: inspection.observationId,
    pageId: inspection.pageId,
    url: inspection.url,
    domMutationVersion: inspection.domMutationVersion ?? observation.domMutationVersion,
    elements: [...observation.elements.filter((candidate) => candidate.index !== element.index), element],
    complete: inspection.pageComplete,
  };
}

function formForElement(element: BrowserElementSnapshot, observation: BrowserObservation): BrowserObservation["forms"][number] | undefined {
  const associated = observation.forms.find((candidate) => candidate.controls.includes(element.index));
  if (associated !== undefined) return associated;
  if (!hasCommitSignal(element)) return undefined;
  // A form-outside command may bind only to one independently identifiable
  // compose context. Multiple compose forms are intentionally ambiguous even
  // when one happens to be visually adjacent to the command.
  const composeForms = observation.forms.filter((candidate) => isComposeForm(candidate, observation));
  return composeForms.length === 1 ? composeForms[0] : undefined;
}

type EmailField = "account" | "recipients" | "cc" | "bcc" | "replyTo" | "followupTo" | "subject" | "body" | "attachments";

function controlsForForm(form: BrowserObservation["forms"][number], observation: BrowserObservation): readonly BrowserElementSnapshot[] {
  return observation.elements.filter((candidate) => form.controls.includes(candidate.index));
}

function anonymousRecipientControls(observation: BrowserObservation): readonly BrowserElementSnapshot[] {
  return observation.elements.filter((candidate) => isInViewport(candidate)
    && candidate.editable
    && candidate.tag === "input"
    && candidate.role === "combobox"
    && candidate.id === undefined
    && candidate.fieldName === undefined
    && candidate.name === undefined);
}

function recipientControlForCompose(controls: readonly BrowserElementSnapshot[], observation: BrowserObservation): BrowserElementSnapshot | undefined {
  const named = uniqueEmailControl(controls, "recipients");
  if (named !== undefined && (isInViewport(named) || evidenceValue(named, observation) !== undefined)) return named;
  const anonymous = anonymousRecipientControls(observation);
  return anonymous.length === 1 ? anonymous[0] : undefined;
}

function fieldKind(element: BrowserElementSnapshot): EmailField | undefined {
  const identity = `${element.fieldName ?? ""} ${element.id ?? ""} ${element.name ?? ""}`.toLocaleLowerCase();
  if (/(?:^|[_\-\s])(?:bcc|blind.?carbon.?copy)(?:$|[_\-\s])|密送/u.test(identity)) return "bcc";
  if (/(?:^|[_\-\s])(?:cc|carbon.?copy)(?:$|[_\-\s])|抄送/u.test(identity)) return "cc";
  if (/(?:reply.?to|replyto|回复)/u.test(identity)) return "replyTo";
  if (/(?:follow.?up.?to|followupto|后续)/u.test(identity)) return "followupTo";
  if (/(?:attach|file|附件)/u.test(identity) || element.type === "file") return "attachments";
  if (/(?:subject|title|主题)/u.test(identity)) return "subject";
  if (/(?:message|body|content|正文|内容)/u.test(identity)) return "body";
  if (/(?:^|[_\-\s])(?:to|recipient|recipients|收件|收件人)(?:$|[_\-\s])/u.test(identity)) return "recipients";
  if (/(?:^|[_\-\s])(?:from|sender|account|发件|发件人)(?:$|[_\-\s])/u.test(identity)) return "account";
  return undefined;
}

function uniqueEmailControl(controls: readonly BrowserElementSnapshot[], kind: EmailField): BrowserElementSnapshot | undefined {
  const matches = controls.filter((candidate) => fieldKind(candidate) === kind);
  return matches.length === 1 ? matches[0] : undefined;
}

function isComposeForm(form: BrowserObservation["forms"][number], observation: BrowserObservation): boolean {
  const controls = controlsForForm(form, observation);
  return recipientControlForCompose(controls, observation) !== undefined
    && uniqueEmailControl(controls, "subject") !== undefined
    && uniqueEmailControl(controls, "body") !== undefined;
}

function hasEmailSendSignal(element: BrowserElementSnapshot): boolean {
  return (element.actionSignals ?? [])
    .filter((signal) => /^(?:command|data-command|data-action|data-event|onclick|formaction|data-content-button)=/iu.test(signal))
    .some((signal) => /(?:^|[=:\s.'"/])send(?:$|[\s'"/?#(])/iu.test(signal));
}

function emailEvidenceFor(step: any, element: BrowserElementSnapshot, form: BrowserObservation["forms"][number] | undefined, observation: BrowserObservation): SurfaceEvidence | undefined {
  if (form === undefined || !isComposeForm(form, observation) || !(element.type === "submit" || hasEmailSendSignal(element))) return undefined;
  const controls = controlsForForm(form, observation);
  const accountControl = uniqueEmailControl(controls, "account");
  const recipientControl = recipientControlForCompose(controls, observation);
  const ccControl = uniqueEmailControl(controls, "cc");
  const bccControl = uniqueEmailControl(controls, "bcc");
  const replyToControl = uniqueEmailControl(controls, "replyTo");
  const followupToControl = uniqueEmailControl(controls, "followupTo");
  const subjectControl = uniqueEmailControl(controls, "subject");
  const bodyControl = uniqueEmailControl(controls, "body");
  const attachmentControl = uniqueEmailControl(controls, "attachments");
  const account = nonEmptyValue(accountControl, observation);
  const from = nonEmptyValue(accountControl, observation);
  const recipients = addressList(recipientControl, observation, true);
  const cc = optionalAddressList(ccControl, observation);
  const bcc = optionalAddressList(bccControl, observation);
  const replyTo = optionalAddressList(replyToControl, observation);
  const followupTo = optionalAddressList(followupToControl, observation);
  const subject = scalarValue(subjectControl, observation);
  const body = scalarValue(bodyControl, observation);
  const attachments = attachmentList(attachmentControl, observation);
  const targetIdentity = account === undefined ? undefined : stableDigest({ pageId: observation.pageId, origin: observation.origin, path: safePath(observation.url), form: { index: form.index, id: form.id, name: form.name }, account });
  return adaptEmailEvidence({
    surface: { sessionId: observation.pageId, generation: pageGenerationOf(observation.observationId), origin: observation.origin, path: safePath(observation.url), revision: businessFingerprint(observation) },
    target: { kind: "mail-compose", displayName: account ?? "邮件编辑", ...(targetIdentity === undefined ? {} : { identity: targetIdentity }), proof: targetIdentity === undefined ? "unknown" : "account-record" },
    ...(account === undefined ? {} : { account }),
    ...(from === undefined ? {} : { from }),
    ...(recipients === undefined ? {} : { recipients }),
    ...(cc === undefined ? {} : { cc }),
    ...(bcc === undefined ? {} : { bcc }),
    ...(replyTo === undefined ? {} : { replyTo }),
    ...(followupTo === undefined ? {} : { followupTo }),
    ...(subject === undefined ? {} : { subject }),
    ...(body === undefined ? {} : { body }),
    ...(attachments === undefined ? {} : { attachments }),
    ...(recipients === undefined ? {} : {
      consequences: [{ key: "external-disclosure", kind: "external-disclosure", label: "recipients", value: recipients, publicValue: recipients.join(", "), source: "application", status: "confirmed" as const }],
    }),
    observed: "commit",
    submitBoundary: "confirmed",
    automaticPersistence: "absent",
    control: { kind: "submit", enabled: !element.disabled && isInViewport(element) && !element.obstructed, located: !element.obstructed, activation: step.action === "press" ? "keypress" : "click" },
    source: { kind: "application", direct: true, authoritative: true },
  });
}

function scalarValue(element: BrowserElementSnapshot | undefined, observation: BrowserObservation): string | undefined {
  if (element === undefined) return undefined;
  const value = evidenceValue(element, observation);
  return value === undefined ? undefined : value;
}

function nonEmptyValue(element: BrowserElementSnapshot | undefined, observation: BrowserObservation): string | undefined {
  const value = scalarValue(element, observation)?.trim();
  return value ? value : undefined;
}

function addressList(element: BrowserElementSnapshot | undefined, observation: BrowserObservation, requireOne: boolean): readonly string[] | undefined {
  if (element === undefined) return undefined;
  const value = evidenceValue(element, observation);
  if (value === undefined) return undefined;
  const addresses = value.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu) ?? [];
  if (value.trim() && addresses.length === 0) return undefined;
  if (requireOne && addresses.length === 0) return undefined;
  return [...new Set(addresses.map((address) => address.toLowerCase()))];
}

function optionalAddressList(element: BrowserElementSnapshot | undefined, observation: BrowserObservation): readonly string[] {
  return element === undefined ? [] : addressList(element, observation, false) ?? [];
}

function attachmentList(element: BrowserElementSnapshot | undefined, observation: BrowserObservation): readonly string[] | undefined {
  if (element === undefined) {
    // An explicit attachment region with no file control or listed item is a
    // read of an empty attachment set. Without that region, keep the value
    // unknown rather than inferring emptiness from an unrelated page.
    if (observation.elements.some((candidate) => fieldKind(candidate) === "attachments" && (candidate.editable || candidate.type === "file"))) return undefined;
    const region = observation.elements.find((candidate) => candidate.role === "region" && /attachment|附件/iu.test(candidate.name ?? ""));
    return region === undefined ? undefined : [];
  }
  const value = evidenceValue(element, observation)?.trim() ?? "";
  if (!value) return [];
  return value.split(/[;,\n]/u).map((item) => item.trim()).filter(Boolean);
}

function hasCommitSignal(element: BrowserElementSnapshot): boolean {
  // BrowserPage already extracted the explicit application effect. Review
  // consumes that classification rather than maintaining a second verb list.
  return (element.actionSignals ?? []).some((signal) => browserActionSignalKind(signal) === "effect");
}

function isSafeReadNavigation(element: BrowserElementSnapshot, observation: BrowserObservation, publicWeb = false): boolean {
  if (!((element.tag === "a" || element.role === "link" || element.role === "button") && !hasCommitSignal(element))) return false;
  const signals = element.actionSignals ?? [];
  const hrefSignal = signals.find((signal) => /^href=/iu.test(signal));
  if (hrefSignal === undefined && element.navigationUrl === undefined) return false;
  const href = hrefSignal === undefined ? "" : hrefSignal.slice("href=".length).trim();
  let target: URL;
  let current: URL;
  try {
    current = new URL(observation.url);
    target = new URL(element.navigationUrl ?? href, current.href);
  } catch {
    return false;
  }
  if ((!publicWeb && target.origin !== observation.origin) || !["http:", "https:"].includes(target.protocol)) return false;
  // A same-document hash or javascript-like UI trigger is not proven as a
  // read. It needs its own observed consequence instead of inheriting href.
  if (target.pathname === current.pathname && target.search === current.search && target.hash !== current.hash) return false;
  // The download attribute changes a normal-looking same-origin anchor into
  // a file transfer.  Its href may still be a harmless-looking read route,
  // so keep this explicit signal unknown instead of treating it as navigation.
  if (signals.some((signal) => /^download=/iu.test(signal))) return false;
  if (publicWeb) {
    // Public links keep actual action endpoints protected, but match complete
    // route/action tokens instead of arbitrary words inside an article slug or
    // search query. The restricted path retains its historical allow-list.
    if (hasDangerousNavigationRoute(target)) return false;
  } else {
    const routeText = `${target.pathname} ${target.search}`;
    if (/(?:send|share|submit|save|publish|delete|post|upload|attach|download|approve|confirm|activate|deactivate|enable|disable|revoke|remove|create|update|logout|logoff|signout)/iu.test(routeText)) return false;
    if (/\.(?:pdf|zip|docx?|xlsx?|pptx?|ics|csv)(?:$|[?#])/iu.test(target.pathname)) return false;
  }
  const scripts = signals.filter((signal) => /^(?:command|data-command|data-action|data-event|onclick|formaction)=/iu.test(signal));
  if (scripts.length === 0) return true;
  const scriptText = scripts.join(" ");
  if (/(?:send|share|submit|save|publish|delete|post|upload|attach|download|approve|confirm|activate|deactivate|enable|disable|revoke|remove|create|update|logout|logoff|signout)/iu.test(scriptText)) return false;
  // Allow an explicit navigation expression or a command carrying a route;
  // arbitrary JavaScript next to a same-origin href remains unknown.
  if (publicWeb) return true;
  return /(?:location|window\.open|navigate|redirect|route|switch-task|command\s*\(\s*['"]|(?:^|=)nav:)/iu.test(scriptText);
}

const DANGEROUS_NAVIGATION_TOKENS = new Set([
  "send", "share", "submit", "save", "publish", "delete", "post", "upload", "attach", "download",
  "approve", "confirm", "activate", "deactivate", "enable", "disable", "revoke", "remove", "create",
  "update", "logout", "logoff", "signout",
]);
const NAVIGATION_ACTION_KEYS = new Set(["action", "command", "method", "operation", "intent", "task", "route", "do", "_task"]);

function normalizedNavigationToken(value: string): string {
  try { return decodeURIComponent(value).trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, ""); }
  catch { return value.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, ""); }
}

function hasDangerousNavigationRoute(target: URL): boolean {
  if (/\.(?:pdf|zip|docx?|xlsx?|pptx?|ics|csv)(?:$|[?#])/iu.test(target.pathname)) return true;
  const pathTokens = target.pathname.split("/").map(normalizedNavigationToken).filter(Boolean);
  if (pathTokens.some(isDangerousNavigationToken)) return true;
  for (const [key, value] of target.searchParams) {
    const normalizedKey = normalizedNavigationToken(key);
    const normalizedValue = normalizedNavigationToken(value);
    if (isDangerousNavigationToken(normalizedKey) && (!value || /^(?:1|true|yes)$/iu.test(value))) return true;
    if (NAVIGATION_ACTION_KEYS.has(normalizedKey) && isDangerousNavigationToken(normalizedValue)) return true;
  }
  return false;
}

function isDangerousNavigationToken(token: string): boolean {
  if (DANGEROUS_NAVIGATION_TOKENS.has(token)) return true;
  const compact = token.replace(/-/gu, "");
  if ([...DANGEROUS_NAVIGATION_TOKENS].some((action) => action.replace(/-/gu, "") === compact)) return true;
  // Compound endpoint names such as delete-account, sign-out, save-settings,
  // and remove-user retain an action prefix. Avoid broad suffix matching so a
  // normal article slug such as how-to-delete remains readable.
  return [...DANGEROUS_NAVIGATION_TOKENS]
    .filter((action) => action !== "post" && action !== "share")
    .some((action) => {
      const compactAction = action.replace(/-/gu, "");
      return compact.startsWith(compactAction) && compact.length > compactAction.length;
    });
}

function isBusinessField(element: BrowserElementSnapshot): boolean {
  if (isSensitiveField(element) || element.type === "submit" || element.role === "button" || element.tag === "button") return false;
  return element.editable;
}

function isModelBusinessField(element: BrowserElementSnapshot): boolean {
  return ["account", "recipients", "cc", "bcc", "replyTo", "followupTo", "subject", "body", "attachments"].includes(fieldKind(element) ?? "");
}

function modelValue(element: BrowserElementSnapshot, pageText: string): string | undefined {
  const value = element.value;
  if (value === undefined) return undefined;
  // A visible rich editor already contributes its text through body.innerText;
  // avoid sending that same long body/signature a second time as a control
  // value. Native textareas whose value is not painted remain structured.
  if (value.length >= 24 && normalizedContains(pageText, value) && (element.tag === "div" || element.role === "generic")) return undefined;
  return value.slice(0, 400);
}

function modelName(element: BrowserElementSnapshot, pageText: string): string | undefined {
  const name = element.name;
  const value = element.value;
  // Generic contenteditable elements often expose their live body as the
  // accessible name when they have no label.  Keep the structural reference,
  // but do not send that same body a third time as name/value/page text.
  if (name !== undefined && value !== undefined && value.length >= 24
    && (element.tag === "div" || element.role === "generic")
    && normalizedContains(pageText, value) && normalizedContains(value, name)) return undefined;
  return name;
}

function normalizedContains(haystack: string, needle: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
  const left = normalize(haystack);
  const right = normalize(needle);
  return right.length > 0 && left.includes(right);
}

/**
 * Tokenized recipient editors keep the live input empty after a chip is
 * committed. Recover only the labelled address span from the current visible
 * page text; do not copy the entire page into Review evidence.
 */
function evidenceValue(element: BrowserElementSnapshot, observation: BrowserObservation): string | undefined {
  if (typeof element.value === "string" && element.value.trim()) return element.value;
  if (element.role !== "combobox" || !element.editable) return element.value;
  const text = observation.text ?? "";
  const labelled = /(?:收件人|recipient|to)\s+([\s\S]*?)(?=\s+(?:主题|subject|抄送|cc|密送|bcc|回复|reply)\b|$)/iu.exec(text)?.[1] ?? "";
  const addresses = labelled.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu) ?? [];
  return addresses.length ? [...new Set(addresses.map((address) => address.toLowerCase()))].join(", ") : element.value;
}

function isSensitiveField(element: BrowserElementSnapshot): boolean {
  // `sensitive` is an optional source-side annotation. Read it structurally
  // so this Host adapter remains buildable against older BrowserElementSnapshot
  // versions while newer browser sources can still mark custom sensitive data.
  if ((element as BrowserElementSnapshot & { sensitive?: unknown }).sensitive === true) return true;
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

function isTemporaryQueryControl(
  element: BrowserElementSnapshot,
  form: BrowserObservation["forms"][number] | undefined,
  observation: BrowserObservation,
  automaticPersistence: "absent" | "possible" | "unknown",
): boolean {
  if (form === undefined || form.method.toLowerCase() !== "get" || automaticPersistence !== "absent" || isSensitiveField(element) || !element.editable || !["input", "textarea", "select"].includes(element.tag)) return false;
  let action: URL;
  try { action = new URL(form.action, observation.url); }
  catch { return false; }
  if (action.origin !== observation.origin || !["http:", "https:"].includes(action.protocol)) return false;
  const route = `${action.pathname} ${action.search}`;
  if (/(?:send|share|submit|save|publish|delete|post|upload|attach|download|approve|confirm|activate|deactivate|enable|disable|revoke|remove|create|update|logout|logoff|signout)/iu.test(route)) return false;
  return !/\.(?:pdf|zip|docx?|xlsx?|pptx?|ics|csv)(?:$|[?#])/iu.test(action.pathname);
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
  if (isInViewport(element)) return false;
  return controls.some((candidate) => candidate.index !== element.index && isInViewport(candidate) && candidate.editable && candidate.role === element.role);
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

