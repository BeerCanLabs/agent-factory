import { z } from 'zod';

/**
 * The 10 canonical Factory Services (The Cast of Characters) defined in DESIGN_AUTHORITY.md §6.15.
 */
export const FACTORY_SERVICE_NAMES = [
  'gatekeeper',
  'keymaster',
  'executive',
  'property-manager',
  'auditor',
  'accountant',
  'bouncer',
  'timekeeper',
  'registrar',
  'inspector',
] as const;

export type FactoryServiceName = (typeof FACTORY_SERVICE_NAMES)[number];

export const factoryServiceNameSchema = z.enum(FACTORY_SERVICE_NAMES);

export interface FactoryServiceMetadata {
  name: FactoryServiceName;
  title: string;
  role: string;
  hostedIn: readonly string[];
  /**
   * Repo-relative source files this member owns in the shared packages (SHARED_PACKAGES); a file several members list must be in SPLIT_FILES.
   * A file is a member's when its own code is in it; calling another member's contract does not make the caller a co-owner.
   */
  owns?: readonly string[];
}

export const FACTORY_SERVICES: Record<FactoryServiceName, FactoryServiceMetadata> = {
  gatekeeper: {
    name: 'gatekeeper',
    title: 'Gatekeeper',
    role: 'Perimeter defense, ingress presence, front-door authentication verification (A1, A2), wakes, and outbound routing with credential injection',
    hostedIn: ['packages/gatekeeper', 'packages/auth', 'packages/control-plane'],
    owns: [
      'packages/control-plane/src/app.ts',
      'packages/control-plane/src/mcp.ts',
      'packages/control-plane/src/mcp-oauth.ts',
      'packages/control-plane/src/workload-identity.ts',
      'packages/control-plane/src/oauth-scopes.ts',
      'packages/control-plane/src/addon-grants.ts',
      'packages/control-plane/src/action-grants.ts',
      'packages/control-plane/src/undeclared-actions.ts',
      'packages/control-plane/src/as-discovery.ts',
      'packages/control-plane/src/resource-verifier.ts',
      'packages/control-plane/src/legacy-credential-use.ts',
      'packages/control-plane/src/legacy-credentials.ts',
      'packages/control-plane/src/provenance.ts',
      'packages/control-plane/src/github-webhooks.ts',
      'packages/gatekeeper/src/policy/index.ts',
      'packages/gatekeeper/src/run-token/index.ts',
      'packages/gatekeeper/src/egress/addon-route.ts',
      'packages/gatekeeper/src/egress/aws-billing.ts',
      'packages/gatekeeper/src/egress/buzz.ts',
      'packages/gatekeeper/src/egress/control-fetch-error.ts',
      'packages/gatekeeper/src/egress/credential-cache.ts',
      'packages/gatekeeper/src/egress/dial.ts',
      'packages/gatekeeper/src/egress/echo-guard.ts',
      'packages/gatekeeper/src/egress/action-grants.ts',
      'packages/gatekeeper/src/egress/holds.ts',
      'packages/gatekeeper/src/egress/ledger-queue.ts',
      'packages/gatekeeper/src/egress/gcp-billing.ts',
      'packages/gatekeeper/src/egress/gatekeeper-egress.ts',
      'packages/gatekeeper/src/egress/grounding.ts',
      'packages/gatekeeper/src/egress/read-only.ts',
      'packages/gatekeeper/src/egress/skill-docs.ts',
      'packages/gatekeeper/src/egress/workspace.ts',
      'packages/gatekeeper/src/egress/ci-jobs.ts',
      'packages/gatekeeper/src/egress/main.ts',
      'packages/gatekeeper/src/buzz-exchange.ts',
      'packages/gatekeeper/src/ingress/arbitration.ts',
      'packages/gatekeeper/src/ingress/buzz.ts',
      'packages/gatekeeper/src/ingress/discord.ts',
      'packages/gatekeeper/src/ingress/github-issues.ts',
      'packages/gatekeeper/src/ingress/http.ts',
      'packages/gatekeeper/src/ingress/index.ts',
      'packages/gatekeeper/src/ingress/presence.ts',
      'packages/gatekeeper/src/ingress/progress.ts',
      'packages/gatekeeper/src/ingress/server.ts',
      'packages/gatekeeper/src/ingress/slack.ts',
      'packages/gatekeeper/src/ingress/wake.ts',
      'packages/gatekeeper/src/shutdown.ts',
    ],
  },
  keymaster: {
    name: 'keymaster',
    title: 'Keymaster',
    role: 'Credential facilitation, OAuth connection lifecycle, and vault mapping (K1–K5)',
    hostedIn: ['packages/keymaster', 'packages/secrets-bind', 'packages/control-plane'],
    owns: [
      'packages/control-plane/src/buzz-routes.ts',
      'packages/control-plane/src/app.ts',
      'packages/control-plane/src/connections.ts',
      'packages/control-plane/src/subscriptions.ts',
      'packages/control-plane/src/subscription-windows.ts',
      'packages/control-plane/src/credentials.ts',
      'packages/control-plane/src/github-app-setup.ts',
      'packages/control-plane/src/github-app-install.ts',
      'packages/control-plane/src/github-app-link.ts',
      'packages/control-plane/src/github-app-owners.ts',
      'packages/control-plane/src/github-app-names.ts',
      'packages/control-plane/src/github-repo-setup.ts',
      'packages/control-plane/src/github-repo-record.ts',
      'packages/control-plane/src/github-repo-files.ts',
      'packages/control-plane/src/github-registration-app.ts',
      'packages/control-plane/src/discord-app-setup.ts',
      'packages/control-plane/src/app-setup-providers.ts',
    ],
  },
  executive: {
    name: 'executive',
    title: 'Executive',
    role: 'Model service and uniform inference provider with token and cost metering (M1–M4, E5)',
    hostedIn: ['packages/executive', 'packages/control-plane'],
    owns: [
      'packages/control-plane/src/models.ts',
      'packages/control-plane/src/model-providers.ts',
      'packages/control-plane/src/model-access.ts',
      'packages/control-plane/src/model-probe-state.ts',
      'packages/control-plane/src/readiness.ts',
    ],
  },
  'property-manager': {
    name: 'property-manager',
    title: 'Property Manager',
    role: 'Compute and state lifecycle management, wake-from-zero, warm-down, turn mailbox delivery (L1–L6), and container runtime state hydration (The Safe, §6.6)',
    hostedIn: ['packages/control-plane', 'packages/property-manager', 'packages/hydrate'],
    owns: [
      'packages/control-plane/src/capacity.ts',
      'packages/control-plane/src/app.ts',
      'packages/control-plane/src/apply.ts',
      'packages/control-plane/src/ready-containers.ts',
      'packages/control-plane/src/ready-pool.ts',
      'packages/control-plane/src/pause-origin.ts',
      'packages/control-plane/src/agent-builds.ts',
      'packages/control-plane/src/agent-identity.ts',
      'packages/control-plane/src/smoke.ts',
      'packages/control-plane/src/console-dm.ts',
      'packages/control-plane/src/conversation-handoff.ts',
      'packages/control-plane/src/wake-key.ts',
      'packages/control-plane/src/turn-limits.ts',
      'packages/control-plane/src/addons.ts',
      'packages/control-plane/src/addon-setup.ts',
      'packages/control-plane/src/github-repo-check.ts',
      'packages/control-plane/src/policy-undo.ts',
    ],
  },
  auditor: {
    name: 'auditor',
    title: 'Auditor',
    role: 'Immutable append-only WORM execution ledger and cryptographic non-repudiation (LG1, LG2)',
    hostedIn: ['packages/ledger', 'packages/control-plane'],
    owns: [
      'packages/control-plane/src/app.ts',
    ],
  },
  accountant: {
    name: 'accountant',
    title: 'Accountant',
    role: 'Spend governance, real-time token pricing, and budget circuit-breakers (E5, M3)',
    hostedIn: ['packages/budget', 'packages/control-plane'],
    owns: [
      'packages/control-plane/src/app.ts',
      'packages/control-plane/src/spend.ts',
      'packages/control-plane/src/subscription-caps.ts',
      'packages/control-plane/src/budget-alerts.ts',
      'packages/control-plane/src/skill-training.ts',
      'packages/control-plane/src/aws/accountant.ts',
      'packages/control-plane/src/aws/data-export.ts',
      'packages/control-plane/src/gcp/accountant.ts',
      'packages/control-plane/src/spend-accounts.ts',
      'packages/control-plane/src/finley-rates.ts',
    ],
  },
  bouncer: {
    name: 'bouncer',
    title: 'Bouncer',
    role: 'Authorization (roles to privileges, owners, requesters) and human-in-the-loop approvals for sensitive held actions (E4, E9)',
    hostedIn: ['packages/bouncer', 'packages/control-plane'],
    owns: [
      'packages/control-plane/src/app.ts',
      'packages/control-plane/src/grants-routes.ts',
      'packages/control-plane/src/access-enforcement.ts',
      'packages/control-plane/src/identity-links.ts',
      'packages/control-plane/src/run-view.ts',
      'packages/control-plane/src/channels.ts',
      'packages/control-plane/src/first-sign-in.ts',
      'packages/control-plane/src/sign-in-context.ts',
      'packages/control-plane/src/docs-lookup.ts',
      'packages/control-plane/src/identity-proof.ts',
      'packages/control-plane/src/role-assignments.ts',
      'packages/control-plane/src/privacy-settings.ts',
      'packages/control-plane/src/channel-approvals.ts',
      'packages/control-plane/src/decision-holds.ts',
      'packages/control-plane/src/migration-owners.ts',
      'packages/control-plane/src/route-registry.ts',
      'packages/control-plane/src/keys-routes.ts',
      'packages/control-plane/src/speak-as-routes.ts',
      'packages/control-plane/src/speak-as-converse.ts',
      'packages/control-plane/src/transfers.ts',
      'packages/control-plane/src/auth-migration.ts',
      'packages/control-plane/src/idp-config.ts',
      'packages/control-plane/src/provider-requirements.ts',
      'packages/control-plane/src/idp-group-mappings.ts',
      'packages/control-plane/src/login.ts',
      'packages/control-plane/src/browser-origin.ts',
      'packages/control-plane/src/account-sessions.ts',
      'packages/control-plane/src/revocation-set.ts',
      'packages/control-plane/src/host-allowlist.ts',
      'packages/control-plane/src/ingress-hooks.ts',
      'packages/control-plane/src/outbound-proxy.ts',
      'packages/control-plane/src/auth-method.ts',
      'packages/control-plane/src/recover.ts',
      'packages/control-plane/src/first-admin.ts',
      'packages/control-plane/src/setup-code.ts',
      'packages/control-plane/src/setup-flow.ts',
      'packages/control-plane/src/idp-admin.ts',
      'packages/control-plane/src/sign-in-causes.ts',
      'packages/control-plane/src/sign-in-failure.ts',
      'packages/control-plane/src/sign-in-style.ts',
      'packages/control-plane/src/service-key-seed.ts',
      'packages/control-plane/src/submissions.ts',
      'packages/control-plane/src/interview-draft.ts',
    ],
  },
  timekeeper: {
    name: 'timekeeper',
    title: 'Timekeeper',
    role: 'Agent-scoped cron scheduling and one-shot wakeup timers (§6.15)',
    hostedIn: ['packages/control-plane', 'packages/timekeeper'],
    owns: ['packages/control-plane/src/schedules.ts'],
  },
  registrar: {
    name: 'registrar',
    title: 'Registrar',
    role: 'Agent record and registry, commit pinning and admission, skill registry and checks, and the deployment configuration store (L3, L4, SK1–SK5)',
    hostedIn: ['packages/contract', 'packages/control-plane', 'packages/registrar'],
    owns: [
      'packages/control-plane/src/app.ts',
      'packages/control-plane/src/aws/skill-checker.ts',
      'packages/control-plane/src/aws/s3-reader.ts',
      'packages/control-plane/src/aws/sdk-cli.ts',
      'packages/control-plane/src/gcp/skill-checker.ts',
      'packages/control-plane/src/config-store.ts',
      'packages/control-plane/src/config-import.ts',
      'packages/control-plane/src/agent-settings.ts',
      'packages/control-plane/src/topology.ts',
      'packages/control-plane/src/agent-memory.ts',
      'packages/control-plane/src/agent-creation.ts',
      'packages/control-plane/src/webhook-triggers.ts',
      'packages/control-plane/src/factory-manager-admit.ts',
      'packages/control-plane/src/finley-admit.ts',
      'packages/control-plane/src/house-staff.ts',
      'packages/control-plane/src/first-run-steps.ts',
      'packages/control-plane/src/channel-state.ts',
      'packages/control-plane/src/owner-contacts.ts',
      'packages/control-plane/src/dm-surfaces.ts',
      'packages/control-plane/src/subagents.ts',
      'packages/control-plane/src/helper-wakes.ts',
      'packages/control-plane/src/agent-bundle.ts',
      'packages/control-plane/src/agent-builder.ts',
      'packages/control-plane/src/skill-builder.ts',
      'packages/control-plane/src/setup-action.ts',
      'packages/control-plane/src/delegated-actions.ts',
      'packages/control-plane/src/skills.ts',
      'packages/control-plane/src/systems.ts',
      'packages/control-plane/src/connectors.ts',
      'packages/control-plane/src/ai-providers.ts',
      'packages/control-plane/src/updates.ts',
      'packages/control-plane/src/updates-install.ts',
      'packages/control-plane/src/group-routes.ts',
      'packages/control-plane/src/team-routes.ts',
      'packages/control-plane/src/teams.ts',
      'packages/control-plane/src/skill-models.ts',
      'packages/control-plane/src/fleet-state.ts',
    ],
  },
  inspector: {
    name: 'inspector',
    title: 'Inspector',
    role: 'Telemetry, live run progress event streaming, and error diagnosis (§6.5)',
    hostedIn: ['packages/inspector', 'packages/telemetry', 'packages/control-plane'],
    owns: [
      'packages/control-plane/src/app.ts',
      'packages/control-plane/src/progress-routes.ts',
      'packages/control-plane/src/stream.ts',
    ],
  },
};

/**
 * Declared platform tooling and non-service infrastructure roles.
 */
export const ALLOWED_PLATFORM_ROLES = [
  'operator-ui',
  'conformance-suite',
  'diagnostic-tool',
] as const;

export type PlatformRole = (typeof ALLOWED_PLATFORM_ROLES)[number];

export interface PackageClassification {
  services?: readonly FactoryServiceName[];
  platformRole?: PlatformRole;
  reservedFor?: FactoryServiceName;
}

/**
 * Packages whose source several members share (§6.15). Every non-test source file under their `src/` has an owner:
 * a member's `owns`, COMPOSITION_ROOT_FILES or PLATFORM_FILES. SV1 and `owns` must agree (a member that owns a file
 * in a package lists that package in `hostedIn`).
 */
export const SHARED_PACKAGES = ['packages/control-plane', 'packages/gatekeeper'] as const;

/**
 * Files several members share until they are broken up (§6.15). The conformance test requires each to be claimed by
 * more than one member, and rejects a second claimant for any file not listed here.
 */
export const SPLIT_FILES: readonly string[] = [
  'packages/control-plane/src/app.ts',
];

/** Entry points that wire the members together; they belong to no one member. */
export const COMPOSITION_ROOT_FILES: readonly string[] = [
  'packages/control-plane/src/index.ts',
  'packages/control-plane/src/standby.ts',
  'packages/gatekeeper/src/index.ts',
];

/** Operator-facing files in a shared package that serve a declared platform role rather than a member. */
export const PLATFORM_FILES: Record<string, PlatformRole> = {
  'packages/control-plane/src/ui.ts': 'operator-ui',
};

/**
 * Packages reserved for a service that do not host it yet.
 * Kept out of `hostedIn` so an empty directory cannot satisfy SV1.
 */
export const RESERVED_PACKAGES: Record<string, FactoryServiceName> = {};

/**
 * Declared non-service platform tooling packages.
 */
export const PLATFORM_TOOL_PACKAGES: Record<string, PlatformRole> = {
  bench: 'diagnostic-tool',
  cli: 'operator-ui',
  conformance: 'conformance-suite',
  console: 'operator-ui',
  installer: 'operator-ui',
  overworld: 'operator-ui',
  'release-feed': 'operator-ui',
};

/**
 * Derives the canonical package classification from FACTORY_SERVICES and PLATFORM_TOOL_PACKAGES.
 */
export function getPackageClassification(pkgName: string): PackageClassification | undefined {
  if (pkgName in PLATFORM_TOOL_PACKAGES) {
    return { platformRole: PLATFORM_TOOL_PACKAGES[pkgName] };
  }

  const pkgPath = `packages/${pkgName}`;
  const services: FactoryServiceName[] = [];

  for (const [serviceName, meta] of Object.entries(FACTORY_SERVICES)) {
    if (meta.hostedIn.includes(pkgPath)) {
      services.push(serviceName as FactoryServiceName);
    }
  }

  if (services.length > 0) {
    return { services };
  }

  if (pkgName in RESERVED_PACKAGES) {
    return { reservedFor: RESERVED_PACKAGES[pkgName] };
  }

  return undefined;
}
