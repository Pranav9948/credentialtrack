import { crc32 } from "node:zlib";
import { unzipSync } from "fflate";

/**
 * Test helper (Stage 12.8): reads a ZIP archive the way an auditor would - the central directory
 * (names, CRC-32, sizes, local header offsets) parsed by hand, every entry extracted with fflate,
 * and each entry's CRC-32 checked independently with Node's zlib.crc32.
 */

export interface ZipEntry {
  name: string;
  crc32: number;
  compressedSize: number;
  size: number;
  method: number;
  bytes: Uint8Array;
}

const u16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32 = (b: Uint8Array, at: number) =>
  (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

/** Every entry, in central-directory order. Throws if the archive is malformed. */
export function readZip(archive: Uint8Array): ZipEntry[] {
  // End of central directory (no archive comment is written, so it is the last 22 bytes).
  const eocd = archive.length - 22;
  if (eocd < 0 || u32(archive, eocd) !== 0x06054b50) throw new Error("ZIP: no end record");
  const count = u16(archive, eocd + 10);
  const cdSize = u32(archive, eocd + 12);
  const cdOffset = u32(archive, eocd + 16);
  if (cdOffset + cdSize !== eocd) throw new Error("ZIP: central directory out of place");

  const extracted = unzipSync(archive);
  const entries: ZipEntry[] = [];
  let at = cdOffset;
  for (let i = 0; i < count; i++) {
    if (u32(archive, at) !== 0x02014b50) throw new Error("ZIP: bad central header");
    const method = u16(archive, at + 10);
    const crc = u32(archive, at + 16);
    const compressedSize = u32(archive, at + 20);
    const size = u32(archive, at + 24);
    const nameLength = u16(archive, at + 28);
    const extraLength = u16(archive, at + 30);
    const commentLength = u16(archive, at + 32);
    const localOffset = u32(archive, at + 42);
    const name = new TextDecoder().decode(archive.subarray(at + 46, at + 46 + nameLength));
    if (u32(archive, localOffset) !== 0x04034b50) throw new Error("ZIP: bad local header");
    const bytes = extracted[name];
    if (!bytes) throw new Error(`ZIP: ${name} not extracted`);
    if (bytes.length !== size) throw new Error(`ZIP: ${name} size differs`);
    if (crc32(bytes) >>> 0 !== crc) throw new Error(`ZIP: ${name} CRC-32 differs`);
    entries.push({ name, crc32: crc, compressedSize, size, method, bytes });
    at += 46 + nameLength + extraLength + commentLength;
  }
  if (Object.keys(extracted).length !== count) throw new Error("ZIP: entry count differs");
  return entries;
}
