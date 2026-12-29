## Pull requests

Do **not** open a PR here: this workspace has no remote, and editing a file is not a trigger to ship. A change to ShipIt itself goes through a `--shipit-source` fix session, which owns the branch, the push and the PR. Unless `shipit source status` says `fix-session: yes`, it goes through `report_shipit_bug` instead.