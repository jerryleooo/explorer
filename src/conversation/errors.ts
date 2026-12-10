/** A rejected conversation request. The HTTP layer maps `status`, `code` and `details` straight to the response. */
export class ConversationError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 413 | 422 | 503,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** An AI producer failed in a way the user can see and, usually, retry (agentaab outage, 429, contract mismatch, ...). */
export class ProducerError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable = true,
    readonly chargedPossibly = false,
  ) {
    super(message);
  }
}
