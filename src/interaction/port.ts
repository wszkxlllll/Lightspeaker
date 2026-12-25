import { InteractionController, type ApprovalConsequence, type ApprovalDifference, type ApprovalField, type InteractionCallbacks, type PendingQuestionView, type ProgressInput, type TaskScopeSelection, type TaskScopeView } from "./protocol.js";
import { PhoneApi, type PhoneStartBackend, type SessionExpiryReason } from "../phone/api.js";
import { UnavailableVoiceProvider, VoiceSessionManager, type VoiceProvider } from "../phone/audio.js";
import { PairingService, type PairingSession } from "../phone/pairing.js";
import type { PublicTaskContinuation } from "../task/types.js";
import type { ConfirmationImage } from "../desktop/screenshot-crop.js";

interface PublicTaskView {
  readonly taskId: string;
  readonly status?: string;
  readonly revision?: number;
  readonly controlGeneration?: number;
  readonly scope?: TaskScopeView;
  readonly continuation?: PublicTaskContinuation;
  readonly pendingQuestion?: PendingQuestionView;
  readonly pendingApproval?: {
    readonly approvalId: string;
    readonly operationId?: string;
    readonly summary?: string;
    readonly expiresAt?: number;
    readonly title?: string;
    readonly action?: string;
    readonly target?: { readonly kind: string; readonly displayName: string };
    readonly fields?: readonly ApprovalField[];
    readonly differences?: readonly ApprovalDifference[];
    readonly consequences?: readonly ApprovalConsequence[];
    readonly speech?: { readonly text: string; readonly segments?: readonly string[]; readonly complete?: boolean };
    readonly completeness?: { readonly complete: boolean; readonly missing: readonly string[]; readonly uncertain: readonly string[] };
    readonly confirmation?: {
      readonly completeness?: { readonly complete: boolean; readonly missing: readonly string[]; readonly uncertain: readonly string[] };
      readonly fields?: readonly ApprovalField[];
      readonly differences?: readonly ApprovalDifference[];
      readonly consequences?: readonly ApprovalConsequence[];
      readonly screenImage?: { readonly available: true; readonly label: string };
    };
  };
  readonly lastResult?: unknown;
}

export interface InteractionPort {
  publish(view: PublicTaskView): Promise<void>;
  /** Public, redacted Host progress; it never mutates Task state. */
  publishProgress?(taskId: string, progress: ProgressInput): void;
  close(): Promise<void>;
  readonly pairing: PairingService;
  readonly voice: VoiceSessionManager;
  phoneApi: PhoneApi;
  controller(taskId: string): InteractionController;
  controllers(): ReadonlyMap<string, InteractionController>;
  bind(taskId: string, callbacks: InteractionCallbacks): void;
}

export interface PhonePortContext {
  readonly config?: { readonly port?: number; readonly phoneOrigin?: string };
  readonly interactionCallbacks?: (taskId: string) => InteractionCallbacks | undefined;
  readonly createTask?: (session: PairingSession) => Promise<{ readonly taskId: string; readonly snapshot?: unknown }>;
  readonly createTaskFromText?: (session: PairingSession, text: string, scope?: TaskScopeSelection, continuation?: PublicTaskContinuation, startBackend?: PhoneStartBackend) => Promise<{ readonly taskId: string }>;
  readonly onTaskCreationAborted?: (taskId: string, deviceId: string) => Promise<void> | void;
  readonly getTaskContinuation?: (session: PairingSession, taskId: string) => Promise<PublicTaskContinuation | undefined> | PublicTaskContinuation | undefined;
  readonly canStartNewTask?: (session: PairingSession, scope: TaskScopeSelection) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string };
  readonly voiceProvider?: VoiceProvider;
  readonly pairingService?: PairingService;
  readonly getPublicBootstrap?: (session?: PairingSession) => Readonly<Record<string, unknown>>;
  /** Resolve one current approval image; the callback must perform task/approval checks. */
  readonly getApprovalImage?: (input: {
    readonly session: PairingSession;
    readonly taskId: string;
    readonly approvalId: string;
    readonly revision: number;
    readonly controlGeneration: number;
    readonly signal?: AbortSignal;
  }) => Promise<ConfirmationImage | undefined>;
  readonly controlLeaseMs?: number;
  readonly onSessionConnected?: (session: PairingSession) => void;
  readonly onSessionExpired?: (session: PairingSession, reason: SessionExpiryReason) => void;
  readonly onTaskClaimed?: (taskId: string, deviceId: string) => void;
  readonly now?: () => number;
}

/**
 * Composition adapter consumed by Host wiring. It keeps one interaction
 * controller per task while leaving Task/Review/Execution as the source of
 * business truth. The Host may use `phoneApi` in its own HTTP listener.
 */
export function createInteractionPort(context: PhonePortContext = {}): InteractionPort {
  const controllers = new Map<string, InteractionController>();
  const pairing = context.pairingService ?? new PairingService();
  const voice = new VoiceSessionManager(context.voiceProvider ?? new UnavailableVoiceProvider());
  const getController = (_session: PairingSession, taskId: string): InteractionController | undefined => controllers.get(taskId);
  const port: InteractionPort = {
    pairing,
    voice,
    phoneApi: undefined as unknown as PhoneApi,
    controller(taskId) {
      const existing = controllers.get(taskId);
      if (existing) return existing;
      const created = new InteractionController(taskId, context.interactionCallbacks?.(taskId));
      controllers.set(taskId, created);
      return created;
    },
    bind(taskId, callbacks) {
      port.controller(taskId).bindCallbacks(callbacks);
    },
    controllers: () => controllers,
    async publish(view) {
      port.controller(view.taskId).syncTaskView(view);
    },
    publishProgress(taskId, progress) {
      port.controller(taskId).setProgress(progress);
    },
    async close() {
      port.phoneApi.close();
      await voice.close();
      controllers.clear();
    },
  };
  port.phoneApi = new PhoneApi({
    pairing,
    voice,
    getInteraction: (session, taskId) => getController(session, taskId),
    getPublicBootstrap: context.getPublicBootstrap,
    getApprovalImage: context.getApprovalImage,
    createTask: context.createTask,
    createTaskFromText: context.createTaskFromText,
    onTaskCreationAborted: context.onTaskCreationAborted,
    getTaskContinuation: context.getTaskContinuation,
    canStartNewTask: context.canStartNewTask,
    controlLeaseMs: context.controlLeaseMs,
    onSessionConnected: context.onSessionConnected,
    onSessionExpired: context.onSessionExpired,
    onTaskClaimed: context.onTaskClaimed,
    now: context.now,
    defaultOrigin: context.config?.phoneOrigin ?? (context.config?.port ? `https://localhost:${context.config.port}` : "https://localhost"),
  });
  return port;
}

export const createPhonePort = createInteractionPort;
