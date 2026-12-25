import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTaskPort } from "./index.js";

test("Host-shaped desktop receipt binds to the durable proposal operation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-receipt-binding-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({
      text: "approve one protected desktop action",
      pairingId: "pair-receipt-binding",
      scope: { maxEffect: "commit" },
    });
    await port.requestApproval(created.taskId, {
      approvalId: "approval-receipt-binding",
      operationId: "business-operation-1",
      summary: "protected action",
    });
    assert.equal((await port.command({
      type: "approve",
      taskId: created.taskId,
      commandId: "approve-receipt-binding",
      pairingId: "pair-receipt-binding",
      approvalId: "approval-receipt-binding",
    })).accepted, true);
    assert.equal((await port.recordIntent(created.taskId, {
      operationId: "business-operation-1",
      approvalId: "approval-receipt-binding",
      effect: "commit",
    })).accepted, true);

    // DesktopExecutionPort emits a single receipt object. The driver-native
    // id is deliberately different from the durable business operation id.
    await port.recordReceipt(created.taskId, {
      proposal: { action: { steps: [{ operationId: "business-operation-1" }] } },
      result: {
        status: "executed",
        receipt: { status: "performed", operationId: "driver-receipt-id" },
      },
    });
    await port.recordVerification(created.taskId, {
      proposal: { operationId: "business-operation-1", action: { steps: [{ operationId: "business-operation-1" }] } },
      verification: { status: "confirmed", result: { businessVerified: true } },
    });

    const view = await port.view(created.taskId, "pair-receipt-binding");
    assert.equal(view?.status, "succeeded");
    assert.equal(view?.lastResult?.operationId, "business-operation-1");
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
