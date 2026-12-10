/**
 * ZIP encoding of an archive (spec §4.2.3, §9.2). Writing is deterministic (fixed timestamps, sorted entries, fixed
 * compression level). Reading is hostile-input safe: the central directory is parsed and policed by hand BEFORE any
 * entry is inflated, inflation is bounded while it happens, and nothing is ever extracted to disk.
 */
import { Inflate, zipSync, type Zippable } from "fflate";
import { diag, limitDiag, type Diagnostic } from "../diagnostics";
import { LimitExceededError } from "../errors";
import type { InterchangeLimits } from "../limits";
import { MANIFEST_PATH, RECORD_SPECS, CONTENTS_PATH } from "./codec";

export type ArchiveFiles = Map<string, Uint8Array>;

/** Local time on purpose: fflate writes DOS time from local components, so this stays 1980-01-01 00:00 everywhere. */
const FIXED_MTIME = new Date(1980, 0, 1, 0, 0, 0);

function zipWith(files: ArchiveFiles, levelFor: (path: string, bytes: Uint8Array) => 0 | 6): Uint8Array {
  const zippable: Zippable = {};
  const paths = [...files.keys()].sort((a, b) => (a === MANIFEST_PATH ? -1 : b === MANIFEST_PATH ? 1 : a < b ? -1 : 1));
  for (const path of paths) {
    const bytes = files.get(path)!;
    zippable[path] = [bytes, { level: levelFor(path, bytes), mtime: FIXED_MTIME }];
  }
  return zipSync(zippable);
}

/** Deterministic ZIP with the default compression (not checked against any reader's limits). */
export function writeZip(files: ArchiveFiles): Uint8Array {
  return zipWith(files, () => 6);
}

/**
 * The deliverable ZIP: compressed where that is allowed, stored where compression would exceed the reader's ratio
 * limit, and always verified by reading it back with the same limits a recipient applies. A file that still cannot be
 * delivered within the limits is `LimitExceededError`, never a ZIP that Explorer itself would refuse.
 */
export function encodeZip(files: ArchiveFiles, limits: InterchangeLimits): Uint8Array {
  let last: Diagnostic | undefined;
  for (const level of [6, 0] as const) {
    const zip = zipWith(files, () => level);
    if (zip.byteLength > limits.archiveCompressedBytes) {
      last = limitDiag("", `the archive is ${zip.byteLength} bytes; the limit is ${limits.archiveCompressedBytes}`, "archiveCompressedBytes", limits.archiveCompressedBytes);
      continue;
    }
    const check = readZip(zip, limits);
    if (check.files) return zip;
    last = check.diagnostics.find((d) => d.limit) ?? check.diagnostics[0];
  }
  throw new LimitExceededError(last?.limit?.name ?? "archiveCompressedBytes", last?.limit?.max ?? limits.archiveCompressedBytes, `${last?.message ?? "the archive exceeds the delivery limits"}; use the CLI for larger exports`, "ARCHIVE_TOO_LARGE_FOR_API");
}

const MAX_PATH_BYTES = 200;
const INFLATE_SLICE = 4096;
const KNOWN_PATHS = new Set<string>([MANIFEST_PATH, CONTENTS_PATH, ...RECORD_SPECS.map((s) => s.path)]);
/** More entries than the largest allowed set is refused before any name is read. */
const MAX_ENTRIES = KNOWN_PATHS.size;

export type ZipReadResult = { files: ArchiveFiles; diagnostics: Diagnostic[] } | { files: null; diagnostics: Diagnostic[] };

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const reject = (code: Parameters<typeof diag>[0], message: string, path = ""): ZipReadResult => ({ files: null, diagnostics: [diag(code, path, message)] });
const rejectLimit = (name: string, max: number, message: string): ZipReadResult => ({ files: null, diagnostics: [limitDiag("", message, name, max)] });

/** Why a stored entry name is not acceptable, or null (spec §9.2). */
export function unsafePathReason(name: string): string | null {
  if (name.length === 0) return "empty entry name";
  if (new TextEncoder().encode(name).byteLength > MAX_PATH_BYTES) return "entry name is too long";
  if (name.includes("\0")) return "entry name contains NUL";
  if (name.includes("\\")) return "entry name contains a backslash";
  if (name.startsWith("/")) return "entry name is absolute";
  if (/^[A-Za-z]:/.test(name)) return "entry name has a drive letter";
  if (name.endsWith("/")) return "directory entries are not part of the layout";
  if (name.split("/").some((part) => part === ".." || part === "." || part === "")) return "entry name has a relative or empty path segment";
  return null;
}

/** Reads a `.egf.zip` into its files, enforcing every §9.1/§9.2 rule while reading. */
export function readZip(bytes: Uint8Array, limits: InterchangeLimits): ZipReadResult {
  if (bytes.byteLength > limits.archiveCompressedBytes) return rejectLimit("archiveCompressedBytes", limits.archiveCompressedBytes, `archive is ${bytes.byteLength} bytes; the limit is ${limits.archiveCompressedBytes}`);
  if (bytes.byteLength < 22) return reject("SCHEMA_INVALID", "not a ZIP archive");

  // End of central directory: the last 22 bytes when there is no comment; a comment is not allowed (trailing data).
  const eocd = bytes.byteLength - 22;
  if (u32(bytes, eocd) !== 0x06054b50) {
    return reject("UNSAFE_PATH", "no end-of-central-directory record at the end of the file (trailing data or not a ZIP)");
  }
  if (u16(bytes, eocd + 20) !== 0) return reject("UNSAFE_PATH", "archive comment / trailing data is not allowed");
  const diskNo = u16(bytes, eocd + 4);
  const cdDisk = u16(bytes, eocd + 6);
  const entriesOnDisk = u16(bytes, eocd + 8);
  const total = u16(bytes, eocd + 10);
  const cdSize = u32(bytes, eocd + 12);
  const cdOffset = u32(bytes, eocd + 16);
  if (diskNo !== 0 || cdDisk !== 0 || entriesOnDisk !== total) return reject("UNSAFE_PATH", "multi-disk archives are not supported");
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return rejectLimit("zip64", 0, "ZIP64 archives are not supported");
  if (eocd >= 20 && u32(bytes, eocd - 20) === 0x07064b50) return rejectLimit("zip64", 0, "ZIP64 archives are not supported");
  if (total > MAX_ENTRIES) return reject("UNEXPECTED_ENTRY", `archive has ${total} entries; the format allows at most ${MAX_ENTRIES}`);
  if (cdOffset + cdSize !== eocd) return reject("UNSAFE_PATH", "central directory is not directly followed by the end record (trailing data)");

  interface Cd { name: string; method: number; flags: number; crc: number; csize: number; usize: number; lho: number }
  const dir: Cd[] = [];
  const seen = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > eocd || u32(bytes, p) !== 0x02014b50) return reject("UNSAFE_PATH", "malformed central directory");
    const madeBy = u16(bytes, p + 4);
    const flags = u16(bytes, p + 8);
    const method = u16(bytes, p + 10);
    const crc = u32(bytes, p + 16);
    const csize = u32(bytes, p + 20);
    const usize = u32(bytes, p + 24);
    const nameLen = u16(bytes, p + 28);
    const extraLen = u16(bytes, p + 30);
    const commentLen = u16(bytes, p + 32);
    const disk = u16(bytes, p + 34);
    const external = u32(bytes, p + 38);
    const lho = u32(bytes, p + 42);
    const end = p + 46 + nameLen + extraLen + commentLen;
    if (end > eocd) return reject("UNSAFE_PATH", "malformed central directory");
    let name: string;
    try {
      name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(p + 46, p + 46 + nameLen));
    } catch {
      return reject("INVALID_UTF8", "an entry name is not valid UTF-8");
    }
    p = end;
    const label = name.slice(0, 80);
    const why = unsafePathReason(name);
    if (why) return reject("UNSAFE_PATH", `${why}: ${JSON.stringify(label)}`);
    if (disk !== 0) return reject("UNSAFE_PATH", "multi-disk archives are not supported");
    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0) return reject("UNSAFE_PATH", `entry ${JSON.stringify(label)} is encrypted`);
    if (method !== 0 && method !== 8) return reject("UNSAFE_PATH", `entry ${JSON.stringify(label)} uses an unsupported compression method`);
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) return rejectLimit("zip64", 0, "ZIP64 entries are not supported");
    if ((madeBy >> 8) === 3) {
      const mode = external >>> 16;
      const type = mode & 0o170000;
      if (type !== 0 && type !== 0o100000) return reject("UNSAFE_PATH", `entry ${JSON.stringify(label)} is not a regular file (link or device)`);
    }
    const folded = name.toLowerCase();
    if (seen.has(folded)) return reject("UNSAFE_PATH", `duplicate entry name ${JSON.stringify(label)}`);
    seen.add(folded);
    if (!KNOWN_PATHS.has(name)) {
      diagnostics.push(diag("UNEXPECTED_ENTRY", name, `entry ${JSON.stringify(label)} is not part of the archive layout`));
      continue;
    }
    if (usize > limits.archiveEntryBytes) return rejectLimit("archiveEntryBytes", limits.archiveEntryBytes, `entry ${JSON.stringify(label)} declares ${usize} bytes; the limit is ${limits.archiveEntryBytes}`);
    if (usize > 1024 * 1024 && usize > Math.max(1, csize) * limits.compressionRatio) {
      return rejectLimit("compressionRatio", limits.compressionRatio, `entry ${JSON.stringify(label)} compresses more than ${limits.compressionRatio}:1`);
    }
    dir.push({ name, method, flags, crc, csize, usize, lho });
  }
  if (p !== eocd) return reject("UNSAFE_PATH", "central directory size does not match its entries");
  if (diagnostics.length > 0) return { files: null, diagnostics };

  // Declared totals, before inflating anything.
  const declaredTotal = dir.reduce((sum, e) => sum + e.usize, 0);
  if (declaredTotal > limits.archiveUncompressedBytes) return rejectLimit("archiveUncompressedBytes", limits.archiveUncompressedBytes, `archive expands to ${declaredTotal} bytes; the limit is ${limits.archiveUncompressedBytes}`);
  const compressedTotal = dir.reduce((sum, e) => sum + e.csize, 0);
  if (declaredTotal > Math.max(1, compressedTotal) * limits.compressionRatio && declaredTotal > 1024 * 1024) {
    return rejectLimit("compressionRatio", limits.compressionRatio, `compression ratio is above ${limits.compressionRatio}:1`);
  }

  // Local headers must agree with the central directory and the entries must tile the file exactly.
  const ordered = [...dir].sort((a, b) => a.lho - b.lho);
  let expected = 0;
  const out: ArchiveFiles = new Map();
  let inflated = 0;
  for (const entry of ordered) {
    const label = entry.name.slice(0, 80);
    if (entry.lho !== expected) return reject("UNSAFE_PATH", "gap or overlap between entries (trailing or hidden data)");
    if (entry.lho + 30 > cdOffset || u32(bytes, entry.lho) !== 0x04034b50) return reject("UNSAFE_PATH", `entry ${JSON.stringify(label)} has no local header`);
    const lflags = u16(bytes, entry.lho + 6);
    const lmethod = u16(bytes, entry.lho + 8);
    const lcrc = u32(bytes, entry.lho + 14);
    const lcsize = u32(bytes, entry.lho + 18);
    const lusize = u32(bytes, entry.lho + 22);
    const lnameLen = u16(bytes, entry.lho + 26);
    const lextraLen = u16(bytes, entry.lho + 28);
    const dataStart = entry.lho + 30 + lnameLen + lextraLen;
    let lname: string;
    try {
      lname = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(entry.lho + 30, entry.lho + 30 + lnameLen));
    } catch {
      return reject("INVALID_UTF8", "an entry name is not valid UTF-8");
    }
    const hasDescriptor = (lflags & 0x8) !== 0;
    if (lname !== entry.name || lmethod !== entry.method || (lflags & 0x1) !== 0) return reject("UNSAFE_PATH", `local header of ${JSON.stringify(label)} does not match the central directory`);
    if (!hasDescriptor && (lcrc !== entry.crc || lcsize !== entry.csize || lusize !== entry.usize)) {
      return reject("UNSAFE_PATH", `local header sizes of ${JSON.stringify(label)} do not match the central directory`);
    }
    const dataEnd = dataStart + entry.csize;
    if (dataEnd > cdOffset) return reject("UNSAFE_PATH", `entry ${JSON.stringify(label)} runs past the central directory`);
    let next = dataEnd;
    if (hasDescriptor) {
      const hasSig = next + 4 <= cdOffset && u32(bytes, next) === 0x08074b50;
      const base = hasSig ? next + 4 : next;
      if (base + 12 > cdOffset || u32(bytes, base) !== entry.crc || u32(bytes, base + 4) !== entry.csize || u32(bytes, base + 8) !== entry.usize) {
        return reject("UNSAFE_PATH", `data descriptor of ${JSON.stringify(label)} does not match the central directory`);
      }
      next = base + 12;
    }
    expected = next;

    const cap = Math.min(entry.usize, limits.archiveEntryBytes, limits.archiveUncompressedBytes - inflated);
    const data = bytes.subarray(dataStart, dataEnd);
    let content: Uint8Array;
    if (entry.method === 0) {
      if (entry.csize !== entry.usize) return reject("UNSAFE_PATH", `stored entry ${JSON.stringify(label)} has mismatched sizes`);
      content = data.slice();
    } else {
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        const inflater = new Inflate((chunk) => {
          size += chunk.byteLength;
          // The declared size is a claim; the real output is what is counted, so a lying header cannot expand further.
          if (size > cap) throw new RangeError("expansion limit");
          chunks.push(chunk);
        });
        // Input goes in small slices: one push can produce at most about 1032 times its input (the DEFLATE maximum), so
        // the transient output of a single step stays at a few MiB and the limit is checked between steps.
        for (let at = 0; at < data.byteLength; at += INFLATE_SLICE) {
          const end = Math.min(at + INFLATE_SLICE, data.byteLength);
          inflater.push(data.subarray(at, end), end === data.byteLength);
          if (size > cap) throw new RangeError("expansion limit");
        }
        if (data.byteLength === 0) inflater.push(new Uint8Array(0), true);
      } catch (error) {
        if (error instanceof RangeError) return rejectLimit("archiveEntryBytes", cap, `entry ${JSON.stringify(label)} expands beyond its declared size or the archive limit`);
        return reject("UNSAFE_PATH", `entry ${JSON.stringify(label)} is corrupt`);
      }
      if (size !== entry.usize) return reject("UNSAFE_PATH", `entry ${JSON.stringify(label)} inflates to ${size} bytes, not the declared ${entry.usize}`);
      content = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        content.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    inflated += content.byteLength;
    out.set(entry.name, content);
  }
  if (expected !== cdOffset) return reject("UNSAFE_PATH", "data between the last entry and the central directory");
  return { files: out, diagnostics: [] };
}
