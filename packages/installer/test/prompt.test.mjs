import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createPrompter, isRichTty } from '../src/prompt.mjs';

const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };

test('plain stdin fallback is used when stdout is not a TTY', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const stdout = sink();
  assert.equal(isRichTty({ stdin, stdout }), false);
  const prompt = createPrompter({ stdin, stdout });
  stdout.on('data', (d) => { if (/: $/.test(String(d))) stdin.write('gcp\n'); });
  const pending = prompt.select('Cloud', [
    { value: 'aws', label: 'AWS' },
    { value: 'gcp', label: 'GCP' },
  ], 'aws');
  assert.equal(await pending, 'gcp');
  assert.match(stdout.text, /Cloud/);
});

test('non-interactive runs keep defaults and never open a TTY menu', async () => {
  const prompt = createPrompter({ stdin: { isTTY: false }, stdout: { isTTY: false, write() {} }, yes: true });
  assert.equal(prompt.interactive, false);
  assert.equal(await prompt.select('Install tier', [{ value: 'starter', label: 'Starter' }], 'starter'), 'starter');
  assert.equal(await prompt.confirm('Apply this plan?', { defaultYes: false }), true);
});
