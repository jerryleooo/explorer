import { ProducerError } from "../src/conversation/errors";
import type { AiProducer } from "../src/conversation/turnService";

/**
 * LOCAL DEVELOPMENT ONLY. Stands in for the AI organize producer so the UI can show the "AI unavailable" path
 * (screenshot S11) before the real agentaab producer exists (slice 4). It always fails the way an outage does and
 * never produces a proposal. Imported by `worker/dev.ts` only; a test asserts the deployed entry cannot reach it.
 */
export const alwaysFailingAi: AiProducer = {
  async produce() {
    throw new ProducerError("The AI service (agentaab) is unavailable: runtime_unavailable. This is the local development stand-in.", "runtime_unavailable", true, false);
  },
};
