import type { AgentPort, AgentTurn, AgentTurnInput } from "./contracts.js";

/**
 * Configuration failure is reported through the formal Host task path, not a
 * startup crash. The executable model adapter lives only in
 * `src/agent/host-port.ts`; this compatibility file intentionally contains no
 * second provider loop or browser dispatch path.
 */
export class UnconfiguredAgentPort implements AgentPort {
  public async next(_input: AgentTurnInput): Promise<AgentTurn> {
    throw new Error("MODEL_NOT_CONFIGURED: set OPENAI_API_KEY with --env-file, then restart Host");
  }

  public cancel(_taskId: string): void {}
}
