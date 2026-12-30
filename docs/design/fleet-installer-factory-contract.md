# Fleet installer: the factory side (FM contract)

What agent-factory gives the SDLC fleet installer (`factory fleet install | upgrade | status`, agentic-sdlc
`docs/FLEET_INSTALLER.md`, BF-12). The fleet side owns the definition, the planner, apply and verify; this page is the
interface those adapters (FleetReader, FleetWriter, VerifyClient) call. Every call is made under the signed-in
person's own CLI session, so the installer can do nothing that person could not do in the console.

## 1. Address and discovery

**Reuse the saved CLI session.** No new discovery document. The CLI already stores the factory address
(`instance` in the CLI config, set by `factory login --url <auth host>`) and the `cli` key in its keychain.

- REST base: `<instance>/api/v1/...`
- MCP: `<instance>/mcp`
- Already published, if a client wants to confirm the resources before sign-in: RFC 9728
  `<instance>/.well-known/oauth-protected-resource` (API) and `/.well-known/oauth-protected-resource/mcp` (MCP),
  and the issuer's `/.well-known/openid-configuration` (PKCE and device-code endpoints).

The installer should call the REST routes. Several write tools are `tool-confirm` on MCP (each call needs a browser
confirmation by the same person); the same route over REST with the CLI key does not.

## 2. Loading a command module in the CLI (`fleet` is the example)

The CLI loads infrastructure commands with a lazy `import('@beercanlabs/factory-installer')` and calls
`run(argv, io)` (`packages/cli/src/main.ts`, the `INFRA` set). A configured command module follows the same pattern:

- The CLI itself names no product. It runs **command modules** the person configured (`packages/cli/src/command-modules.ts`):
  `factory <name> ...` loads the module configured as `<name>` and calls `run(argv, io, ctx)`. A module is an absolute
  file path, set with `factory config set module <name>=<absolute path>` or `FACTORY_COMMAND_MODULES=name=/abs/path,...`
  (the environment adds to and replaces the config by name). Never a package name, never a relative path; a name that is
  one of the CLI's own commands is refused. `factory --verbose <name> ...` prints the path that was loaded.
- **Example only:** the SDLC fleet installer is one such module. agentic-sdlc exports
  `run(argv: string[], io: { stdout, stderr, stdin? }, ctx): Promise<number>` from `scripts/fleet-command.mjs`, and a
  person who wants `factory fleet install | upgrade | status` configures `fleet=/abs/path/to/agentic-sdlc/scripts/fleet-command.mjs`.
- `ctx` is `{ instance, request(method, path, body?), evaluatePolicyEnvBudget, version, waitRun, until }`.
  - `request` is the person's own authenticated client. **A module acts with the person's full session, including
    `--as <principal>` when it was given**: it can make any request the person could. The CLI does not hand over the raw
    credential, but it hands over its use, so configure only modules you trust.
  - `evaluatePolicyEnvBudget` comes from `@beercanlabs/factory-contract`.
  - `waitRun(runId, { timeoutSeconds })` reads `GET /api/v1/runs/:id` until a terminal state or the timeout and resolves to
    the last read. `until(read, { timeoutSeconds })` reads again while the value says `{ pending: true }`. For both, a
    `timeoutSeconds` of 0 (or none) is a single read; a negative or non-numeric value is refused.
  - The pause between reads is the module's exported `pollMs` if it has one, else the CLI config's `poll-ms`
    (`factory config set poll-ms <ms>`), else 3000; always 100 to 600000.
- BCL Fleet opened the generic command-module PR in agent-factory; the Factory Manager reviews it. The #868 hooks
  (`packages/installer/src/config.mjs`: `loadRecord`, `saveRecord`, `listRecords`; keychain `keychain.mjs`: `storeSecret`,
  `readSecret`, `keychainAvailable`; the signed release feed and self-update `update.mjs`, `packages/release-feed`) are not
  importable from the installer package, which exports only `run`, `listRecords` and `updateNotice`. Command modules keep
  their own records under the CLI config home for now; the Factory Manager can export the records store and keychain later
  if needed.

## 3. Routes

| Need | Route | MCP tool | Privilege | State |
| --- | --- | --- | --- | --- |
| Identity | `GET /api/v1/whoami` | `whoami` | any signed-in | exists |
| Permission preflight | `GET /api/v1/authz/check?privilege=&agentId=&skillId=` | `authz_check` | any signed-in | exists |
| Create a config-only agent | `POST /api/v1/agents` | `create_agent` (tool-confirm) | `agents.create` | exists |
| Read a policy with its revision | `GET /api/v1/agents/:id/policy?include=revision` (revision also in `ETag`) | `get_agent_policy` (`include: "revision"`) | `policy.read` | **built (BF-12)** |
| Write a policy, refused when stale | `PUT /api/v1/agents/:id/policy` with `revision` or `If-Match` | `set_agent_policy` (tool-confirm) | `policy.set` | **built (BF-12)** |
| Read and set models | `GET` / `PUT /api/v1/agents/:id/models` | `get_agent_models`, `set_agent_models` | `agents.models.read` / `.set` | exists |
| Model catalog | `GET /api/v1/models` | `list_model_catalog` | `models.read` | exists |
| Register the juror helper | `POST /api/v1/registry/subagents` | `register_subagent` (tool-confirm) | `registry.register` | exists |
| Request / approve a skill adoption | `POST /api/v1/agents/:id/skills`, `.../skills/:skillId/adoption/approve` | `adopt_agent_skill`, `approve_agent_skill_adoption` (human decision) | `skills.adopt.request` / `.decide` | exists |
| Wake for verification | `POST /api/v1/agents/:id/wake` | `wake_agent` | `agents.wake` | exists |
| Get a run | `GET /api/v1/runs/:id` | `get_run` | `runs.read` | exists |
| Credential presence by name | `GET /api/v1/keymaster/agents/:id/credentials` (each declared credential's name and status; never a value) | `list_agent_credentials` | `credentials.agent.read` | exists |
| Repos each role's App is installed on | `GET /api/v1/keymaster/agents/:id/github-app/installations` (per chosen owner: app slug, install URL, `installed`, `repositorySelection`, `repositories` full names, and the App's `permissions` and `events` from `GET /app`, with the App's current slug (`currentApp`), owner (`appOwner`: `login` and `type`) and, when installed, `installationId`; never a key) | `list_github_app_installations` | `credentials.agent.read` | **built (BF-12)** |
| GitHub App per role | `POST /api/v1/keymaster/agents/:id/github-app/start` (manifest hand-off; the factory's callback converts the code and stores id, slug, private key and webhook secret in Keymaster) and `.../github-app/installations` | `start_github_app_flow` (handoff), `save_github_app_installations` | `credentials.agent.set` | exists |
| Finish an App setup from the portal | `POST /api/v1/keymaster/github-app/conversions` with `{ code, state }` (state from `.../github-app/start`; the portal sets the manifest's `redirect_url` to its own page). Answers `200 { appId, slug, installUrl }` only; errors are `{ error, message }` (`400` bad, used or forged state or no code, `403` not the person who started or no `credentials.agent.set` on that agent, `404` agent gone, `409` owner mismatch or overlap, `502` GitHub refused). Stores the key with the Keymaster exactly as the callback does. | none (console-or-cli-only) | `credentials.agent.set` | **built (BF-12)** |

MCP list results: `structuredContent` is always an object. A route that answers with a list (`list_runs`,
`list_approvals`, ...) comes back as `{ "items": [...] }`; the text content still holds the raw JSON.

## 4. Policy revision (BF-12, FLEET_INSTALLER.md section 7)

- **Revision.** `p1:` + the sha256 of the stored policy's canonical JSON. Content-addressed: no counter, survives a
  restart, identical on every replica. Any change to the policy changes it; writing back identical content keeps it.
- **Read.** `GET /api/v1/agents/:id/policy` always sends `ETag: "<revision>"`. With `?include=revision` the body
  also holds `"revision"` (how an MCP client sees it). Without it the body is the plain policy, unchanged.
- **Write.** `PUT /api/v1/agents/:id/policy` with the whole policy and either `"revision": "<what GET returned>"` in
  the body or `If-Match: "<revision>"`. A read-modify-write that sends back the `?include=revision` body carries the
  precondition automatically. `revision` is never stored.
  - match: `200`, body = the stored policy plus the new `revision`, and the new `ETag`.
  - stale: `409 { "error": "policy_revision_conflict", "message", "revision": "<current>" }`, nothing written. Re-read,
    re-apply only the owned fields, retry.
  - body `revision` and `If-Match` disagree: `400`.
  - neither sent: the old unconditional replace (existing callers unchanged).
- The check runs against the live policy immediately before the write, with no await between, so two writers cannot
  both pass.

## 5. Agent env for the portal

Policy env names must start with `SDLC_` (gatekeeper rule). Use `SDLC_PRODUCT_PORTAL_URL`; `PRODUCT_PORTAL_URL` is
refused by validation.

## 6. Portal sign-in against the factory IdP

- The factory authorization server is OAuth 2.1 with PKCE (`/.well-known/openid-configuration` and
  `/.well-known/oauth-authorization-server` on `auth.<domain>`). Public clients register by DCR
  (`POST https://auth.<domain>/api/v1/auth/register`) or CIMD.
- It issues **no ID token and has no userinfo endpoint** today: the token answer holds `access_token` (audience-bound
  to the `resource` asked for, `<issuer>/api` or `<issuer>/mcp`) and `refresh_token`.
- Login identity and bearer checks: call `GET /api/v1/whoami` with the user's factory access token (resource
  `<issuer>/api`). `200` means the token is valid; the login is `actor` (for example `user:<login>`). Anything else
  means not signed in. So the portal's `PORTAL_PRINCIPAL_CLAIM` is `actor` from whoami, not an ID-token claim.
- Admin check for the signed-in user: `GET /api/v1/authz/check?privilege=credentials.agent.set&agentId=<id>` with
  that user's token answers `{ allowed }` for them. Checking a named user without their token is not built.

## 7. Not built yet

- **Server-side "last applied" per agent** (FLEET_INSTALLER.md section 16 item 3). Not built: the installer keeps it in
  its local install record. Candidate: an `installer` part of the agent settings section (`PUT .../settings`).
- **Product portal as a platform service**: an ECS service behind the factory ALB (`portal.<domain>`), a factory API
  route to register the packed tarball and set its env and report health, an S3-backed store in place of
  `PORTAL_STORE_FILE`, the portal as a PKCE OIDC client of the factory IdP, and a `portal.admin` privilege. Design only.
- **A fleet principal for the portal** (`PORTAL_FLEET_PRINCIPAL`). Not built.
