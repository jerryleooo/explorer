import { deflateSync } from "fflate";

export interface RawEntry {
  name: string;
  data: Uint8Array;
  method?: 0 | 8;
  flags?: number;
  madeBy?: number;
  external?: number;
  /** Override the sizes recorded in the central directory (lying headers). */
  centralUsize?: number;
  centralCsize?: number;
  /** Override what the local header says about the name / sizes. */
  localName?: string;
  localUsize?: number;
  /** Raw bytes inserted after this entry's data (hidden data). */
  gapAfter?: Uint8Array;
  /** Pre-deflated bytes to use instead of compressing `data` (bombs). */
  rawCompressed?: Uint8Array;
}

const le16 = (n: number) => [n & 0xff, (n >>> 8) & 0xff];
const le32 = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];

function crc32(data: Uint8Array): number {
  let c = ~0 >>> 0;
  for (let i = 0; i < data.length; i++) {
    c ^= data[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** Hand-assembles a ZIP so tests can write the malformed archives a real tool would refuse to make. */
export function buildZip(entries: RawEntry[], options: { comment?: Uint8Array; trailing?: Uint8Array; eocdTotal?: number } = {}): Uint8Array {
  const parts: number[] = [];
  const central: number[] = [];
  const enc = new TextEncoder();
  for (const e of entries) {
    const method = e.method ?? 8;
    const body = e.rawCompressed ?? (method === 8 ? deflateSync(e.data) : e.data);
    const crc = crc32(e.data);
    const name = enc.encode(e.name);
    const lname = enc.encode(e.localName ?? e.name);
    const offset = parts.length;
    const lusize = e.localUsize ?? e.data.length;
    parts.push(...le32(0x04034b50), ...le16(20), ...le16(e.flags ?? 0), ...le16(method), ...le16(0), ...le16(0x21), ...le32(crc), ...le32(body.length), ...le32(lusize), ...le16(lname.length), ...le16(0), ...lname);
    for (const b of body) parts.push(b);
    if (e.gapAfter) for (const b of e.gapAfter) parts.push(b);
    central.push(
      ...le32(0x02014b50), ...le16(e.madeBy ?? 20), ...le16(20), ...le16(e.flags ?? 0), ...le16(method), ...le16(0), ...le16(0x21), ...le32(crc),
      ...le32(e.centralCsize ?? body.length), ...le32(e.centralUsize ?? e.data.length), ...le16(name.length), ...le16(0), ...le16(0), ...le16(0), ...le16(0), ...le32(e.external ?? 0),
      ...le32(offset), ...name,
    );
  }
  const cdOffset = parts.length;
  const comment = options.comment ?? new Uint8Array();
  const out = [...parts, ...central, ...le32(0x06054b50), ...le16(0), ...le16(0), ...le16(options.eocdTotal ?? entries.length), ...le16(options.eocdTotal ?? entries.length), ...le32(central.length), ...le32(cdOffset), ...le16(comment.length)];
  for (const b of comment) out.push(b);
  for (const b of options.trailing ?? []) out.push(b);
  return Uint8Array.from(out);
}
