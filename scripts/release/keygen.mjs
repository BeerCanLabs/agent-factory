#!/usr/bin/env node
// Generate the factory release signing key (minisign-compatible Ed25519). Writes the secret key to the file given
// (mode 600; store it in the release pipeline's secret store) and prints only the PUBLIC key to embed in the CLI.
import { writeFileSync } from 'node:fs';
import { generateKeyPair } from '../../packages/release-feed/src/index.mjs';
const out = process.argv[2];
if (!out) { console.error('usage: keygen.mjs <secret-key-file>'); process.exit(2); }
const { publicKey, secretKey } = generateKeyPair();
writeFileSync(out, secretKey, { mode: 0o600 });
process.stdout.write(publicKey);
