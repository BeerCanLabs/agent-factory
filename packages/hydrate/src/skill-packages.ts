/**
 * SK4 (ready pool): a container that waited for work holds no agent's skills. Once it has a run it gets that agent's
 * approved skill packages here, and uses them only when every one is, byte for byte, the version its configuration pins.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { safeName, type Entry } from './archive.js';

/** One skill of the agent's configuration: the SHA-256 is of the whole package (A4). */
export type SkillPin = { id: string; version: string; packageHash: string };

const BLOCK = 512;
/** Above the largest a package may unpack to (A19). */
const MAX_UNPACKED = 32 * 1024 * 1024;

/** The pins the factory sent, or an error: a list that cannot be read is not an empty one. */
export function parsePins(raw: string): SkillPin[] {
  const pins = JSON.parse(raw) as SkillPin[];
  const ok = (p: SkillPin) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(p?.id) && typeof p.version === 'string' && /^[0-9a-f]{64}$/.test(p.packageHash);
  if (!Array.isArray(pins) || !pins.every(ok) || new Set(pins.map((p) => p.id)).size !== pins.length) throw new Error('the list of skills is not valid');
  return pins;
}

/** The files of a skill package: a gzipped ustar of files and folders, as publishing accepts it. */
async function filesOf(archive: Buffer): Promise<Entry[]> {
  const tar = await promisify(gunzip)(archive, { maxOutputLength: MAX_UNPACKED });
  const out: Entry[] = [];
  const text = (h: Buffer, from: number, to: number) => h.toString('utf8', from, to).replace(/\0.*$/s, '');
  for (let at = 0; ; ) {
    const h = tar.subarray(at, at + BLOCK);
    if (h.length < BLOCK || h.every((b) => b === 0)) return out;
    at += BLOCK;
    const size = parseInt(text(h, 124, 136).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0 || at + size > tar.length) throw new Error('a package is damaged');
    const prefix = h.toString('latin1', 257, 262) === 'ustar' ? text(h, 345, 500) : '';
    const name = [prefix, text(h, 0, 100)].filter(Boolean).join('/').split('/').filter((p) => p !== '' && p !== '.').join('/');
    const type = String.fromCharCode(h[156]);
    if (type === '0' || type === '\0') {
      if (!safeName(name)) throw new Error('a package holds a file it should not');
      out.push({ name, body: tar.subarray(at, at + size) });
    } else if (type !== '5') throw new Error('a package holds an entry it should not');
    at += Math.ceil(size / BLOCK) * BLOCK;
  }
}

const top = (yaml: string, key: string): string | null => new RegExp(`^${key}:[ \\t]*["']?([^"'#\\n]*?)["']?[ \\t]*(?:#.*)?$`, 'm').exec(yaml)?.[1]?.trim() ?? null;

/**
 * Fetches every package, checks every pin, and only then puts the skills in `<dir>/skills` with their manifest beside it,
 * laid out as a skills image has them. Anything wrong throws and leaves nothing behind.
 */
export async function loadSkillPackages(pins: SkillPin[], fetchPackage: (id: string) => Promise<Buffer>, dir: string): Promise<{ skillsDir: string; manifest: string }> {
  const checked: Array<{ pin: SkillPin; files: Entry[]; yaml: string }> = [];
  for (const pin of pins) {
    const archive = await fetchPackage(pin.id);
    if (createHash('sha256').update(archive).digest('hex') !== pin.packageHash) throw new Error(`skill_mismatch: ${pin.id}@${pin.version} is not the approved version`);
    const files = await filesOf(archive);
    const yaml = files.find((f) => f.name === 'skill.yaml')?.body.toString('utf8') ?? '';
    if (top(yaml, 'id') !== pin.id || top(yaml, 'version') !== pin.version) throw new Error(`skill_mismatch: the package is not ${pin.id}@${pin.version}`);
    checked.push({ pin, files, yaml });
  }
  await mkdir(dirname(dir), { recursive: true });
  const part = await mkdtemp(`${dir}.`);
  try {
    for (const { pin, files } of checked) {
      for (const f of files) {
        const at = join(part, 'skills', pin.id, ...f.name.split('/'));
        await mkdir(dirname(at), { recursive: true });
        await writeFile(at, f.body);
      }
    }
    const skills = checked.map(({ pin, yaml }) => ({ id: pin.id, version: pin.version, language: top(yaml, 'language'), entry: top(yaml, 'entry'), path: join(dir, 'skills', pin.id) }));
    await writeFile(join(part, 'skills.json'), JSON.stringify({ skills }, null, 2));
    await rename(part, dir);
  } catch (err) {
    await rm(part, { recursive: true, force: true });
    throw err;
  }
  return { skillsDir: join(dir, 'skills'), manifest: join(dir, 'skills.json') };
}
