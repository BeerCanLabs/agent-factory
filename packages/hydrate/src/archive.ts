/** One file that holds a whole mind: a gzipped tar (ustar, with GNU long names), so `tar xzf` opens it in a recovery. */
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

export type Entry = { name: string; body: Buffer };

const BLOCK = 512;
const LONG = '././@LongLink';

function header(name: Buffer, size: number, type: '0' | 'L'): Buffer {
  const h = Buffer.alloc(BLOCK);
  name.copy(h, 0, 0, 100);
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write('ustar\0' + '00', 257);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

const pad = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

export async function pack(entries: Entry[]): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    if (name.length > 100) {
      const long = Buffer.concat([name, Buffer.alloc(1)]);
      parts.push(header(Buffer.from(LONG), long.length, 'L'), long, pad(long.length));
    }
    parts.push(header(name, e.body.length, '0'), e.body, pad(e.body.length));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return promisify(gzip)(Buffer.concat(parts), { level: 1 });
}

/** A relative path inside the folder it is unpacked to. */
export function safeName(name: string): boolean {
  return name !== '' && !name.startsWith('/') && !name.includes('\\') && !name.includes('\0') && name.split('/').every((p) => p !== '' && p !== '.' && p !== '..');
}

/** Throws unless the archive is whole: a mind is read completely or not at all (AM3). */
export async function unpack(archive: Buffer): Promise<Entry[]> {
  const tar = await promisify(gunzip)(archive);
  const out: Entry[] = [];
  let at = 0;
  let long: string | undefined;
  for (;;) {
    if (at + BLOCK > tar.length) throw new Error('mind archive is cut short');
    const h = tar.subarray(at, at + BLOCK);
    at += BLOCK;
    if (h.every((b) => b === 0)) return out;
    const size = parseInt(h.toString('latin1', 124, 136), 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (!Number.isSafeInteger(size) || sum !== parseInt(h.toString('latin1', 148, 156), 8) || at + size > tar.length) throw new Error('mind archive is damaged');
    const body = tar.subarray(at, at + size);
    at += size + pad(size).length;
    const type = String.fromCharCode(h[156]);
    if (type === 'L') {
      long = body.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    const name = long ?? h.toString('utf8', 0, 100).replace(/\0.*$/s, '');
    long = undefined;
    if (type !== '0' || !safeName(name)) throw new Error('mind archive holds an entry it should not');
    out.push({ name, body: Buffer.from(body) });
  }
}
