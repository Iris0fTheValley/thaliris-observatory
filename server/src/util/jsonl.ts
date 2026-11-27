import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

export interface ReadResult {
  /** Byte offset just after the last complete line consumed. A trailing partial line is NOT consumed. */
  offset: number;
  lines: number;
  bytes: number;
}

const CHUNK = 4 * 1024 * 1024;

/**
 * Read complete lines appended to `file` after byte `offset`. Calls `onLine` for every complete
 * line (without the trailing newline). A trailing line without '\n' is left for the next call,
 * because the writer may still be appending it. Never throws for malformed content.
 * `onLine` may return a promise-free 'stop' to abort early.
 */
export async function readAppendedLines(
  file: string | FileHandle,
  offset: number,
  onLine: (line: string, lineStart: number) => void,
  opts: { yieldEveryBytes?: number; maxBytes?: number } = {},
): Promise<ReadResult> {
  const fh = typeof file === 'string' ? await fs.promises.open(file, 'r') : file;
  try {
    const stat = await fh.stat();
    const end = opts.maxBytes ? Math.min(stat.size, offset + opts.maxBytes) : stat.size;
    let pos = offset;
    let consumed = offset;
    let carry: Buffer | null = null;
    let carryStart = offset;
    let lines = 0;
    let sinceYield = 0;
    const yieldEvery = opts.yieldEveryBytes ?? 8 * 1024 * 1024;
    while (pos < end) {
      const len = Math.min(CHUNK, end - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead <= 0) break;
      const chunk = bytesRead === len ? buf : buf.subarray(0, bytesRead);
      const data: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      const dataStart = carry ? carryStart : pos;
      let start = 0;
      for (;;) {
        const nl = data.indexOf(10, start);
        if (nl < 0) break;
        let lineEnd = nl;
        if (lineEnd > start && data[lineEnd - 1] === 13) lineEnd--;
        if (lineEnd > start) {
          onLine(data.toString('utf8', start, lineEnd), dataStart + start);
          lines++;
        }
        start = nl + 1;
      }
      consumed = dataStart + start;
      carry = start < data.length ? data.subarray(start) : null;
      carryStart = dataStart + start;
      pos += bytesRead;
      sinceYield += bytesRead;
      if (sinceYield >= yieldEvery) {
        sinceYield = 0;
        await new Promise((r) => setImmediate(r));
      }
    }
    return { offset: consumed, lines, bytes: consumed - offset };
  } finally {
    if (typeof file === 'string') await fh.close();
  }
}

/** Split a whole in-memory buffer (e.g. a decompressed .zst) into lines. Returns bytes consumed. */
export function forEachLineInBuffer(data: Buffer, onLine: (line: string) => void): number {
  let start = 0;
  for (;;) {
    const nl = data.indexOf(10, start);
    if (nl < 0) break;
    let lineEnd = nl;
    if (lineEnd > start && data[lineEnd - 1] === 13) lineEnd--;
    if (lineEnd > start) onLine(data.toString('utf8', start, lineEnd));
    start = nl + 1;
  }
  // A final line without newline in a finished (compressed) file is complete.
  if (start < data.length) {
    const tail = data.toString('utf8', start).trim();
    if (tail) onLine(tail);
  }
  return data.length;
}

export function safeJson(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
