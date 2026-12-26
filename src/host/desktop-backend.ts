import type { AgentObservation } from "../agent/contracts.js";
import type { HostBackendAgentBrowser, HostBackendFactory, HostBackendFactoryContext, HostBackendSession, HostLearningHooks } from "./backend-contracts.js";
import type { HostBackendDescriptor } from "./backend-contracts.js";
import { DesktopExecutionPort } from "../desktop/execution.js";
import { DesktopHostFacade } from "../desktop/facade.js";
import { DesktopReviewPort } from "../desktop/review.js";
import { DesktopVerifierPort } from "../desktop/verifier.js";
import { isDesktopObservation, validateDesktopDriverContract, type DesktopDriver, type DesktopIsolation } from "../desktop/contracts.js";
import type { CloudDocumentArtifact } from "./contracts.js";
import type { E2bDesktopDriver } from "../desktop/e2b/contracts.js";
import type { E2bWriterExportRequest, E2bWriterPrepareRequest } from "../desktop/e2b/writer.js";

export interface DesktopBackendFactoryOptions {
  /** Registry id selected explicitly by Host configuration. */
  readonly id: string;
  readonly descriptor: Omit<HostBackendDescriptor, "environmentId"> & { readonly kind: "native" | "cloud" };
  /** CUA/E2B owns the platform session; this function must not start an Agent loop. */
  readonly createDriver: (context: HostBackendFactoryContext) => Promise<DesktopDriver>;
  /** Optional explicit assertion when a driver is used for a non-default isolation profile. */
  readonly expectedIsolation?: DesktopIsolation;
}

/**
 * Adapt one concrete desktop driver into the normal HostBackendFactory.  CUA
 * and E2B therefore share one HostBackendSession and the existing Runtime
 * remains the only observe/act/review/verification orchestration path.
 */
export function createDesktopBackendFactory(options: DesktopBackendFactoryOptions): HostBackendFactory {
  const id = options.id.trim();
  if (!id) throw new Error("DESKTOP_BACKEND_ID_REQUIRED");
  const expectedIsolation = options.expectedIsolation ?? (options.descriptor.kind === "cloud" ? "per-run-sandbox" : "authorized-host-target");
  return {
    id,
    descriptor: options.descriptor,
    async create(context): Promise<HostBackendSession> {
      const driver = await options.createDriver(context);
      return createDesktopBackendSession(context, driver, options.descriptor, expectedIsolation);
    },
  };
}

export async function createDesktopBackendSession(
  context: HostBackendFactoryContext,
  driver: DesktopDriver,
  descriptorBase: Omit<HostBackendDescriptor, "environmentId"> & { readonly kind: "native" | "cloud" },
  expectedIsolation: DesktopIsolation = descriptorBase.kind === "cloud" ? "per-run-sandbox" : "authorized-host-target",
): Promise<HostBackendSession> {
  validateDesktopDriverContract(driver, expectedIsolation);
  const descriptor: HostBackendDescriptor = {
    id: descriptorBase.id,
    version: descriptorBase.version,
    kind: descriptorBase.kind,
    environmentId: driver.environmentId,
  };
  const facade = new DesktopHostFacade(driver);
  const rawCapabilities = facade.capabilities();
  const capabilities = {
    ...rawCapabilities,
    backendId: rawCapabilities.backendId ?? descriptor.id,
    version: rawCapabilities.version ?? descriptor.version,
  };
  const review = new DesktopReviewPort(facade, context.config);
  const execution = new DesktopExecutionPort(facade, context.task, descriptor, review, context.learning);
  const verifier = new DesktopVerifierPort(facade);
  const exportDocument = readCloudDocumentExporter(driver);
  let closed = false;
  return {
    descriptor,
    capabilities,
    agentBrowser: createDesktopAgentBrowser(facade, capabilities, descriptor, context.learning),
    execution,
    review,
    verifier,
    ...(exportDocument === undefined ? {} : { cloudDocument: exportDocument }),
    async close() {
      if (closed) return;
      closed = true;
      await execution.close();
    },
  };
}

/**
 * E2B owns the SDK-specific file export.  Keep the Host seam structural so a
 * CUA driver can never accidentally advertise cloud-file delivery and the
 * E2B worker can add the exporter without changing the shared DesktopDriver
 * action contract.
 */
function readCloudDocumentExporter(driver: DesktopDriver): HostBackendSession["cloudDocument"] {
  const candidate = driver as E2bDesktopDriver;
  if (typeof candidate.prepareWriterDocument !== "function" || typeof candidate.exportWriterDocument !== "function") return undefined;
  return {
    prepare: async (taskId, ownerId, signal) => {
      const request: E2bWriterPrepareRequest = { taskId, ownerId };
      await candidate.prepareWriterDocument!.call(driver, request, signal);
    },
    exportDocument: async (taskId, ownerId, signal) => {
      const request: E2bWriterExportRequest = { taskId, ownerId, deliveryAuthorized: true };
      const artifact = await candidate.exportWriterDocument!.call(driver, request, signal);
      const bytes = artifact?.bytes;
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || typeof artifact.filename !== "string" || artifact.filename.trim() === "") return undefined;
      return { filename: artifact.filename, bytes: new Uint8Array(bytes) } satisfies CloudDocumentArtifact;
    },
  };
}

function createDesktopAgentBrowser(
  facade: DesktopHostFacade,
  capabilities: HostBackendSession["capabilities"],
  descriptor: HostBackendDescriptor,
  learning?: HostLearningHooks,
): HostBackendAgentBrowser {
  return {
    capabilities: () => capabilities,
    rememberObservationForTaskId(taskId, observation) {
      if (isDesktopObservation(observation)) facade.rememberObservationForTaskId(taskId, observation);
    },
    projectObservation(observation): AgentObservation | undefined {
      return facade.projectObservation(observation);
    },
    async observeForAgent(task, signal) {
      const observation = await facade.observeRaw(task, undefined, signal);
      void Promise.resolve(learning?.onObservation?.({
        backend: descriptor,
        taskId: task.taskId,
        revision: task.revision,
        controlGeneration: task.controlGeneration,
        observation,
      })).catch(() => undefined);
      return facade.projectObservation(observation)!;
    },
  };
}
