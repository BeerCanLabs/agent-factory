# First-run setup: welcome, owner proof, sign-in provider, lock

Dale, 2026-12-09: a fresh factory should open on a "Welcome to the Agent Factory" screen whose only action is
"Configure the factory". Setting up sign-in is the only thing a visitor can do, and only after proving they own the
factory. Setup takes the sign-in provider plus who the admin is. Once sign-in is set up, the person signs back in with
that account. Later provider changes happen only in admin settings.

This is generic: every adopter's install gets it, on any cloud. Nothing here names one company's domain or provider.

## Where things stand today (main 09ee1b9)

- **Sign-in providers are an API, not a screen.** The provider list is a versioned setup document
  (`packages/control-plane/src/idp-config.ts:6-31`, kinds `google`, `meta`, `cloudflare`, `entra`, `oidc`). An admin can
  read and replace it with `GET`/`PUT /api/v1/setup/idp` (`idp-config.ts:139-178`, privilege `grants.manage`). The console
  has no view that calls it, so an operator cannot see or change providers from the console.
- **First-admin setup is installer-driven** (#865, #931). The installer mints a one-time token, passes only its SHA-256
  and expiry to the control plane as task environment (`landing-zones/aws/ecs.tf:108-109`,
  `packages/installer/src/first-admin.mjs:1-16`), and presents the token itself to `POST /api/v1/setup/bootstrap`
  (`packages/control-plane/src/first-admin.ts:57-136`). That call creates the admin and, while none exist, sets the
  providers from the answers file (`identity.idps`). The token is single-use (ledger row), expires (60 minutes),
  locks after 5 failures in 15 minutes, and closes once a human admin exists. A person never sees it.
- **The login page lists configured providers** and says "No sign-in provider is configured yet" when there are none
  (`packages/control-plane/src/login.ts:403-408`). There is no welcome screen and no in-browser setup.
- **Recovery** needs cloud credentials (`packages/control-plane/src/recover.ts`, `docs/runbooks/lockout-recovery.md`).
- **The console header hardcodes** the Garrison and Overworld links (`packages/console/src/components/head-switcher.ts`)
  and an `AWS PROD` badge (`packages/console/src/components/Header.tsx`). Fixed separately (installed heads and the
  environment label, below).

The first-run flow below evolves the #865/#931 bootstrap token into a setup code a person can use from the browser. It
does not add a second, parallel mechanism.

## The flow

```
fresh install ──► Welcome ──► Prove ownership ──► Provider + admin ──► Test sign-in ──► Locked ──► Sign in
                 (only action:   (setup code, or     (kind, client,        (must succeed     (setup gone)
                  Configure)      DNS TXT if on)      admin email)          as that admin)
```

### Setup states

The control plane keeps one setup document (same versioned-doc backend as `idp-config`), with every transition
ledgered:

| State | Meaning | What a visitor can do |
| --- | --- | --- |
| `unconfigured` | No provider and no human admin. | See the welcome screen; start owner proof. |
| `claimed` | Owner proof passed; a setup session exists. | Only the holder of that setup session can enter the provider and admin. |
| `verifying` | Provider and admin saved, not yet proven. | The setup session holder runs the test sign-in, or edits and retries. |
| `locked` | The admin signed in through the provider. | Normal `/login`. All first-run routes are gone. |

An existing deployment that already has a provider and an active human admin is `locked` on upgrade (no migration step).

### 1. Welcome screen

- While the state is not `locked`, the console's `/` (and any SPA path) serves a static welcome page, not the app:
  "Welcome to the Agent Factory" and one link, **Configure the factory** (`/setup`). No fleet data, no API calls other
  than the setup routes, no head switcher.
- The state comes from a new anonymous `GET /api/v1/setup/state`, which returns only `{ "state": "unconfigured" |
  "claimed" | "verifying" | "locked" }`. It names no provider, admin, account or host. (The existing
  `GET /api/v1/setup/status` stays authenticated.)
- Once `locked`, `/setup` and the welcome page are 404 and `/` behaves as today (sign-in, then the console).

### 2. Owner proof

The question is "is this person the owner of this factory?", not "can they reach the URL?". The first person to reach
a new install must not become its admin just by arriving first.

**Primary: setup code from the factory's own cloud account.** Owning the factory means being able to read secrets in
the cloud account (or project) it runs in. So:

- The installer, which the owner already runs with their cloud credentials, mints the setup code and writes it to the
  cloud secret store: AWS Secrets Manager `factory/<environment>/SETUP_CODE` (or an SSM SecureString), GCP Secret
  Manager `factory-<environment>-setup-code`. Only principals with secret-read in that account can read it.
- The control plane's role can **not** read the code. It reads only a digest record (SHA-256 of the code, expiry, issue
  id) from a parameter it may read (`/factory/<environment>/setup-code-digest`), fetched on each attempt (cached at most
  30 seconds). This replaces the current task-environment digest, so a reissue needs no redeploy. The
  `FACTORY_BOOTSTRAP_TOKEN_*` environment path stays as a read-only fallback for one release, then goes.
- The installer never logs the code. Proposed (open decision below): it prints where the code is and the one command to
  read it (`factory setup code --deployment <id>`, or the cloud CLI line), and prints the code itself only when the
  owner asks for it (`--show-setup-code`).
- The person types or pastes the code on the welcome screen.
- The installer's own automated path (today's `bootstrapFirstAdmin` with `identity.idps` from the answers file) keeps
  working: it is the same code, presented by the installer instead of a person, and it leads to the same `verifying`
  state (see step 4).

Code properties:

- 100 bits from the OS random source, shown as 4 groups of 5 Crockford base32 characters (`XXXXX-XXXXX-XXXXX-XXXXX`),
  case-insensitive, hyphens optional.
- **Expiry:** 60 minutes by default (`setup.code_ttl_minutes`, 15 to 1440).
- **Single use:** the first correct code moves the state to `claimed` and is consumed (ledger row
  `SETUP_CODE_CONSUMED:<issue id>`, so a restart cannot replay it). The browser that presented it gets a setup session:
  an HttpOnly, Secure, SameSite=Strict cookie on the console origin, 30 minutes idle and 2 hours absolute, bound to
  the issue id. Losing the session means a reissue, not a replay.
- **Rate limits:** 5 failed attempts per 15 minutes per factory (today's `BOOTSTRAP_MAX_FAILURES`), plus 10 per hour per
  client address. Beyond that, 429 with `retry-after`. Every failure is ledgered (no code material). The error never says
  whether a code was close, expired or used until the caller presents the right code (same rule as `first-admin.ts`).
- **Constant-time compare** of digests.

**Alternative: DNS TXT on the factory's domain** (off by default; `setup.allow_dns_proof: true` in the answers).

- After "Use DNS instead", the factory issues a challenge for this browser: a TXT record
  `_agent-factory-setup.<base domain>` with value `af-setup=<32 random base32 characters>`, valid 30 minutes, one active
  challenge per factory (a new one replaces the old), at most 5 issued per hour.
- "Check" resolves the name through at least two public resolvers over DNS-over-HTTPS (via the egress gatekeeper);
  both must return the value. Success moves to `claimed` exactly like a code, and the challenge is consumed.
- Caveat shown in the UI and the docs: DNS proves control of the domain, which is weaker than control of the cloud
  account (a DNS operator who is not the factory owner could pass it). That is why it is opt-in per deployment, and why
  the cloud setup code is the default.

### 3. Provider and admin

The setup session holder fills one form:

- **Provider kind:** Google, Microsoft Entra ID, Cloudflare Access, or generic OIDC (Meta stays available in the API).
- **Fields per kind,** validated by the existing `validateIdpConfig`: client id; issuer (OIDC, Cloudflare team domain);
  tenant (Entra, single tenant only); optional allowed domains.
- **Client secret:** entered once and written by the control plane into a pre-created secret slot
  (`factory/<environment>/IDP_<KIND>_CLIENT_SECRET`; the installer creates the empty slots and grants the control
  plane `PutSecretValue` on exactly those), then stored as `clientSecretRef`. Never echoed, logged or returned. An
  adopter who prefers to manage the secret can instead name an existing secret.
- **The redirect URI to register** is shown with a copy button: `https://<auth host>/api/v1/auth/<kind>/callback`.
- **Admin identity:** the email the provider will assert (verified) for the first admin. For Entra, it must sit in the
  chosen tenant; for allowed domains, it must match one.

Saving moves the state to `verifying`. Nothing is usable for sign-in yet except the test below.

### 4. Test sign-in, then lock

A typo in the admin email or a wrong client setting must not lock everyone out, so nothing locks until it works.

- **Test sign-in** sends the setup session holder through the pending provider (`/login?setup_test=<nonce>`, that
  provider only).
- On the callback, the factory requires a verified email equal to the pending admin email (case-insensitive, Entra
  tenant and allowed domains enforced as normal).
- **Match:** in one step the factory creates the admin principal and fleet-admin grant (`ensureAdmin`), activates the
  provider document, marks the state `locked`, ends the setup session, and ledgers `SETUP_LOCKED` with the provider kind
  and admin principal id. The browser goes to `/login`, and the person signs in again as that admin, now through the
  normal path.
- **Mismatch or provider error:** nothing is created. The page shows what came back (the provider's error, or "you
  signed in as x@example.com, but the admin is set to y@example.com"), and the holder can edit and retry while the setup
  session lasts.
- The installer's unattended path stops at `verifying` too and prints "open https://<console>/setup and complete the
  test sign-in". The admin is not created until a person has signed in once.

### 5. After lock: provider management is admin-only

- A **Sign-in providers** page under admin settings in the console reads and edits the same document through
  `GET`/`PUT /api/v1/setup/idp` (privilege `grants.manage`, re-authentication within the last 10 minutes).
- Adding or changing a provider uses the same test-before-save step: the change is pending until an admin (or the person
  it is meant for) completes a test sign-in through it.
- The factory refuses to remove or break the last provider that an active admin can sign in with.
- Every change is ledgered (`IDP_CONFIG_SET:...`), as today.
- There is no anonymous route to providers after lock.

### 6. Break-glass: reissue a setup code

Someone with cloud access can always get back in, without the factory's own sign-in.

- `factory setup reissue --deployment <id>` (cloud credentials) writes a fresh code and digest record. It works in any
  state.
- Before lock, it replaces the current code (the old one stops working at once).
- After lock, a reissued code opens **recovery** rather than first-run: the welcome page stays hidden, and `/setup/recover`
  accepts the code to add or replace a provider and admin, with the same test-sign-in-then-lock rule. The console shows
  the existing break-glass alert banner to every admin until someone acknowledges it, and the ledger records
  `SETUP_RECOVERY_OPENED` / `SETUP_LOCKED`.
- This becomes the friendly path in `docs/runbooks/lockout-recovery.md`. The lower-level `recoverLockout` stays for when
  the control plane itself cannot run.

## Installed heads, not hardcoded links

The console header shows a head (Garrison, Overworld, later Web Chat or Connect) only when that head is installed on
this deployment:

- **Now:** the console server reports `/console-config.json` (verified callers only) with the installed heads and the
  environment label. Garrison is listed when the console has a Garrison upstream (the landing zone sets
  `GARRISON_UPSTREAM` only with `enable_garrison`). Overworld is listed only with `FACTORY_CONSOLE_OVERWORLD=on`
  (landing-zone `enable_overworld`, default false), and `/lens/overworld` is 404 without it.
- **Next:** a control-plane heads registry (`GET /api/v1/heads`) that each head's installer registers with (id, label,
  path, health), so a head added after install appears without a console redeploy. The console reads the registry
  instead of its own environment.

## Environment label

The badge beside "Agent Factory" is a deployment setting, not code: landing-zone `environment_label` (at most 32
characters). When it is empty, it defaults to `<CLOUD> <ENVIRONMENT>` from the deployment, e.g. `AWS PROD` or
`AWS REHEARSAL`. An adopter sets it through the answers file's `tfvars` pass-through. A console with no label shows no
badge.

## Threats and how the design answers them

| Threat | Answer |
| --- | --- |
| First visitor claims a new install. | No claim without the setup code (cloud secret) or an opted-in DNS proof. |
| Code guessed online. | 100-bit code, 5 tries per 15 minutes per factory plus per-address limits, constant-time compare. |
| Code replayed (logs, history). | Single use, ledgered consumption, short expiry, never logged by the factory or installer. |
| Factory compromise reads the code. | The control plane reads only the digest; the code is in a secret it cannot read. |
| Setup hijacked mid-way. | Setup session cookie is SameSite=Strict, HttpOnly, short-lived and bound to the consumed code. |
| Admin typo locks everyone out. | Lock only after a successful test sign-in as that admin. |
| Lost provider later. | Break-glass reissue with cloud credentials; recovery path with the same test-then-lock rule. |
| DNS operator is not the owner. | DNS proof is off unless the deployment turns it on; the UI states the trade-off. |

## Work items

1. Setup code in the cloud secret store, digest parameter, reissue command (evolves #865/#931).
2. Setup state machine, anonymous `GET /api/v1/setup/state`, setup session, rate limits.
3. Console welcome page and `/setup` wizard (provider and admin form, secret slot write, redirect URI).
4. Test sign-in, then lock, then sign back in.
5. DNS TXT alternative (opt-in).
6. Admin-only Sign-in providers page with test-before-save.
7. Installed heads and environment label (first slice shipped with this design; heads registry later).

## Open decisions

- Should DNS TXT be available at all, or only the cloud setup code? (Proposed: opt-in per deployment, off by default.)
- Default code lifetime: 60 minutes proposed.
- Should the installer print the setup code by default (convenient), or only the command to read it, with the code
  printed only on request (proposed above)?
