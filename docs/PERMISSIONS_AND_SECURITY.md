# Permissions, Authorization & Security Model

## 1. Core Principle: The Ambassador Is the Ultimate Authority
Agents can think, plan, analyze, design, write local workspace code, run deterministic checks, and draft proposals independently. **Consequential or external actions always require explicit server-side Ambassador approval.**

## 2. Permission Scopes
- `read_only`: Read workspace files and specs.
- `dev_access`: Create and edit files inside sandboxed project workspaces.
- `project_access`: Scoped to a single project ID.
- `db_read`: Inspect authorized database schemas.
- `db_write`: Modify databases or execute migrations (requires explicit approval for production).
- `deploy_access`: Deploy websites to hosting providers (Vercel).
- `github_access`: Branch, commit, PR, push to connected GitHub repositories.
- `temporary_access`: Time-boxed permission with automatic expiry.
- `one_time`: Single-execution token consumed upon first use.

No agent inherits unlimited permissions from the other.

## 3. Approval Request Lifecycle
Every sensitive action creates a structured Approval Request containing:
- `id`, `requestingAgent`, `actionName`, `reason`, `targetSystem`
- `description`, `expectedResult`, `risks`, `requiredPermissions`
- `reversible` (boolean), `estimatedCost`
- `status`: `pending` | `approved` | `rejected` | `clarification_requested` | `modified` | `revoked`

Ambassador actions:
1. **Approve** (optionally with limited scope / one-time / expiry)
2. **Reject** (with note)
3. **Request Clarification** (opens question back to agent)
4. **Modify Proposal** (edits parameters before approving)
5. **Revoke** (revokes previously granted permission)

Server-side enforcement: `authorization.assertPermitted(...)` checks active grants immediately before execution—never solely in the UI.

## 4. Immutable Audit Log
Every approval decision, agent run, file write, manual overwrite confirmation, settings change, and proactive trigger is appended to `data/audit.jsonl` with:
- monotonic `seq`
- ISO `timestamp`
- `actor` (`ambassador`, `widaa`, `georgina`, `system`)
- `action`
- `target`
- `details`
- `prevHash` & SHA-256 `hash` chain for tamper detection.

## 5. Workspace & Credentials Security
- All API keys reside server-side only (`.env` or `data/settings.json`). The API returns masked flags (`configured: true/false`), never raw secrets.
- Static serving and workspace file APIs reject absolute paths, `..` traversal, and symlinks escaping `projects/<id>`.
- Preview iframe uses strict `sandbox` attribute (`allow-scripts allow-forms allow-modals` without `allow-same-origin` privilege escalation against the host app!).
- Manual-edit protection tracks dirty buffers and requires explicit Ambassador confirmation before an agent overwrites manually edited files.
