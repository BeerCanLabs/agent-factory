/** LG1: this process no longer holds the ledger lease. */
export class LedgerFencedError extends Error {
  readonly code = 'ledger_lease_lost';
  constructor() {
    super('this process no longer holds the ledger lease; nothing was written');
  }
}
