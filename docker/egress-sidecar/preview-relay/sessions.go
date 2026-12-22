package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/pion/turn/v5"
	"golang.org/x/sys/unix"
)

var (
	errNoSession  = errors.New("no such session")
	errTooMany    = errors.New("the session has too many relay addresses")
	errNoTCP      = errors.New("the relay carries UDP to the media server only")
	errPortRange  = errors.New("the requested port is outside the media range")
	errNoFreePort = errors.New("no free media port")
)

// registry holds the sessions and gives each client a media socket in its own session's
// network. It is the library's RelayAddressGenerator.
type registry struct {
	mu       sync.RWMutex
	sessions map[string]*session
	listenOn func(relayAddress netip.Addr, port int) (net.PacketConn, error)
}

type session struct {
	password     string
	relayAddress netip.Addr

	mu      sync.RWMutex
	servers map[netip.Addr]bool
	sockets map[*mediaSocket]struct{}
	closed  bool
}

func newRegistry() *registry {
	return &registry{sessions: map[string]*session{}, listenOn: listenOnInterface}
}

func (r *registry) password(id string) (string, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	s, ok := r.sessions[id]
	if !ok {
		return "", false
	}
	return s.password, true
}

// apply replaces the list. A session that is gone, moved, has a new password or lost a
// media server loses its connections; one that only gained a server keeps them.
func (r *registry) apply(entries []sessionEntry) {
	r.mu.Lock()
	defer r.mu.Unlock()
	next := make(map[string]*session, len(entries))
	for _, e := range entries {
		if e.ID == "" || e.Password == "" || !e.RelayAddress.Is4() {
			log.Printf("[preview-relay] left out an incomplete entry for session %q", e.ID)
			continue
		}
		servers := make(map[netip.Addr]bool, len(e.Servers))
		for _, a := range e.Servers {
			servers[a] = true
		}
		if old := r.sessions[e.ID]; old != nil && old.continues(e, servers) {
			next[e.ID] = old
			continue
		}
		next[e.ID] = &session{
			password: e.Password, relayAddress: e.RelayAddress,
			servers: servers, sockets: map[*mediaSocket]struct{}{},
		}
	}
	for id, old := range r.sessions {
		if next[id] != old {
			old.end()
		}
	}
	r.sessions = next
}

func (s *session) continues(e sessionEntry, servers map[netip.Addr]bool) bool {
	if s.password != e.Password || s.relayAddress != e.RelayAddress {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for a := range s.servers {
		if !servers[a] {
			return false
		}
	}
	s.servers = servers
	return true
}

func (s *session) end() {
	s.mu.Lock()
	s.closed = true
	s.servers = nil
	sockets := s.sockets
	s.sockets = nil
	s.mu.Unlock()
	for m := range sockets {
		_ = m.PacketConn.Close()
	}
}

func (s *session) allows(addr net.Addr) bool {
	udp, ok := addr.(*net.UDPAddr)
	return ok && s.allowsIP(udp.AddrPort().Addr())
}

func (s *session) allowsIP(ip netip.Addr) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.servers[ip.Unmap()]
}

// owners remembers whose each relay address is, because the library asks about a permission with
// the client's address only. A permission is refused before the library stores it.
type owners struct {
	sessions *registry
	byClient sync.Map // client address to *owned
}

type owned struct {
	session  string
	channels atomic.Int32
}

func (o *owners) created(client net.Addr, id string) {
	o.byClient.Store(client.String(), &owned{session: id})
}
func (o *owners) deleted(client net.Addr) { o.byClient.Delete(client.String()) }

// The library keeps a channel per server port and has no limit for them.
func (o *owners) channels(client net.Addr, change int32) {
	if v, ok := o.byClient.Load(client.String()); ok {
		v.(*owned).channels.Add(change)
	}
}

func (o *owners) mayReach(client net.Addr, peer net.IP) bool {
	v, ok := o.byClient.Load(client.String())
	if !ok || v.(*owned).channels.Load() >= maxChannelsPerSocket {
		return false
	}
	ip, ok := netip.AddrFromSlice(peer)
	o.sessions.mu.RLock()
	s := o.sessions.sessions[v.(*owned).session]
	o.sessions.mu.RUnlock()
	return ok && s != nil && s.allowsIP(ip)
}

func (r *registry) Validate() error { return nil }

func (r *registry) AllocatePacketConn(c turn.AllocateListenerConfig) (net.PacketConn, net.Addr, error) {
	r.mu.RLock()
	s := r.sessions[c.UserID]
	r.mu.RUnlock()
	if s == nil {
		return nil, nil, errNoSession
	}
	conn, err := r.openMediaPort(s.relayAddress, c.RequestedPort)
	if err != nil {
		log.Printf("[preview-relay] no media socket for session %s: %v", c.UserID, err)
		return nil, nil, err
	}
	m := &mediaSocket{PacketConn: conn, session: s, id: c.UserID}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		_ = conn.Close()
		return nil, nil, errNoSession
	}
	if len(s.sockets) >= maxSocketsPerSession {
		_ = conn.Close()
		return nil, nil, errTooMany
	}
	s.sockets[m] = struct{}{}
	return m, conn.LocalAddr(), nil
}

func (r *registry) openMediaPort(address netip.Addr, requested int) (net.PacketConn, error) {
	if requested != 0 {
		if requested < mediaPortMin || requested > mediaPortMax {
			return nil, errPortRange
		}
		return r.listenOn(address, requested)
	}
	for range 20 {
		port := mediaPortMin + rand.IntN(mediaPortMax-mediaPortMin+1)
		conn, err := r.listenOn(address, port)
		if err == nil || !errors.Is(err, syscall.EADDRINUSE) {
			return conn, err
		}
	}
	return nil, errNoFreePort
}

func (r *registry) AllocateListener(turn.AllocateListenerConfig) (net.Listener, net.Addr, error) {
	return nil, nil, errNoTCP
}

func (r *registry) AllocateConn(turn.AllocateConnConfig) (net.Conn, error) { return nil, errNoTCP }

// mediaSocket passes packets only between the client and its session's media servers.
type mediaSocket struct {
	net.PacketConn
	session  *session
	id       string
	reported sync.Once
}

func (m *mediaSocket) WriteTo(b []byte, addr net.Addr) (int, error) {
	if !m.session.allows(addr) {
		m.reported.Do(func() { log.Printf("[preview-relay] refused a packet of session %s to %v", m.id, addr) })
		return len(b), nil
	}
	return m.PacketConn.WriteTo(b, addr)
}

func (m *mediaSocket) ReadFrom(b []byte) (int, net.Addr, error) {
	for {
		n, addr, err := m.PacketConn.ReadFrom(b)
		if err != nil || m.session.allows(addr) {
			return n, addr, err
		}
	}
}

func (m *mediaSocket) Close() error {
	m.session.mu.Lock()
	delete(m.session.sockets, m)
	m.session.mu.Unlock()
	return m.PacketConn.Close()
}

// listenOnInterface ties the socket to the interface that holds the address, so the kernel
// keeps its packets on that session's network whatever the list says.
func listenOnInterface(address netip.Addr, port int) (net.PacketConn, error) {
	name, err := interfaceOf(address)
	if err != nil {
		return nil, err
	}
	lc := net.ListenConfig{Control: func(_, _ string, raw syscall.RawConn) error {
		var bindErr error
		if err := raw.Control(func(fd uintptr) {
			bindErr = unix.SetsockoptString(int(fd), unix.SOL_SOCKET, unix.SO_BINDTODEVICE, name)
		}); err != nil {
			return err
		}
		return bindErr
	}}
	return lc.ListenPacket(context.Background(), "udp4", netip.AddrPortFrom(address, uint16(port)).String())
}

func interfaceOf(address netip.Addr) (string, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", err
	}
	for _, i := range interfaces {
		addrs, err := i.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok {
				if ip, ok := netip.AddrFromSlice(n.IP); ok && ip.Unmap() == address {
					return i.Name, nil
				}
			}
		}
	}
	return "", fmt.Errorf("no interface has the address %s", address)
}
