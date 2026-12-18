import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recoverOutstandingVerifications } from "../recovery.js";
import { createTaskPort } from "../../task/index.js";
import type { TaskPort, VerifierPort } from "../contracts.js";

const childSetup = `
import { createTaskPort } from "./dist/src/task/index.js";
const port = createTaskPort({ config: { dataDir: process.env.LS_RECOVERY_DIR, allowCommit: true } });
const task = await port.create({ text: "recovery process test", pairingId: "recovery-owner", scope: { maxEffect: "commit" } });
await port.requestApproval(task.taskId, { approvalId: "recovery-approval", operationId: "recovery-operation", summary: "recovery test" });
const approved = await port.command({ type: "approve", taskId: task.taskId, commandId: "recovery-approve", pairingId: "recovery-owner", approvalId: "recovery-approval" });
if (!approved.accepted) throw new Error(approved.reason ?? "approval failed");
const intent = await port.recordIntent(task.taskId, { operationId: "recovery-operation", approvalId: "recovery-approval", effect: "commit" });
if (!intent.accepted) throw new Error(intent.reason ?? "intent failed");
await port.recordReceipt(task.taskId, { result: { receipts: [{ operationId: "recovery-operation", status: "possibly-dispatched" }] } });
port.close();
`;

function runChild(directory: string): Promise<{ readonly status: number; readonly output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childSetup], {
      cwd: process.cwd(),
      env: { ...process.env, LS_RECOVERY_DIR: directory },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("close", (code) => resolve({ status: code ?? 1, output }));
  });
}

test("Host restart recovery verifies durably without dispatching and preserves waiting state", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-host-recovery-process-"));
  let first: ReturnType<typeof createTaskPort> | undefined;
  let reopened: ReturnType<typeof createTaskPort> | undefined;
  try {
    const child = await runChild(directory);
    assert.equal(child.status, 0, child.output);

    first = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
    const snapshot = first.recover();
    assert.equal(snapshot.operations.length, 1);
    assert.equal(snapshot.operations[0]?.action, "verify_before_any_retry");
    let verifierCalls = 0;
    const unavailableVerifier: VerifierPort = {
      async verify({ execution }) {
        verifierCalls += 1;
        assert.equal(execution.status, "uncertain");
        return { status: "unconfirmed", missing: ["MAILBOX_RECOVERY_UNAVAILABLE"] };
      },
    };
    const waiting = await recoverOutstandingVerifications({ snapshot, task: first as unknown as TaskPort, verifier: unavailableVerifier });
    assert.deepEqual(waiting, [{ taskId: snapshot.operations[0]!.taskId, operationId: "recovery-operation", status: "waiting_verification", reason: "MAILBOX_RECOVERY_UNAVAILABLE" }]);
    assert.equal(verifierCalls, 1);
    const waitingView = await first.view(snapshot.operations[0]!.taskId);
    assert.equal(waitingView?.status, "waiting_verification");
    assert.equal(waitingView?.facts?.some((fact) => fact.key === "recovery.waiting_verification"), true);
    first.close();
    first = undefined;

    reopened = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
    const reopenedSnapshot = reopened.recover();
    assert.equal(reopenedSnapshot.operations[0]?.status, "unknown");
    let confirmedCalls = 0;
    const independentVerifier: VerifierPort = {
      async verify({ proposal, execution }) {
        confirmedCalls += 1;
        assert.equal(execution.status, "uncertain");
        const steps = (proposal.action as { steps: readonly { operationId?: string }[] }).steps;
        assert.equal(steps[0]?.operationId, "recovery-operation");
        return { status: "confirmed", result: { source: "independent-recovery-test" } };
      },
    };
    const verified = await recoverOutstandingVerifications({ snapshot: reopenedSnapshot, task: reopened as unknown as TaskPort, verifier: independentVerifier });
    assert.deepEqual(verified, [{ taskId: reopenedSnapshot.operations[0]!.taskId, operationId: "recovery-operation", status: "verified" }]);
    assert.equal(confirmedCalls, 1);
    assert.equal((await reopened.view(reopenedSnapshot.operations[0]!.taskId))?.status, "succeeded");
    reopened.close();
    reopened = undefined;
    const finalPort = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
    assert.equal(finalPort.recover().operations.length, 0);
    finalPort.close();
  } finally {
    reopened?.close();
    first?.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
