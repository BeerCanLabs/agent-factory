# First-run guide

The path from a new factory to a first working agent. Six steps, in this order. The Factory Manager leads with the same six, in the same order, when someone asks what to do first. One shared list (`packages/contract/src/first-run-order.ts`) holds the order for the Manager, this guide, the console setup guide, the tour and the readiness read, and a test keeps them identical.

Steps 4 and 5 (channels and linking ids) are optional. People can chat with agents in the console web interface, so opening setup can finish without those steps. Channel setup stays available later on the Channels, Profile, and Identities screens.

On the first admin's first login to a fresh factory, the Factory Manager greets from the lower right corner and offers to walk through the remaining setup, including giving the Manager a model and building the rest of the house staff.

If you choose to link accounts: a person cannot link their id on Slack or Discord until an admin has set up at least one channel to engage agents through, and a new factory has none. If you are asked to link accounts and no channel is set up, set up a channel first.

Examples use `example.com` and account `123456789012` only. Replace them with your own values; do not paste real account ids or hostnames into shared notes.

## Step 1: Add models

- Do: add a model, make it the default, and run its probe until it succeeds.
- Where: the console Models page, or `factory models` and the models routes in `docs/CLI.md`.
- Done when: the default model's last probe shows success. No default, no probe, or a failed probe all mean not done.

## Step 2: Give the Factory Manager a model

- Do: an admin admits and deploys the Factory Manager. It needs the default model from step 1 to have passed its probe, so it can answer. Admit alone leaves it waiting for a deploy, and it cannot start until that deploy finishes.
- Where: the console setup guide, **Admit and deploy the Factory Manager**, or the admit action in the CLI (`docs/CREATING_AGENTS.md`) followed by deploy.
- Done when: the Factory Manager shows in the agent list, is deployed, is not held for budget, and answers a message. Admitting twice changes nothing.

## Step 3: Add the Agent Builder

- Do: an admin admits and deploys the Agent Builder, so people have somewhere to be handed when they want a new agent. The same first-run action also admits and deploys the Skill Builder. Chuck Finley is admitted and deployed from the setup guide as well. Admit alone leaves house staff in `PENDING_DEPLOY`, and they cannot start until deploy creates their compute. After house staff is set up, the Factory Manager hands budgets, budget approvers, and roles to Chuck.
- Where: the console setup guide, **Admit and deploy the Agent Builder**, which calls `POST /api/v1/agent-builder/admit` and then `POST /api/v1/registry/agents/agent-builder/deploy`. The Skill Builder and Chuck Finley buttons do the same for those agents. Once Chuck is deployed, the setup guide offers the handoff to him.
- Done when: the Agent Builder shows in the agent list, is deployed, and is not retired.

## Step 4: Set up channels

- Do: optional. People can chat with agents in the console web interface. Set up a channel later if you want Slack, Discord or Buzz. Opening setup can finish without this step.
- Where: the console Channels screen. The setup guide still offers this step and can open that screen.
- Done when: the readiness page shows `channels configured` green (informational: it does not hold overall readiness back, so `ready` can be true while this row is listed in `unmet`; read `ready`, not `unmet.length`). Until the channel registry ships this row is inferred: it also reads green once any person has linked an id on a channel, even if no admin configured one. Until then the Profile page says no channels are set up and who to ask.

## Step 5: Link channel ids to factory ids

- Do: optional. Needed only after a channel is set up. Each person links their id on those channels to their factory id (their own Profile page), or an admin links it for them on the Identities page. Opening setup can finish without this step.
- Where: the console Profile and Identities pages.
- Done when: the readiness page shows `identity linked` green: at least one non-bot person has a linked channel id.

## Step 6: Hand off to the Agent Builder

- Do: describe the first agent to the Agent Builder (or create it in the console) and publish it.
- Where: the console Agents page, or `docs/CREATING_AGENTS.md`.
- Done when: the agent is awake, answers a message, and has an owner.

After house staff is set up, Chuck Finley takes over the guide for budgets, budget approvers, and roles. Ask the Factory Manager to hand you to Chuck, or open Chuck's Conversation tab. Chuck first reads the current budgets, budget approvers, and roles (`get_spend_budgets`, `get_agent_policy`, `list_grants`, `list_principals`, `list_agents`, `get_agent_roles`, `get_agent_role_assignments`). Reading runs at once, needs no confirmation, and does not change a budget or a role. To change something he uses the same first-run setup actions as the Factory Manager (`set_spend_budgets`, `allocate_agent_budget`, `allocate_submission_budget`, `set_registry_agent_budget`, `assign_agent_role`, `create_principal`, `create_grant`), acting with your privileges and a confirm card. He does not change a budget on his own authority. Then connect sign-in providers, and build skills with the Skill Builder (`docs/SKILLS.md`). Approving comes only from owning an agent or being named as an approver; a role alone does not approve, so name approvers on the agent before you rely on approvals.

If the Agent Builder is not installed in your factory, build by hand from the guides named above; the Manager does not hand anyone to a builder that is not there.

## Risky changes: ask first

These change what the factory can spend or who can act. Ask the admin, and expect a confirm card, before you:

- raise or remove a budget, or set a factory total;
- change the default model or edit a probe-passed route;
- grant or remove a role, or change a group's members;
- name or remove an approver, or transfer an agent's owner;
- connect, change or remove a sign-in provider (a wrong change can lock everyone out; see `docs/runbooks/lockout-recovery.md`);
- retire, isolate or reset an agent.

Reading is never risky. When unsure which steps are done, ask the admin rather than guessing.
