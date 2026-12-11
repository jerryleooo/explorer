/** A rejected capture. `details` never carry submitted values or secrets, only paths and reason codes (#42 §6.5). */
export class CaptureError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 503,
    readonly code: string,
    readonly details?: unknown[],
    readonly retryable = false,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }
}
