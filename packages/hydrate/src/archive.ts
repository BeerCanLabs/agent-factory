/** One file that holds a whole mind: a gzipped tar (ustar, with GNU long names), so `tar xzf` opens it in a recovery. */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGzip, gunzip } from 'node:zlib';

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

/** What to pack: the bytes, or a file that does not change while it is read. */
export type Source = { name: string } & ({ body: Buffer } | { file: string });

/**
 * One entry at a time, and a file in pieces, so packing needs room for the archive and little more: an agent's memory and
 * its disk can be the same few hundred megabytes. `sum` is of every entry `counts` names.
 */
export async function pack(entries: Iterable<Source> | AsyncIterable<Source>, counts: (name: string) => boolean = () => true): Promise<{ archive: Buffer; sum: string }> {
  const gz = createGzip({ level: 1 });
  const parts: Buffer[] = [];
  gz.on('data', (c: Buffer) => parts.push(c));
  const ended = finished(gz);
  ended.catch(() => undefined);
  const write = async (b: Buffer) => {
    if (b.length && !gz.write(b)) await Promise.race([once(gz, 'drain'), ended]);
  };
  const hash = createHash('sha256');
  try {
    for await (const e of entries) {
      const name = Buffer.from(e.name, 'utf8');
      const size = 'body' in e ? e.body.length : (await stat(e.file)).size;
      const counted = counts(e.name);
      if (counted) hash.update(`${e.name}\0${size}\0`);
      if (name.length > 100) {
        const long = Buffer.concat([name, Buffer.alloc(1)]);
        await write(Buffer.concat([header(Buffer.from(LONG), long.length, 'L'), long, pad(long.length)]));
      }
      await write(header(name, size, '0'));
      let seen = 0;
      for await (const piece of 'body' in e ? [e.body] : (createReadStream(e.file) as AsyncIterable<Buffer>)) {
        seen += piece.length;
        if (counted) hash.update(piece);
        await write(piece);
      }
      if (seen !== size) throw new Error(`${e.name} changed while it was read`);
      await write(pad(size));
    }
    gz.end(Buffer.alloc(2 * BLOCK));
    await ended;
  } catch (err) {
    gz.destroy();
    throw err;
  }
  return { archive: Buffer.concat(parts), sum: hash.digest('hex') };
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
    out.push({ name, body });
  }
}
