/**
 * CI jobs (DESIGN_AUTHORITY.md §6.18 RT10): the jobs an admin lets an agent start. Each entry is one workflow file of one
 * repository on one branch or tag, exactly as written; nothing else is started.
 */
import { REPOSITORY } from './workspace.js';

export type CiJob = {
  /** `owner/name`, as on GitHub. */
  repository: string;
  /** The workflow's file name, such as `test.yml`. */
  workflow: string;
  /** The branch or tag the workflow file is taken from. */
  ref: string;
};

const WORKFLOW = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\.ya?ml$/;
const REF = /^(?![/.-])(?!.*(?:\.\.|\/\/|@\{))[A-Za-z0-9._/@+-]{1,200}(?<![/.])$/;
/** One entry for each product and workflow: enough for 500 products with two each. A policy that full is about 90 KB. */
export const MAX_CI_JOBS = 1000;

export const isCiRef = (v: string): boolean => REF.test(v);
export const isWorkflowFile = (v: unknown): v is string => typeof v === 'string' && WORKFLOW.test(v);
export const isCiRepository = (v: unknown): v is string => typeof v === 'string' && REPOSITORY.test(v) && !/\.git$/i.test(v);

/** What is wrong with a `ciJobs` setting, or undefined when it is usable. */
export function ciJobsIssue(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length > MAX_CI_JOBS) return `ciJobs must be a list of at most ${MAX_CI_JOBS} jobs`;
  const seen = new Set<string>();
  for (const job of value) {
    if (!job || typeof job !== 'object' || Array.isArray(job)) return 'each CI job must be an object with repository, workflow and ref';
    const j = job as Record<string, unknown>;
    for (const k of Object.keys(j)) if (k !== 'repository' && k !== 'workflow' && k !== 'ref') return `unknown CI job field ${k}`;
    if (!isCiRepository(j.repository)) return 'a CI job needs a repository, as owner/name';
    if (!isWorkflowFile(j.workflow)) return 'a CI job needs a workflow file name, such as test.yml';
    if (typeof j.ref !== 'string' || !isCiRef(j.ref)) return 'a CI job needs one branch or tag as its ref, such as main';
    const key = `${j.repository.toLowerCase()} ${j.workflow} ${j.ref}`;
    if (seen.has(key)) return 'ciJobs lists a job twice';
    seen.add(key);
  }
  return undefined;
}

export function ciJobApproved(jobs: readonly CiJob[] | undefined, asked: CiJob): boolean {
  return jobs?.some((j) => j.repository.toLowerCase() === asked.repository.toLowerCase() && j.workflow === asked.workflow && j.ref === asked.ref) ?? false;
}

/** True when an admin approved some job of this repository, whose results may then be downloaded. */
export function ciRepository(jobs: readonly CiJob[] | undefined, repository: string): boolean {
  return jobs?.some((j) => j.repository.toLowerCase() === repository.toLowerCase()) ?? false;
}
