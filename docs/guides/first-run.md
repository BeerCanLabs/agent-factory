# First-run guide

The path from a new factory to a first working agent and skill. Seven steps, in this order. The Factory Manager leads with the same seven, in the same order, when someone asks what to do first. A test keeps the two lists identical.

Examples use `example.com` and account `123456789012` only. Replace them with your own values; do not paste real account ids or hostnames into shared notes.

## Step 1: Set and test a model

- Do: add a model, make it the default, and run its probe until it succeeds.
- Where: the console Models page, or `factory models` and the models routes in `docs/CLI.md`.
- Done when: the default model's last probe shows success. No default, no probe, or a failed probe all mean not done.

## Step 2: Admit the Manager

- Do: an admin admits the Manager. It needs the default model from step 1 to have passed its probe, and it gets a small default budget (5 dollars a day, 50 a month).
- Where: the console setup page, or the admit action in the CLI (`docs/CREATING_AGENTS.md`).
- Done when: the Manager shows in the agent list, is not held for budget, and answers a message. Admitting twice changes nothing.

## Step 3: People, roles and groups

- Do: add the people, give them roles, and put them in groups.
- Where: the console People and Access pages.
- Done when: each person you expect can sign in and sees only what their role allows.
- Approval rule: approving comes only from owning an agent or being named as an approver. A role alone does not approve. Name approvers on the agent before you rely on approvals.

## Step 4: Sign-in providers

- Do: connect the identity providers people sign in with (for example `login.example.com`).
- Where: the console sign-in settings page.
- Done when: a person other than the first admin signs in through the provider and lands in the console.

## Step 5: Budgets

- Do: set the spending limits for the factory and for each agent.
- Where: the console Spend and Budgets pages, or `/factory-budget` and `/budget <agent> <amount> daily|monthly` in the CLI.
- Done when: the factory total and every agent show a limit, and a test run is charged against it.

## Step 6: Build the first agent

- Do: describe the agent to the Agent Builder (or create it in the console) and publish it.
- Where: the console Agents page, or `docs/CREATING_AGENTS.md`.
- Done when: the agent is awake, answers a message, and has an owner.

## Step 7: Build a skill

- Do: describe the skill to the Skill Builder (or author it by hand) and adopt it on the agent.
- Where: the console Skills page, or `docs/SKILLS.md`.
- Done when: the skill passes its smoke check and the agent uses it in a run.

If the Agent Builder or the Skill Builder is not installed in your factory, build by hand from the guides named above; the Manager does not hand anyone to a builder that is not there.

## Risky changes: ask first

These change what the factory can spend or who can act. Ask the admin, and expect a confirm card, before you:

- raise or remove a budget, or set a factory total;
- change the default model or edit a probe-passed route;
- grant or remove a role, or change a group's members;
- name or remove an approver, or transfer an agent's owner;
- connect, change or remove a sign-in provider (a wrong change can lock everyone out; see `docs/runbooks/lockout-recovery.md`);
- retire, isolate or reset an agent.

Reading is never risky. When unsure which steps are done, ask the admin rather than guessing.
