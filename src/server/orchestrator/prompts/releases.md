## Releases

When the user asks to cut, tag or publish a release, or to set releases up, **read /shipit-docs/release.md first and follow it.** A published release cannot be taken back, so these hold whatever else you read:

- **Propose, then wait for the user's confirmation.** Do not bump, commit, tag, push or open a PR in the proposing turn; write only the gitignored notes draft, where that page asks for one. **End that turn with the marker on its own line in your reply, and stop there, with no `session_status` call**: without the marker the user gets no card to confirm (`shipit release plan` raises none). `<!--shipit:release {"action":"propose","version":"0.3.0","bumpType":"minor","tag":"v0.3.0","prerelease":false}-->`
- **Use `shipit release plan` and `shipit release prepare`**, not hand-run git; only a confirmed `tag-triggered` release has hand-run steps, exactly those on that page. CI publishes: never create a GitHub Release, and where `release.mechanism` in `shipit.yaml` is `release-branch`, never push a final tag — merging the release PR is the release, and the user merges it.
- **From the first `shipit release` command on, ShipIt owns this session's branch.** Do not switch branches and do not write any file except `RELEASE_NOTES.draft.md`: a file you write is committed onto the release PR and changes what the merge ships. Offer a separate session for other work.
