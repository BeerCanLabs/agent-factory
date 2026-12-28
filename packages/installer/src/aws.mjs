import { run } from './exec.mjs';

export function awsEnv(rec) {
  const a = rec.aws || {};
  const env = { AWS_REGION: a.region, AWS_DEFAULT_REGION: a.region, AWS_PAGER: '' };
  if (a.profile) env.AWS_PROFILE = a.profile;
  if (a.shared_credentials_file) env.AWS_SHARED_CREDENTIALS_FILE = expand(a.shared_credentials_file);
  if (a.config_file) env.AWS_CONFIG_FILE = expand(a.config_file);
  return env;
}
const expand = (p) => p.replace(/^~(?=\/|$)/, process.env.HOME || '');

export function aws(rec, args, opts = {}) {
  const r = run('aws', [...args, '--output', 'json'], { env: awsEnv(rec), ...opts });
  return r.out.trim() ? JSON.parse(r.out) : {};
}

/** Connect as the adopter: the local profile must resolve to the record's account. */
export function whoami(rec) {
  const id = aws(rec, ['sts', 'get-caller-identity']);
  if (id.Account !== rec.aws.account_id) throw new Error(`AWS credentials resolve to account ${id.Account}, not ${rec.aws.account_id}; pick the right profile (aws login / aws sso login --profile <p>)`);
  return id;
}

export const stateBucket = (rec) => rec.aws.state_bucket || `agent-factory-tfstate-${rec.aws.account_id}`;

/** Create the state bucket if it does not exist (versioned, encrypted, private). Never deletes it. */
export function ensureStateBucket(rec) {
  const b = stateBucket(rec);
  const head = run('aws', ['s3api', 'head-bucket', '--bucket', b], { env: awsEnv(rec), allowFail: true });
  if (head.code === 0) return b;
  const args = ['s3api', 'create-bucket', '--bucket', b];
  if (rec.aws.region !== 'us-east-1') args.push('--create-bucket-configuration', `LocationConstraint=${rec.aws.region}`);
  aws(rec, args);
  aws(rec, ['s3api', 'put-bucket-versioning', '--bucket', b, '--versioning-configuration', 'Status=Enabled']);
  aws(rec, ['s3api', 'put-public-access-block', '--bucket', b, '--public-access-block-configuration', 'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true']);
  aws(rec, ['s3api', 'put-bucket-policy', '--bucket', b, '--policy', JSON.stringify({
    Version: '2012-10-17',
    Statement: [{ Sid: 'EncryptedConnectionsOnly', Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: [`arn:aws:s3:::${b}`, `arn:aws:s3:::${b}/*`], Condition: { Bool: { 'aws:SecureTransport': 'false' } } }],
  })]);
  // Old state versions undo a bad apply: 90 days, and the newest 20 always.
  aws(rec, ['s3api', 'put-bucket-lifecycle-configuration', '--bucket', b, '--lifecycle-configuration', JSON.stringify({
    Rules: [{ ID: 'old-state-versions', Status: 'Enabled', Filter: {}, NoncurrentVersionExpiration: { NoncurrentDays: 90, NewerNoncurrentVersions: 20 } }],
  })]);
  return b;
}

/** Pin what prod runs today, by digest (migration of an existing deployment onto the installer). */
export function imagesFromRunning(rec, cluster = `factory-${rec.environment || 'prod'}`) {
  const td = (svc) => {
    const s = aws(rec, ['ecs', 'describe-services', '--cluster', cluster, '--services', svc]).services?.[0];
    return s && s.status === 'ACTIVE' ? aws(rec, ['ecs', 'describe-task-definition', '--task-definition', s.taskDefinition]).taskDefinition : undefined;
  };
  const digest = (image) => {
    if (!image || image.includes('@sha256:')) return image;
    const [repoPath, tag] = image.split(/:(?=[^/:]+$)/);
    const repo = repoPath.split('/').slice(1).join('/');
    const d = aws(rec, ['ecr', 'describe-images', '--repository-name', repo, '--image-ids', `imageTag=${tag}`]).imageDetails?.[0]?.imageDigest;
    if (!d) throw new Error(`no digest for ${image}`);
    return `${repoPath}@${d}`;
  };
  const img = (svc, name = svc) => digest(td(svc)?.containerDefinitions.find((c) => c.name === name)?.image);
  const out = {};
  const cp = td('control-plane');
  out.control_plane_image = digest(cp?.containerDefinitions.find((c) => c.name === 'control-plane')?.image);
  const env = Object.fromEntries((cp?.containerDefinitions.find((c) => c.name === 'control-plane')?.environment || []).map((e) => [e.name, e.value]));
  out.gatekeeper_egress_image = img('gatekeeper-egress');
  out.gatekeeper_ingress_image = img('gatekeeper-ingress');
  out.console_image = img('console');
  out.garrison_image = img('garrison');
  if (env.FACTORY_RUNTIME_IMAGE) out.shared_runtime_image = env.FACTORY_RUNTIME_IMAGE; // RT1: by commit tag
  if (env.FACTORY_WORKSPACE_IMAGE) out.workspace_image = digest(env.FACTORY_WORKSPACE_IMAGE); // RT10
  if (env.FACTORY_RUNTIME_COMMIT) out.shared_runtime_commit = env.FACTORY_RUNTIME_COMMIT;
  if (env.FACTORY_RUNTIME_REPO) out.shared_runtime_repo = env.FACTORY_RUNTIME_REPO;
  // Landing-zone agents (var.agents): task families <cluster>-agent-<id>.
  const prefix = `${cluster}-agent-`;
  const fams = aws(rec, ['ecs', 'list-task-definition-families', '--family-prefix', prefix, '--status', 'ACTIVE']).families || [];
  const agents = {};
  for (const fam of fams) {
    const t = aws(rec, ['ecs', 'describe-task-definition', '--task-definition', fam]).taskDefinition;
    const c = t.containerDefinitions.find((x) => x.name === 'worker') || t.containerDefinitions[0];
    const secrets = (c.secrets || []).map((x) => x.valueFrom.split(':secret:')[1]?.replace(/^factory\/[^/]+\//, '').replace(/-[A-Za-z0-9]{6}$/, '')).filter((n) => n && /^[A-Z0-9_]+$/.test(n) && !['FACTORY_RUN_TOKEN_KEY'].includes(n));
    agents[fam.slice(prefix.length)] = { image: digest(c.image), secrets, cpu: Number(t.cpu), memory: Number(t.memory) };
  }
  if (Object.keys(agents).length) out.agents = agents;
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}

export function syncToSsm(rec, params) {
  for (const [name, value] of Object.entries(params)) {
    aws(rec, ['ssm', 'put-parameter', '--name', name, '--type', 'String', '--tier', 'Intelligent-Tiering', '--overwrite', '--value', value]);
  }
}

export function loadFromSsm(rec, id) {
  const r = aws(rec, ['ssm', 'get-parameters-by-path', '--path', `/factory/${id}/`, '--recursive']);
  const out = {};
  for (const p of r.Parameters || []) out[p.Name.split('/').pop()] = JSON.parse(p.Value);
  return out;
}
