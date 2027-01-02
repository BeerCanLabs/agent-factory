// Shared monthly infrastructure cost model. Prefer the site copy so beercanlabs.ai/infrastructure
// and `factory install` cannot drift; the vendored copy ships with the published CLI.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const site = join(here, '..', '..', '..', 'site', 'lib', 'install-cost.mjs');
const vendored = join(here, 'install-cost.mjs');
const href = pathToFileURL(existsSync(site) ? site : vendored).href;
const model = await import(href);

export const HOURS = model.HOURS;
export const PRICE = model.PRICE;
export const AWS_ENDPOINTS = model.AWS_ENDPOINTS;
export const AWS_PRESETS = model.AWS_PRESETS;
export const GCP_PRESETS = model.GCP_PRESETS;
export const awsCost = model.awsCost;
export const gcpCost = model.gcpCost;
export const costOf = model.costOf;
export const withCloudflare = model.withCloudflare;
export const clone = model.clone;
export const COST_MODEL_PATH = existsSync(site) ? site : vendored;
