# Upgrade notes: the fleet-wide `approver` role is removed (#1203)

Approving comes only from owning the agent, or being named as an approver on a specific decision hold. An admin also decides an agent's approvals. There is no fleet-wide approver role.

## What changed

- The header "Role" drop-down is gone. The header shows a read-only line saying what the signed-in person can decide and where the role came from (direct grant, identity-provider group, or email domain).
- `approver` is no longer a grantable fleet role, no longer a group-mapping target, and no longer listed on the People & Access screen.
- The approvals page says who can decide the selected approval instead of "Deciding needs the approver role".
- `whoami` carries `githubLogin` when the person has one linked, so the console can tell whether they are named on a hold.

## Existing `approver` grants

- They are not deleted. The grant store still loads and lists them (role shown as `approver`), so an admin can see and revoke them.
- They map to nothing. They do not become named-approver entries: a decision hold names its approvers when the agent asks for it, and that list never changes afterwards.
- A person with an old fleet `approver` grant cannot decide approvals they do not own and are not named on. They keep read access and the existing content-submission privileges until an admin revokes the grant.
- Content admission (`content.admit`) is unchanged: the legacy `approver` grant still holds it (as does `admin`), so an old grant can still admit content until an admin revokes it. Revoke the grant of anyone who should no longer admit; a person who needs to admit going forward should be given `admin`.

## Before you upgrade

List the grants to review: `GET /api/v1/grants` and filter on `role == "approver"`. For each person, decide whether they should own an agent, be named on a hold, or hold nothing, then revoke the grant.
