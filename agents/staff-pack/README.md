# Staff pack

The factory's house staff as configuration agents (design: `docs/design/staff-config-agent.md`, #959). Each folder is one
agent: `soul.md` and `bundle.json` (an `agent-factory.bundle/1` bundle without its soul: identity, memory, runtime
settings and a policy template). No code, no skills: all three run on the pinned shared runtime image.

| Agent | Does | Operations |
| --- | --- | --- |
| `factory-manager` | Answers in the console chat popup (page-aware) and the `factory` CLI: how-to help from the factory docs, and factory actions for the signed-in person through the tools their console or CLI offers. Hands off to the builders. | tools offered by the person's console or CLI (run as the person) |
| `agent-builder` | Interviews the person, drafts a configuration agent, test-chats it, publishes it. | `agents.build` |
| `skill-builder` | Takes a plain description, searches the catalog first, builds and tests a skill, registers it and grants it to the person's agent. | `skills.build` |

Every action runs with the person's own privileges. Risky operations (the admin-edited `riskyOps` policy) wait for the
person's confirm card; loosening access goes to Approvals; the ledger records each action as the agent on behalf of the
person. The policy in each `bundle.json` is a template an admin applies (an import never applies a policy).

`pack.json` lists the members. `loadStaffPack` (`packages/control-plane/src/staff-pack.ts`) reads this folder; the installer seeds the pack from it.
The catalog walk skips this folder (it is not a set of cartridges).
