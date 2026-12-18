/**
 * Pure TypeScript, zero-dependency, read-only SQLite 3 + WAL parser.
 * Runs identically in browsers (CSP `default-src 'none'`) and Node.js using only
 * Uint8Array, DataView, and TextDecoder.
 *
 * Reads `conversation_summaries` from Antigravity's `conversation_summaries.db`
 * (+ optional `-wal` write-ahead log) without touching external libraries or WASM.
 */

import {
  deriveConversationRole,
  extractWorkspaceName,
  getDefaultTzOffsetMinutes,
  toZonedDateParts,
} from "./aggregator.ts";
import { normalizeModelName } from "./pricing.ts";
import type { ConversationMeta, UsageEvent } from "./types.ts";

const SQLITE_MAGIC = [
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66,
  0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
] as const;

const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;
const WAL_HEADER_SIZE = 32;
const WAL_FRAME_HEADER_SIZE = 24;

const PAGE_TYPE_TABLE_INTERIOR = 0x05;
const PAGE_TYPE_TABLE_LEAF = 0x0d;

const MAX_BTREE_DEPTH = 64;
const MAX_OVERFLOW_HOPS = 100_000;

type SqliteValue = null | number | string | Uint8Array;

interface DecodedRecord {
  rowId: number;
  values: SqliteValue[];
}

interface DecodedVarint {
  value: number;
  bigValue: bigint;
  nextOffset: number;
}

const utf8Decoder = new TextDecoder("utf-8");
let utf16LeDecoder: TextDecoder | null = null;
let utf16BeDecoder: TextDecoder | null = null;

function decodeText(bytes: Uint8Array, encodingCode: number): string {
  if (bytes.byteLength === 0) return "";
  if (encodingCode === 2) {
    if (!utf16LeDecoder) utf16LeDecoder = new TextDecoder("utf-16le");
    return utf16LeDecoder.decode(bytes);
  }
  if (encodingCode === 3) {
    if (!utf16BeDecoder) utf16BeDecoder = new TextDecoder("utf-16be");
    return utf16BeDecoder.decode(bytes);
  }
  return utf8Decoder.decode(bytes);
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

/**
 * Compute SQLite WAL cumulative checksum over an 8-byte-aligned slice.
 */
function walChecksum(
  bytes: Uint8Array,
  offset: number,
  length: number,
  bigEndianWords: boolean,
  s0Init: number,
  s1Init: number,
): [number, number] {
  let s0 = s0Init >>> 0;
  let s1 = s1Init >>> 0;
  const end = offset + length;
  for (let pos = offset; pos + 8 <= end; pos += 8) {
    const x0 = bigEndianWords
      ? readUint32BE(bytes, pos)
      : readUint32LE(bytes, pos);
    const x1 = bigEndianWords
      ? readUint32BE(bytes, pos + 4)
      : readUint32LE(bytes, pos + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

/**
 * Parse committed pages from a SQLite WAL (`-wal`) buffer.
 * Follows SQLite WAL recovery semantics:
 * - Validates 32-byte header magic, page size, and header checksum.
 * - Scans consecutive frames matching salt1/salt2 and cumulative checksum.
 * - Commits pending transaction frames when `dbSizeAfterCommit > 0`.
 * - Later committed frames for the same page overwrite earlier ones.
 */
function parseWalPages(
  walBytes: Uint8Array,
  expectedPageSize: number,
): Map<number, Uint8Array> {
  const walPages = new Map<number, Uint8Array>();
  if (walBytes.byteLength < WAL_HEADER_SIZE) {
    return walPages;
  }

  const magic = readUint32BE(walBytes, 0);
  if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) {
    return walPages;
  }
  const bigEndianWords = magic === WAL_MAGIC_BE;

  const rawWalPageSize = readUint32BE(walBytes, 8);
  const walPageSize =
    rawWalPageSize === 1
      ? 65536
      : rawWalPageSize === 0
        ? expectedPageSize
        : rawWalPageSize;
  if (walPageSize !== expectedPageSize) {
    return walPages;
  }

  const walSalt1 = readUint32BE(walBytes, 16);
  const walSalt2 = readUint32BE(walBytes, 20);
  const headerCksum1 = readUint32BE(walBytes, 24);
  const headerCksum2 = readUint32BE(walBytes, 28);

  let [c0, c1] = walChecksum(walBytes, 0, 24, bigEndianWords, 0, 0);
  if (c0 !== headerCksum1 || c1 !== headerCksum2) {
    return walPages;
  }

  const frameSize = WAL_FRAME_HEADER_SIZE + walPageSize;
  const pending: Array<[number, Uint8Array]> = [];

  for (
    let offset = WAL_HEADER_SIZE;
    offset + frameSize <= walBytes.byteLength;
    offset += frameSize
  ) {
    const pageNumber = readUint32BE(walBytes, offset);
    const dbSizeAfterCommit = readUint32BE(walBytes, offset + 4);
    const frameSalt1 = readUint32BE(walBytes, offset + 8);
    const frameSalt2 = readUint32BE(walBytes, offset + 12);
    const frameCksum1 = readUint32BE(walBytes, offset + 16);
    const frameCksum2 = readUint32BE(walBytes, offset + 20);

    if (pageNumber === 0 || frameSalt1 !== walSalt1 || frameSalt2 !== walSalt2) {
      break;
    }

    [c0, c1] = walChecksum(walBytes, offset, 8, bigEndianWords, c0, c1);
    [c0, c1] = walChecksum(
      walBytes,
      offset + WAL_FRAME_HEADER_SIZE,
      walPageSize,
      bigEndianWords,
      c0,
      c1,
    );

    if (c0 !== frameCksum1 || c1 !== frameCksum2) {
      break;
    }

    const pageData = walBytes.subarray(
      offset + WAL_FRAME_HEADER_SIZE,
      offset + frameSize,
    );
    pending.push([pageNumber, pageData]);

    if (dbSizeAfterCommit > 0) {
      for (const [pn, data] of pending) {
        walPages.set(pn, data);
      }
      pending.length = 0;
      // Drop pages truncated by a shrinking commit
      for (const existingPage of walPages.keys()) {
        if (existingPage > dbSizeAfterCommit) {
          walPages.delete(existingPage);
        }
      }
    }
  }

  return walPages;
}

/**
 * Decode a SQLite big-endian variable-length integer (1..9 bytes).
 * Bytes 0..7 contribute 7 bits each; byte 8 contributes all 8 bits.
 */
function readVarint(bytes: Uint8Array, offset: number): DecodedVarint | null {
  if (offset < 0 || offset >= bytes.byteLength) return null;

  let acc = 0n;
  for (let i = 0; i < 8; i += 1) {
    const pos = offset + i;
    if (pos >= bytes.byteLength) return null;
    const b = bytes[pos];
    acc = (acc << 7n) | BigInt(b & 0x7f);
    if ((b & 0x80) === 0) {
      return {
        value: Number(acc),
        bigValue: acc,
        nextOffset: pos + 1,
      };
    }
  }

  const pos9 = offset + 8;
  if (pos9 >= bytes.byteLength) return null;
  acc = (acc << 8n) | BigInt(bytes[pos9]);
  // Two's complement signed 64-bit conversion if high bit is set
  const signed = acc >= 0x8000000000000000n ? acc - 0x10000000000000000n : acc;
  return {
    value: Number(signed),
    bigValue: signed,
    nextOffset: pos9 + 1,
  };
}

/**
 * Decode a SQLite record payload into column values according to serial types.
 */
function decodeRecordPayload(
  payload: Uint8Array,
  textEncoding: number,
): SqliteValue[] | null {
  const headerSizeVar = readVarint(payload, 0);
  if (!headerSizeVar) return null;

  const headerSize = headerSizeVar.value;
  if (headerSize < headerSizeVar.nextOffset || headerSize > payload.byteLength) {
    return null;
  }

  const serialTypes: number[] = [];
  let hdrPos = headerSizeVar.nextOffset;
  while (hdrPos < headerSize) {
    const st = readVarint(payload, hdrPos);
    if (!st || st.value < 0) return null;
    serialTypes.push(st.value);
    hdrPos = st.nextOffset;
  }

  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );
  const values: SqliteValue[] = [];
  let dataPos = headerSize;

  for (const st of serialTypes) {
    if (st === 0) {
      values.push(null);
    } else if (st === 1) {
      if (dataPos + 1 > payload.byteLength) break;
      values.push(view.getInt8(dataPos));
      dataPos += 1;
    } else if (st === 2) {
      if (dataPos + 2 > payload.byteLength) break;
      values.push(view.getInt16(dataPos, false));
      dataPos += 2;
    } else if (st === 3) {
      if (dataPos + 3 > payload.byteLength) break;
      const u24 =
        (payload[dataPos] << 16) |
        (payload[dataPos + 1] << 8) |
        payload[dataPos + 2];
      values.push(u24 >= 0x800000 ? u24 - 0x1000000 : u24);
      dataPos += 3;
    } else if (st === 4) {
      if (dataPos + 4 > payload.byteLength) break;
      values.push(view.getInt32(dataPos, false));
      dataPos += 4;
    } else if (st === 5) {
      if (dataPos + 6 > payload.byteLength) break;
      const hi = BigInt(readUint16BE(payload, dataPos));
      const lo = BigInt(readUint32BE(payload, dataPos + 2));
      let v = (hi << 32n) | lo;
      if (v >= 0x800000000000n) v -= 0x1000000000000n;
      values.push(Number(v));
      dataPos += 6;
    } else if (st === 6) {
      if (dataPos + 8 > payload.byteLength) break;
      values.push(Number(view.getBigInt64(dataPos, false)));
      dataPos += 8;
    } else if (st === 7) {
      if (dataPos + 8 > payload.byteLength) break;
      values.push(view.getFloat64(dataPos, false));
      dataPos += 8;
    } else if (st === 8) {
      values.push(0);
    } else if (st === 9) {
      values.push(1);
    } else if (st === 10 || st === 11) {
      values.push(null);
    } else if (st >= 12 && st % 2 === 0) {
      const len = (st - 12) / 2;
      if (dataPos + len > payload.byteLength) break;
      values.push(payload.subarray(dataPos, dataPos + len));
      dataPos += len;
    } else if (st >= 13 && st % 2 === 1) {
      const len = (st - 13) / 2;
      if (dataPos + len > payload.byteLength) break;
      values.push(decodeText(payload.subarray(dataPos, dataPos + len), textEncoding));
      dataPos += len;
    } else {
      values.push(null);
    }
  }

  return values;
}

class SqliteReadOnlyPager {
  readonly dbBytes: Uint8Array;
  readonly walPages: Map<number, Uint8Array>;
  readonly pageSize: number;
  readonly usableSize: number;
  readonly textEncoding: number;

  constructor(
    dbBytes: Uint8Array,
    walPages: Map<number, Uint8Array>,
    pageSize: number,
    usableSize: number,
    textEncoding: number,
  ) {
    this.dbBytes = dbBytes;
    this.walPages = walPages;
    this.pageSize = pageSize;
    this.usableSize = usableSize;
    this.textEncoding = textEncoding;
  }

  getPage(pageNumber: number): Uint8Array | null {
    if (!Number.isInteger(pageNumber) || pageNumber < 1) return null;
    const walPage = this.walPages.get(pageNumber);
    if (walPage && walPage.byteLength === this.pageSize) {
      return walPage;
    }
    const start = (pageNumber - 1) * this.pageSize;
    const end = start + this.pageSize;
    if (end > this.dbBytes.byteLength) {
      return null;
    }
    return this.dbBytes.subarray(start, end);
  }

  /**
   * Assemble a Table B-Tree leaf cell payload, following any overflow page chain
   * according to SQLite's exact local-payload formula:
   *   X = U - 35
   *   M = ((U - 12) * 32 / 255) - 23
   *   K = M + ((P - M) % (U - 4))
   */
  readLeafPayload(
    page: Uint8Array,
    payloadStart: number,
    payloadSize: number,
  ): Uint8Array | null {
    if (payloadSize < 0) return null;
    const U = this.usableSize;
    const P = payloadSize;
    const X = U - 35;

    if (P <= X) {
      if (payloadStart + P > U) return null;
      return page.subarray(payloadStart, payloadStart + P);
    }

    const M = Math.floor(((U - 12) * 32) / 255) - 23;
    const K = M + ((P - M) % (U - 4));
    const localSize = K <= X ? K : M;
    if (localSize < 0 || payloadStart + localSize + 4 > U) {
      return null;
    }

    const full = new Uint8Array(P);
    full.set(page.subarray(payloadStart, payloadStart + localSize), 0);

    let written = localSize;
    let nextOverflow = readUint32BE(page, payloadStart + localSize);
    const chunkCapacity = U - 4;
    if (chunkCapacity <= 0) return null;

    const seenOverflow = new Set<number>();
    let hops = 0;

    while (written < P && nextOverflow !== 0 && hops < MAX_OVERFLOW_HOPS) {
      if (seenOverflow.has(nextOverflow)) return null;
      seenOverflow.add(nextOverflow);
      hops += 1;

      const ovPage = this.getPage(nextOverflow);
      if (!ovPage || ovPage.byteLength < U) return null;

      const nextPtr = readUint32BE(ovPage, 0);
      const toCopy = Math.min(P - written, chunkCapacity);
      full.set(ovPage.subarray(4, 4 + toCopy), written);
      written += toCopy;
      nextOverflow = nextPtr;
    }

    if (written < P) {
      return null;
    }
    return full;
  }

  /**
   * Walk all rows in a Table B-Tree starting from `rootPage`.
   */
  scanTableBTree(
    rootPage: number,
    onRecord: (record: DecodedRecord) => void,
  ): void {
    const visited = new Set<number>();

    const walk = (pageNumber: number, depth: number): void => {
      if (depth > MAX_BTREE_DEPTH || visited.has(pageNumber)) return;
      visited.add(pageNumber);

      const page = this.getPage(pageNumber);
      if (!page || page.byteLength < this.usableSize) return;

      const headerOffset = pageNumber === 1 ? 100 : 0;
      if (headerOffset + 8 > this.usableSize) return;

      const pageType = page[headerOffset];
      const cellCount = readUint16BE(page, headerOffset + 3);

      if (pageType === PAGE_TYPE_TABLE_INTERIOR) {
        if (headerOffset + 12 > this.usableSize) return;
        const rightMostPtr = readUint32BE(page, headerOffset + 8);
        const ptrArrayStart = headerOffset + 12;
        if (ptrArrayStart + cellCount * 2 > this.usableSize) return;

        for (let i = 0; i < cellCount; i += 1) {
          const cellOffset = readUint16BE(page, ptrArrayStart + i * 2);
          if (cellOffset < headerOffset + 12 || cellOffset + 4 > this.usableSize) {
            continue;
          }
          const leftChild = readUint32BE(page, cellOffset);
          walk(leftChild, depth + 1);
        }
        if (rightMostPtr > 0) {
          walk(rightMostPtr, depth + 1);
        }
        return;
      }

      if (pageType === PAGE_TYPE_TABLE_LEAF) {
        const ptrArrayStart = headerOffset + 8;
        if (ptrArrayStart + cellCount * 2 > this.usableSize) return;

        for (let i = 0; i < cellCount; i += 1) {
          const cellOffset = readUint16BE(page, ptrArrayStart + i * 2);
          if (cellOffset < headerOffset + 8 || cellOffset >= this.usableSize) {
            continue;
          }
          const payloadSizeVar = readVarint(page, cellOffset);
          if (!payloadSizeVar) continue;
          const rowIdVar = readVarint(page, payloadSizeVar.nextOffset);
          if (!rowIdVar) continue;

          const payload = this.readLeafPayload(
            page,
            rowIdVar.nextOffset,
            payloadSizeVar.value,
          );
          if (!payload) continue;

          const values = decodeRecordPayload(payload, this.textEncoding);
          if (!values) continue;

          onRecord({ rowId: rowIdVar.value, values });
        }
      }
    };

    walk(rootPage, 0);
  }
}

const TABLE_CONSTRAINT_PREFIX_RE =
  /^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/i;

/**
 * Strip SQL comments (`-- ...` and `/* ... *\/`) while preserving quoted identifiers/strings.
 */
function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (ch === "`" || ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = sql[i];
        out += c;
        i += 1;
        if (c === quote) {
          if (i < n && sql[i] === quote) {
            out += sql[i];
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }
    if (ch === "[") {
      out += ch;
      i += 1;
      while (i < n) {
        const c = sql[i];
        out += c;
        i += 1;
        if (c === "]") break;
      }
      continue;
    }
    if (ch === "-" && i + 1 < n && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && i + 1 < n && sql[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extract the leading identifier from a single SQLite column definition,
 * returning null if the item is a table-level constraint.
 */
function extractColumnNameFromDefinition(def: string): {
  name: string;
  isIntegerType: boolean;
  isIntegerPrimaryKey: boolean;
} | null {
  const trimmed = def.trim();
  if (!trimmed) return null;

  const first = trimmed[0];
  let name = "";
  let rest = "";

  if (first === "`" || first === '"' || first === "'") {
    let i = 1;
    while (i < trimmed.length) {
      const c = trimmed[i];
      if (c === first) {
        if (i + 1 < trimmed.length && trimmed[i + 1] === first) {
          name += first;
          i += 2;
          continue;
        }
        i += 1;
        break;
      }
      name += c;
      i += 1;
    }
    rest = trimmed.slice(i).trim();
  } else if (first === "[") {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    name = trimmed.slice(1, closeIdx);
    rest = trimmed.slice(closeIdx + 1).trim();
  } else {
    if (TABLE_CONSTRAINT_PREFIX_RE.test(trimmed)) {
      return null;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_$]*)/.exec(trimmed);
    if (!match) return null;
    name = match[1];
    rest = trimmed.slice(match[0].length).trim();
  }

  if (!name) return null;
  const isIntegerType = /^INTEGER\b/i.test(rest);
  const isIntegerPrimaryKey = /^INTEGER\s+PRIMARY\s+KEY\b/i.test(rest);
  return { name, isIntegerType, isIntegerPrimaryKey };
}

function extractSingleTablePrimaryKeyColumn(part: string): string | null {
  const match =
    /^(?:CONSTRAINT\s+(?:`[^`]+`|"[^"]+"|'[^']+'|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+)?PRIMARY\s+KEY\s*\(([^,()]+)\)/i.exec(
      part.trim(),
    );
  if (!match) return null;
  const inner = match[1].trim().replace(/\s+(?:ASC|DESC)\b/i, "").trim();
  if (!inner) return null;
  const first = inner[0];
  if (first === "`" || first === '"' || first === "'") {
    const end = inner.lastIndexOf(first);
    if (end > 0) return inner.slice(1, end).toLowerCase();
  }
  if (first === "[" && inner.endsWith("]")) {
    return inner.slice(1, -1).toLowerCase();
  }
  return inner.toLowerCase();
}

/**
 * Parse column names (in declaration order) from a SQLite `CREATE TABLE` DDL statement.
 */
export function parseCreateTableColumns(sql: string): {
  columns: string[];
  integerPkIndex: number;
} {
  const cleaned = stripSqlComments(sql);
  const openIdx = cleaned.indexOf("(");
  if (openIdx < 0) return { columns: [], integerPkIndex: -1 };

  // Find matching closing parenthesis for the column list
  let depth = 0;
  let closeIdx = -1;
  let i = openIdx;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === "`" || ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < cleaned.length) {
        if (cleaned[i] === quote) {
          if (i + 1 < cleaned.length && cleaned[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      const end = cleaned.indexOf("]", i + 1);
      i = end >= 0 ? end + 1 : cleaned.length;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
    i += 1;
  }

  if (closeIdx <= openIdx) return { columns: [], integerPkIndex: -1 };
  const body = cleaned.slice(openIdx + 1, closeIdx);

  // Split by top-level commas
  const parts: string[] = [];
  let segStart = 0;
  depth = 0;
  i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "`" || ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < body.length) {
        if (body[i] === quote) {
          if (i + 1 < body.length && body[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      const end = body.indexOf("]", i + 1);
      i = end >= 0 ? end + 1 : body.length;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(body.slice(segStart, i));
      segStart = i + 1;
    }
    i += 1;
  }
  parts.push(body.slice(segStart));

  const columns: string[] = [];
  const integerTypeCols = new Set<string>();
  let integerPkIndex = -1;
  let tablePkCol: string | null = null;

  for (const part of parts) {
    const parsed = extractColumnNameFromDefinition(part);
    if (parsed) {
      const lowerName = parsed.name.toLowerCase();
      if (parsed.isIntegerType) {
        integerTypeCols.add(lowerName);
      }
      if (parsed.isIntegerPrimaryKey && integerPkIndex === -1) {
        integerPkIndex = columns.length;
      }
      columns.push(lowerName);
    } else if (!tablePkCol) {
      tablePkCol = extractSingleTablePrimaryKeyColumn(part);
    }
  }

  if (integerPkIndex === -1 && tablePkCol && integerTypeCols.has(tablePkCol)) {
    integerPkIndex = columns.indexOf(tablePkCol);
  }

  return { columns, integerPkIndex };
}

function hasValidSqliteMagic(dbBytes: Uint8Array): boolean {
  if (dbBytes.byteLength < 100) return false;
  for (let i = 0; i < SQLITE_MAGIC.length; i += 1) {
    if (dbBytes[i] !== SQLITE_MAGIC[i]) return false;
  }
  return true;
}

interface SqliteMasterTableInfo {
  rootPage: number;
  sql: string;
}

function openReadOnlyPager(
  dbBytes: Uint8Array,
  walBytes?: Uint8Array | null,
): SqliteReadOnlyPager | null {
  if (!(dbBytes instanceof Uint8Array) || !hasValidSqliteMagic(dbBytes)) {
    return null;
  }

  const rawPageSize = readUint16BE(dbBytes, 16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    return null;
  }

  const walPages =
    walBytes instanceof Uint8Array && walBytes.byteLength >= WAL_HEADER_SIZE
      ? parseWalPages(walBytes, pageSize)
      : new Map<number, Uint8Array>();

  // Prefer page 1 from WAL if committed there
  const page1 = walPages.get(1) ?? dbBytes;
  const reservedSpace = page1[20] ?? dbBytes[20];
  const usableSize = pageSize - reservedSpace;
  if (usableSize < 480) {
    return null;
  }
  const textEncoding = readUint32BE(page1, 56) || 1;

  return new SqliteReadOnlyPager(
    dbBytes,
    walPages,
    pageSize,
    usableSize,
    textEncoding,
  );
}

function findTablesInMaster(
  pager: SqliteReadOnlyPager,
): Map<string, SqliteMasterTableInfo> {
  const tables = new Map<string, SqliteMasterTableInfo>();
  pager.scanTableBTree(1, ({ values }) => {
    const type = values[0];
    const name = values[1];
    const rootPage = values[3];
    const sql = values[4];
    if (
      type === "table" &&
      typeof name === "string" &&
      typeof rootPage === "number" &&
      Number.isInteger(rootPage) &&
      rootPage >= 2 &&
      typeof sql === "string"
    ) {
      tables.set(name.toLowerCase(), { rootPage, sql });
    }
  });
  return tables;
}

function getColumnValue(
  values: SqliteValue[],
  rowId: number,
  colIndex: number | undefined,
  integerPkIndex: number,
): SqliteValue | undefined {
  if (colIndex === undefined || colIndex >= values.length) return undefined;
  const v = values[colIndex];
  if (v === null && colIndex === integerPkIndex) {
    return rowId;
  }
  return v;
}

/**
 * Parse `conversation_summaries` rows directly from raw SQLite 3 database bytes
 * (+ optional `-wal` write-ahead log bytes).
 *
 * Never throws on malformed or truncated inputs; degrades safely to an empty Map
 * or the rows successfully decoded.
 */
export function readConversationSummariesFromSqlite(
  dbBytes: Uint8Array,
  walBytes?: Uint8Array | null,
): Map<string, ConversationMeta> {
  const result = new Map<string, ConversationMeta>();
  try {
    const pager = openReadOnlyPager(dbBytes, walBytes);
    if (!pager) return result;

    const tables = findTablesInMaster(pager);
    const summaryTable = tables.get("conversation_summaries");
    if (!summaryTable) return result;

    const { columns, integerPkIndex } = parseCreateTableColumns(summaryTable.sql);
    if (columns.length === 0) return result;

    const colIdx = new Map<string, number>();
    for (let i = 0; i < columns.length; i += 1) {
      colIdx.set(columns[i], i);
    }

    const idxConvId = colIdx.get("conversation_id");
    if (idxConvId === undefined) return result;

    const idxTitle = colIdx.get("title");
    const idxWorkspaceUris = colIdx.get("workspace_uris");
    const idxParentId = colIdx.get("parent_conversation_id");
    const idxNestingDepth = colIdx.get("nesting_depth");
    const idxAgentName = colIdx.get("agent_name");
    const idxStepCount = colIdx.get("step_count");
    const idxLastModified = colIdx.get("last_modified_time");

    pager.scanTableBTree(summaryTable.rootPage, ({ rowId, values }) => {
      const rawId = getColumnValue(values, rowId, idxConvId, integerPkIndex);
      const conversationId = typeof rawId === "string" ? rawId.trim() : "";
      if (!conversationId) return;

      const rawTitleVal = getColumnValue(values, rowId, idxTitle, integerPkIndex);
      const rawTitle =
        typeof rawTitleVal === "string" ? rawTitleVal.trim() : "";

      const rawWorkspaceUris = getColumnValue(
        values,
        rowId,
        idxWorkspaceUris,
        integerPkIndex,
      );
      const { workspaceUris, workspace } = extractWorkspaceName(rawWorkspaceUris);

      const rawParentVal = getColumnValue(
        values,
        rowId,
        idxParentId,
        integerPkIndex,
      );
      const rawParent =
        typeof rawParentVal === "string" ? rawParentVal.trim() : "";
      const parentConversationId = rawParent.length > 0 ? rawParent : null;

      const rawDepthVal = getColumnValue(
        values,
        rowId,
        idxNestingDepth,
        integerPkIndex,
      );
      const nestingDepth =
        typeof rawDepthVal === "number" && Number.isFinite(rawDepthVal)
          ? Math.max(0, Math.floor(rawDepthVal))
          : 0;

      const rawAgentVal = getColumnValue(
        values,
        rowId,
        idxAgentName,
        integerPkIndex,
      );
      const agentName =
        typeof rawAgentVal === "string" ? rawAgentVal.trim() : "";

      const rawStepVal = getColumnValue(
        values,
        rowId,
        idxStepCount,
        integerPkIndex,
      );
      const stepCount =
        typeof rawStepVal === "number" && Number.isFinite(rawStepVal)
          ? Math.max(0, Math.floor(rawStepVal))
          : 0;

      const rawLastModVal = getColumnValue(
        values,
        rowId,
        idxLastModified,
        integerPkIndex,
      );
      const lastModifiedTime =
        typeof rawLastModVal === "string" && rawLastModVal.trim().length > 0
          ? rawLastModVal.trim()
          : null;

      result.set(conversationId, {
        conversationId,
        title: rawTitle || conversationId.slice(0, 8),
        workspaceUris,
        workspace,
        parentConversationId,
        nestingDepth,
        agentName,
        role: deriveConversationRole(parentConversationId, nestingDepth),
        stepCount,
        lastModifiedTime,
      });
    });

    return result;
  } catch {
    return result;
  }
}

// --- Zero-Dependency Protobuf Wire-Format Reader (for conversations/<id>.db) ---

interface ProtoFieldVisitor {
  (
    fieldNumber: number,
    wireType: number,
    varintValue: number,
    bytesValue: Uint8Array | null,
  ): void;
}

function readProtoVarint(
  bytes: Uint8Array,
  start: number,
): { value: number; bigValue: bigint; nextOffset: number } | null {
  let acc = 0n;
  let shift = 0n;
  let pos = start;
  for (let i = 0; i < 10; i += 1) {
    if (pos >= bytes.byteLength) return null;
    const b = bytes[pos];
    pos += 1;
    acc |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: Number(acc), bigValue: acc, nextOffset: pos };
    }
    shift += 7n;
  }
  return null;
}

/**
 * Iterate protobuf wire fields safely with strict bounds checks.
 * Stops cleanly on truncated or malformed payloads without throwing.
 */
function forEachProtoField(bytes: Uint8Array, visit: ProtoFieldVisitor): void {
  let pos = 0;
  const len = bytes.byteLength;
  while (pos < len) {
    const tagVar = readProtoVarint(bytes, pos);
    if (!tagVar || tagVar.bigValue <= 0n) break;
    pos = tagVar.nextOffset;

    const fieldNumber = Number(tagVar.bigValue >> 3n);
    const wireType = Number(tagVar.bigValue & 7n);
    if (fieldNumber <= 0) break;

    if (wireType === 0) {
      const valVar = readProtoVarint(bytes, pos);
      if (!valVar) break;
      pos = valVar.nextOffset;
      visit(fieldNumber, 0, valVar.value, null);
    } else if (wireType === 1) {
      if (pos + 8 > len) break;
      pos += 8;
      visit(fieldNumber, 1, 0, null);
    } else if (wireType === 2) {
      const sizeVar = readProtoVarint(bytes, pos);
      if (!sizeVar || sizeVar.value < 0) break;
      pos = sizeVar.nextOffset;
      const end = pos + sizeVar.value;
      if (end > len) break;
      const slice = bytes.subarray(pos, end);
      pos = end;
      visit(fieldNumber, 2, 0, slice);
    } else if (wireType === 5) {
      if (pos + 4 > len) break;
      pos += 4;
      visit(fieldNumber, 5, 0, null);
    } else {
      break;
    }
  }
}

function decodeProtoUtf8(bytes: Uint8Array | null): string {
  if (!bytes || bytes.byteLength === 0) return "";
  try {
    return utf8Decoder.decode(bytes).trim();
  } catch {
    return "";
  }
}

/**
 * Normalize display model names from `gen_metadata` (e.g. "Gemini 4 Neon (XHigh)")
 * into standard transcript rawModel format (e.g. "gemini-4-neon-xhigh").
 */
export function normalizeDisplayModelName(
  displayName: string,
  baseName?: string,
): string | null {
  const disp = displayName.trim();
  if (disp) {
    const normalized = disp
      .replace(/\s*\(([^)]+)\)\s*/g, " $1 ")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    if (normalized) return normalized;
  }
  const base = (baseName ?? "").trim().toLowerCase();
  return base || null;
}

function parseGenMetadataBlob(
  blob: Uint8Array,
  requestIdToModel: Map<string, string>,
  modelIdToModel: Map<number, string>,
): void {
  forEachProtoField(blob, (fieldNum, wireType, _v, subBytes) => {
    if (fieldNum !== 1 || wireType !== 2 || !subBytes) return;

    let metaModelId = 0;
    let usageModelId = 0;
    let requestId = "";
    let baseName = "";
    let displayName = "";

    forEachProtoField(subBytes, (sf, sw, sv, sb) => {
      if (sf === 3 && sw === 0) {
        metaModelId = sv;
      } else if (sf === 4 && sw === 2 && sb) {
        forEachProtoField(sb, (uf, uw, uv, ub) => {
          if (uf === 1 && uw === 0) usageModelId = uv;
          else if (uf === 7 && uw === 2) requestId = decodeProtoUtf8(ub);
        });
      } else if (sf === 19 && sw === 2) {
        baseName = decodeProtoUtf8(sb);
      } else if (sf === 21 && sw === 2) {
        displayName = decodeProtoUtf8(sb);
      }
    });

    const rawModel = normalizeDisplayModelName(displayName, baseName);
    if (!rawModel) return;
    if (requestId) {
      requestIdToModel.set(requestId, rawModel);
    }
    if (usageModelId > 0) {
      modelIdToModel.set(usageModelId, rawModel);
    }
    if (metaModelId > 0) {
      modelIdToModel.set(metaModelId, rawModel);
    }
  });
}

function parseStepMetadataBlob(blob: Uint8Array): {
  timestampMs: number;
  usageModelId: number;
  stepModelId: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  requestId: string;
} {
  let seconds = 0;
  let nanos = 0;
  let usageModelId = 0;
  let stepModelId = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let requestId = "";

  forEachProtoField(blob, (fieldNum, wireType, val, subBytes) => {
    if (fieldNum === 1 && wireType === 2 && subBytes) {
      forEachProtoField(subBytes, (tf, tw, tv) => {
        if (tf === 1 && tw === 0) seconds = tv;
        else if (tf === 2 && tw === 0) nanos = tv;
      });
    } else if (fieldNum === 9 && wireType === 2 && subBytes) {
      forEachProtoField(subBytes, (uf, uw, uv, ub) => {
        if (uf === 1 && uw === 0) usageModelId = uv;
        else if (uf === 2 && uw === 0) inputTokens = Math.max(0, Math.floor(uv));
        else if (uf === 3 && uw === 0) outputTokens = Math.max(0, Math.floor(uv));
        else if (uf === 5 && uw === 0) cacheReadTokens = Math.max(0, Math.floor(uv));
        else if (uf === 7 && uw === 2) requestId = decodeProtoUtf8(ub);
      });
    } else if (fieldNum === 11 && wireType === 0) {
      stepModelId = val;
    }
  });

  const timestampMs =
    seconds > 0 ? seconds * 1000 + Math.floor(Math.max(0, nanos) / 1_000_000) : Number.NaN;

  return {
    timestampMs,
    usageModelId,
    stepModelId,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    requestId,
  };
}

/**
 * Pure TypeScript fallback parser for Antigravity `conversations/<conversationId>.db` (+ `-wal`).
 * Used when browsers (such as Safari `<input webkitdirectory>`) skip hidden `.system_generated`
 * directories and cannot access `brain/<id>/.system_generated/logs/transcript.jsonl`.
 *
 * Never throws on corrupt or missing-table databases; returns `[]` on failure.
 */
export function readConversationEventsFromDb(
  dbBytes: Uint8Array,
  walBytes: Uint8Array | null,
  conversationId: string,
  options?: { tzOffsetMinutes?: number },
): UsageEvent[] {
  const events: UsageEvent[] = [];
  try {
    const pager = openReadOnlyPager(dbBytes, walBytes);
    if (!pager) return events;

    const tzOffsetMinutes =
      options?.tzOffsetMinutes ?? getDefaultTzOffsetMinutes();
    const tables = findTablesInMaster(pager);

    const requestIdToModel = new Map<string, string>();
    const modelIdToModel = new Map<number, string>();

    // 1. Build requestId -> rawModel and modelId -> rawModel from gen_metadata
    const genMetaTable = tables.get("gen_metadata");
    if (genMetaTable) {
      const { columns, integerPkIndex } = parseCreateTableColumns(
        genMetaTable.sql,
      );
      const dataIdx = columns.indexOf("data");
      if (dataIdx >= 0) {
        pager.scanTableBTree(genMetaTable.rootPage, ({ rowId, values }) => {
          const dataVal = getColumnValue(values, rowId, dataIdx, integerPkIndex);
          if (dataVal instanceof Uint8Array && dataVal.byteLength > 0) {
            parseGenMetadataBlob(dataVal, requestIdToModel, modelIdToModel);
          }
        });
      }
    }

    // 2. Scan steps table and decode Usage + Timestamp protobuf fields
    const stepsTable = tables.get("steps");
    if (!stepsTable) return events;

    const { columns: stepCols, integerPkIndex: stepIntPk } =
      parseCreateTableColumns(stepsTable.sql);
    const idxCol = stepCols.indexOf("idx");
    const stepTypeCol = stepCols.indexOf("step_type");
    const metadataCol = stepCols.indexOf("metadata");
    if (metadataCol < 0) return events;

    const modelTokenTotals = new Map<string, { tokens: number; count: number }>();

    pager.scanTableBTree(stepsTable.rootPage, ({ rowId, values }) => {
      const metaVal = getColumnValue(values, rowId, metadataCol, stepIntPk);
      if (!(metaVal instanceof Uint8Array) || metaVal.byteLength === 0) return;

      const parsed = parseStepMetadataBlob(metaVal);
      const totalTokens =
        parsed.inputTokens + parsed.cacheReadTokens + parsed.outputTokens;
      if (totalTokens <= 0) return;
      if (!Number.isFinite(parsed.timestampMs)) return;

      const rawIdx =
        idxCol >= 0 ? getColumnValue(values, rowId, idxCol, stepIntPk) : rowId;
      const stepIndex =
        typeof rawIdx === "number" && Number.isFinite(rawIdx)
          ? Math.floor(rawIdx)
          : null;

      const rawStepType =
        stepTypeCol >= 0
          ? getColumnValue(values, rowId, stepTypeCol, stepIntPk)
          : null;
      const isCheckpointStep = rawStepType === 23;

      const lookupModel =
        (parsed.requestId ? requestIdToModel.get(parsed.requestId) : undefined) ??
        (parsed.usageModelId > 0
          ? modelIdToModel.get(parsed.usageModelId)
          : undefined) ??
        (parsed.stepModelId > 0
          ? modelIdToModel.get(parsed.stepModelId)
          : undefined) ??
        null;

      const eventType =
        isCheckpointStep || !lookupModel ? "CHECKPOINT" : "PLANNER_RESPONSE";
      const normalized = normalizeModelName(
        isCheckpointStep ? null : lookupModel,
        eventType,
      );

      if (
        normalized.modelFamily !== "checkpoint" &&
        normalized.modelFamily !== "unknown"
      ) {
        const prev = modelTokenTotals.get(normalized.modelFamily) ?? {
          tokens: 0,
          count: 0,
        };
        prev.tokens += totalTokens;
        prev.count += 1;
        modelTokenTotals.set(normalized.modelFamily, prev);
      }

      const createdAt = new Date(parsed.timestampMs).toISOString();
      const parts = toZonedDateParts(parsed.timestampMs, tzOffsetMinutes);

      events.push({
        conversationId,
        stepIndex,
        type: eventType,
        rawModel: normalized.rawModel,
        modelFamily: normalized.modelFamily,
        effortTier: normalized.effortTier,
        billingModelFamily: normalized.modelFamily,
        inputTokens: parsed.inputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        outputTokens: parsed.outputTokens,
        totalTokens,
        createdAt,
        timestampMs: parsed.timestampMs,
        dateKey: parts.dateKey,
        monthKey: parts.monthKey,
        weekKey: parts.weekKey,
      });
    });

    // Resolve dominant model for checkpoint billing attribution
    let dominantModelFamily: string | null = null;
    let bestTokens = -1;
    let bestCount = -1;
    for (const [family, stats] of modelTokenTotals.entries()) {
      if (
        stats.tokens > bestTokens ||
        (stats.tokens === bestTokens && stats.count > bestCount)
      ) {
        dominantModelFamily = family;
        bestTokens = stats.tokens;
        bestCount = stats.count;
      }
    }

    if (dominantModelFamily) {
      for (const ev of events) {
        if (ev.modelFamily === "checkpoint" && !ev.rawModel) {
          ev.billingModelFamily = dominantModelFamily;
        }
      }
    }

    events.sort(
      (a, b) =>
        (a.stepIndex ?? Number.MAX_SAFE_INTEGER) -
          (b.stepIndex ?? Number.MAX_SAFE_INTEGER) ||
        a.timestampMs - b.timestampMs,
    );

    return events;
  } catch {
    return events;
  }
}
