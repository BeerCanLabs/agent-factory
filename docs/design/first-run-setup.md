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
                 (only action:   (setup code from    (kind, client,        (must succeed     (setup gone)
                  Configure)      the cloud account)  admin email)          as that admin)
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

**The setup code from the factory's own cloud account** is the only owner proof (Dale, 2026-12-09: no DNS TXT).
Owning the factory means being able to read secrets in the cloud account (or project) it runs in. So:

- The installer, which the owner already runs with their cloud credentials, mints the setup code and writes it to the
  cloud secret store as `SETUP_CODE` (AWS Secrets Manager `factory/<environment>/SETUP_CODE`; GCP Secret Manager under
  the deployment's secret prefix). Only principals with secret-read in that account can read it.
- The control plane can **not** read the code (AWS: an explicit IAM deny on that secret for every factory role). It
  reads only a digest record, `SETUP_CODE_DIGEST` (`{ sha256, expiresAt, issueId, issuedAt }`, no code material),
  through its normal secret providers, fetched per attempt and cached at most 30 seconds. A reissue therefore needs no
  redeploy. The control plane is also denied writing either secret, so nothing inside the factory can mint its own
  code. The `FACTORY_BOOTSTRAP_TOKEN_*` task-environment digest stays as a read-only fallback for one release, then goes.
- **The installer prints only the command that reads the code, never the code itself** (Dale, 2026-12-09):
  `factory setup code --deployment <id>`, and the equivalent cloud CLI line. It never logs the code.
- The person runs that command, then types or pastes the code on the welcome screen.

Code properties:

- 100 bits from the OS random source, shown as 4 groups of 5 Crockford base32 characters (`XXXXX-XXXXX-XXXXX-XXXXX`),
  case-insensitive, hyphens optional.
- **Expiry:** 24 hours by default (Dale, 2026-12-09), set with `identity.setup_code_ttl_hours` (1 to 168).
- **Single use:** the first correct code moves the state to `claimed` and is consumed (ledger row
  `SETUP_CODE_CONSUMED:<issue id>`, so a restart cannot replay it). The browser that presented it gets a setup session:
  an HttpOnly, Secure, SameSite=Strict cookie on the console origin, 30 minutes idle and 2 hours absolute, bound to
  the issue id. Losing the session means a reissue, not a replay. A reissued code starts a new session and keeps the
  sign-in provider and first admin already saved, so an expired session does not force those steps again.
- **Rate limits:** 5 failed attempts per 15 minutes per factory (today's `BOOTSTRAP_MAX_FAILURES`), plus 10 per hour per
  client address. Beyond that, 429 with `retry-after`. Every failure is ledgered (no code material). The error never says
  whether a code was close, expired or used until the caller presents the right code (same rule as `first-admin.ts`).
- **Constant-time compare** of digests.

### 3. Provider and admin

The setup session holder fills one form:

- **Provider kind:** Google, Microsoft Entra ID, Cloudflare Access, or generic OIDC (Meta stays available in the API).
- **Fields per kind,** validated by the existing `validateIdpConfig`: client id; issuer (OIDC, Cloudflare team domain);
  tenant (Entra, single tenant only); optional allowed domains.
- **Client secret:** entered once and written by the control plane through its writable secret provider as
  `IDP_<KIND>_CLIENT_SECRET` (AWS: `factory/<environment>/IDP_<KIND>_CLIENT_SECRET`, which the control plane may already
  create and write but, as with agent secrets, the setup routes never read back), then stored as `clientSecretRef`.
  Never echoed, logged or returned. An adopter who prefers to manage the secret can instead name an existing secret.
- **The redirect URIs to register** are shown with a copy button. Sign-in finishes on the host it started on, so the
  page lists `<host>/api/v1/auth/<kind>/callback` for the login host and for every host in
  `FACTORY_LOGIN_ALLOWED_ORIGINS` (typically the factory host and the auth host).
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
- The installer no longer creates the first admin itself. It writes the code and prints the console address and the
  command that reads the code; `identity.idps` in the answers file is no longer needed. The admin is not created until
  a person has completed the test sign-in.

#### Why a test sign-in failed (E3-S1)

A failed test sign-in is named by one of five causes (`packages/control-plane/src/sign-in-causes.ts`), kept as `lastTest`
(setup) or `lastTest` on `GET /api/v1/setup/idp/test` (admin) with `cause`, a plain `message` and, for an egress refusal,
the refused `host`: `provider_host_refused`, `consent_needed`, `token_exchange_failed`, `email_unverified`,
`email_outside_allowed_domains`. The setup page and the Sign-in providers view show them. The ledger gets only the cause
code (`SETUP_TEST_FAILED:<provider>:<cause>` for first-run setup, `IDP_TEST_FAILED:<provider>:<cause>` for an admin's provider test); no token, code or secret is stored or echoed.

The unauthenticated, non-test sign-in start also returns `cause`, `host` and `message` in its 502 body when provider discovery is refused by the gatekeeper-egress.

### 5. After lock: provider management is admin-only

- A **Sign-in providers** page under admin settings in the console reads and edits the same document through
  `GET`/`PUT /api/v1/setup/idp` (privilege `grants.manage`, re-authentication within the last 10 minutes).
- Adding or changing a provider uses the same test-before-save step: the change is pending until a test sign-in
  through it succeeds. The admin who starts the test may be signed in through any provider with any email, and the test
  does not need to return their email. The person who completes the test sign-in needs a verified email the new
  provider accepts (its allowed domains; the tenant is checked by the token). The factory ledgers who completed it
  (`IDP_TEST_PASSED`) and shows them in the result. If the email is outside the allowed domains, or the provider fails
  the code exchange or returns an unverified email, nothing changes and the result says why. The test link is
  one-use, and the lockout rule below still applies.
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

#### Terraform-only installs (E3-S3)

With no installer there is no `factory setup` command. The AWS landing zone prints one: the `setup_code_command` output gives `node scripts/issue-setup-code.mjs --deployment factory-prod --environment prod --region us-east-1 --api-host api.example.com`. The script reuses the installer's code helpers (`packages/installer/src/setup-code.mjs`), writes the digest and the code, and prints the code once. If the factory reports the code claimed or setup locked, or a code already exists, it refuses and names `--reissue`; with `--reissue` it replaces the code, exactly like `factory setup reissue`. GCP and Azure outputs are out of scope here.

#### Where the code lives, and when it expires (E3-S4)

The digest record optionally carries `install` (`installer`, `terraform` or `compose`; absent means unknown; the installer always writes `installer`, so absent only appears on records written before this field, and Terraform-only installs that predate `--install terraform`, get a message naming both the installer command and the `setup_code_command` output until the code is reissued). The "already used", "expired" and "unfinished" messages, and `reissueCommand` on `GET /api/v1/setup/state`, name the command for that install: `factory setup reissue --deployment <id>` (installer), the `setup_code_command` output run with `--reissue` (Terraform-only AWS), or `node scripts/issue-setup-code.mjs --reissue --install compose --deployment <id> --environment <env> --region <region>` (compose; the script's secret store is AWS only). `--install terraform|compose` is required so the digest records it (a Terraform-only operator whose stored `setup_code_command` output lacks it runs `terraform apply` first to refresh the output); the `setup_code_command` output passes `--install terraform`. `reissueCommand` is returned in every state, so the setup page shows the right command in the code-entry section too.

| Install | Code (`SETUP_CODE`, owner credentials only) | Digest record (`SETUP_CODE_DIGEST`, read by the control plane) |
|---|---|---|
| AWS, installer or Terraform-only | Secrets Manager secret `factory/<environment>/SETUP_CODE` in the deployment's account (for example 123456789012) | Secrets Manager secret `factory/<environment>/SETUP_CODE_DIGEST` beside it |
| GCP, installer | Secret Manager secret `factory-<environment>-SETUP_CODE` in the deployment's project | Secret Manager secret `factory-<environment>-SETUP_CODE_DIGEST` |
| Compose | Printed once by `scripts/issue-setup-code.mjs`, which also writes it to AWS Secrets Manager as `factory/<environment>/SETUP_CODE` (the script's store is AWS only) | `factory/<environment>/SETUP_CODE_DIGEST` in AWS Secrets Manager, read by the compose control plane through its secret provider |

Every code expires 24 hours after it is issued by default (`identity.setup_code_ttl_hours`, 1 to 168), works once, and is replaced by a reissue.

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
| First visitor claims a new install. | No claim without the setup code, which only cloud-account secret readers can see. |
| Code guessed online. | 100-bit code, 5 tries per 15 minutes per factory plus per-address limits, constant-time compare. |
| Code replayed (logs, history). | Single use, ledgered consumption, short expiry, never logged by the factory or installer. |
| Factory compromise reads the code. | The control plane reads only the digest; the code is in a secret it cannot read. |
| Setup hijacked mid-way. | Setup session cookie is SameSite=Strict, HttpOnly, short-lived and bound to the consumed code. |
| Admin typo locks everyone out. | Lock only after a successful test sign-in as that admin. |
| Lost provider later. | Break-glass reissue with cloud credentials; recovery path with the same test-then-lock rule. |
| Something inside the factory mints its own code. | The control plane is denied writing `SETUP_CODE` and `SETUP_CODE_DIGEST`. |

## Work items

1. Setup code in the cloud secret store, digest parameter, reissue command (evolves #865/#931).
2. Setup state machine, anonymous `GET /api/v1/setup/state`, setup session, rate limits.
3. Console welcome page and `/setup` wizard (provider and admin form, secret slot write, redirect URI).
4. Test sign-in, then lock, then sign back in.
5. ~~DNS TXT alternative~~ (dropped, Dale 2026-12-09; #943 closed).
6. Admin-only Sign-in providers page with test-before-save.
7. Installed heads and environment label (first slice shipped with this design; heads registry later).

## Decisions (Dale, 2026-12-09 8:31 PM EST)

- Owner proof is the setup code only. No DNS TXT.
- The setup code expires after 24 hours by default.
- The installer prints only the command that reads the code, never the code.
- Overworld is not installed in prod (prod console drops it with the next prod deploy).
