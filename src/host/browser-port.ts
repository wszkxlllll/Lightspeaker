import { BROWSER_NAMED_KEYS, decodeBrowserControlReference, encodeBrowserControlReference, type BrowserControlReference, type BrowserObservation, type BrowserElementSnapshot } from "../browser/types.js";
import { adaptEmailEvidence, adaptSurfaceEvidence } from "../review/adapters.js";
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
        { name: "press", description: `Press one single key on one currently observed target using its current reference; supported named keys: ${BROWSER_NAMED_KEYS.join(", ")}; a single letter or digit is also allowed. Modifier combinations are unavailable. Re-observe if the target was rebuilt or obscured.`, effects: ["read", "draft", "commit", "unknown"], target: "either", inputSchema: { type: "object", properties: { key: { type: "string", description: `One named key (${BROWSER_NAMED_KEYS.join(", ")}), one letter, or one digit; no Ctrl/Alt/Shift combinations.` } }, required: ["key"] } },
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
    const modelElements = observation.elements.filter((element) => !isSensitiveField(element) && (element.visible || isFocused(observation, element) || isModelBusinessField(element)));
    const fields = Object.fromEntries([
      ["page:text", { value: pageText.slice(0, 16_000), visible: true, source: "body.innerText" }],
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
            obstructed: element.obstructed,
            focused: isFocused(observation, element),
          },
        ] as const;
      }),
    ]);
    const capture = observation as BrowserObservation & { readonly screenshot?: { readonly mediaType: string; readonly dataBase64: string } };
    return { id: observation.observationId, summary: `${observation.title || "Untitled page"} · ${observation.url} · ${observation.elements.length} controls`, complete: observation.complete, fields, ...(capture.screenshot === undefined ? {} : { image: capture.screenshot }) };
  }

  public async evidenceFor(step: any, task: TaskView, signal = new AbortController().signal): Promise<SurfaceEvidence> {
    const result = await this.observeExecution(task, signal);
    if (result.status !== "executed" || !isObservation(result.observation)) throw new Error(result.reason ?? "BROWSER_OBSERVE_FAILED");
    const observation = result.observation;
    const element = resolveElement(step, observation);
    if (!element) throw new Error("TARGET_REFERENCE_NOT_FOUND");
    // Some applications place a real submit button outside the native form
    // and invoke the form through an explicit command (Roundcube's Send is
    // `rcmail.command('send', ...)`).  When that command is observed and the
    // page exposes exactly one form, bind the button to that live form so the
    // confirmation includes the actual fields.  This remains evidence-only:
    // Review/Execution still require the current approval and mailbox gate.
    const form = formForElement(element, observation);
    const formControls = form ? observation.elements.filter((candidate) => form.controls.includes(candidate.index)) : [element];
    const editing = step.action === "input_text" || step.action === "type";
    const submit = isSubmit(step, element, form, observation);
    const emailEvidence = submit ? emailEvidenceFor(step, element, form, observation) : undefined;
    if (emailEvidence !== undefined) return emailEvidence;
    // Read actions must not inherit unrelated business fields merely because
    // the clicked control happens to sit inside a form. Drafts inspect the
    // whole editor context but only the edited control is required; commit
    // keeps the complete form for its hard missing-field checks.
    const controls = editing || submit ? formControls : [element];
    const safeNavigation = !editing && !submit && isSafeReadNavigation(element, observation);
    // A custom trigger has no defensible effect class from its label, role, or
    // arbitrary script marker. Keep it unknown until an application adapter
    // supplies a stable structural fact; never treat opening an editor as a
    // proven non-writing draft transition.
    const displayInteraction = !editing && !submit && isDisplayInteraction(element);
    const customButton = !editing && !submit && !safeNavigation && !displayInteraction && (element.role === "button" || element.tag === "button");
    const controlKind = editing ? "draft" : submit ? "submit" : "read";
    const observed = submit ? "commit" : editing ? "draft" : customButton ? "unknown" : "read";
    const automaticPersistence = editing && !isSensitiveField(element) ? automaticPersistenceFor(element, form, observation) : "absent";
    // Password input is an isolated credential handoff, not a business field:
    // the browser backend accepts it only with an explicit synthetic-login
    // opt-in, and its value remains absent from evidence/model history.
    const requiredCandidates = editing && isBusinessField(element)
      ? [element]
      : submit
        ? controls.filter((candidate) => isBusinessField(candidate) && (candidate.visible || !hasVisibleEquivalent(candidate, controls)))
        : [];
    return adaptSurfaceEvidence({
      kind: "generic",
      surface: { sessionId: observation.pageId, generation: pageGenerationOf(observation.observationId), origin: observation.origin, path: safePath(observation.url), revision: businessFingerprint(observation) },
      target: { kind: form ? "form" : "control", displayName: element.name ?? element.id ?? element.role ?? "current control", identity: element.fingerprint, proof: form ? "form-instance" : "unknown" },
      // Keep the complete observed value in Host-local evidence. Review owns
      // privacy filtering and 320-character segmentation; a 300-character
      // preview here would look complete and could authorize the wrong text.
      fields: controls.filter(isBusinessField).map((candidate) => {
        const value = evidenceValue(candidate, observation);
        const required = requiredCandidates.some((requiredCandidate) => requiredCandidate.index === candidate.index);
        return { key: `control:${candidate.index}`, label: candidate.name ?? candidate.id ?? candidate.role, value, publicValue: value, visibility: "private" as const, ...(required ? { required: true } : {}), stable: true };
      }),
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

function isDisplayInteraction(element: BrowserElementSnapshot): boolean {
  const signals = element.actionSignals ?? [];
  const controlsRegion = element.displayRelation === true;
  const stateRelation = signals.some((signal) => /^aria-(?:expanded|selected)=(?:true|false)$/iu.test(signal));
  const conflictingSignal = signals.some((signal) => /^(?:command|data-command|data-action|data-event|onclick|formaction|href|download|data-content-button)=/iu.test(signal));
  // These are structural disclosure/tab state markers from the live DOM. A
  // native type, label, class, arbitrary script marker, or a dangling ID
  // alone is never enough; custom script-backed buttons remain unknown.
  return controlsRegion && stateRelation && !conflictingSignal && (element.role === "button" || element.role === "tab" || element.tag === "button");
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
  return observation.elements.filter((candidate) => candidate.visible
    && candidate.editable
    && candidate.tag === "input"
    && candidate.role === "combobox"
    && candidate.id === undefined
    && candidate.fieldName === undefined
    && candidate.name === undefined);
}

function recipientControlForCompose(controls: readonly BrowserElementSnapshot[], observation: BrowserObservation): BrowserElementSnapshot | undefined {
  const named = uniqueEmailControl(controls, "recipients");
  if (named !== undefined && (named.visible || evidenceValue(named, observation) !== undefined)) return named;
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
    control: { kind: "submit", enabled: !element.disabled && element.visible && !element.obstructed, located: !element.obstructed, activation: step.action === "press" ? "keypress" : "click" },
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

function isSafeReadNavigation(element: BrowserElementSnapshot, observation: BrowserObservation): boolean {
  if (!((element.tag === "a" || element.role === "link" || element.role === "button") && !hasCommitSignal(element))) return false;
  const signals = element.actionSignals ?? [];
  const hrefSignal = signals.find((signal) => /^href=/iu.test(signal));
  if (hrefSignal === undefined) return false;
  const href = hrefSignal.slice("href=".length).trim();
  let target: URL;
  let current: URL;
  try {
    current = new URL(observation.url);
    target = new URL(href, current.href);
  } catch {
    return false;
  }
  if (target.origin !== observation.origin || !["http:", "https:"].includes(target.protocol)) return false;
  // A same-document hash or javascript-like UI trigger is not proven as a
  // read. It needs its own observed consequence instead of inheriting href.
  if (target.pathname === current.pathname && target.search === current.search && target.hash !== current.hash) return false;
  const routeText = `${target.pathname} ${target.search}`;
  // The download attribute changes a normal-looking same-origin anchor into
  // a file transfer.  Its href may still be a harmless-looking read route,
  // so keep this explicit signal unknown instead of treating it as navigation.
  if (signals.some((signal) => /^download=/iu.test(signal))) return false;
  if (/(?:send|share|submit|save|publish|delete|post|upload|attach|download|approve|confirm|activate|deactivate|enable|disable|revoke|remove|create|update|logout|logoff|signout)/iu.test(routeText)) return false;
  if (/\.(?:pdf|zip|docx?|xlsx?|pptx?|ics|csv)(?:$|[?#])/iu.test(target.pathname)) return false;
  const scripts = signals.filter((signal) => /^(?:command|data-command|data-action|data-event|onclick|formaction)=/iu.test(signal));
  if (scripts.length === 0) return true;
  const scriptText = scripts.join(" ");
  if (/(?:send|share|submit|save|publish|delete|post|upload|attach|download|approve|confirm|activate|deactivate|enable|disable|revoke|remove|create|update|logout|logoff|signout)/iu.test(scriptText)) return false;
  // Allow an explicit navigation expression or a command carrying a route;
  // arbitrary JavaScript next to a same-origin href remains unknown.
  return /(?:location|window\.open|navigate|redirect|route|switch-task|command\s*\(\s*['"]|(?:^|=)nav:)/iu.test(scriptText);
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

