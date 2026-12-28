import { closeSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/** A file's lines, without ever holding the file: `onBytes` sees the raw bytes (for a hash), `maxBytes` stops early. */
export function* linesOf(path: string, opts: { onBytes?: (chunk: Buffer) => void; maxBytes?: number } = {}): Generator<string> {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    const decoder = new StringDecoder('utf8');
    let left = opts.maxBytes ?? Infinity;
    let rest = '';
    for (;;) {
      const n = left > 0 ? readSync(fd, buffer, 0, Math.min(buffer.length, left), null) : 0;
      if (n === 0) break;
      left -= n;
      const chunk = buffer.subarray(0, n);
      opts.onBytes?.(chunk);
      const parts = (rest + decoder.write(chunk)).split('\n');
      rest = parts.pop()!;
      yield* parts;
    }
    rest += decoder.end();
    if (rest) yield rest;
  } finally {
    closeSync(fd);
  }
}
