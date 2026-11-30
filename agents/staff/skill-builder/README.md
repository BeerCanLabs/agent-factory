# Skill Builder

House staff in `agents/staff/skill-builder`. `loadCatalog` skips `agents/staff`, so this cartridge is not in the baked catalog until an operator admits it.

A wake interviews for the goal, inputs, outputs, target agent, and any external host. It searches the catalog first (`POST /api/v1/runs/:id/skill-builder`). A hit is offered for attach. Otherwise it writes a `spec: 1` bundle under `$MEMORY_DIR` and retries validation at most three times before register and attach.

`python3 bundle.py brief.json` writes a bundle into `$MEMORY_DIR`. Tests: `python3 -m unittest discover -s tests`. Not a deploy point. An admin grants `models` and a budget (E7).
