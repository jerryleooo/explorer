import { scanForSecrets, scanText, type SecretFinding } from "../../../src/capture/secrets.ts";
import type { Envelope } from "./payload.ts";

/** The server's own scanner on the very object that would be sent: same paths, same kinds. Never returns matched text. */
export const screenEnvelope = (envelope: Envelope): SecretFinding[] => scanForSecrets(envelope);

export const describeFinding = (f: SecretFinding): string => `possible ${f.kind} at ${f.path}`;

/** A file name that looks like a secret is never echoed in the list or in a receipt: the title shows what kind instead. */
export function maskSecretName(fileName: string, title: string): string {
  const kinds = scanText(fileName);
  return kinds.length ? `(file name hidden: possible ${kinds[0]})` : title;
}
