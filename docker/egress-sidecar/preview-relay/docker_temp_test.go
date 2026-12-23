//go:build docker

package main

import (
	"fmt"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

// TEMPORARY evidence for the pull request; removed before it is ready.
func TestDockerTempBefore(t *testing.T) {
	failed := 0
	for i := range 20 {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			w := newWorld(t)
			w.normalFirewall()
			w.normalList()
			var closed atomic.Int32
			for range 1000 {
				c, err := net.DialTimeout("tcp4", "127.0.0.1:"+relayPort, 3*time.Second)
				must(t, err)
				defer c.Close()
				go func() { _, _ = c.Read(make([]byte, 1)); closed.Add(1) }()
			}
			before := closed.Load()
			_, err := allocate(t, "tcp", "127.0.0.1:"+relayPort, "a", "secret-a")
			if err != nil {
				failed++
			}
			time.Sleep(300 * time.Millisecond)
			t.Logf("BEFORE closed-at-sign-in=%d closed-later=%d err=%v", before, closed.Load(), err)
		})
	}
	t.Logf("BEFORE failed %d of 20", failed)
}

func TestDockerTempAfter(t *testing.T) {
	for i := range 40 {
		t.Run(fmt.Sprint(i), TestDockerStrangersDoNotStopTheRelay)
	}
}
