/** A run that ends early with a message for the person: nothing was sent past this point. Exit code 1 (usage or connection error). */
export class DeliverAbort extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}
