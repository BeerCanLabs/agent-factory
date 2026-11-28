# The shared wake path for engagement heads

Status: implemented for the Discord head (issue #619, story 1 of epic #615). Slack, GitHub issues, web chat and iMessage are sibling stories that plug in as adapters.

## Decision

Dale decided on 2026-11-27 (epic #615): one shared entry point with a thin adapter per head, not a separate always-on wake service per channel. Email is a skill, not a channel.

## Where the code is

| Piece | File | What it is |
|---|---|---|
| The contract | `packages/gatekeeper/src/ingress/wake.ts` | `WakeRequester`, `wakeRequester()`, `wakeBody()`, `createWakePath()`, the typed refusals, and one sentence for each refusal |
| First adapter | `packages/gatekeeper/src/ingress/discord.ts` | `DISCORD_PROVIDER` and `discordRequester()`, plus the Discord socket, presence and typing |
| Wiring | `packages/gatekeeper/src/ingress/server.ts` | One `createWakePath()`; the Discord adapter calls it |

## The contract

`createWakePath({ factoryUrl, token })` returns three calls. Every head uses the same ones.

- `wake(agentId, msg, requester)` starts a sleeping agent through `POST /api/v1/agents/:id/wake`.
- `handoff(agentId, msg, requester)` gives a message to a live run through `POST /api/v1/agents/:id/conversation`.
- `deliver(agentId, msg, requester, { asleep })` is `wake` when the agent is asleep and `handoff` when it has a run. A head that tracks no presence calls only this.

`requester` is `{ provider, id }`: the head's name and the id that head verified. It is sent as `requestedBy`, and the control plane resolves it through the identity links. The message is never read as an identity. `wakeRequester(provider, id)` builds it. A missing id is no requester, which is what a message with no author did before. An empty provider, or a field longer than the control plane's 128 characters, throws, so a broken adapter fails loudly instead of waking as someone else.

Refusals are decided by the control plane, so every head gets the same ones:

- `WakeRefusedError` (HTTP 402 `budget_exceeded`) carries the window and whether it was a `wake` or a `handoff`.
- `UnauthorizedCallerError` (HTTP 403 `unauthorized_caller`) carries the reason.
- Any other failure to wake is a plain error. Any other failure to hand off is logged and answers nothing.

`wakeRefusedText()` and `unauthorizedCallerText()` are the plain sentences for a channel that has no better way to say it.

## How a new head plugs in

1. Verify the inbound message the way that head requires: Discord's gateway, a Slack signing secret, a GitHub webhook signature, an iMessage relay credential. The shared path trusts the adapter for this and for nothing else, so an adapter that skips it is a security bug.
2. Pick a provider name and export a small function like `discordRequester()` that turns the verified author into `wakeRequester('<provider>', verifiedId)`. The provider is the key the identity links use, so it must match what an admin links (`PUT /api/v1/identity-links/:provider/:id`).
3. Call the one `WakePath` the ingress already builds. Do not build a second client, a second route, or a second always-on service.
4. Catch `WakeRefusedError` and `UnauthorizedCallerError` and say them in that head's channel.
5. Add tests next to the adapter: the requester it builds, the refusals it shows, and a wake through a fake factory like the ones in `wake.test.ts`.

## What does not change

- Authorization and budget stay in the control plane. A head cannot widen what a caller may do by choosing a provider name, because the control plane still decides whether that caller may say who is asking.
- A Discord message sends the same body to the same routes as before, and the same refusals reach the channel. Production behavior of gatekeeper-ingress is intended to be identical, so this is not a deploy point on its own.
- The per-person conversation chain (story 2 of #615, which needs #439) is not here. The contract only carries the provider and the id.
- Nothing in `BeerCanLabs/skippy-matrix` changes. Its Discord wake service is only a reference.

## The known-good pattern this follows

The legacy Discord wake service in `BeerCanLabs/skippy-matrix` (the two Python files under `docker/` that hold its Discord connection and its HTTP app) holds a Discord websocket while the agent is asleep, wakes the agent over HTTP, then hands the socket back. That is the Discord adapter's job here: `discord.ts` keeps the socket and presence, and the wake itself is the shared path. Neither the legacy service nor the factory ingress had a Slack, GitHub or iMessage message path before this.

GitHub App webhooks that wake SDLC conductor and ops agents (`packages/control-plane/src/github-webhooks.ts`) are a separate, workflow-oriented wake. They are not a conversation head and do not use this path.

## Rollback

Revert the PR. Discord ingress returns to the previous inline calls in `server.ts`.
