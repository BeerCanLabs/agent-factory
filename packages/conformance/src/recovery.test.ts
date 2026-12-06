// DESIGN_AUTHORITY.md §6.13 R1: everything only the factory holds is backed up and restorable.
// R9 and Dale's 2026-11-27 D-6 (GAP-281, #605): lockout recovery stays offline. No recovery or reseed route.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CONTROL_PLANE_ROUTES } from '@beercanlabs/factory-control-plane/routes';
import { read } from './support.js';

describe('R1 the factory state is recoverable', () => {
  it('the AWS landing zone keeps automatic backups enabled on the control plane volume', () => {
    const tf = read('landing-zones/aws/storage.tf');
    const policy = tf.match(/resource "aws_efs_backup_policy" "\w+" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(policy, /file_system_id\s*=\s*aws_efs_file_system\.ledger\.id/, 'the backup policy covers the control plane volume');
    assert.match(policy, /status\s*=\s*"ENABLED"/, 'automatic backups are enabled');
  });

  it('the GCP landing zone versions the state and config buckets and mounts the state bucket at /data', () => {
    const storage = read('landing-zones/gcp/storage.tf');
    for (const bucket of ['state', 'config']) {
      const block = storage.match(new RegExp(`resource "google_storage_bucket" "${bucket}" \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';
      assert.ok(block, `google_storage_bucket.${bucket} not found`);
      assert.match(block, /versioning\s*\{\s*enabled\s*=\s*true\s*\}/);
    }
    const cr = read('landing-zones/gcp/cloud_run.tf');
    assert.match(cr, /bucket\s*=\s*google_storage_bucket\.state\.name/);
    assert.match(cr, /mount_path\s*=\s*"\/data"/);
  });

  it('R9 and D-6: the route registry has no online recovery or reseed route (#605)', () => {
    const online = CONTROL_PLANE_ROUTES.filter((r) => /recover|reseed|lockout/i.test(`${r.method} ${r.pattern} ${r.operationId}`));
    assert.deepEqual(online.map((r) => `${r.method} ${r.pattern} ${r.operationId}`), []);
  });
});
