// SK4: a pool container uses an agent's skill packages only when every one is exactly the approved version.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { loadSkillPackages, parsePins } from './skill-packages.js';

/** A gzipped ustar of files, with one entry of another type when asked. */
function tarball(files: Record<string, string>, type = '0'): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write(type, 156);
    h.write('ustar\0', 257);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
const skill = (id: string, version = '1.0.0', extra: Record<string, string> = {}) => tarball({ 'skill.yaml': `id: ${id}\nversion: ${version}\nlanguage: python\nentry: src/entry.py\n`, 'src/entry.py': 'x = 1\n', ...extra });
const pin = (id: string, body: Buffer, version = '1.0.0') => ({ id, version, packageHash: createHash('sha256').update(body).digest('hex') });
const place = () => join(mkdtempSync(join(tmpdir(), 'skills-')), 'run');

describe('SK4 approved skill packages in a pool container', () => {
  it('SK4 lays them out with their manifest, as a skills image has them', async () => {
    const [a, b] = [skill('notes'), skill('sums', '2.1.0')];
    const dir = place();
    const got = await loadSkillPackages([pin('notes', a), pin('sums', b, '2.1.0')], async (id) => (id === 'notes' ? a : b), dir);
    assert.equal(readFileSync(join(got.skillsDir, 'notes', 'src', 'entry.py'), 'utf8'), 'x = 1\n');
    assert.deepEqual(JSON.parse(readFileSync(got.manifest, 'utf8')).skills[1], { id: 'sums', version: '2.1.0', language: 'python', entry: 'src/entry.py', path: join(dir, 'skills', 'sums') });
  });

  it('SK4 one that differs is refused, and none of them is left behind', async () => {
    const [a, b] = [skill('notes'), skill('sums')];
    const dir = place();
    await assert.rejects(loadSkillPackages([pin('notes', a), pin('sums', b)], async (id) => (id === 'notes' ? a : skill('sums', '1.0.0', { 'more.txt': 'x' })), dir), /skill_mismatch: sums@1\.0\.0/);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(readdirSync(join(dir, '..')), []);
  });

  it('SK4 a package that names another skill or version, or holds anything but plain files, is refused', async () => {
    for (const body of [skill('other'), skill('notes', '9.0.0'), tarball({ 'skill.yaml': 'id: notes\nversion: 1.0.0\n', '../out': 'x' }), tarball({ 'skill.yaml': 'id: notes\nversion: 1.0.0\n' }, '2'), gzipSync(Buffer.from('short'))]) {
      const dir = place();
      await assert.rejects(loadSkillPackages([pin('notes', body)], async () => body, dir));
      assert.equal(existsSync(dir), false);
    }
  });

  it('SK4 a list of skills that cannot be read is an error, never an empty list', () => {
    const good = pin('notes', skill('notes'));
    assert.deepEqual(parsePins(JSON.stringify([good])), [good]);
    for (const raw of ['', '{}', '[{}]', JSON.stringify([{ ...good, packageHash: '' }]), JSON.stringify([{ ...good, id: '../x' }]), JSON.stringify([good, good])]) assert.throws(() => parsePins(raw), raw);
  });
});
