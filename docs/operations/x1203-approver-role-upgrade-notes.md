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

## Stored group mappings to `approver`

- A group mapping already stored with role `approver` maps to nothing any more: it is ignored when a person signs in, and it no longer validates if saved again. Remove it with `PUT /api/v1/setup/idp/group-mappings/:provider` (send the list without it).
- A grant that such a mapping minted earlier (id `gm-<provider>-approver-<hash>`) is revoked automatically at that person's next sign-in, and the revoke is ledgered as `GROUP_MAPPING_ROLE_REVOKED` with reason `role_retired`. Until they sign in again it behaves like any legacy `approver` grant above, including `content.admit`.

## Before you upgrade

List the grants to review: `GET /api/v1/grants` and filter on `role == "approver"`. For each person, decide whether they should own an agent, be named on a hold, or hold nothing, then revoke the grant. Also list `GET /api/v1/setup/idp/group-mappings` and note any mapping to `approver`.

## Contract keeps `approver` as a legacy role

The contract ROLES list, the role privilege table and the auth admin set still name `approver` on purpose. Older tokens and grants may carry it, so it must still parse. It grants no decision right: it is gone from the fleet human roles and the group mapping targets, and the identity-link check refuses it.
