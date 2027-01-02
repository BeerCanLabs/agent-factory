// DESIGN_AUTHORITY.md §6.21 BR3, BR4, §6.18 RT1: what the two release stages hold, and what the signing stage signs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { read, repoRoot } from './support.js';

const code = (text: string) => text.replace(/^\s*#.*$/gm, '');
const workflow = () => code(read('release/github-actions-release.yml'));
const jobs = () => {
  const [build, sign] = workflow().split(/^ {2}sign:$/m);
  return { build, sign };
};

describe('BR3 the signing key is only in a stage that installs and builds nothing', () => {
  it('BR3 the build job uses the build service account and holds no secret', () => {
    const { build } = jobs();
    assert.match(build, /GCP_RELEASE_BUILD_SA/);
    assert.match(build, /google-github-actions\/auth@[0-9a-f]{40}/);
    assert.match(build, /token_format: access_token/);
    assert.match(build, /docker\/login-action@[0-9a-f]{40}/);
    assert.match(build, /oauth2accesstoken/);
    assert.doesNotMatch(build, /secrets\./);
    assert.doesNotMatch(build, /SIGNING_KEY|Secret Manager|get-secretmanager-secrets|GCP_RELEASE_SIGN_SA/);
  });

  it('BR3 the sign job uses the release environment, Secret Manager and no build tools', () => {
    const { sign } = jobs();
    assert.match(sign, /environment: release/);
    assert.match(sign, /id-token: write/);
    assert.match(sign, /GCP_RELEASE_SIGN_SA/);
    assert.match(sign, /google-github-actions\/get-secretmanager-secrets@[0-9a-f]{40}/);
    assert.match(sign, /id: signing-key/);
    assert.match(sign, /FACTORY_RELEASE_SIGNING_KEY:\$\{\{ vars\.GCP_SIGNING_KEY_SECRET \}\}/);
    assert.match(sign, /steps\.signing-key\.outputs\.FACTORY_RELEASE_SIGNING_KEY/);
    assert.match(sign, /release\/sign\.sh/);
    assert.match(sign, /release\/publish\.sh/);
    assert.doesNotMatch(sign, /\b(?:npm|npx|yarn|pnpm|pip|docker|tsc)\b/);
    assert.doesNotMatch(sign, /build\.sh/);
    assert.doesNotMatch(sign, /GCP_RELEASE_BUILD_SA/);
    for (const f of ['release/sign.sh']) assert.doesNotMatch(code(read(f)), /\b(?:npm|npx|yarn|pnpm|pip|docker|tsc)\b/, f);
    for (const f of ['sign', 'manifest', 'feed', 'packages', 'pack-landing-zone', 'check-assets']) {
      const imports = [...read(`scripts/release/${f}.mjs`).matchAll(/from '([^']+)'/g)].map((m) => m[1]);
      assert.deepEqual(imports.filter((i) => !i.startsWith('node:') && !i.startsWith('../../packages/release-feed/src/')), [], `${f}.mjs needs no installed package`);
    }
  });

  it('BR3 the workflow template gives the key to the sign job alone', () => {
    const { build, sign } = jobs();
    assert.doesNotMatch(build, /FACTORY_RELEASE_SIGNING_KEY/);
    assert.match(sign, /FACTORY_RELEASE_SIGNING_KEY: \$\{\{ steps\.signing-key\.outputs\.FACTORY_RELEASE_SIGNING_KEY \}\}/);
    assert.doesNotMatch(sign, /npm|docker|build\.sh/);
  });

  it('BR3 the build script refuses to start beside a key or a token', () => {
    for (const name of ['FACTORY_RELEASE_SIGNING_KEY', 'GH_TOKEN', 'GITHUB_TOKEN']) {
      const r = spawnSync('bash', [join(repoRoot, 'release/build.sh'), '0.0.1', 'public.ecr.aws/x', '/nonexistent'], { encoding: 'utf8', env: { PATH: process.env.PATH, [name]: 'x' } });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /must not hold the signing key/);
    }
  });

  it('BR3 Artifact Registry login is a no-op when Docker is already logged in', () => {
    const script = read('release/build-images.sh');
    assert.match(script, /\*-docker\.pkg\.dev\*\)/);
    assert.match(script, /gcloud auth print-access-token \| docker login -u oauth2accesstoken --password-stdin/);
    assert.match(script, /\*\.dkr\.ecr\.\*/);
    assert.match(script, /public\.ecr\.aws\*/);
  });

  it('nothing claims a cosign signature, because nothing verifies one', () => {
    for (const f of ['release/build-images.sh', 'release/github-actions-release.yml', 'release/README.md']) assert.doesNotMatch(read(f), /cosign/i, f);
  });
});

describe('BR4 the signing stage signs only what it made or expected', () => {
  const PUB = 'public.ecr.aws/example';
  const AR = 'us-central1-docker.pkg.dev/example-project/factory-release';
  const digest = (c: string) => `sha256:${c.repeat(64)}`;
  const imagesAt = (reg: string): Record<string, string> => ({
    control_plane_image: `${reg}/factory-control-plane@${digest('a')}`,
    gatekeeper_egress_image: `${reg}/factory-gatekeeper-egress@${digest('b')}`,
    gatekeeper_ingress_image: `${reg}/factory-gatekeeper-ingress@${digest('c')}`,
    console_image: `${reg}/factory-console@${digest('d')}`,
    workspace_image: `${reg}/factory-agent-runtime@${digest('9')}`,
    shared_runtime_image: `${reg}/factory-agent-runtime:abc1234`,
    shared_runtime_digest: digest('e'),
    shared_runtime_commit: 'f'.repeat(40),
    shared_runtime_repo: 'https://github.com/BeerCanLabs/agent-factory',
  });
  const IMAGES = imagesAt(PUB);
  const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win-x64'];

  /** Runs sign.sh on a stand-in build output, in a clean clone of this checkout's release files. */
  function sign(change: (dir: string) => void = () => undefined) {
    const root = mkdtempSync(join(tmpdir(), 'release-sign-'));
    const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: join(root, 'src'), encoding: 'utf8' });
    try {
      mkdirSync(join(root, 'in'));
      // Tracked and new files only: a checkout's build output and Terraform plugins stay out.
      const copy = 'mkdir src && cd "$R" && git ls-files -coz --exclude-standard release scripts/release packages/release-feed packages/installer/package.json landing-zones/aws/main.tf | tar --null -T - -cf - | tar -C "$OLDPWD/src" -xf -';
      assert.equal(spawnSync('bash', ['-c', copy], { cwd: root, env: { ...process.env, R: repoRoot } }).status, 0);
      git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'x');
      writeFileSync(join(root, 'in/COMMIT'), git('rev-parse', 'HEAD').stdout);
      writeFileSync(join(root, 'in/images.json'), JSON.stringify(IMAGES));
      for (const p of PLATFORMS) writeFileSync(join(root, `in/factory-1.2.3-${p}.tar.gz`), `cli ${p}`);
      change(join(root, 'in'));
      const keys = spawnSync('node', ['-e', "import('./src/packages/release-feed/src/index.mjs').then(m=>console.log(JSON.stringify(m.generateKeyPair())))"], { cwd: root, encoding: 'utf8' });
      const { publicKey, secretKey } = JSON.parse(keys.stdout);
      const r = spawnSync('bash', ['src/release/sign.sh', '1.2.3', 'stable', 'in', 'out'], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, FACTORY_RELEASE_SIGNING_KEY: secretKey } });
      const verify = (f: string) => spawnSync('node', ['-e', `import('./src/packages/release-feed/src/index.mjs').then(m=>m.verifyMinisign(require('fs').readFileSync('out/${f}'),require('fs').readFileSync('out/${f}.minisig','utf8'),process.env.K))`], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, K: publicKey } }).status === 0;
      return { code: r.status, err: r.stderr, manifest: r.status === 0 ? JSON.parse(readFileSync(join(root, 'out/release-manifest.json'), 'utf8')) : undefined, verified: r.status === 0 ? ['release-manifest.json', 'releases.json', 'landing-zone-aws-1.2.3.tar.gz', 'factory-1.2.3-linux-x64.tar.gz'].map(verify) : [] };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('BR4 RT1 the manifest names every image by digest, the shared runtime included, and everything verifies', () => {
    const r = sign();
    assert.equal(r.code, 0, r.err);
    assert.equal(r.manifest.version, '1.2.3');
    assert.deepEqual(r.manifest.images, IMAGES);
    assert.match(r.manifest.module_sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(r.verified, [true, true, true, true]);
  });

  it('BR4 a public Artifact Registry image pinned by digest is signed', () => {
    const r = sign((d) => writeFileSync(join(d, 'images.json'), JSON.stringify(imagesAt(AR))));
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.manifest.images, imagesAt(AR));
    assert.deepEqual(r.verified, [true, true, true, true]);
  });

  it('BR4 a build of another commit, an unexpected package and an image without its digest are not signed', () => {
    const images = (change: Record<string, string | undefined>) => (dir: string) => writeFileSync(join(dir, 'images.json'), JSON.stringify({ ...IMAGES, ...change }));
    assert.match(sign((d) => writeFileSync(join(d, 'COMMIT'), '0'.repeat(40))).err, /the build is of 0+/);
    assert.match(sign((d) => writeFileSync(join(d, 'factory-1.2.3-other.tar.gz'), 'x')).err, /unexpected factory-1\.2\.3-other/);
    assert.match(sign((d) => rmSync(join(d, 'factory-1.2.3-win-x64.tar.gz'))).err, /missing factory-1\.2\.3-win-x64/);
    assert.match(sign(images({ shared_runtime_digest: undefined })).err, /shared_runtime_digest/);
    assert.match(sign(images({ console_image: `${PUB}/factory-console:latest` })).err, /console_image/);
    assert.match(sign(images({ console_image: `registry.example/factory-console@${digest('d')}` })).err, /console_image/);
    assert.match(sign(images({ extra_image: 'x' })).err, /extra_image/);
  });

  it('RT1 BR4 the image build records the runtime’s digest beside its tag', () => {
    assert.match(read('release/build-images.sh'), /runtime_digest="\$digest"[\s\S]*\.shared_runtime_digest = \$d/);
  });
});
