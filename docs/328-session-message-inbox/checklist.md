# Checklist

- [x] `session_inbox` and `session_inbox_state` tables, and their store
- [x] `post`, `tell`, `read` and the sweep
- [x] The inbox notice in both prompt composition sites, with its receipt
- [x] The "steer or start, or else refuse" admission on dispatch and on the wake path
- [x] The idle trigger
- [x] `shipit session inbox`: orchestrator route, worker relay and shim command
- [x] Child reports store and tell
- [x] Parent messages and proposal-card messages store and tell
- [x] The sender's output names the inbox and how the recipient was told
- [x] `src/server/shipit-docs/sessions.md`, the agents' system prompts and the wiki
- [x] docs/233-child-session-report req 8 and req 9, with their receipts
- [x] The parent's merge watch stores and tells (req 6)
- [x] docs/196-session-notify-on-merge plan, and the notify-on-merge text for the agent
- [x] `POST /api/sessions/:id/inbox` for an API client (req 8)
