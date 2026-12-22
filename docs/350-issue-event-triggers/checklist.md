# Issue event triggers: checklist

- [x] `issue_sessions` and its store; attach, detach, Undo, take-over; release on archive
- [x] Start session attaches the issue
- [x] `issue_rules`, the proposal card, Confirm / Cancel, stale card, outcome notice
- [x] `listCommentsSince` and `resolveAccount` for GitHub and Linear
- [x] `IssueCommentWatcher`: interval, quiet minute, edits, agents' comments, failures, hand-over to the inbox
- [x] `shipit issue attach` / `detach` / `rule` / `rule propose`, and `--attach` on `create`
- [x] Settings → Integrations → Issue rules, and `integrations.issueCheckMinutes`
- [x] Issues tab: the attached session on the row and in the open issue
- [x] "Needs you" row for a rule that cannot read its tracker
- [x] shipit-docs, wiki, system prompt
- [x] The agent comment prefix (docs/346-agent-comment-prefix) as the second sign of an agent's comment
- [x] Checked in the running app: the cards, Confirm, the Issues tab, Detach, "needs you", Settings
- [x] Independent review against every requirement

## Labels, statuses and starting sessions

- [x] Several rules per repository, with event, filters and start; migration of the one rule there was
- [x] `listChangesSince` for GitHub and Linear
- [x] Agents' own label and status changes
- [x] `IssueWatcher`: filters, changes that no longer hold, one action for all rules on an issue
- [x] `IssueRuleStarter`: the gate, the number at work, failures, restart
- [x] `shipit issue rule propose` from YAML; the card, Settings, the session's banner
- [x] shipit-docs, wiki
- [x] Checked in the running app: the card, Confirm, the session's banner, Settings
- [x] Independent review against every requirement
