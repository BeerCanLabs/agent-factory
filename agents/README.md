# Example cartridges

These directories are **portable example agent cartridges and test fixtures**, not factory modules. Factory code must not import this tree.

Each cartridge consumes factory APIs:

| Cartridge | Factory surface |
|---|---|
| `examples/echo-agent` | contract fixture (`fixture: true`); `worker.mjs` writes to hydrated `MEMORY_DIR`; the deploy check and compose proof run it |
| `examples/llm-summarizer` | test fixture (`fixture: true`) for model metering and bench scoring; runs on the factory default model |
| `examples/starter-python` | reference decoupled Python agent starter |
| `staff/personal-trainer` | optional house staff; not loaded by the baked catalog; admit it to deploy it |
| `staff/factory-manager` | optional house staff; the front desk for the `factory` command-line client (`docs/CLI.md`); admit it to deploy it |

A cartridge marked `fixture: true` is a test cartridge the factory runs on itself. It stays registered (the deploy check needs it), but the console fleet view and the CLI `/agents` list hide it unless asked ("Show test fixtures", `/agents --fixtures`); the API still returns it.

The factory ships no other built-in agents: `gatekeeper-ingress` and `keymaster` are services of the control plane, not agents.

Crash routing and budget alerts are **event routes** in the control plane (by cartridge id). Remediation logic stays in the agent.
