/**
 * §6.20 (TSK-517 / TSK-561): the GCP Cloud Run v2 add-on host. Each add-on runs as an internal-only Cloud Run v2
 * service (`INGRESS_TRAFFIC_INTERNAL_ONLY`) in the services subnet with an unprivileged add-on service account,
 * zero Secret Manager access (AS4), and a durable GCS bucket mount for `ADDON_DATA_DIR`.
 */
import { GoogleAuth } from 'google-auth-library';
import type { AddonHost, AddonHostSpec } from './addon-host.js';

export const ADDON_CLOUDRUN_DATA_MOUNT = '/data';

export type CloudRunAddonServiceDesc = {
  name?: string;
  uri?: string;
  terminalCondition?: { type?: string; state?: string; message?: string; reason?: string };
  conditions?: Array<{ type?: string; state?: string; message?: string; reason?: string }>;
};

export type CloudRunAddonApi = {
  getService(serviceName: string): Promise<CloudRunAddonServiceDesc | null>;
  upsertService(serviceName: string, body: Record<string, unknown>, exists: boolean): Promise<void>;
  grantInvoker(serviceName: string, members: string[]): Promise<void>;
  deleteService(serviceName: string): Promise<void>;
  purgePrefix(bucket: string, prefix: string): Promise<void>;
};

export type CloudRunAddonHostOptions = {
  api: CloudRunAddonApi;
  projectId: string;
  projectNumber: string;
  region: string;
  /** e.g. `factory-prod` -> service name `factory-prod-addon-<name>`. */
  servicePrefix: string;
  serviceAccount: string;
  vpcNetwork: string;
  subnet: string;
  dataBucket: string;
  /** Members granted `roles/run.invoker` (e.g. console and control-plane SAs, or `allUsers` behind INTERNAL_ONLY ingress). */
  invokers: string[];
  cpu?: string;
  memory?: string;
};

export function cloudRunAddonServiceName(servicePrefix: string, name: string): string {
  return `${servicePrefix}-addon-${name}`;
}

export function cloudRunAddonServiceBody(opts: CloudRunAddonHostOptions, spec: AddonHostSpec): Record<string, unknown> {
  // Cloud Run reserves PORT and injects it from ports.containerPort.
  const env: Record<string, string> = {
    ...spec.env,
    ADDON_DATA_DIR: `${ADDON_CLOUDRUN_DATA_MOUNT}/addons/${spec.name}`,
  };
  delete env.PORT;
  return {
    ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
    labels: { 'factory-addon': spec.name },
    template: {
      serviceAccount: opts.serviceAccount,
      executionEnvironment: 'EXECUTION_ENVIRONMENT_GEN2',
      scaling: { minInstanceCount: 1, maxInstanceCount: 1 },
      vpcAccess: {
        networkInterfaces: [{ network: opts.vpcNetwork, subnetwork: opts.subnet }],
        egress: 'PRIVATE_RANGES_ONLY',
      },
      volumes: [
        {
          name: 'data',
          gcs: { bucket: opts.dataBucket, readOnly: false },
        },
      ],
      containers: [
        {
          image: spec.image,
          ports: [{ containerPort: spec.port }],
          resources: {
            limits: {
              cpu: opts.cpu ?? '1000m',
              memory: opts.memory ?? '512Mi',
            },
          },
          volumeMounts: [{ name: 'data', mountPath: ADDON_CLOUDRUN_DATA_MOUNT }],
          env: Object.keys(env)
            .sort()
            .map((name) => ({ name, value: env[name] })),
        },
      ],
    },
  };
}

export function gcpCloudRunAddonApi(opts: { projectId: string; region: string; fetch?: typeof fetch; getAccessToken?: () => Promise<string> }): CloudRunAddonApi {
  const fetchFn = opts.fetch ?? fetch;
  const parent = `projects/${opts.projectId}/locations/${opts.region}`;
  const getToken = opts.getAccessToken ?? (async () => {
    const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    const client = await auth.getClient();
    const tok = await client.getAccessToken();
    const v = typeof tok === 'string' ? tok : tok?.token;
    if (!v) throw new Error('Unable to acquire GCP access token for Cloud Run add-on host');
    return v;
  });

  async function req(url: string, init: RequestInit): Promise<Response> {
    const token = await getToken();
    return fetchFn(url, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });
  }

  return {
    async getService(serviceName) {
      const res = await req(`https://run.googleapis.com/v2/${parent}/services/${encodeURIComponent(serviceName)}`, { method: 'GET' });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Cloud Run getService(${serviceName}) failed (${res.status})`);
      return (await res.json()) as CloudRunAddonServiceDesc;
    },

    async upsertService(serviceName, body, exists) {
      const url = exists
        ? `https://run.googleapis.com/v2/${parent}/services/${encodeURIComponent(serviceName)}`
        : `https://run.googleapis.com/v2/${parent}/services?serviceId=${encodeURIComponent(serviceName)}`;
      const res = await req(url, { method: exists ? 'PATCH' : 'POST', body: JSON.stringify(body) });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Cloud Run ${exists ? 'update' : 'create'}Service(${serviceName}) failed (${res.status}): ${text.slice(0, 300)}`);
      }
    },

    async grantInvoker(serviceName, members) {
      if (!members.length) return;
      const resource = `${parent}/services/${encodeURIComponent(serviceName)}`;
      const res = await req(`https://run.googleapis.com/v2/${resource}:setIamPolicy`, {
        method: 'POST',
        body: JSON.stringify({
          policy: {
            bindings: [{ role: 'roles/run.invoker', members }],
          },
        }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Cloud Run setIamPolicy(${serviceName}) failed (${res.status}): ${text.slice(0, 300)}`);
      }
    },

    async deleteService(serviceName) {
      const res = await req(`https://run.googleapis.com/v2/${parent}/services/${encodeURIComponent(serviceName)}`, { method: 'DELETE' });
      if (res.status === 404) return;
      if (!res.ok) throw new Error(`Cloud Run deleteService(${serviceName}) failed (${res.status})`);
    },

    async purgePrefix(bucket, prefix) {
      let pageToken: string | undefined;
      do {
        const qs = new URLSearchParams({ prefix });
        if (pageToken) qs.set('pageToken', pageToken);
        const listRes = await req(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?${qs.toString()}`, { method: 'GET' });
        if (listRes.status === 404) return;
        if (!listRes.ok) throw new Error(`GCS list(${bucket}/${prefix}) failed (${listRes.status})`);
        const data = (await listRes.json()) as { items?: Array<{ name?: string }>; nextPageToken?: string };
        for (const item of data.items ?? []) {
          if (!item.name) continue;
          const delRes = await req(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(item.name)}`, { method: 'DELETE' });
          if (!delRes.ok && delRes.status !== 404) throw new Error(`GCS delete(${item.name}) failed (${delRes.status})`);
        }
        pageToken = data.nextPageToken;
      } while (pageToken);
    },
  };
}

export function cloudRunAddonHost(opts: CloudRunAddonHostOptions): AddonHost {
  const addressOf = (name: string) =>
    `https://${cloudRunAddonServiceName(opts.servicePrefix, name)}-${opts.projectNumber}.${opts.region}.run.app`;

  return {
    kind: 'cloudrun',
    async ensure(spec) {
      const serviceName = cloudRunAddonServiceName(opts.servicePrefix, spec.name);
      const existing = await opts.api.getService(serviceName);
      await opts.api.upsertService(serviceName, cloudRunAddonServiceBody(opts, spec), Boolean(existing));
      await opts.api.grantInvoker(serviceName, opts.invokers);
      return { address: addressOf(spec.name) };
    },
    async remove(name) {
      await opts.api.deleteService(cloudRunAddonServiceName(opts.servicePrefix, name));
    },
    async purge(name) {
      await opts.api.deleteService(cloudRunAddonServiceName(opts.servicePrefix, name));
      await opts.api.purgePrefix(opts.dataBucket, `addons/${name}/`);
    },
    async status(name) {
      const svc = await opts.api.getService(cloudRunAddonServiceName(opts.servicePrefix, name));
      if (!svc) return { running: false, detail: 'no service' };
      const ready = svc.terminalCondition ?? svc.conditions?.find((c) => c.type === 'Ready');
      if (ready?.state === 'CONDITION_SUCCEEDED') {
        return { running: true, address: svc.uri || addressOf(name) };
      }
      return { running: false, detail: ready?.message || ready?.reason || 'service starting' };
    },
  };
}
