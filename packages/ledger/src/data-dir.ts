import { dirname, join } from 'node:path';

/**
 * Where the factory keeps the state only it holds (DESIGN_AUTHORITY.md R1). `FACTORY_DATA_DIR` sets it apart from the
 * ledger, for a landing zone whose ledger is on an instance's own disk; unset, it is the ledger's directory.
 */
export function dataDirFromEnv(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return env.FACTORY_DATA_DIR?.trim() || dirname(env.FACTORY_LEDGER_PATH || join(cwd, 'data', 'ledger.jsonl'));
}
