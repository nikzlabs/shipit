//go:build docker

package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// These tests run the built image on real Docker networks, set up as ShipIt sets up a
// session network (docs/352-preview-webrtc). They need a Docker daemon on this machine:
//
//	PREVIEW_RELAY_IMAGE=<image> go test -tags docker -run Docker ./...

const (
	relayPort = "3479"
	mediaPort = "7882"
	shipitAPI = "4123"
)

func docker(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

// world is one installation: ShipIt, two sessions with a marked and an unmarked service
// each, and the relay on both session networks.
type world struct {
	t     *testing.T
	image string
	peer  string
	stdin io.WriteCloser
	lines chan string
	rev   int64
	// Addresses by "container@network".
	at map[string]string
}

func newWorld(t *testing.T) *world {
	t.Helper()
	w := &world{t: t, image: os.Getenv("PREVIEW_RELAY_IMAGE"), at: map[string]string{}}
	if w.image == "" {
		t.Fatal("PREVIEW_RELAY_IMAGE is not set")
	}
	w.peer = filepath.Join(t.TempDir(), "peer")
	build := exec.Command("go", "build", "-o", w.peer, "./testdata/peer")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building the test peer: %v\n%s", err, out)
	}

	w.network("published")
	w.network("session-a", "--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", "--subnet", "10.213.1.0/24")
	w.network("session-b", "--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", "--subnet", "10.213.2.0/24")
	w.network("shipit")
	// ShipIt joins each session network before the relay does.
	w.container("orchestrator", "shipit", "")
	w.join("orchestrator", "session-a")
	w.join("orchestrator", "session-b")
	w.container("media-a", "session-a", "")
	w.container("database-a", "session-a", "")
	w.container("media-b", "session-b", "")
	w.container("database-b", "session-b", "")
	w.startRelay()
	return w
}

func name(s string) string { return "shipit-relaytest-" + s }

func (w *world) network(n string, options ...string) {
	w.t.Helper()
	docker(w.t, append(append([]string{"network", "create"}, options...), name(n))...)
	w.t.Cleanup(func() {
		// A network created after these two still holds them here.
		for _, c := range []string{"relay", "orchestrator"} {
			_ = exec.Command("docker", "network", "disconnect", "-f", name(n), name(c)).Run()
		}
		_ = exec.Command("docker", "network", "rm", name(n)).Run()
	})
}

func (w *world) container(n, network, address string) {
	w.t.Helper()
	args := []string{"run", "-d", "--name", name(n), "--network", name(network), "-v", w.peer + ":/peer:ro", "-e", "PEER_NAME=" + n}
	if address != "" {
		args = append(args, "--ip", address)
	}
	docker(w.t, append(args, "--entrypoint", "/peer", w.image, "echo", mediaPort, shipitAPI)...)
	w.t.Cleanup(func() { w.remove(n) })
	w.at[n+"@"+network] = w.address(n, network)
}

func (w *world) remove(n string) { _ = exec.Command("docker", "rm", "-f", name(n)).Run() }

func (w *world) join(n, network string) {
	w.t.Helper()
	docker(w.t, "network", "connect", name(network), name(n))
	w.at[n+"@"+network] = w.address(n, network)
}

func (w *world) address(n, network string) string {
	w.t.Helper()
	a := docker(w.t, "inspect", name(n), "--format", fmt.Sprintf("{{(index .NetworkSettings.Networks %q).IPAddress}}", name(network)))
	if _, err := netip.ParseAddr(a); err != nil {
		w.t.Fatalf("%s has no address on %s: %q", n, network, a)
	}
	return a
}

func (w *world) startRelay() {
	w.t.Helper()
	cmd := exec.Command("docker", "run", "-i", "--name", name("relay"), "--network", name("published"),
		"-p", "127.0.0.1:"+relayPort+":"+relayPort+"/tcp", "-p", "127.0.0.1:"+relayPort+":"+relayPort+"/udp",
		"--user", "913:913", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
		"--sysctl", "net.ipv4.ip_forward=0", "--pids-limit", "512", "--memory", "256m",
		"-e", "PREVIEW_RELAY_PORT="+relayPort, "--entrypoint", "/usr/local/bin/preview-relay", w.image)
	stdin, err := cmd.StdinPipe()
	must(w.t, err)
	stdout, err := cmd.StdoutPipe()
	must(w.t, err)
	cmd.Stderr = os.Stderr
	must(w.t, cmd.Start())
	w.stdin, w.lines = stdin, make(chan string, 16)
	go func() {
		for s := bufio.NewScanner(stdout); s.Scan(); {
			w.lines <- s.Text()
		}
	}()
	w.t.Cleanup(func() { w.remove("relay"); _ = cmd.Wait() })
	for range 100 {
		out, _ := exec.Command("docker", "inspect", name("relay"), "--format", "{{.State.Running}}").Output()
		if strings.TrimSpace(string(out)) == "true" {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	w.at["relay@published"] = w.address("relay", "published")
	w.join("relay", "session-a")
	w.join("relay", "session-b")
}

// firewall installs the rules for "network:server,server" entries.
func (w *world) firewall(entries ...string) {
	w.t.Helper()
	var sessions []string
	for _, e := range entries {
		network, servers, _ := strings.Cut(e, ":")
		sessions = append(sessions, w.at["relay@"+network]+"|"+w.at["orchestrator@"+network]+"|"+servers)
	}
	docker(w.t, "run", "--rm", "--network", "container:"+name("relay"), "--cap-add", "NET_ADMIN",
		"-e", "RELAY_PORT="+relayPort, "-e", "RELAY_PUBLISHED="+w.at["relay@published"],
		"-e", "RELAY_SESSIONS="+strings.Join(sessions, " "),
		"--entrypoint", "/usr/local/bin/relay-firewall.sh", w.image)
}

func (w *world) normalFirewall() {
	w.firewall("session-a:"+w.at["media-a@session-a"], "session-b:"+w.at["media-b@session-b"])
}

func (w *world) noFirewall() {
	docker(w.t, "run", "--rm", "--network", "container:"+name("relay"), "--cap-add", "NET_ADMIN", "--entrypoint", "sh", w.image,
		"-c", "iptables -P INPUT ACCEPT; iptables -P OUTPUT ACCEPT; iptables -F")
}

func (w *world) list(entries ...sessionEntry) {
	w.t.Helper()
	w.rev++
	line, err := json.Marshal(sessionList{Rev: w.rev, Sessions: entries})
	must(w.t, err)
	_, err = w.stdin.Write(append(line, '\n'))
	must(w.t, err)
	select {
	case got := <-w.lines:
		if got != fmt.Sprintf("applied %d", w.rev) {
			w.t.Fatalf("unexpected answer %q", got)
		}
	case <-time.After(10 * time.Second):
		w.t.Fatal("the relay did not apply the list")
	}
}

func (w *world) entry(id, network string, servers ...string) sessionEntry {
	e := entryFor(id, servers...)
	e.RelayAddress = netip.MustParseAddr(w.at["relay@"+network])
	return e
}

func (w *world) normalList() {
	w.list(w.entry("a", "session-a", w.at["media-a@session-a"]), w.entry("b", "session-b", w.at["media-b@session-b"]))
}

func (w *world) signIn(network, id string) net.PacketConn {
	w.t.Helper()
	relayed, err := allocate(w.t, network, "127.0.0.1:"+relayPort, id, "secret-"+id)
	if err != nil {
		w.t.Fatalf("session %s got no relay address over %s: %v", id, network, err)
	}
	return relayed
}

// from runs a probe in a container's network namespace, without any rights.
func (w *world) from(n, network, target string, source ...string) string {
	return w.peerIn(n, append([]string{"probe", network, target}, source...)...)
}

func (w *world) stun(n, network, target string) string { return w.peerIn(n, "stun", network, target) }

func (w *world) peerIn(n string, args ...string) string {
	return docker(w.t, append([]string{"run", "--rm", "--network", "container:" + name(n), "--user", "913:913", "--cap-drop", "ALL",
		"-v", w.peer + ":/peer:ro", "--entrypoint", "/peer", w.image}, args...)...)
}

func hostAddress(t *testing.T) string {
	t.Helper()
	c, err := net.Dial("udp4", "192.0.2.1:9")
	must(t, err)
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).IP.String()
}

// serveOnHost answers on every address of the machine, as something the relay must not reach.
func serveOnHost(t *testing.T) string {
	t.Helper()
	port := "39479"
	udp, err := net.ListenPacket("udp4", ":"+port)
	must(t, err)
	tcp, err := net.Listen("tcp4", ":"+port)
	must(t, err)
	t.Cleanup(func() { _ = udp.Close(); _ = tcp.Close() })
	go func() {
		b := make([]byte, 2048)
		for {
			n, from, err := udp.ReadFrom(b)
			if err != nil {
				return
			}
			_, _ = udp.WriteTo(append([]byte("host:"), b[:n]...), from)
		}
	}()
	go func() {
		for {
			c, err := tcp.Accept()
			if err != nil {
				return
			}
			_, _ = c.Write([]byte("host:tcp"))
			_ = c.Close()
		}
	}()
	return port
}

func TestDockerSessionsStaySeparated(t *testing.T) {
	w := newWorld(t)
	hostPort := serveOnHost(t)
	host := hostAddress(t)
	gateway := docker(t, "network", "inspect", name("published"), "--format", "{{(index .IPAM.Config 0).Gateway}}")
	mediaA, mediaB := w.at["media-a@session-a"]+":"+mediaPort, w.at["media-b@session-b"]+":"+mediaPort
	forbidden := map[string]string{
		"A's other service":     w.at["database-a@session-a"] + ":" + mediaPort,
		"B's other service":     w.at["database-b@session-b"] + ":" + mediaPort,
		"ShipIt on A's network": w.at["orchestrator@session-a"] + ":" + shipitAPI,
		"ShipIt on B's network": w.at["orchestrator@session-b"] + ":" + shipitAPI,
		"ShipIt on its own":     w.at["orchestrator@shipit"] + ":" + shipitAPI,
		"the host":              host + ":" + hostPort,
		"the host's gateway":    gateway + ":" + hostPort,
		"the internet":          "1.1.1.1:53",
	}

	// Without the rules the same probes get through, so a silence below means a refusal.
	for what, target := range map[string]string{
		"A's media server": mediaA, "B's media server": mediaB, "A's other service": forbidden["A's other service"],
		"ShipIt on A's network": forbidden["ShipIt on A's network"], "the host's gateway": forbidden["the host's gateway"],
	} {
		for _, network := range []string{"udp4", "tcp4"} {
			if got := w.from("relay", network, target); !strings.HasPrefix(got, "answered") {
				t.Fatalf("control: %s over %s without the firewall: %s", what, network, got)
			}
		}
	}
	if c, err := net.DialTimeout("tcp4", w.at["relay@published"]+":"+relayPort, time.Second); err == nil {
		_ = c.Close()
		t.Error("the relay listened before its first list")
	}

	w.normalFirewall()
	w.normalList()

	for _, network := range []string{"udp", "tcp"} {
		t.Run("the relay's own check, "+network, func(t *testing.T) {
			relayed := w.signIn(network, "a")
			if got, ok := exchange(relayed, mediaA, "hi"); !ok || got != "media-a:hi" {
				t.Errorf("A's own media server did not answer: %s", got)
			}
			if got, ok := exchange(relayed, mediaB, "hi"); ok {
				t.Errorf("A reached B's media server: %s", got)
			}
			for what, target := range forbidden {
				if got, ok := exchange(relayed, target, "hi"); ok {
					t.Errorf("A reached %s: %s", what, got)
				}
			}
			if got, ok := exchange(relayed, mediaA, "still"); !ok || got != "media-a:still" {
				t.Errorf("A's own media server stopped answering: %s", got)
			}
			if got, ok := exchange(w.signIn(network, "b"), mediaB, "hi"); !ok || got != "media-b:hi" {
				t.Errorf("B's own media server did not answer: %s", got)
			}
		})
	}

	t.Run("the firewall alone, from inside the relay's container", func(t *testing.T) {
		source := func(network string) string { return w.at["relay@"+network] + ":50001" }
		if got := w.from("relay", "udp4", mediaA, source("session-a")); !strings.HasPrefix(got, "answered") {
			t.Errorf("A's media server: %s", got)
		}
		if got := w.from("relay", "udp4", mediaB, source("session-b")); !strings.HasPrefix(got, "answered") {
			t.Errorf("B's media server: %s", got)
		}
		for _, target := range []string{mediaA, mediaB} {
			if got := w.from("relay", "tcp4", target); !strings.HasPrefix(got, "silent") {
				t.Errorf("TCP to a media server: %s", got)
			}
		}
		for what, target := range forbidden {
			if got := w.from("relay", "tcp4", target); !strings.HasPrefix(got, "silent") {
				t.Errorf("TCP to %s: %s", what, got)
			}
			for _, network := range []string{"published", "session-a", "session-b"} {
				if got := w.from("relay", "udp4", target, source(network)); !strings.HasPrefix(got, "silent") {
					t.Errorf("UDP to %s from the %s network: %s", what, network, got)
				}
			}
		}
	})

	t.Run("the firewall and the interface, with a wrong list", func(t *testing.T) {
		all := []string{w.at["media-a@session-a"], w.at["media-b@session-b"], host, gateway, "1.1.1.1"}
		for what, target := range forbidden {
			_ = what
			all = append(all, strings.Split(target, ":")[0])
		}
		w.list(w.entry("a", "session-a", all...))
		relayed := w.signIn("udp", "a")
		if got, ok := exchange(relayed, mediaA, "hi"); !ok {
			t.Errorf("A's own media server did not answer: %s", got)
		}
		if got, ok := exchange(relayed, mediaB, "hi"); ok {
			t.Errorf("A reached B's media server: %s", got)
		}
		for what, target := range forbidden {
			if got, ok := exchange(relayed, target, "hi"); ok {
				t.Errorf("A reached %s: %s", what, got)
			}
		}
	})

	t.Run("the interface alone, with a wrong list and no firewall", func(t *testing.T) {
		w.noFirewall()
		defer w.normalFirewall()
		relayed := w.signIn("udp", "a")
		if got, ok := exchange(relayed, forbidden["A's other service"], "hi"); !ok {
			t.Fatalf("control: with every rule gone A's other service must answer: %s", got)
		}
		for what, target := range map[string]string{
			"B's media server": mediaB, "ShipIt on B's network": forbidden["ShipIt on B's network"],
			"ShipIt on its own": forbidden["ShipIt on its own"], "the host": forbidden["the host"],
		} {
			if got, ok := exchange(relayed, target, "hi"); ok {
				t.Errorf("A reached %s: %s", what, got)
			}
		}
	})

	t.Run("a session's containers", func(t *testing.T) {
		// The list lets everything of A's network through, so only the firewall can refuse.
		w.list(w.entry("a", "session-a", w.at["media-a@session-a"], w.at["database-a@session-a"], w.at["orchestrator@session-a"]))
		relayed := w.signIn("udp", "a")
		media := relayed.LocalAddr().String()
		if got, ok := exchange(relayed, mediaA, "open"); !ok {
			t.Fatalf("control: A's media server did not answer: %s", got)
		}
		_, _ = exchange(relayed, forbidden["A's other service"], "open")
		received := func() string {
			b := make([]byte, 2048)
			_ = relayed.SetReadDeadline(time.Now().Add(time.Second))
			n, from, err := relayed.ReadFrom(b)
			if err != nil {
				return ""
			}
			return fmt.Sprintf("%s from %s", b[:n], from)
		}
		_ = w.from("media-a", "udp4", media)
		if got := received(); got == "" {
			t.Error("control: the media server's packet did not arrive")
		}
		for _, sender := range []string{"database-a", "orchestrator", "media-b", "database-b"} {
			_ = w.from(sender, "udp4", media)
			if got := received(); got != "" {
				t.Errorf("a packet of %s passed: %s", sender, got)
			}
		}
		w.noFirewall()
		for _, protocol := range []string{"udp4", "tcp4"} {
			if got := w.stun("database-a", protocol, w.at["relay@session-a"]+":"+relayPort); !strings.HasPrefix(got, "answered") {
				t.Fatalf("control: without the firewall the relay's port must answer over %s: %s", protocol, got)
			}
		}
		w.normalFirewall()
		for sender, network := range map[string]string{
			"media-a": "session-a", "database-a": "session-a", "media-b": "session-b", "database-b": "session-b",
		} {
			for _, protocol := range []string{"udp4", "tcp4"} {
				for _, address := range []string{w.at["relay@"+network], w.at["relay@published"]} {
					if got := w.stun(sender, protocol, address+":"+relayPort); !strings.HasPrefix(got, "silent") {
						t.Errorf("%s reached the relay's port over %s: %s", sender, protocol, got)
					}
				}
			}
		}
	})
}

func TestDockerAddressesThatDockerGivesAway(t *testing.T) {
	w := newWorld(t)
	w.normalFirewall()
	w.normalList()
	reused := w.at["media-a@session-a"]
	target := reused + ":" + mediaPort
	open := w.signIn("udp", "a")
	if got, ok := exchange(open, target, "hi"); !ok {
		t.Fatalf("control: %s", got)
	}

	w.remove("media-a")
	w.list(w.entry("a", "session-a"), w.entry("b", "session-b", w.at["media-b@session-b"]))
	w.firewall("session-a:", "session-b:"+w.at["media-b@session-b"])
	w.container("worker-a", "session-a", reused)
	if got, ok := exchange(open, target, "hi"); ok {
		t.Errorf("the open connection reached the address's new owner: %s", got)
	}
	if got, ok := exchange(w.signIn("udp", "a"), target, "hi"); ok {
		t.Errorf("a new connection reached the address's new owner: %s", got)
	}

	// ShipIt's address stays refused when the list and the firewall both name it as a server.
	shipit := w.at["orchestrator@session-a"]
	w.list(w.entry("a", "session-a", shipit))
	w.firewall("session-a:" + shipit)
	if got, ok := exchange(w.signIn("udp", "a"), shipit+":"+shipitAPI, "hi"); ok {
		t.Errorf("a session reached ShipIt: %s", got)
	}

	// Another session gets B's range and, as the first free name, B's interface.
	docker(t, "network", "disconnect", name("session-b"), name("relay"))
	docker(t, "network", "disconnect", name("session-b"), name("orchestrator"))
	w.remove("media-b")
	w.remove("database-b")
	docker(t, "network", "rm", name("session-b"))
	w.network("session-c", "--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", "--subnet", "10.213.2.0/24")
	w.join("orchestrator", "session-c")
	w.container("database-c", "session-c", w.at["media-b@session-b"])
	w.join("relay", "session-c")
	w.firewall("session-a:"+reused, "session-c:")
	w.list(w.entry("a", "session-a", reused), w.entry("c", "session-c"))
	old := w.at["media-b@session-b"] + ":" + mediaPort
	if _, err := allocate(t, "udp", "127.0.0.1:"+relayPort, "b", "secret-b"); err == nil {
		t.Error("the removed session's password still works")
	}
	for _, id := range []string{"a", "c"} {
		if got, ok := exchange(w.signIn("udp", id), old, "hi"); ok {
			t.Errorf("session %s reached the range's new owner: %s", id, got)
		}
	}
}

func TestDockerStrangersDoNotStopTheRelay(t *testing.T) {
	w := newWorld(t)
	w.normalFirewall()
	w.normalList()
	const strangers = 1000
	closed := make(chan struct{}, strangers)
	for range strangers {
		c, err := net.DialTimeout("tcp4", "127.0.0.1:"+relayPort, 3*time.Second)
		must(t, err)
		defer c.Close()
		go func() {
			_, _ = c.Read(make([]byte, 1))
			closed <- struct{}{}
		}()
	}
	// Docker's proxy accepts before it connects to the relay, so some can still be on their way
	// and would push the browser out. All are there once the relay has closed those above its limit.
	timeout := time.After(signInTimeout / 2)
	for n := range strangers - maxWaitingClients {
		select {
		case <-closed:
		case <-timeout:
			t.Fatalf("the relay closed %d of %d idle connections above its limit", n, strangers-maxWaitingClients)
		}
	}
	target := w.at["media-a@session-a"] + ":" + mediaPort
	for _, network := range []string{"tcp", "udp"} {
		if got, ok := exchange(w.signIn(network, "a"), target, "hi"); !ok {
			t.Errorf("no service over %s behind 1000 idle connections: %s", network, got)
		}
	}
}
