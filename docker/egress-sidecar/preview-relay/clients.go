package main

import (
	"container/list"
	"errors"
	"net"
	"sync"
	"time"
)

// clientListener bounds what a stranger can hold: a TCP connection without a relay address
// is closed after a while, and only a fixed number of them stay open. When that number is
// reached the oldest one goes, so a stranger cannot keep a session's browser out.
type clientListener struct {
	net.Listener
	timeout    time.Duration
	maxWaiting int

	mu      sync.Mutex
	clients map[string]*client
	waiting *list.List // oldest first
}

type client struct {
	net.Conn
	owner *clientListener
	key   string
	place *list.Element
	timer *time.Timer
}

func newClientListener(l net.Listener, timeout time.Duration, maxWaiting int) *clientListener {
	return &clientListener{
		Listener: l, timeout: timeout, maxWaiting: maxWaiting,
		clients: map[string]*client{}, waiting: list.New(),
	}
}

func (l *clientListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err == nil {
			return l.add(conn), nil
		}
		if errors.Is(err, net.ErrClosed) {
			return nil, err
		}
		// The library stops accepting for good on an error, and running out of files passes.
		time.Sleep(50 * time.Millisecond)
	}
}

func (l *clientListener) add(conn net.Conn) *client {
	c := &client{Conn: conn, owner: l, key: conn.RemoteAddr().String()}
	l.mu.Lock()
	l.clients[c.key] = c
	l.wait(c)
	var oldest *client
	if l.waiting.Len() > l.maxWaiting {
		oldest, _ = l.waiting.Front().Value.(*client)
	}
	l.mu.Unlock()
	if oldest != nil {
		_ = oldest.Close()
	}
	return c
}

// wait needs l.mu.
func (l *clientListener) wait(c *client) {
	c.place = l.waiting.PushBack(c)
	c.timer = time.AfterFunc(l.timeout, func() { _ = c.Close() })
}

// stopWaiting needs l.mu.
func (l *clientListener) stopWaiting(c *client) {
	if c.place != nil {
		l.waiting.Remove(c.place)
		c.place = nil
		c.timer.Stop()
	}
}

func (l *clientListener) signedIn(addr net.Addr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if c := l.find(addr); c != nil {
		l.stopWaiting(c)
	}
}

func (l *clientListener) signedOut(addr net.Addr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if c := l.find(addr); c != nil && c.place == nil {
		l.wait(c)
	}
}

// find needs l.mu. A UDP client can have the same address and port as a TCP one.
func (l *clientListener) find(addr net.Addr) *client {
	if _, ok := addr.(*net.TCPAddr); !ok {
		return nil
	}
	return l.clients[addr.String()]
}

func (c *client) Close() error {
	l := c.owner
	l.mu.Lock()
	if l.clients[c.key] == c {
		delete(l.clients, c.key)
	}
	l.stopWaiting(c)
	l.mu.Unlock()
	return c.Conn.Close()
}
