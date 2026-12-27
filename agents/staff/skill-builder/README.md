# Skill Builder

House staff in `agents/staff/skill-builder`. `loadCatalog` skips `agents/staff`, so this cartridge is not in the baked catalog until an operator admits it.

A wake interviews for the goal, inputs, outputs, target agent, and any external host. It searches the catalog first (`POST /api/v1/runs/:id/skill-builder`). A hit is offered for attach. When the catalog misses and the brief names a document URL, discovery goes through `gatekeeper-egress` (`skill-docs`). An allowlisted host returns a bounded snippet; any other host is proposed and not fetched. The drafted `spec: 1` bundle is written under `$MEMORY_DIR`, vendors pure-Python deps under `vendor/`, and retries validation at most three times before it registers. Validation is static: the package is not run. A registered version waits for the factory's skill checker and for approval; the agent offers to attach it once it is approved.

`python3 bundle.py brief.json` writes a bundle into `$MEMORY_DIR`. Tests: `python3 -m unittest discover -s tests`. Not a deploy point. An admin grants `models`, `skill-docs`, and a budget (E7). Doc hosts are approved systems with `profile: docs`.
