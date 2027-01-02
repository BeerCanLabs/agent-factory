import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createPrompter, isRichTty, wrappedRowCount } from '../src/prompt.mjs';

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

function richTty({ columns = 80 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = sink();
  stdout.isTTY = true;
  stdout.columns = columns;
  return { stdin, stdout };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('wrappedRowCount counts soft-wrapped lines against stdout.columns', () => {
  assert.equal(wrappedRowCount('short\n', 80), 1);
  assert.equal(wrappedRowCount(`${'x'.repeat(81)}\n`, 80), 2);
  assert.equal(wrappedRowCount(`${'x'.repeat(80)}\n`, 80), 1);
  assert.equal(wrappedRowCount('\nmenu\n', 80), 2);
});

test('TTY arrow keys redraw the menu in place with cursor-up and clear-to-end', async () => {
  const { stdin, stdout } = richTty();
  const prompt = createPrompter({ stdin, stdout });
  const pending = prompt.select('Install tier', [
    { value: 'starter', label: 'Starter — ~$54.09/mo' },
    { value: 'standard', label: 'Standard — ~$80.34/mo' },
  ], 'starter');
  await tick();
  const firstPaint = stdout.text;
  assert.match(firstPaint, /Install tier/);
  assert.doesNotMatch(firstPaint, /\x1b\[\d+A\r\x1b\[J/);

  stdin.write('\x1b[B');
  await tick();
  const afterDown = stdout.text.slice(firstPaint.length);
  const rows = wrappedRowCount(`\nInstall tier\n  ❯ Starter — ~$54.09/mo\n    Standard — ~$80.34/mo\n  ↑/↓ move · Enter select\n`, 80);
  assert.match(afterDown, new RegExp(`\\x1b\\[${rows}A\\r\\x1b\\[J`));
  assert.match(afterDown, /❯ Standard/);

  stdin.write('\r');
  assert.equal(await pending, 'standard');
  assert.match(stdout.text, /\x1b\[\d+A\r\x1b\[JInstall tier: Standard — ~\$80\.34\/mo\n$/);
});

test('TTY redraw counts extra rows when a menu line soft-wraps', async () => {
  const { stdin, stdout } = richTty({ columns: 20 });
  const prompt = createPrompter({ stdin, stdout });
  const pending = prompt.select('Install tier', [
    { value: 'starter', label: 'Starter — ~$54.09/mo · Small team or solo, lowest cost' },
    { value: 'standard', label: 'Standard — ~$80.34/mo · Growing team, added resilience' },
  ], 'starter');
  await tick();
  const first = stdout.text;
  stdin.write('\x1b[B');
  await tick();
  const redraw = stdout.text.slice(first.length);
  const narrowRows = wrappedRowCount(
    `\nInstall tier\n  ❯ Starter — ~$54.09/mo · Small team or solo, lowest cost\n    Standard — ~$80.34/mo · Growing team, added resilience\n  ↑/↓ move · Enter select\n`,
    20,
  );
  const wideRows = wrappedRowCount(
    `\nInstall tier\n  ❯ Starter — ~$54.09/mo · Small team or solo, lowest cost\n    Standard — ~$80.34/mo · Growing team, added resilience\n  ↑/↓ move · Enter select\n`,
    80,
  );
  assert.ok(narrowRows > wideRows);
  assert.match(redraw, new RegExp(`\\x1b\\[${narrowRows}A\\r\\x1b\\[J`));
  stdin.write('\r');
  assert.equal(await pending, 'standard');
});
