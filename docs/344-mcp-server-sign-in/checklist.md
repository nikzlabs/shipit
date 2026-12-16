# 344 — checklist

- [x] Guarded fetch for OAuth traffic
- [x] Discovery on another origin: issuer, resource, mix-up and URL checks
- [x] Registration, PKCE, `resource`, scopes; one stored sign-in per server
- [x] One refresh at a time, rotation, reconnect-required
- [x] Token route and the bridge; a resident agent is replaced after a sign-in changed
- [x] URL change, rename, Authorization header, delete
- [x] Settings row: connect, confirm, reconnect, disconnect
- [x] `shipit settings` read, wiki and agent docs
- [x] Fake OAuth/MCP server: cross-origin, rotation, parallel refresh, expiry under a live agent
- [x] Browser run of the row, and a real Claude CLI through the built bridge, both against the fake server
- [x] A real sign-in to a third-party server (the user's step; req 9)
- [x] Paste-back sign-in where a server refuses ShipIt's plain-HTTP address: loopback registration, finish route, paste box on the row and card (req 10, req 11)
- [ ] A real paste-back sign-in to Linear from a plain-HTTP address (the user's step)
