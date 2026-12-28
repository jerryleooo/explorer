import { createInterface } from "node:readline";

export interface Io {
  write(text: string): void;
  error(text: string): void;
  /** Prints the prompt and returns the next line, or null at end of input. */
  ask(prompt: string): Promise<string | null>;
}

/** Plain readline on stdin/stdout. Works with piped input (tests) and in a terminal. `NO_COLOR` needs nothing: there is no colour. */
export function createNodeIo(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, errors: NodeJS.WritableStream): { io: Io; close(): void } {
  const rl = createInterface({ input, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  return {
    io: {
      write: (text) => void output.write(text),
      error: (text) => void errors.write(text),
      async ask(prompt) {
        output.write(prompt);
        const next = await lines.next();
        return next.done ? null : next.value;
      },
    },
    close: () => rl.close(),
  };
}
