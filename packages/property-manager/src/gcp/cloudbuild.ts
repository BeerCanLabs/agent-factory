/**
 * GCP Cloud Build orchestration for dynamic agent admission builds (DESIGN_AUTHORITY.md §6.8 L3/L4, §6.14 SK4, K1, S1).
 * Equivalent to packages/property-manager/src/aws/codebuild.ts and landing-zones/aws/codebuild.tf.
 */

import { CloudBuildClient, protos } from '@google-cloud/cloudbuild';
import { GoogleAuth } from 'google-auth-library';
import {
  AdmissionRefusedError,
  BuildStatusUnavailableError,
  imageTagFor,
  type AdmissionRefusal,
  type BuildDetail,
  type BuildProgress,
  type BuildSkill,
  type RunLogLine,
  type SourceRef,
  type RuntimeBase,
} from '../runtime.js';
import { EXIT_MESSAGES } from '../aws/codebuild.js';
import { arTagDigest, type GcpRegistryClient } from './image-digest.js';
import { BUILD_IMAGE, SCAN_SOURCE, SEAL_IMAGE, TEST_AGENT } from './build-stages.js';
import { gcsHandoff, stageAccounts, type GcpBuildHandoff } from './handoff.js';

export type GcpBuild = protos.google.devtools.cloudbuild.v1.IBuild;

const POLL_INTERVAL_MS = 5_000;
const TERMINAL_FAILURES = new Set(['FAILURE', 'INTERNAL_ERROR', 'TIMEOUT', 'CANCELLED', 'EXPIRED']);

const EXIT_REASONS: Record<number, AdmissionRefusal> = {
  3: 'no_tests',
  4: 'tests_failed',
  5: 'source_unavailable',
  6: 'hardcoded_secret',
  7: 'archetype_required',
  8: 'build_failed',
  9: 'build_failed',
  10: 'push_failed',
};

/** The steps of the three stages (§6.8 L3): fetch (clone to store), test (source to test), publish (image to push). */
const STEP_PHASES: Record<string, { phase: string; reason: AdmissionRefusal }> = {
  clone: { phase: 'INSTALL', reason: 'source_unavailable' },
  scan: { phase: 'PRE_BUILD', reason: 'source_unavailable' },
  skills: { phase: 'PRE_BUILD', reason: 'source_unavailable' },
  store: { phase: 'PRE_BUILD', reason: 'source_unavailable' },
  source: { phase: 'INSTALL', reason: 'source_unavailable' },
  build: { phase: 'BUILD', reason: 'build_failed' },
  upload: { phase: 'BUILD', reason: 'build_failed' },
  test: { phase: 'PRE_BUILD', reason: 'tests_failed' },
  image: { phase: 'BUILD', reason: 'build_failed' },
  seal: { phase: 'BUILD', reason: 'build_failed' },
  push: { phase: 'POST_BUILD', reason: 'push_failed' },
};

/** Cloud Build env limit guard matching AWS CodeBuild (SK4). */
export const MAX_SKILLS_ENV_CHARS = 3500;

export function skillsEnv(skills: readonly BuildSkill[]): string {
  return JSON.stringify(
    [...skills]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => ({
        id: s.id,
        version: s.version,
        ...(s.packageHash
          ? { packageHash: s.packageHash }
          : { repo: s.repo, path: s.path, commit: s.commit }),
      })),
  );
}

/** Maps a failed Cloud Build to the admission refusal reason and phase (INSTALL, PRE_BUILD, BUILD, POST_BUILD). */
export function admissionFailure(build: GcpBuild): AdmissionRefusedError {
  const failedStep = build.steps?.find((s) => s.status && s.status !== 'SUCCESS' && s.status !== 'QUEUED');
  const stepId = failedStep?.id ?? '';
  const stepMeta = STEP_PHASES[stepId];
  const phase = stepMeta?.phase;
  const detail = build.failureInfo?.detail || build.statusDetail || '';
  const stepExit = (failedStep as { exitCode?: number } | undefined)?.exitCode;
  const parsedExit = Number(detail.match(/(?:exit status|non-zero status:) (\d+)/)?.[1]);
  const exit = Number.isFinite(stepExit) && stepExit ? stepExit! : parsedExit;
  const reason: AdmissionRefusal = EXIT_REASONS[exit] ?? stepMeta?.reason ?? 'build_failed';
  const msgDetail = EXIT_MESSAGES[exit] ? `: ${EXIT_MESSAGES[exit]}` : detail ? `: ${detail}` : '';
  return new AdmissionRefusedError(
    reason,
    `Cloud Build ${build.status} in ${phase ?? (stepId || 'unknown phase')}${msgDetail}`,
    phase,
  );
}

export const CLONE_STEP_SCRIPT = `set -euo pipefail
# python:3.12 has Python and bash, not git or Node. Admission clone, secret scan, and npm test need both.
apt-get update -qq && apt-get install -y -qq git nodejs npm ca-certificates >/dev/null
echo "Admission build for $AGENT_ID at $REPO_URL@$GIT_COMMIT -> $IMAGE_TAG"
[[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || exit 5
PREFIX="$AGENT_ID-$(echo "$GIT_COMMIT" | cut -c1-12)"
if [ -n "\${SKILLS:-}" ]; then
  [ "\${IMAGE_TAG:0:\${#PREFIX}+1}" = "$PREFIX-" ] && [[ "\${IMAGE_TAG:\${#PREFIX}+1}" =~ ^[0-9a-f]{12}$ ]] || exit 5
else
  [ "$IMAGE_TAG" = "$PREFIX" ] || exit 5
fi
AUTH=()
host="$(printf '%s' "$REPO_URL" | sed -E 's#^https://([^/@]+)/.*#\\1#' | tr 'A-Z' 'a-z')"; allowed=""
for h in $SOURCE_TOKEN_HOSTS; do [ "$host" = "$h" ] && allowed=1; done
if [ -n "\${GIT_TOKEN_SECRET_ID:-}" ] && [ -n "$allowed" ]; then
  GIT_TOKEN="$(python3 - <<'PY'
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
PY
)" || exit 5
  AUTH=(-c "http.extraHeader=Authorization: Basic $(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 | tr -d '\\n')")
  unset GIT_TOKEN
fi
rm -rf /workspace/agent-repo
GIT_TERMINAL_PROMPT=0 git "\${AUTH[@]}" clone --no-checkout -- "$REPO_URL" /workspace/agent-repo || exit 5
unset AUTH
cd /workspace/agent-repo && git checkout --detach "$GIT_COMMIT" && [ "$(git rev-parse HEAD)" = "$GIT_COMMIT" ] || exit 5
`;

const TOOLS = 'apt-get update -qq && apt-get install -y -qq git nodejs npm ca-certificates >/dev/null';

/** Fetch stage: reads the checkout and packs it. */
export const SCAN_STEP_SCRIPT = `set -u
${TOOLS}
cd /workspace/agent-repo || exit 5
${SCAN_SOURCE}
tar -czf /workspace/source.tar.gz -C /workspace/agent-repo . || exit 5
`;

/** Fetch stage: composes the adopted skills (SK4), from an empty folder. It may read the source token for a legacy pin. */
export const SKILLS_STEP_SCRIPT = `set -u
${TOOLS}
cd "$(mktemp -d)" || exit 5
KNOWN='github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|ntn_[A-Za-z0-9]{30,}|secret_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----'
GENERIC='(secret|password|passwd|api_?key|token|client_secret)[A-Za-z0-9_]*["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'][A-Za-z0-9_/+=.-]{20,}["'"'"']'
if [ -n "\${SKILLS:-}" ]; then
  OUT="/workspace/skills"
  WORK="$(mktemp -d)" || exit 5
  rm -rf "$OUT" && mkdir -p "$OUT/skills" || exit 5
  LIST="$(python3 -I - <<'PY'
import json, os, re, sys
def refuse(why):
    print(why, file=sys.stderr)
    sys.exit(5)
skills = json.loads(os.environ.get("SKILLS", ""))
if not isinstance(skills, list) or not skills:
    refuse("SKILLS is not a non-empty list")
seen = set()
for s in skills:
    if not isinstance(s, dict):
        refuse("a skill pin is not a dict")
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", str(s.get("id", ""))) or len(str(s.get("id", ""))) > 64:
        refuse("a skill id is not kebab-case")
    if not re.fullmatch(r"[0-9]+\\.[0-9]+\\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?", str(s.get("version", ""))):
        refuse("a skill version is not a semantic version")
    if s.get("id") in seen:
        refuse("a skill is listed twice")
    seen.add(s["id"])

    if "packageHash" in s:
        pkg_hash = str(s.get("packageHash", ""))
        if not re.fullmatch(r"[0-9a-f]{64}", pkg_hash):
            refuse("a skill packageHash is not a full 64-character SHA-256")
        print("|".join([s["id"], s["version"], "", "", "", pkg_hash]))
    else:
        if set(s) != {"id", "version", "repo", "path", "commit"}:
            refuse("a skill pin has the wrong keys")
        if not all(isinstance(v, str) for v in s.values()):
            refuse("a skill pin has a value that is not a string")
        if not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?/[A-Za-z0-9._~/-]+", s["repo"]):
            refuse("a skill repository is not a plain https URL without credentials")
        if not re.fullmatch(r"[0-9a-f]{40}", s["commit"]):
            refuse("a skill commit is not a full SHA")
        p = s["path"]
        if p != "." and (p.startswith("/") or ".." in p.split("/") or not re.fullmatch(r"[A-Za-z0-9._/-]+", p)):
            refuse("a skill path leaves its repository")
        print("|".join([s["id"], s["version"], s["repo"], s["path"], s["commit"], ""]))
PY
)" || exit 5
  while IFS='|' read -r id version repo path commit package_hash; do
    [ -n "$id" ] || continue
    if [ -n "$package_hash" ]; then
      echo "skill $id@$version from package \${package_hash:0:12}"
      PKG_FILE="$WORK/$package_hash.tar.gz"
      if [ -n "\${PACKAGE_STORE_URI:-}" ] && [[ "$PACKAGE_STORE_URI" =~ ^gcs://|^gs:// ]]; then
        python3 -I - "$PACKAGE_STORE_URI" "$package_hash" "$PKG_FILE" <<'PY' || exit 5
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
PY
      elif [ -n "\${PACKAGE_STORE_DIR:-}" ] && [ -f "$PACKAGE_STORE_DIR/packages/$package_hash.tar.gz" ]; then
        cp "$PACKAGE_STORE_DIR/packages/$package_hash.tar.gz" "$PKG_FILE"
      elif [ -n "\${PACKAGE_STORE_DIR:-}" ] && [ -f "$PACKAGE_STORE_DIR/$package_hash.tar.gz" ]; then
        cp "$PACKAGE_STORE_DIR/$package_hash.tar.gz" "$PKG_FILE"
      elif [ -n "\${FACTORY_SKILL_PACKAGES_DIR:-}" ] && [ -f "$FACTORY_SKILL_PACKAGES_DIR/packages/$package_hash.tar.gz" ]; then
        cp "$FACTORY_SKILL_PACKAGES_DIR/packages/$package_hash.tar.gz" "$PKG_FILE"
      elif [ -n "\${FACTORY_SKILL_PACKAGES_DIR:-}" ] && [ -f "$FACTORY_SKILL_PACKAGES_DIR/$package_hash.tar.gz" ]; then
        cp "$FACTORY_SKILL_PACKAGES_DIR/$package_hash.tar.gz" "$PKG_FILE"
      else
        echo "package $package_hash not found in store"
        exit 5
      fi

      ACTUAL_HASH="$(python3 -I -c "import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], 'rb').read()).hexdigest())" "$PKG_FILE")" || exit 5
      if [ "$ACTUAL_HASH" != "$package_hash" ]; then
        echo "package $package_hash hash mismatch: $ACTUAL_HASH"
        exit 5
      fi

      mkdir -p "$WORK/pkg-$id" || exit 5
      python3 -I - "$PKG_FILE" "$WORK/pkg-$id" <<'PY' || exit 5
import os, sys, tarfile
pkg_file, dest_dir = sys.argv[1:3]
os.makedirs(dest_dir, exist_ok=True)
with tarfile.open(pkg_file, "r:gz") as tar:
    if hasattr(tarfile, "data_filter"):
        tar.extractall(dest_dir, filter="data")
    else:
        dest_abs = os.path.abspath(dest_dir)
        for member in tar.getmembers():
            target_path = os.path.abspath(os.path.join(dest_dir, member.name))
            if not target_path.startswith(dest_abs):
                raise ValueError("path traversal in tar")
            tar.extract(member, dest_dir)
PY
      folder="$WORK/pkg-$id"
    else
      echo "skill $id@$version from $repo at \${commit:0:12}"
      AUTH=()
      host="$(printf '%s' "$repo" | sed -E 's#^https://([^/@:]+).*#\\1#' | tr 'A-Z' 'a-z')"; allowed=""
      for h in \${SOURCE_TOKEN_HOSTS:-}; do [ "$host" = "$h" ] && allowed=1; done
      if [ -n "\${GIT_TOKEN_SECRET_ID:-}" ] && [ -n "$allowed" ]; then
        GIT_TOKEN="$(python3 -I - <<'PY'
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
PY
)" || exit 5
        AUTH=(-c "http.extraHeader=Authorization: Basic $(printf 'x-access-token:%s' "$GIT_TOKEN" | base64 | tr -d '\\n')")
        unset GIT_TOKEN
      fi
      clone="$WORK/$id"
      GIT_TERMINAL_PROMPT=0 git \${AUTH[@]+"\${AUTH[@]}"} clone --no-checkout -- "$repo" "$clone" >/dev/null 2>&1 || exit 5
      unset AUTH
      ( cd "$clone" && git checkout --detach "$commit" >/dev/null 2>&1 && [ "$(git rev-parse HEAD)" = "$commit" ] ) || exit 5
      root="$(cd "$clone" && pwd -P)"
      folder="$(cd "$clone/$path" 2>/dev/null && pwd -P)" || exit 5
      case "$folder" in "$root"|"$root"/*) ;; *) exit 5 ;; esac
    fi

    [ -f "$folder/skill.yaml" ] || exit 5
    python3 -I - "$folder/skill.yaml" "$id" "$version" <<'PY' || exit 5
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
def top(key):
    m = re.search(r"^" + key + r":[ \\t]*[\\"']?([^\\"'#\\n]*?)[\\"']?[ \\t]*(?:#.*)?$", text, re.M)
    return m.group(1).strip() if m else None
sys.exit(0 if top("id") == sys.argv[2] and top("version") == sys.argv[3] else 1)
PY
    SHITS="$(cd "$folder" && ( if [ -d .git ]; then git ls-files -z -- .; else find . -type f -print0; fi ) | xargs -0 grep -nIE -i -- "$KNOWN|$GENERIC" 2>/dev/null | grep -v 'secret-scan:allow' | grep -E -- "$KNOWN|[\\"'][A-Za-z0-9_/+=.-]*[a-z][A-Za-z0-9_/+=.-]*[0-9][A-Za-z0-9_/+=.-]*[\\"']|[\\"'][A-Za-z0-9_/+=.-]*[0-9][A-Za-z0-9_/+=.-]*[a-z][A-Za-z0-9_/+=.-]*[\\"']" | grep -vE '(example|EXAMPLE|placeholder|your[-_]|changeme|<[a-z_]+>)' | cut -d: -f1,2 | sed 's#^\./##' | sort -u)"
    if [ -n "$SHITS" ]; then echo "ADMISSION REFUSED (hardcoded_secret) in skill $id:"; echo "$SHITS"; exit 6; fi
    mkdir -p "$OUT/skills/$id" || exit 5
    ( cd "$folder" && tar --exclude=.git -cf - . ) | ( cd "$OUT/skills/$id" && tar -xf - ) || exit 5
  done <<< "$LIST"
  python3 -I - "$OUT" <<'PY' || exit 5
import json, os, re, sys
out = sys.argv[1]
def top(text, key):
    m = re.search(r"^" + key + r":[ \\t]*[\\"']?([^\\"'#\\n]*?)[\\"']?[ \\t]*(?:#.*)?$", text, re.M)
    return m.group(1).strip() if m else None
entries = []
for id in sorted(os.listdir(os.path.join(out, "skills"))):
    text = open(os.path.join(out, "skills", id, "skill.yaml"), encoding="utf-8").read()
    entries.append({"id": id, "version": top(text, "version"), "language": top(text, "language"), "entry": top(text, "entry"), "path": "/opt/factory/skills/" + id})
json.dump({"skills": entries}, open(os.path.join(out, "skills.json"), "w"), indent=2)
PY
  cat > "$OUT/Dockerfile" <<'EOF'
ARG BASE
FROM \${BASE}
COPY skills /opt/factory/skills
COPY skills.json /opt/factory/skills.json
EOF
  chmod -R a+rX "$OUT"
fi
tar -czf /workspace/skills.tar.gz -C "$OUT" . || exit 5
`;

/** Test stage: the image, built and packed. Submitted code runs from here on, and only in this stage. */
export const BUILD_STEP_SCRIPT = `set -u
cd /workspace/agent-repo || exit 5
${BUILD_IMAGE}
docker save agent-image:build | gzip -1 > /workspace/image.tar.gz || exit 9
`;

export const TEST_STEP_SCRIPT = `set -u
${TOOLS}
cd /workspace/agent-repo || exit 5
${TEST_AGENT}
`;

/** Publish stage: the skills and labels on the stored image, which is not run. */
export const SEAL_STEP_SCRIPT = `set -u
cd /workspace || exit 9
if [ -f skills.tar.gz ]; then mkdir skills && tar -xzf skills.tar.gz -C skills || exit 9; fi
${SEAL_IMAGE}
`;

/** Publish stage of an agent without source of its own: the skills as one layer on the shared runtime image. Runs none of it. */
export const SKILLS_ON_RUNTIME_STEP_SCRIPT = `set -u
cd /workspace && mkdir skills && tar -xzf skills.tar.gz -C skills || exit 9
docker pull "$BASE_IMAGE" || exit 5
docker build --network none --label "org.opencontainers.image.revision=$RUNTIME_COMMIT" --build-arg "BASE=$BASE_IMAGE" -t "$TARGET" skills || exit 9
`;

// `script`, not `args`: Cloud Build reads `$NAME` in args as a substitution of its own.
const bash = (id: string, name: string, script: string, env: string[] = []) => ({ id, name, script: `#!/usr/bin/env bash\n${script}`, env });

/**
 * Adds files from /workspace to the hand-off bucket, each once. Not `gsutil cp`: it lists the bucket first, and the source
 * stage's account may only add objects (landing-zones/gcp/cloudbuild.tf).
 */
export const STORE_STEP_SCRIPT = `set -euo pipefail
python3 -I - "$HANDOFF_BUCKET" "$HANDOFF_FOLDER" $HANDOFF_FILES <<'UP'
import json, os, sys, urllib.error, urllib.parse, urllib.request
bucket, folder = sys.argv[1:3]
req = urllib.request.Request("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", headers={"Metadata-Flavor": "Google"})
tok = json.loads(urllib.request.urlopen(req, timeout=5).read().decode())["access_token"]
for name in sys.argv[3:]:
    path = "/workspace/" + name
    url = "https://storage.googleapis.com/upload/storage/v1/b/%s/o?uploadType=media&ifGenerationMatch=0&name=%s" % (bucket, urllib.parse.quote(folder + "/" + name, safe=""))
    headers = {"Authorization": "Bearer " + tok, "Content-Type": "application/octet-stream", "Content-Length": str(os.path.getsize(path))}
    try:
        with open(path, "rb") as body:
            urllib.request.urlopen(urllib.request.Request(url, data=body, method="POST", headers=headers), timeout=300).read()
    except urllib.error.HTTPError as err:
        sys.exit("storing %s for the next stage failed (%s)" % (name, err.code))
UP
`;
const storeStep = (bucket: string, folder: string, files: string[]) =>
  bash('store', 'python:3.12', STORE_STEP_SCRIPT, [`HANDOFF_BUCKET=${bucket}`, `HANDOFF_FOLDER=${folder}`, `HANDOFF_FILES=${files.join(' ')}`]);

/** One stage: a build of its own, as `account`. */
const stageBuild = (projectId: string, account: string, steps: GcpBuild['steps'], timeout: number): GcpBuild => ({
  serviceAccount: account.startsWith('projects/') ? account : `projects/${projectId}/serviceAccounts/${account}`,
  steps,
  timeout: { seconds: timeout },
  options: { logging: 'CLOUD_LOGGING_ONLY' as const },
});

/** What the fetch stage is told about reading sources and skill packages. */
const sourceEnv = (projectId: string, skills: string, packageStoreUri = process.env.FACTORY_SKILL_PACKAGES_URI) => [
  `FACTORY_GCP_PROJECT=${projectId}`,
  `SOURCE_TOKEN_HOSTS=${(process.env.FACTORY_AGENT_SOURCE_TOKEN_HOSTS || 'github.com').split(/[,\s]+/).filter(Boolean).join(' ')}`,
  `GIT_TOKEN_SECRET_ID=${process.env.FACTORY_AGENT_SOURCE_TOKEN_SECRET || ''}`,
  ...(skills ? [`SKILLS=${skills}`, ...(packageStoreUri ? [`PACKAGE_STORE_URI=${packageStoreUri}`] : [])] : []),
];

/** The pins as the build's environment carries them, or a refusal when they do not fit it. */
function skillsValueOf(skills: readonly BuildSkill[]): string {
  const value = skills.length ? skillsEnv(skills) : '';
  if (value.length > MAX_SKILLS_ENV_CHARS) {
    throw new AdmissionRefusedError('build_failed', `${skills.length} skills do not fit the build's environment (${value.length} > ${MAX_SKILLS_ENV_CHARS} characters)`);
  }
  return value;
}

/** §6.8 L3: the three stages, each a build of its own with its own account, because every step of one build shares its account. */
export function admissionStages(input: {
  agentId: string; source: SourceRef; tag: string; imageUri: string; skills: string; folder: string;
  projectId: string; bucket: string; accounts: { source: string; sandbox: string; publish: string };
  sourceUrl: string; imageUploadUrl: string;
}): { fetch: GcpBuild; test: GcpBuild; publish: GcpBuild } {
  const { agentId, source, tag, folder } = input;
  const object = (name: string) => `gs://${input.bucket}/${folder}/${name}`;
  const fetchEnv = [
    ...sourceEnv(input.projectId, input.skills),
    `AGENT_ID=${agentId}`,
    `REPO_URL=${source.repo}`,
    `GIT_COMMIT=${source.commit}`,
    `IMAGE_TAG=${tag}`,
  ];
  const stage = (account: string, steps: GcpBuild['steps'], timeout: number) => stageBuild(input.projectId, account, steps, timeout);
  return {
    fetch: stage(input.accounts.source, [
      bash('clone', 'python:3.12', CLONE_STEP_SCRIPT, fetchEnv),
      bash('scan', 'python:3.12', SCAN_STEP_SCRIPT, [`AGENT_ID=${agentId}`]),
      ...(input.skills ? [bash('skills', 'python:3.12', SKILLS_STEP_SCRIPT, fetchEnv)] : []),
      storeStep(input.bucket, folder, ['source.tar.gz', ...(input.skills ? ['skills.tar.gz'] : [])]),
    ], 900),
    test: stage(input.accounts.sandbox, [
      bash('source', 'python:3.12', 'mkdir -p /workspace/agent-repo && curl -fsS -o /tmp/source.tar.gz "$SOURCE_URL" && tar -xzf /tmp/source.tar.gz -C /workspace/agent-repo || exit 5', [`SOURCE_URL=${input.sourceUrl}`]),
      bash('build', 'gcr.io/cloud-builders/docker', BUILD_STEP_SCRIPT, [`AGENT_ID=${agentId}`]),
      bash('upload', 'python:3.12', 'curl -fsS -X PUT -H "x-goog-if-generation-match: 0" -T /workspace/image.tar.gz "$IMAGE_UPLOAD_URL" || exit 9', [`IMAGE_UPLOAD_URL=${input.imageUploadUrl}`]),
      bash('test', 'python:3.12', TEST_STEP_SCRIPT, [`AGENT_ID=${agentId}`]),
    ], 3600),
    publish: stage(input.accounts.publish, [
      { id: 'image', name: 'gcr.io/cloud-builders/gsutil', args: ['cp', object('image.tar.gz'), ...(input.skills ? [object('skills.tar.gz')] : []), '/workspace/'] },
      bash('seal', 'gcr.io/cloud-builders/docker', SEAL_STEP_SCRIPT, [`TARGET=${input.imageUri}`, `GIT_COMMIT=${source.commit}`, `REPO_URL=${source.repo}`]),
      { id: 'push', name: 'gcr.io/cloud-builders/docker', args: ['push', input.imageUri] },
    ], 1800),
  };
}

function toIso(ts: { seconds?: number | string | LongLike | null; nanos?: number | null } | string | null | undefined): string | undefined {
  if (!ts) return undefined;
  if (typeof ts === 'string') return ts;
  const sec = Number(ts.seconds ?? 0);
  if (!Number.isFinite(sec) || sec <= 0) return undefined;
  return new Date(sec * 1000 + Math.floor((ts.nanos ?? 0) / 1e6)).toISOString();
}
type LongLike = { toString(): string };

function buildPhaseOf(build: GcpBuild): string | undefined {
  const active = build.steps?.find((s) => s.status === 'WORKING') ?? build.steps?.find((s) => s.status && s.status !== 'SUCCESS' && s.status !== 'QUEUED');
  return active?.id ? STEP_PHASES[active.id]?.phase ?? active.id.toUpperCase() : undefined;
}

/** Starts one build and waits for its end: returns on success, throws the admission failure otherwise. */
async function runBuild(
  client: Pick<CloudBuildClient, 'createBuild' | 'getBuild'>,
  projectId: string,
  build: GcpBuild,
  pollMs = POLL_INTERVAL_MS,
  onBuild?: (build: BuildProgress) => void,
): Promise<void> {
  const [operation] = await client.createBuild({ projectId, build });
  const metadata = operation.metadata as protos.google.devtools.cloudbuild.v1.IBuildOperationMetadata | undefined;
  const id = metadata?.build?.id ?? (operation as { id?: string }).id;
  if (!id) throw new Error('Cloud Build did not return a build ID');
  const startedAt = new Date().toISOString();
  let last = 'QUEUED';
  onBuild?.({ buildId: id, startedAt, status: last });
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const [current] = await client.getBuild({ projectId, id });
    const status = String(current.status ?? 'QUEUED');
    const failed = TERMINAL_FAILURES.has(status);
    const phase = buildPhaseOf(current);
    const seen = `${status} ${phase ?? ''}`;
    if (seen !== last) {
      last = seen;
      onBuild?.({
        buildId: id,
        startedAt: toIso(current.startTime as Parameters<typeof toIso>[0]) ?? startedAt,
        ...(failed || status === 'SUCCESS' ? { endedAt: toIso(current.finishTime as Parameters<typeof toIso>[0]) ?? new Date().toISOString() } : {}),
        status,
        ...(phase ? { phase } : {}),
      });
    }
    if (status === 'SUCCESS') return;
    if (failed) throw admissionFailure(current);
  }
}

/** L4: a tag is written once, so an image that is already there is this build's result. The digest comes from the registry. */
async function publishedOnce(arRepo: string, tag: string, registry: GcpRegistryClient | undefined, build: () => Promise<void>): Promise<string> {
  const published = await arTagDigest(arRepo, tag, { client: registry });
  if (published) return `${arRepo}@${published}`;
  await build();
  const digest = await arTagDigest(arRepo, tag, { client: registry });
  if (!digest) throw new AdmissionRefusedError('push_failed', `the build ended but ${tag} is not in the registry`);
  return `${arRepo}@${digest}`;
}

function buildTarget(): { projectId: string; arRepo: string } {
  const projectId = process.env.FACTORY_GCP_PROJECT;
  if (!projectId) throw new Error('FACTORY_GCP_PROJECT environment variable is not set');
  const arRepo = process.env.FACTORY_ARTIFACT_REGISTRY;
  if (!arRepo) throw new Error('FACTORY_ARTIFACT_REGISTRY environment variable is not set');
  return { projectId, arRepo };
}

type BuildOpts = {
  client?: Pick<CloudBuildClient, 'createBuild' | 'getBuild'>;
  registry?: GcpRegistryClient;
  handoff?: GcpBuildHandoff;
  pollMs?: number;
  onBuild?: (build: BuildProgress) => void;
};

/**
 * Admission of one pinned commit (§6.8 L3) as three Cloud Builds that run in turn and stop at the first refusal: fetch
 * (source token, no submitted code), test (submitted code, no credential) and publish (push rights, no submitted code). See
 * ../aws/codebuild.ts, whose stages and scripts these are. Returns the image by digest (L4).
 */
export async function buildAgentImage(agentId: string, source: SourceRef, opts: BuildOpts & { skills?: readonly BuildSkill[] } = {}): Promise<string> {
  const { projectId, arRepo } = buildTarget();
  const skills = opts.skills ?? [];
  const skillsValue = skillsValueOf(skills);
  const tag = imageTagFor(agentId, source.commit, skills);
  return publishedOnce(arRepo, tag, opts.registry, async () => {
    const client = opts.client ?? new CloudBuildClient();
    const accounts = stageAccounts();
    const handoff = opts.handoff ?? gcsHandoff();
    const folder = handoff.folder('agents');
    const stages = admissionStages({
      agentId, source, tag, imageUri: `${arRepo}:${tag}`, skills: skillsValue, folder, projectId, bucket: handoff.bucket, accounts,
      sourceUrl: await handoff.readUrl(`${folder}/source.tar.gz`),
      imageUploadUrl: await handoff.writeOnceUrl(`${folder}/image.tar.gz`),
    });
    for (const stage of [stages.fetch, stages.test, stages.publish]) await runBuild(client, projectId, stage, opts.pollMs, opts.onBuild);
  });
}

/**
 * The image of an agent created from a configuration that has adopted skills (CF6, SK4): the pinned shared runtime (`base`,
 * built from `base.commit`) plus one layer with the skills. No submitted code runs, so there are two stages: fetch, which
 * reads the skill packages, and publish, which may push. Returns the image by digest (L4).
 */
export async function buildSkillsImage(
  agentId: string,
  base: RuntimeBase,
  skills: readonly BuildSkill[],
  opts: BuildOpts & { packageStoreUri?: string } = {},
): Promise<string> {
  const { projectId, arRepo } = buildTarget();
  if (skills.length === 0) throw new Error('buildSkillsImage needs at least one skill; an agent without skills runs the runtime image itself');
  const registry = `${process.env.FACTORY_GCP_REGION || arRepo.split('-docker.pkg.dev/')[0]}-docker.pkg.dev/${projectId}/`;
  if (!base.image.startsWith(registry) || !/^[A-Za-z0-9./:@_-]+$/.test(base.image)) {
    throw new AdmissionRefusedError('build_failed', `base image must live in ${registry}`);
  }
  if (!/^[0-9a-f]{40}$/.test(base.commit)) throw new AdmissionRefusedError('build_failed', 'the runtime commit is not a full SHA');
  const skillsValue = skillsValueOf(skills);
  const tag = `${imageTagFor(agentId, base.commit, skills)}${base.workspace ? '-workspace' : ''}`;
  return publishedOnce(arRepo, tag, opts.registry, async () => {
    const client = opts.client ?? new CloudBuildClient();
    const accounts = stageAccounts();
    const handoff = opts.handoff ?? gcsHandoff();
    const folder = handoff.folder('agents');
    const target = `${arRepo}:${tag}`;
    const docker = 'gcr.io/cloud-builders/docker';
    const stages = [
      stageBuild(projectId, accounts.source, [
        bash('skills', 'python:3.12', SKILLS_STEP_SCRIPT, [...sourceEnv(projectId, skillsValue, opts.packageStoreUri), `AGENT_ID=${agentId}`]),
        storeStep(handoff.bucket, folder, ['skills.tar.gz']),
      ], 900),
      stageBuild(projectId, accounts.publish, [
        { id: 'image', name: 'gcr.io/cloud-builders/gsutil', args: ['cp', `gs://${handoff.bucket}/${folder}/skills.tar.gz`, '/workspace/'] },
        bash('seal', docker, SKILLS_ON_RUNTIME_STEP_SCRIPT, [`BASE_IMAGE=${base.image}`, `RUNTIME_COMMIT=${base.commit}`, `TARGET=${target}`]),
        { id: 'push', name: docker, args: ['push', target] },
      ], 1800),
    ];
    for (const stage of stages) await runBuild(client, projectId, stage, opts.pollMs, opts.onBuild);
  });
}

/**
 * KPF F3 (#604): reads Cloud Build status and tail log lines from Cloud Logging.
 * Throws `BuildStatusUnavailableError` on provider failure.
 */
export async function readAgentBuild(
  _agentId: string,
  buildId: string,
  opts: {
    limit?: number;
    client?: Pick<CloudBuildClient, 'getBuild'>;
    fetch?: typeof fetch;
    getAccessToken?: () => Promise<string>;
  } = {},
): Promise<BuildDetail> {
  const projectId = process.env.FACTORY_GCP_PROJECT;
  if (!projectId || !/^[A-Za-z0-9-]+$/.test(buildId)) throw new BuildStatusUnavailableError();
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 200)), 1000);
  const client = opts.client ?? new CloudBuildClient();
  let build: GcpBuild | undefined;
  try {
    [build] = await client.getBuild({ projectId, id: buildId });
  } catch {
    throw new BuildStatusUnavailableError();
  }
  if (!build) return { buildId, status: 'UNKNOWN', lines: [] };

  const status = String(build.status ?? 'UNKNOWN');
  const phase = buildPhaseOf(build);
  const startedAt = toIso(build.startTime as any);
  const endedAt = toIso(build.finishTime as any);

  const fetchFn = opts.fetch ?? fetch;
  let lines: RunLogLine[] = [];
  try {
    const token = opts.getAccessToken
      ? await opts.getAccessToken()
      : await (async () => {
          const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/logging.read'] });
          const c = await auth.getClient();
          const t = await c.getAccessToken();
          const v = typeof t === 'string' ? t : t?.token;
          if (!v) throw new Error('no token');
          return v;
        })();
    const res = await fetchFn('https://logging.googleapis.com/v2/entries:list', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceNames: [`projects/${projectId}`],
        filter: `resource.type="build" AND resource.labels.build_id="${buildId}"`,
        orderBy: 'timestamp desc',
        pageSize: limit,
      }),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        entries?: Array<{ timestamp?: string; receiveTimestamp?: string; textPayload?: string }>;
      };
      lines = (data.entries ?? [])
        .reverse()
        .map((e) => ({ ts: e.timestamp ?? e.receiveTimestamp ?? new Date().toISOString(), message: e.textPayload ?? '' }));
    }
  } catch {
    lines = [];
  }

  return {
    buildId,
    status,
    ...(phase ? { phase } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
    lines,
  };
}
