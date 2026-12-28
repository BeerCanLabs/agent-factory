/**
 * RT10: CI jobs on the GitHub API. A job starts only when an admin approved its repository, workflow file and ref. Every
 * other way to start one is refused, because it does not say which of these it is. Logs and output files are kept outside
 * GitHub's API, so the gatekeeper-egress fetches them itself, without the credential and with a size limit.
 */
import http from 'node:http';
import https from 'node:https';
import { WORKSPACE_API_ROUTE, ciJobApproved, ciRepository, type CiJob } from '@beercanlabs/factory-contract';
import { AddressRefusedError, pinned, type Address } from './dial.js';

/** The largest output file (GitHub sends each as one zip). */
export const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
/** How much of the end of a log is kept, and how long a log may be at all. */
export const LOG_TAIL_BYTES = 1024 * 1024;
export const MAX_LOG_BYTES = 128 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** Where GitHub Actions keeps logs and output files. */
const RESULT_HOST = /\.(blob\.core\.windows\.net|actions\.githubusercontent\.com)$/;

const NAME = '([A-Za-z0-9-]+)/([A-Za-z0-9._-]+)';
const DISPATCH = new RegExp(`^/repos/${NAME}/actions/workflows/([A-Za-z0-9._-]+)/dispatches$`);
const RESULT = new RegExp(`^/repos/${NAME}/actions/(jobs/\\d+/logs|artifacts/\\d+/zip)$`);
/** Any path that starts a job, however it is written. */
const STARTS = /\/(dispatches|rerun|rerun-failed-jobs)(\.\w*)?\/*$/i;

export type CiCall =
  | { kind: 'start'; job: CiJob; body: Buffer }
  | { kind: 'download'; log: boolean }
  | { kind: 'refused'; why: 'ci_job_not_approved' | 'ci_job_start_not_supported' | 'ci_job_unreadable' };

/**
 * What a call has to do with CI jobs, or undefined when it has nothing to and the ordinary rules decide alone.
 * `sentPath` is the path GitHub will be sent; `rest` is the call as the agent wrote it, and only the plain form is approved.
 */
export function ciCall(jobs: readonly CiJob[] | undefined, kind: 'api' | 'git' | undefined, routeId: string, method: string | undefined, rest: string, sentPath: string, headers: http.IncomingHttpHeaders, raw: Buffer): CiCall | undefined {
  if (kind !== 'api' && routeId !== WORKSPACE_API_ROUTE) return undefined;
  const m = (method ?? '').toUpperCase();
  if (m === 'GET') {
    const hit = RESULT.exec(rest);
    return hit && ciRepository(jobs, `${hit[1]}/${hit[2]}`) ? { kind: 'download', log: hit[3].startsWith('jobs/') } : undefined;
  }
  let path = sentPath;
  try {
    path = decodeURIComponent(path);
  } catch {
    return { kind: 'refused', why: 'ci_job_start_not_supported' };
  }
  if (!STARTS.test(path)) return undefined;
  const hit = m === 'POST' ? DISPATCH.exec(rest) : null;
  if (!hit) return { kind: 'refused', why: 'ci_job_start_not_supported' };
  const asked = readDispatch(headers, raw);
  if (!asked) return { kind: 'refused', why: 'ci_job_unreadable' };
  const job = { repository: `${hit[1]}/${hit[2]}`, workflow: hit[3], ref: asked.ref };
  if (!ciJobApproved(jobs, job)) return { kind: 'refused', why: 'ci_job_not_approved' };
  // Sent as it was read here, so what was approved is what GitHub starts. `return_run_details` makes GitHub name the run.
  return { kind: 'start', job, body: Buffer.from(JSON.stringify({ ref: asked.ref, inputs: asked.inputs, return_run_details: true })) };
}

function readDispatch(headers: http.IncomingHttpHeaders, raw: Buffer): { ref: string; inputs: Record<string, unknown> } | undefined {
  if (headers['content-encoding'] !== undefined && headers['content-encoding'] !== 'identity') return undefined;
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const { ref, inputs = {}, return_run_details: _details, ...more } = body as Record<string, unknown>;
  if (Object.keys(more).length || typeof ref !== 'string' || !inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return undefined;
  if (Object.values(inputs).some((v) => !['string', 'number', 'boolean'].includes(typeof v))) return undefined;
  return { ref, inputs: inputs as Record<string, unknown> };
}

export type Download =
  | { ok: true; status: number; type: string; body: Buffer; host: string; truncated: boolean }
  | { ok: false; status: number; error: string };

type Answer = { status: number; location?: string; type: string; body: Buffer; tooLarge: boolean; truncated: boolean };

function get(url: URL, headers: Record<string, string>, addresses: Address[], most: number, tail: number | undefined, signal: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { headers: { ...headers, 'accept-encoding': 'identity', connection: 'close' }, agent: false, lookup: pinned(addresses), signal }, (res) => {
      let chunks: Buffer[] = [];
      let held = 0;
      let total = 0;
      const answer = (tooLarge: boolean) => {
        const all = Buffer.concat(chunks);
        const body = tail !== undefined && all.length > tail ? all.subarray(all.length - tail) : all;
        resolve({ status: res.statusCode ?? 502, location: res.headers.location, type: String(res.headers['content-type'] ?? 'application/octet-stream'), body: tooLarge ? Buffer.alloc(0) : body, tooLarge, truncated: total > body.length });
      };
      res.on('data', (c: Buffer) => {
        total += c.length;
        if (total > most) {
          answer(true);
          return void req.destroy();
        }
        chunks.push(c);
        held += c.length;
        if (tail !== undefined && held > 2 * tail) {
          const kept = Buffer.concat(chunks);
          chunks = [Buffer.from(kept.subarray(kept.length - tail))];
          held = tail;
        }
      });
      res.on('end', () => (res.complete ? answer(false) : reject(new Error('the answer broke off'))));
      res.on('error', reject);
      res.on('close', () => reject(new Error('the answer broke off')));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Fetches a log or an output file: asks GitHub where it is, with the credential, then fetches it from there, without. */
export async function download(o: {
  url: URL;
  headers: Record<string, string>;
  log: boolean;
  /** The checked addresses of a host; `own` is true for the route's own upstream. */
  addressesOf: (url: URL, own: boolean) => Promise<Address[]>;
  signal?: AbortSignal;
}): Promise<Download> {
  const signal = AbortSignal.any([AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), ...(o.signal ? [o.signal] : [])]);
  const most = o.log ? MAX_LOG_BYTES : MAX_ARTIFACT_BYTES;
  const tail = o.log ? LOG_TAIL_BYTES : undefined;
  try {
    let at = o.url;
    let answer = await get(at, o.headers, await o.addressesOf(at, true), most, tail, signal);
    if (answer.status >= 300 && answer.status < 400) {
      if (!answer.location || !URL.canParse(answer.location, at)) return { ok: false, status: 502, error: 'download_not_found' };
      at = new URL(answer.location, at);
      const own = at.origin === o.url.origin;
      if (!own && (at.protocol !== 'https:' || at.port || !RESULT_HOST.test(at.hostname))) return { ok: false, status: 502, error: 'download_host_not_allowed' };
      answer = await get(at, { 'user-agent': 'factory' }, await o.addressesOf(at, own), most, tail, signal);
      if (answer.status >= 300 && answer.status < 400) return { ok: false, status: 502, error: 'download_host_not_allowed' };
    }
    if (answer.tooLarge) return { ok: false, status: 413, error: 'download_too_large' };
    return { ok: true, status: answer.status, type: answer.type, body: answer.body, host: at.hostname, truncated: answer.truncated };
  } catch (err) {
    if (err instanceof AddressRefusedError) throw err;
    return { ok: false, status: signal.aborted ? 504 : 502, error: signal.aborted ? 'upstream_timeout' : 'upstream_unreachable' };
  }
}
