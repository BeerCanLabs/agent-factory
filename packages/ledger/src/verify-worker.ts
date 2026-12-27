import { statSync } from 'node:fs';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { verifyFile, type FileCheck, type FileCheckResult } from './chain.js';

if (!isMainThread && (workerData as { ledgerFileCheck?: FileCheck } | null)?.ledgerFileCheck) {
  parentPort!.postMessage(verifyFile((workerData as { ledgerFileCheck: FileCheck }).ledgerFileCheck));
}

/** A small file is checked here: starting a thread costs more. */
const INLINE_BYTES = 2 * 1024 * 1024;

/** Verify a segment's file without holding up this thread. */
export function verifyFileAside(check: FileCheck): Promise<FileCheckResult> {
  let size = 0;
  try {
    size = Math.min(statSync(check.path).size, check.maxBytes ?? Infinity);
  } catch {}
  if (size <= INLINE_BYTES) return Promise.resolve(verifyFile(check));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { ledgerFileCheck: check },
      execArgv: import.meta.url.endsWith('.ts') ? ['--import', 'tsx'] : [],
    });
    worker.once('message', (r: FileCheckResult) => resolve(r));
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`the ledger check ended without an answer (${code})`)));
  });
}
