package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/logging"
	"github.com/pion/turn/v5"
)

type runningRelay struct {
	t       *testing.T
	port    int
	stdin   io.WriteCloser
	applied chan string
	ended   chan error
	rev     int64
}

func startRelay(t *testing.T) *runningRelay {
	t.Helper()
	port := freePort(t)
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	r := &runningRelay{t: t, port: port, stdin: stdinW, applied: make(chan string, 16), ended: make(chan error, 1)}
	go func() {
		err := run(stdinR, stdoutW, strconv.Itoa(port))
		_ = stdinR.Close()
		_ = stdoutW.Close()
		r.ended <- err
	}()
	go func() {
		for s := bufio.NewScanner(stdoutR); s.Scan(); {
			r.applied <- s.Text()
		}
	}()
	t.Cleanup(func() { _ = stdinW.Close() })
	return r
}

// freePort stays below the media range, where the system also takes its own free ports from.
func freePort(t *testing.T) int {
	t.Helper()
	for range 50 {
		port := 20000 + rand.IntN(10000)
		address := net.JoinHostPort("0.0.0.0", strconv.Itoa(port))
		tcp, tcpErr := net.Listen("tcp4", address)
		udp, udpErr := net.ListenPacket("udp4", address)
		if tcpErr == nil {
			must(t, tcp.Close())
		}
		if udpErr == nil {
			must(t, udp.Close())
		}
		if tcpErr == nil && udpErr == nil {
			return port
		}
	}
	t.Fatal("no free port")
	return 0
}

func (r *runningRelay) apply(entries ...sessionEntry) {
	r.t.Helper()
	r.rev++
	line, err := json.Marshal(sessionList{Rev: r.rev, Sessions: entries})
	must(r.t, err)
	_, err = r.stdin.Write(append(line, '\n'))
	must(r.t, err)
	select {
	case got := <-r.applied:
		if got != fmt.Sprintf("applied %d", r.rev) {
			r.t.Fatalf("unexpected answer %q", got)
		}
	case err := <-r.ended:
		r.t.Fatalf("the relay ended: %v", err)
	case <-time.After(5 * time.Second):
		r.t.Fatal("the relay did not apply the list")
	}
}

func (r *runningRelay) address() string { return net.JoinHostPort("127.0.0.1", strconv.Itoa(r.port)) }

func entryFor(id string, servers ...string) sessionEntry {
	e := sessionEntry{ID: id, Password: "secret-" + id, RelayAddress: netip.MustParseAddr("127.0.0.1")}
	for _, s := range servers {
		e.Servers = append(e.Servers, netip.MustParseAddr(s))
	}
	return e
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// allocate signs in like a browser does and returns the client's relayed socket.
func allocate(t *testing.T, network, server, user, password string) (net.PacketConn, error) {
	t.Helper()
	var conn net.PacketConn
	if network == "tcp" {
		c, err := net.DialTimeout("tcp4", server, 3*time.Second)
		if err != nil {
			return nil, err
		}
		conn = turn.NewSTUNConn(c)
	} else {
		c, err := net.ListenPacket("udp4", "0.0.0.0:0")
		must(t, err)
		conn = c
	}
	client, err := turn.NewClient(&turn.ClientConfig{
		STUNServerAddr: server, TURNServerAddr: server, Conn: conn, RTO: 500 * time.Millisecond,
		Username: user, Password: password, Realm: realm, LoggerFactory: logging.NewDefaultLoggerFactory(),
	})
	must(t, err)
	t.Cleanup(func() { client.Close(); _ = conn.Close() })
	must(t, client.Listen())
	return client.Allocate()
}

// exchange sends one message through the relay and reports the answer, if any.
func exchange(relayed net.PacketConn, target, message string) (string, bool) {
	addr, err := net.ResolveUDPAddr("udp4", target)
	if err != nil {
		return err.Error(), false
	}
	if _, err := relayed.WriteTo([]byte(message), addr); err != nil {
		return err.Error(), false
	}
	b := make([]byte, 2048)
	_ = relayed.SetReadDeadline(time.Now().Add(1500 * time.Millisecond))
	n, _, err := relayed.ReadFrom(b)
	if err != nil {
		return err.Error(), false
	}
	return string(b[:n]), true
}

func echoServer(t *testing.T, address string) string {
	t.Helper()
	c, err := net.ListenPacket("udp4", net.JoinHostPort(address, "0"))
	must(t, err)
	t.Cleanup(func() { _ = c.Close() })
	go func() {
		b := make([]byte, 2048)
		for {
			n, from, err := c.ReadFrom(b)
			if err != nil {
				return
			}
			_, _ = c.WriteTo(append([]byte(address+":"), b[:n]...), from)
		}
	}()
	return c.LocalAddr().String()
}

func TestSessionReachesOnlyItsOwnServers(t *testing.T) {
	own, other := echoServer(t, "127.0.0.2"), echoServer(t, "127.0.0.3")
	r := startRelay(t)
	r.apply(entryFor("a", "127.0.0.2"), entryFor("b", "127.0.0.3"))
	for _, network := range []string{"udp", "tcp"} {
		relayed, err := allocate(t, network, r.address(), "a", "secret-a")
		must(t, err)
		if got, ok := exchange(relayed, own, "hello"); !ok || got != "127.0.0.2:hello" {
			t.Errorf("%s: the session's own server did not answer: %s", network, got)
		}
		if got, ok := exchange(relayed, other, "hello"); ok {
			t.Errorf("%s: another session's server answered: %s", network, got)
		}
	}
}

func TestWrongCredentialsGetNoRelayAddress(t *testing.T) {
	r := startRelay(t)
	r.apply(entryFor("a", "127.0.0.2"), entryFor("b", "127.0.0.3"))
	for _, c := range [][2]string{{"a", "secret-b"}, {"nobody", "secret-a"}, {"a", ""}} {
		if _, err := allocate(t, "tcp", r.address(), c[0], c[1]); err == nil {
			t.Errorf("%q with %q got a relay address", c[0], c[1])
		}
	}
}

func TestPermissionForAnotherServerIsRefused(t *testing.T) {
	r := startRelay(t)
	r.apply(entryFor("a", "127.0.0.2"), entryFor("b", "127.0.0.3"))
	for _, network := range []string{"udp", "tcp"} {
		relayed, err := allocate(t, network, r.address(), "a", "secret-a")
		must(t, err)
		for peer, allowed := range map[string]bool{"127.0.0.2": true, "127.0.0.3": false, "127.0.0.4": false} {
			// The client asks for the permission before it sends the first packet.
			_, err := relayed.WriteTo([]byte("x"), &net.UDPAddr{IP: net.ParseIP(peer), Port: 9})
			if (err == nil) != allowed {
				t.Errorf("%s: permission for %s: %v", network, peer, err)
			}
		}
	}
}

func TestChannelsOfOneSocketAreLimited(t *testing.T) {
	sessions := newRegistry()
	sessions.apply([]sessionEntry{entryFor("a", "127.0.0.2")})
	o := &owners{sessions: sessions}
	client, peer := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 1}, net.IPv4(127, 0, 0, 2)
	o.created(client, "a")
	o.channels(client, maxChannelsPerSocket-1)
	if !o.mayReach(client, peer) {
		t.Error("refused below the limit")
	}
	o.channels(client, 1)
	if o.mayReach(client, peer) {
		t.Error("allowed at the limit")
	}
	o.channels(client, -1)
	if !o.mayReach(client, peer) {
		t.Error("refused after a channel ended")
	}
}

func TestLostServerEndsTheConnection(t *testing.T) {
	server := echoServer(t, "127.0.0.2")
	r := startRelay(t)
	for name, next := range map[string][]sessionEntry{
		"server gone":  {entryFor("a")},
		"session gone": {},
	} {
		r.apply(entryFor("a", "127.0.0.2"))
		relayed, err := allocate(t, "udp", r.address(), "a", "secret-a")
		must(t, err)
		if _, ok := exchange(relayed, server, "before"); !ok {
			t.Fatalf("%s: no answer before the change", name)
		}
		r.apply(next...)
		// The address comes back, as it does when Docker gives it to another container.
		r.apply(entryFor("a", "127.0.0.2"))
		if got, ok := exchange(relayed, server, "after"); ok {
			t.Errorf("%s: the old connection still works: %s", name, got)
		}
	}
}

func TestAddedServerKeepsTheConnection(t *testing.T) {
	first, second := echoServer(t, "127.0.0.2"), echoServer(t, "127.0.0.3")
	r := startRelay(t)
	r.apply(entryFor("a", "127.0.0.2"))
	relayed, err := allocate(t, "tcp", r.address(), "a", "secret-a")
	must(t, err)
	r.apply(entryFor("a", "127.0.0.2", "127.0.0.3"))
	for _, server := range []string{first, second} {
		if got, ok := exchange(relayed, server, "hello"); !ok {
			t.Errorf("%s did not answer: %s", server, got)
		}
	}
}

func TestListensOnlyBetweenTheFirstListAndTheEndOfStdin(t *testing.T) {
	r := startRelay(t)
	if c, err := net.Dial("tcp4", r.address()); err == nil {
		_ = c.Close()
		t.Error("the port was open before the first list")
	}
	r.apply()
	c, err := net.Dial("tcp4", r.address())
	must(t, err)
	_ = c.Close()
	must(t, r.stdin.Close())
	select {
	case err := <-r.ended:
		must(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("the relay outlived its list")
	}
}

func TestBadListDoesNotRepeatPasswords(t *testing.T) {
	err := run(strings.NewReader(`{"sessions":[{"password":"hunter2"`+"\n"), io.Discard, "3479")
	if err == nil || strings.Contains(err.Error(), "hunter2") {
		t.Errorf("unexpected error: %v", err)
	}
}

func TestPortMustStayOutsideTheMediaRange(t *testing.T) {
	for _, port := range []string{"", "80", "49152", "65535", "x"} {
		if err := run(strings.NewReader(""), io.Discard, port); err == nil {
			t.Errorf("port %q was accepted", port)
		}
	}
}

func TestStrangersAreBounded(t *testing.T) {
	inner, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	l := newClientListener(inner, 700*time.Millisecond, 2)
	defer l.Close()
	open := func() (net.Conn, net.Conn) {
		outside, err := net.Dial("tcp4", inner.Addr().String())
		must(t, err)
		inside, err := l.Accept()
		must(t, err)
		return outside, inside
	}
	isOpen := func(c net.Conn) bool {
		_ = c.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
		_, err := c.Read(make([]byte, 1))
		ne, ok := err.(net.Error)
		return ok && ne.Timeout()
	}
	browser, inside := open()
	l.signedIn(inside.RemoteAddr())
	first, _ := open()
	second, _ := open()
	third, _ := open()
	if isOpen(first) {
		t.Error("the oldest waiting connection was kept above the limit")
	}
	if !isOpen(second) || !isOpen(third) || !isOpen(browser) {
		t.Error("a connection inside the limit was closed")
	}
	time.Sleep(800 * time.Millisecond)
	if isOpen(second) || isOpen(third) {
		t.Error("a connection that never signed in stayed open")
	}
	if !isOpen(browser) {
		t.Error("the signed-in connection was closed")
	}
	fourth, _ := open()
	fifth, _ := open()
	l.signedOut(inside.RemoteAddr())
	if isOpen(fourth) || !isOpen(fifth) {
		t.Error("a client that signed out did not count against the limit")
	}
	time.Sleep(800 * time.Millisecond)
	if isOpen(browser) {
		t.Error("the connection outlived its relay address")
	}
}
