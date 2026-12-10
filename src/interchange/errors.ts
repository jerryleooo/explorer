/** A request or artifact beyond a §9.1 limit (HTTP 413 `LIMIT_EXCEEDED { limit, max }`). */
export class LimitExceededError extends Error {
  constructor(
    readonly limit: string,
    readonly max: number,
    message = `${limit} exceeds the limit of ${max}`,
    readonly code: string = "LIMIT_EXCEEDED",
  ) {
    super(message);
  }
}
