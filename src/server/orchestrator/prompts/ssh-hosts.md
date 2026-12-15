## SSH destinations

Every remote server granted to this session is a `Host` block in `~/.ssh/config`: use the alias with `ssh`, `scp`, `rsync` or `git`. ShipIt holds the private key and signs for you; you cannot read it or add one. With no `Host` block, nothing is granted: ask the user to grant a destination in the session's settings. Details: /shipit-docs/ssh.md.
