// TEMPORARY: a whole install on the CI runner. Removed before the PR is ready.
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const BASE = "http://localhost:4123";
const M = process.env.PREVIEW_RELAY_BROWSER_MODULES;
const KEY = "devkey", SECRET = "a-secret-of-at-least-32-characters";
const sh = (...a) => execFileSync("docker", a, { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const token = (identity) => {
  const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = part({ alg: "HS256", typ: "JWT" }) + "." + part({ iss: KEY, sub: identity, nbf: now - 10, exp: now + 3600, video: { roomJoin: true, room: "test" } });
  return body + "." + createHmac("sha256", SECRET).update(body).digest("base64url");
};
const APP = (tokens) => `<!doctype html><html><head><script src="/livekit.js"></script></head><body><script>
  const connections = [];
  const Current = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Current { constructor(...a) { super(...a); connections.push(this); } };
  const result = window.result = { data: "", frames: 0, relay: [] };
  (async () => {
    const url = "ws://" + location.host.replace("--3000.", "--7880.");
    const [sender, receiver] = [new LivekitClient.Room(), new LivekitClient.Room()];
    receiver.on("dataReceived", (bytes) => { result.data = new TextDecoder().decode(bytes); });
    receiver.on("trackSubscribed", (track) => {
      const video = track.attach();
      video.muted = true;
      document.body.append(video);
    });
    await receiver.connect(url, ${JSON.stringify(tokens[0])});
    await sender.connect(url, ${JSON.stringify(tokens[1])});
    const canvas = document.createElement("canvas");
    canvas.width = 320; canvas.height = 240;
    const pen = canvas.getContext("2d");
    setInterval(() => { pen.fillStyle = "hsl(" + (Date.now() / 10 % 360) + " 90% 50%)"; pen.fillRect(0, 0, 320, 240); }, 40);
    await sender.localParticipant.publishTrack(canvas.captureStream(25).getVideoTracks()[0]);
    await sender.localParticipant.publishData(new TextEncoder().encode("hello"), { reliable: true });
    setInterval(async () => {
      const used = new Set();
      for (const pc of connections) {
        const stats = await pc.getStats();
        for (const pair of stats.values()) {
          if (pair.type === "inbound-rtp" && pair.kind === "video") result.frames = pair.framesDecoded;
          if (pair.type !== "candidate-pair" || !pair.nominated || pair.state !== "succeeded") continue;
          const local = stats.get(pair.localCandidateId);
          used.add(local.candidateType + "/" + local.relayProtocol);
        }
      }
      result.relay = [...used];
    }, 500);
  })().catch((err) => { result.error = String(err); });
</script></body></html>`;


const api = async (method, route, body) => {
  const res = await fetch(BASE + route, { method, headers: body ? { "content-type": "application/json" } : {}, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text.slice(0, 300); }
  if (!res.ok && !/services$/.test(route)) console.log("API", method, route, res.status, JSON.stringify(json));
  return json;
};
const until = async (what, fn, ms = 180000) => {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) { console.log("OK", what); return last; } } catch (e) { last = String(e); } await sleep(1500); }
  throw new Error("TIMEOUT " + what + ": " + JSON.stringify(last));
};
const relays = () => sh("ps", "-a", "--filter", "label=shipit-egress-preview-relay=true", "--format", "{{.Names}} {{.Status}} {{.Ports}}");
const url = "https://github.com/octocat/Hello-World";
let ws;
const connect = (id) => { ws?.close(); ws = new WebSocket(BASE.replace("http", "ws") + "/ws/sessions/" + id, { origin: BASE }); ws.on("error", (e) => console.log("ws", e.message)); ws.on("message", (m) => { const t = JSON.parse(m); if (/error|compose/i.test(t.type)) console.log("WS", JSON.stringify(t).slice(0, 400)); }); };
try {
  await until("shipit is up", async () => (await fetch(BASE + "/api/bootstrap")).ok);
  await api("POST", "/api/repos", { url });
  await until("repo ready", async () => (await api("GET", "/api/repos")).repos?.some((r) => r.status === "ready"));
  await api("POST", "/api/repos/trust", { url });
  const claimed = await api("POST", "/api/repos/" + encodeURIComponent(url) + "/claim-session", {});
  // A fork is a session in use; ShipIt drops an unused one when it restarts.
  const fork = await api("POST", "/api/sessions/" + claimed.sessionId + "/fork", { branchName: "live-video" });
  console.log("fork", JSON.stringify(fork).slice(0, 500));
  const sessionId = fork.sessionId ?? fork.session?.id ?? fork.id;
  const workspaceDir = claimed.workspaceDir.replace(claimed.sessionId, sessionId);
  console.log("session", sessionId, workspaceDir);
  const put = (name, text) => execFileSync("docker", ["exec", "-i", "shipit-prod-shipit-1", "sh", "-c", 'cat > "$1" && chown "$(stat -c %u:%g "$(dirname "$1")")" "$1"', "x", workspaceDir + "/" + name], { input: text });
  put("server.js", 'require("http").createServer((q,s)=>{const f=q.url==="/livekit.js"?"livekit.js":"index.html";s.writeHead(200,{"content-type":f.endsWith("js")?"text/javascript":"text/html"});s.end(require("fs").readFileSync(f))}).listen(3000,"0.0.0.0")');
  put("livekit.js", readFileSync(path.join(M, "livekit-client/dist/livekit-client.umd.js")));
  put("index.html", APP([token("receiver"), token("sender")]));
  put("docker-compose.yml", `services:
  web:
    image: node:24-alpine
    working_dir: /app
    command: node server.js
    volumes: [".:/app"]
    ports: ["3000:3000"]
    x-shipit-preview: auto
    x-shipit-depends-on-install: false
  livekit:
    image: livekit/livekit-server:v1.14.0
    ports: ["7880:7880"]
    x-shipit-preview: auto
    x-shipit-depends-on-install: false
    x-shipit-webrtc: true
    environment:
      LIVEKIT_KEYS: "devkey: a-secret-of-at-least-32-characters"
      LIVEKIT_RTC_USE_EXTERNAL_IP: "false"
`);
  put("shipit.yaml", "compose: docker-compose.yml\n");  connect(sessionId);
  const running = async () => { const s = (await api("GET", "/api/sessions/" + sessionId + "/services")); const list = s.services ?? s; return Array.isArray(list) && list.length === 2 && list.every((x) => x.status === "running") && list; };
  await until("services run", running, 300000);
  await until("the relay runs", async () => relays().includes("Up"), 60000);
  console.log("RELAY", relays());
  const { chromium } = createRequire(path.join(M, "x.js"))("playwright-core");
  const browser = await chromium.launch({ channel: "chrome", args: ["--autoplay-policy=no-user-gesture-required"] });
  const look = async (label) => {
    // A browser on another computer has no direct way to the service; this one has.
    const subnet = sh("network", "inspect", "shipit-egress-" + sessionId, "--format", "{{(index .IPAM.Config 0).Subnet}}");
    for (const rule of [["OUTPUT", "-d", subnet], ["INPUT", "-s", subnet]]) execFileSync("sudo", ["-n", "iptables", "-I", ...rule, "-j", "DROP"]);
    console.log("BLOCKED", subnet);
    const page = await browser.newPage();
    page.on("console", (m) => console.log("[page]", m.text().slice(0, 200)));
    await until("page opens, " + label, async () => { await page.goto("http://" + sessionId + "--3000.localhost:4123/"); return page.evaluate("typeof LivekitClient !== 'undefined'"); }, 90000);
    const r = await until("video and data, " + label, async () => { const x = await page.evaluate("window.result"); return x.data === "hello" && x.frames > 20 && x.relay.length && x.relay.every((r) => r.startsWith("relay/")) ? x : (x.error ? (console.log("page error", x.error), await page.reload(), false) : false); }, 90000);
    console.log("RESULT", label, JSON.stringify(r));
    return page;
  };
  const page = await look("first");
  console.log("LOG", JSON.stringify(await api("GET", "/api/sessions/" + sessionId + "/services/livekit/logs")).slice(0, 6000));
  console.log("OTHER PATHS", sh("exec", "shipit-prod-shipit-1", "sh", "-c", "ls -la /credentials/.preview-relay-key; ip -o -4 addr 2>/dev/null || hostname -i"));
  console.log("LISTEN", execFileSync("sh", ["-c", "ss -lntu | grep 4125"], { encoding: "utf8" }));
  // An agent container of the session must not reach the relay or the machine's port.
  await page.close();
  const holder = () => sh("ps", "-a", "--no-trunc", "--filter", "label=shipit-egress-netns-holder=livekit", "--format", "{{.ID}} {{.Status}}");
  console.log("HOLDER", holder());
  if (!holder()) throw new Error("the service has no holder: this run does not test #3483");
  console.log("NETMODE", sh("inspect", sh("ps", "-q", "--filter", "label=shipit-service-name=livekit"), "--format", "{{.HostConfig.NetworkMode}}"));
  ws.send(JSON.stringify({ type: "stop_service", name: "livekit" }));
  await until("no relay while the marked service is stopped", async () => relays() === "", 60000);
  console.log("HOLDER WHILE STOPPED", holder());
  ws.send(JSON.stringify({ type: "start_service", name: "livekit" }));
  await until("the relay is back with the service", async () => relays().includes("Up"), 90000);
  await (await look("after a stop and a start of the service")).close();
  const before = holder();
  put("docker-compose.yml", readCompose().replace("  livekit:\n", "  livekit:\n    hostname: moved\n"));
  await sleep(5000);
  ws.send(JSON.stringify({ type: "start_service", name: "livekit" }));
  await until("a new holder", async () => { const h = holder(); return h.includes("Up") && h !== before && !h.includes(before.split(" ")[0]); }, 90000);
  await until("services run on the new holder", running, 120000);
  await (await look("on a new holder")).close();
  sh("restart", "shipit-prod-shipit-1");
  await until("shipit is up again", async () => (await fetch(BASE + "/api/bootstrap")).ok);
  connect(sessionId);
  await until("services run again", running, 300000);
  await until("the relay runs again", async () => relays().includes("Up"), 90000);
  await (await look("after a restart of ShipIt")).close();
  // The mark goes: no relay and no port.
  put("docker-compose.yml", readCompose().replace("    x-shipit-webrtc: true\n", ""));
  function readCompose() { return execFileSync("docker", ["exec", "shipit-prod-shipit-1", "cat", workspaceDir + "/docker-compose.yml"], { encoding: "utf8" }); }
  await until("no relay without the mark", async () => relays() === "", 90000);
  console.log("NETWORKS", sh("network", "ls", "--format", "{{.Name}}"));
  await browser.close();
  console.log("ALL OK");
  process.exitCode = 0;
} catch (err) {
  console.log("FAILED", err);
  process.exitCode = 1;
} finally {
  ws?.close();
  console.log("RELAYS", relays());
  console.log("SHIPIT LOG", execFileSync("sh", ["-c", "docker logs shipit-prod-shipit-1 2>&1 | grep -v '^{' | grep -i 'relay\\|local-block\\|compose\\|error\\|refus' | tail -60"], { encoding: "utf8" }));
}
process.exit();
