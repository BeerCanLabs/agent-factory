/**
 * GCP Cloud Build skill checker (DESIGN_AUTHORITY.md §6.14 SK1, S1).
 * Equivalent to packages/control-plane/src/aws/skill-checker.ts.
 *
 * Uses native fetch against the Cloud Build v1 REST API (`cloudbuild.googleapis.com`) so the control-plane
 * package remains free of `@google-cloud/*` SDK dependencies (conformance: property-manager.test.ts).
 */

import { gcsHandoff, stageAccounts, type GcpBuildHandoff } from '@beercanlabs/factory-property-manager/gcp/handoff';
import {
  SKILL_CHECK_SCRIPT,
  SKILL_TEST_SCRIPT,
  cleanFailure,
  manifestB64,
  parseSkillCheckResult,
  skillCheckEnv,
  stagedSkillChecker,
  type SkillChecker,
  type SkillCheckOutcome,
} from '@beercanlabs/factory-registrar';

export type GcpSkillBuild = {
  id?: string;
  status?: string;
  statusDetail?: string;
  failureInfo?: { detail?: string };
  results?: {
    buildStepOutputs?: string[];
  };
  steps?: Array<{
    id?: string;
    status?: string;
  }>;
};

export type GcpCloudBuildApi = {
  createBuild(projectId: string, build: Record<string, unknown>): Promise<{ id: string }>;
  getBuild(projectId: string, buildId: string): Promise<GcpSkillBuild | null>;
};

const TERMINAL_FAILURES = new Set(['FAILURE', 'INTERNAL_ERROR', 'TIMEOUT', 'CANCELLED', 'EXPIRED']);

async function getGcpToken(): Promise<string> {
  if (process.env.FACTORY_GCP_ACCESS_TOKEN) {
    return process.env.FACTORY_GCP_ACCESS_TOKEN;
  }
  const res = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    { headers: { 'Metadata-Flavor': 'Google' } },
  );
  if (!res.ok) {
    throw new Error(`GCP metadata token request failed (${res.status})`);
  }
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error('GCP metadata response missing access_token');
  return data.access_token;
}

export function defaultGcpCloudBuildApi(): GcpCloudBuildApi {
  return {
    async createBuild(projectId, build) {
      const token = await getGcpToken();
      const res = await fetch(
        `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/builds`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(build),
        },
      );
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Cloud Build createBuild failed (${res.status}): ${text.slice(0, 300)}`);
      }
      const op = (await res.json()) as {
        metadata?: { build?: { id?: string } };
        name?: string;
      };
      const id = op.metadata?.build?.id;
      if (!id) throw new Error('Cloud Build did not return a build id');
      return { id };
    },

    async getBuild(projectId, buildId) {
      const token = await getGcpToken();
      const res = await fetch(
        `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/builds/${encodeURIComponent(buildId)}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${token}` },
        },
      );
      if (res.status === 404) return null;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Cloud Build getBuild(${buildId}) failed (${res.status}): ${text.slice(0, 300)}`);
      }
      return (await res.json()) as GcpSkillBuild;
    },
  };
}

export const GCP_SKILL_CHECK_STEP_SCRIPT = `apt-get update -qq && apt-get install -y -qq git nodejs npm ca-certificates >/dev/null
cat > /tmp/skill_check.py <<'PY'
${SKILL_CHECK_SCRIPT.replace(/\n$/, '')}
PY
echo "Skill check for $SKILL_ID@$SKILL_VERSION at $REPO_URL@$GIT_COMMIT ($SKILL_PATH)"
SKILL_CHECK_RESULT='{"passed":false,"failures":["checks: the check did not run"]}'
if [ -n "$PACKAGE_HASH" ]; then
  if ! [[ "$PACKAGE_HASH" =~ ^[0-9a-f]{64}$ ]]; then
    SKILL_CHECK_RESULT='{"passed":false,"failures":["source: package hash must be 64 hex characters"]}'
  else
    mkdir -p "skill-repo/$SKILL_PATH"
    PKG_FILE="/tmp/$PACKAGE_HASH.tar.gz"
    if [ -n "$PACKAGE_STORE_URI" ] && [[ "$PACKAGE_STORE_URI" =~ ^gcs://|^gs:// ]]; then
      python3 - "$PACKAGE_STORE_URI" "$PACKAGE_HASH" "$PKG_FILE" <<'DL' || true
import json, os, sys, urllib.parse, urllib.request
uri, pkg_hash, dest = sys.argv[1:4]
raw = uri.split("://", 1)[1]
bucket = raw.split("/", 1)[0]
prefix = raw.split("/", 1)[1] if "/" in raw else ""
if prefix and not prefix.endswith("/"): prefix += "/"
req = urllib.request.Request("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", headers={"Metadata-Flavor": "Google"})
tok = json.loads(urllib.request.urlopen(req, timeout=5).read().decode())["access_token"]
for k in [f"{prefix}packages/{pkg_hash}.tar.gz", f"{prefix}{pkg_hash}.tar.gz"]:
    try:
        url = f"https://storage.googleapis.com/storage/v1/b/{bucket}/o/{urllib.parse.quote(k, safe='')}?alt=media"
        dl = urllib.request.Request(url, headers={"Authorization": f"Bearer {tok}"})
        with urllib.request.urlopen(dl, timeout=30) as r, open(dest, "wb") as f:
            f.write(r.read())
        sys.exit(0)
    except Exception:
        continue
sys.exit(5)
DL
    elif [ -n "$PACKAGE_STORE_DIR" ] && [ -f "$PACKAGE_STORE_DIR/packages/$PACKAGE_HASH.tar.gz" ]; then
      cp "$PACKAGE_STORE_DIR/packages/$PACKAGE_HASH.tar.gz" "$PKG_FILE"
    elif [ -n "$PACKAGE_STORE_DIR" ] && [ -f "$PACKAGE_STORE_DIR/$PACKAGE_HASH.tar.gz" ]; then
      cp "$PACKAGE_STORE_DIR/$PACKAGE_HASH.tar.gz" "$PKG_FILE"
    fi
    if [ -f "$PKG_FILE" ] && [ "$(python3 -c "import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], 'rb').read()).hexdigest())" "$PKG_FILE")" = "$PACKAGE_HASH" ]; then
      if ! tar -xzf "$PKG_FILE" -C "skill-repo/$SKILL_PATH"; then
        SKILL_CHECK_RESULT='{"passed":false,"failures":["package: extraction failed (corrupt or invalid tar.gz)"]}'
      elif ! python3 /tmp/skill_check.py --dir "skill-repo/$SKILL_PATH" --out /tmp/skill-check.json; then
        SKILL_CHECK_RESULT='{"passed":false,"failures":["check: skill check execution failed"]}'
      elif [ -s /tmp/skill-check.json ]; then
        SKILL_CHECK_RESULT="$(cat /tmp/skill-check.json)"
      fi
    else
      SKILL_CHECK_RESULT='{"passed":false,"failures":["source: could not fetch package '$PACKAGE_HASH' from package store"]}'
    fi
  fi
elif ! [[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || [[ "$SKILL_PATH" == /* || "$SKILL_PATH" == *..* ]]; then
  SKILL_CHECK_RESULT='{"passed":false,"failures":["source: the pin must be a full commit and a folder inside the repository"]}'
else
  AUTH=()
  # The source token goes only to an allowed source host; any other repo is cloned without it (S1).
  host="$(printf '%s' "$REPO_URL" | sed -E 's#^https://([^/@]+)/.*#\\1#' | tr 'A-Z' 'a-z')"; allowed=""
  for h in $SOURCE_TOKEN_HOSTS; do [ "$host" = "$h" ] && allowed=1; done
  if [ -n "$GIT_TOKEN_SECRET_ID" ] && [ -n "$allowed" ]; then
    GIT_TOKEN="$(python3 - <<'TOKPY'
import base64, json, os, urllib.request
req = urllib.request.Request(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    headers={"Metadata-Flavor": "Google"},
)
tok = json.loads(urllib.request.urlopen(req, timeout=5).read().decode())["access_token"]
sec = os.environ["GIT_TOKEN_SECRET_ID"]
if not sec.startswith("projects/"):
    sec = f"projects/{os.environ['FACTORY_GCP_PROJECT']}/secrets/{sec}"
sreq = urllib.request.Request(
    f"https://secretmanager.googleapis.com/v1/{sec}/versions/latest:access",
    headers={"Authorization": f"Bearer {tok}"},
)
payload = json.loads(urllib.request.urlopen(sreq, timeout=10).read().decode())["payload"]["data"]
print(base64.b64decode(payload).decode("utf-8").strip())
TOKPY
)" || GIT_TOKEN=""
    [ -n "$GIT_TOKEN" ] && AUTH=(-c "http.extraHeader=Authorization: Basic $(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 | tr -d '\\n')")
    unset GIT_TOKEN
  fi
  if GIT_TERMINAL_PROMPT=0 git "\${AUTH[@]}" clone --no-checkout -- "$REPO_URL" skill-repo \\
    && (cd skill-repo && git -c advice.detachedHead=false checkout --detach "$GIT_COMMIT" && [ "$(git rev-parse HEAD)" = "$GIT_COMMIT" ]); then
    unset AUTH
    python3 /tmp/skill_check.py --dir "skill-repo/$SKILL_PATH" --out /tmp/skill-check.json || true
    if [ -s /tmp/skill-check.json ]; then SKILL_CHECK_RESULT="$(cat /tmp/skill-check.json)"; fi
  else
    SKILL_CHECK_RESULT='{"passed":false,"failures":["source: could not fetch the repository at the pinned commit"]}'
  fi
  unset AUTH
fi
# Only a skill that passed goes on to the test stage, which is the first to run any of it.
if [[ "$SKILL_CHECK_RESULT" == '{"passed":true,'* ]]; then
  tar -czf /tmp/source.tar.gz -C "skill-repo/$SKILL_PATH" . && python3 -I - "$HANDOFF_BUCKET" "$HANDOFF/source.tar.gz" <<'UP' || SKILL_CHECK_RESULT='{"passed":false,"failures":["checks: the source could not be passed to the test stage"]}'
import json, sys, urllib.parse, urllib.request
bucket, key = sys.argv[1:3]
req = urllib.request.Request("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", headers={"Metadata-Flavor": "Google"})
tok = json.loads(urllib.request.urlopen(req, timeout=5).read().decode())["access_token"]
url = "https://storage.googleapis.com/upload/storage/v1/b/%s/o?uploadType=media&name=%s" % (bucket, urllib.parse.quote(key, safe=""))
urllib.request.urlopen(urllib.request.Request(url, data=open("/tmp/source.tar.gz", "rb").read(), method="POST", headers={"Authorization": "Bearer " + tok, "Content-Type": "application/octet-stream"}), timeout=60)
UP
fi
mkdir -p /builder/outputs
printf '%s' "$SKILL_CHECK_RESULT" > /builder/outputs/output
`;

/**
 * The test stage: runs the skill's tests and dry run as an unprivileged user, from a link to that skill's source alone. The
 * result goes where only this script can write.
 */
export const GCP_SKILL_TEST_STEP_SCRIPT = `cat > /tmp/skill_test.py <<'PY'
${SKILL_TEST_SCRIPT.replace(/\n$/, '')}
PY
SKILL_TEST_RESULT='{"passed":false,"failures":["checks: the tests did not run"]}'
mkdir -p /tmp/skill-test/skill
if curl -fsS -o /tmp/skill-source.tar.gz "$SOURCE_URL" && tar -xzf /tmp/skill-source.tar.gz -C /tmp/skill-test/skill; then
  rm -rf /tmp/skill-result && mkdir -m 700 /tmp/skill-result
  python3 /tmp/skill_test.py --dir /tmp/skill-test/skill --work /tmp/skill-test --user 65534 --out /tmp/skill-result/result.json || true
  if [ -s /tmp/skill-result/result.json ]; then SKILL_TEST_RESULT="$(cat /tmp/skill-result/result.json)"; fi
else
  SKILL_TEST_RESULT='{"passed":false,"failures":["source: the test stage could not read the source"]}'
fi
rm -rf /builder/outputs/output; mkdir -p /builder/outputs
printf '%s' "$SKILL_TEST_RESULT" > /builder/outputs/output
`;

function decodeStepOutput(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('SKILL_CHECK_RESULT=')) {
    return trimmed;
  }
  try {
    return Buffer.from(trimmed, 'base64').toString('utf8').trim();
  } catch {
    return trimmed;
  }
}

export function gcpSkillCheckOutcome(build: GcpSkillBuild): SkillCheckOutcome {
  const rawOutput = decodeStepOutput(build.results?.buildStepOutputs?.[0]);
  if (build.status === 'SUCCESS' && rawOutput) {
    return parseSkillCheckResult(rawOutput);
  }
  const failedStep = build.steps?.find((s) => s.status && s.status !== 'SUCCESS' && s.status !== 'QUEUED');
  const message = build.failureInfo?.detail || build.statusDetail || '';
  const detail = message ? `: ${message}` : '';
  return {
    passed: false,
    failures: [
      cleanFailure(
        `checks: the check run ended ${build.status ?? 'UNKNOWN'} in ${failedStep?.id ?? 'an unknown phase'} without a result${detail}`,
      ),
    ],
  };
}

/**
 * SK1 on Cloud Build, in two builds with an account each (landing-zones/gcp/cloudbuild.tf): the first fetches the skill and
 * reads it, and may hold the source token; the second runs it and holds no credential.
 */
export function cloudBuildSkillChecker(
  opts: {
    api?: GcpCloudBuildApi;
    handoff?: GcpBuildHandoff;
    pollMs?: number;
    projectId?: string;
    serviceAccount?: string;
    testServiceAccount?: string;
  } = {},
): SkillChecker {
  const api = opts.api ?? defaultGcpCloudBuildApi();
  const handoff = () => opts.handoff ?? gcsHandoff();
  const project = () => {
    const projectId = opts.projectId ?? process.env.FACTORY_GCP_PROJECT;
    if (!projectId) throw new Error('FACTORY_GCP_PROJECT environment variable is not set');
    return projectId;
  };
  const startBuild = async (id: string, account: string | undefined, script: string, env: Record<string, string>) => {
    const projectId = project();
    // Without an account of its own a build would run as the project's default one, which can do far more.
    if (!account) throw new Error('the skill check account is not set (FACTORY_SKILL_CHECKER_SA)');
    const build = await api.createBuild(projectId, {
      serviceAccount: account.startsWith('projects/') ? account : `projects/${projectId}/serviceAccounts/${account}`,
      timeout: '1800s',
      // `script`, not `args`: Cloud Build reads `$NAME` in args as a substitution of its own.
      steps: [{ id, name: 'python:3.12', script: `#!/usr/bin/env bash\n${script}`, env: Object.entries(env).map(([k, v]) => `${k}=${v}`) }],
      options: { logging: 'CLOUD_LOGGING_ONLY' },
    });
    return build.id;
  };
  return stagedSkillChecker({
    name: 'cloudbuild',
    supportsPackages: false,
    handoff,
    startRead: (req, folder) =>
      startBuild('skill-check', opts.serviceAccount ?? process.env.FACTORY_SKILL_CHECKER_SA, GCP_SKILL_CHECK_STEP_SCRIPT, {
        ...skillCheckEnv(req),
        FACTORY_GCP_PROJECT: project(),
        SOURCE_TOKEN_HOSTS: (process.env.FACTORY_AGENT_SOURCE_TOKEN_HOSTS || 'github.com').split(/[,\s]+/).filter(Boolean).join(' '),
        GIT_TOKEN_SECRET_ID: process.env.FACTORY_AGENT_SOURCE_TOKEN_SECRET || '',
        HANDOFF_BUCKET: handoff().bucket,
        HANDOFF: folder,
        ...(process.env.FACTORY_SKILL_PACKAGES_URI ? { PACKAGE_STORE_URI: process.env.FACTORY_SKILL_PACKAGES_URI } : {}),
      }),
    startTest: (manifest, sourceUrl) =>
      startBuild('skill-test', opts.testServiceAccount ?? stageAccounts().sandbox, GCP_SKILL_TEST_STEP_SCRIPT, { SOURCE_URL: sourceUrl, SKILL_MANIFEST_B64: manifestB64(manifest) }),
    async outcome(_stage, buildId) {
      let errors = 0;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 10_000));
        let build: GcpSkillBuild | null;
        try {
          build = await api.getBuild(project(), buildId);
          errors = 0;
        } catch (err) {
          if (++errors >= 30) throw err;
          continue;
        }
        if (!build) return { passed: false, failures: [`checks: build ${buildId} not found in Cloud Build; re-run the checks`] };
        if (build.status === 'SUCCESS' || (build.status && TERMINAL_FAILURES.has(build.status))) return gcpSkillCheckOutcome(build);
      }
    },
  });
}
