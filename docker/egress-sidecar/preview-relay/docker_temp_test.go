//go:build docker

package main

import (
	"fmt"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TEMPORARY evidence for the pull request; removed before it is ready.
// It fails on purpose: only the log of a failed step is shown in full.
func TestDockerTempEvidence(t *testing.T) {
	var lines []string
	failed, passed := 0, 0
	for i := range 30 {
		t.Run(fmt.Sprint("before-", i), func(t *testing.T) {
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
			lines = append(lines, fmt.Sprintf("closed-at-sign-in=%d closed-later=%d err=%v", before, closed.Load(), err))
		})
	}
	for i := range 40 {
		if t.Run(fmt.Sprint("after-", i), TestDockerStrangersDoNotStopTheRelay) {
			passed++
		}
	}
	t.Fatalf("EVIDENCE before: %d of 30 failed; after: %d of 40 passed\n%s", failed, passed, strings.Join(lines, "\n"))
}
