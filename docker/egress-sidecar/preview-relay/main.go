// Command preview-relay is the TURN relay for WebRTC in previews (docs/352-preview-webrtc).
//
// One process serves every session that marks a media server. ShipIt writes the list of
// sessions to stdin, one JSON document per line, and each one replaces the last. Nothing
// listens before the first list, and the process ends with stdin: a relay whose ShipIt is
// gone has no list to trust.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"
	"strconv"
	"time"

	"github.com/pion/logging"
	"github.com/pion/turn/v5"
)

const (
	realm = "shipit"

	// The firewall opens only this range on the session networks (relay-firewall.sh).
	mediaPortMin = 49152
	mediaPortMax = 65535

	signInTimeout        = 10 * time.Second
	maxWaitingClients    = 256
	maxSocketsPerSession = 500
	maxChannelsPerSocket = 100

	maxListBytes = 4 << 20
)

type sessionList struct {
	Rev      int64          `json:"rev"`
	Sessions []sessionEntry `json:"sessions"`
}

type sessionEntry struct {
	ID       string `json:"id"`
	Password string `json:"password"`
	// The relay's own address on the session's network; it names the interface.
	RelayAddress netip.Addr `json:"relayAddress"`
	// The addresses of the session's marked services.
	Servers []netip.Addr `json:"servers"`
}

func main() {
	log.SetFlags(0)
	if err := run(os.Stdin, os.Stdout, os.Getenv("PREVIEW_RELAY_PORT")); err != nil {
		log.Fatalf("[preview-relay] %v", err)
	}
}

func run(in io.Reader, out io.Writer, portText string) error {
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1024 || port >= mediaPortMin {
		return fmt.Errorf("PREVIEW_RELAY_PORT must be from 1024 to %d, got %q", mediaPortMin-1, portText)
	}
	sessions := newRegistry()
	var server *turn.Server
	defer func() {
		if server != nil {
			_ = server.Close()
		}
	}()

	lines := bufio.NewScanner(in)
	lines.Buffer(make([]byte, 0, 64<<10), maxListBytes)
	for lines.Scan() {
		if len(lines.Bytes()) == 0 {
			continue
		}
		var list sessionList
		if err := json.Unmarshal(lines.Bytes(), &list); err != nil {
			// The text can hold passwords, so it is not repeated.
			return errors.New("the session list is not valid JSON")
		}
		sessions.apply(list.Sessions)
		if server == nil {
			if server, err = listen(port, sessions); err != nil {
				return err
			}
		}
		fmt.Fprintf(out, "applied %d\n", list.Rev)
	}
	return lines.Err()
}

func listen(port int, sessions *registry) (*turn.Server, error) {
	address := net.JoinHostPort("0.0.0.0", strconv.Itoa(port))
	udp, err := net.ListenPacket("udp4", address)
	if err != nil {
		return nil, err
	}
	tcp, err := net.Listen("tcp4", address)
	if err != nil {
		_ = udp.Close()
		return nil, err
	}
	clients := newClientListener(tcp, signInTimeout, maxWaitingClients)
	// A UDP and a TCP client can have the same address and port.
	overUDP, overTCP := &owners{sessions: sessions}, &owners{sessions: sessions}
	ownersOf := func(client net.Addr) *owners {
		if _, ok := client.(*net.TCPAddr); ok {
			return overTCP
		}
		return overUDP
	}
	quiet := logging.NewDefaultLoggerFactory()
	// A stranger could fill the log through the library's own messages.
	quiet.DefaultLogLevel = logging.LogLevelDisabled
	quiet.ScopeLevels = map[string]logging.LogLevel{}

	return turn.NewServer(turn.ServerConfig{
		Realm:         realm,
		LoggerFactory: quiet,
		AuthHandler: func(ra *turn.RequestAttributes) (string, []byte, bool) {
			password, ok := sessions.password(ra.Username)
			if !ok {
				return "", nil, false
			}
			return ra.Username, turn.GenerateAuthKey(ra.Username, ra.Realm, password), true
		},
		EventHandler: turn.EventHandler{
			OnAllocationCreated: func(src, _ net.Addr, _, id, _ string, _ net.Addr, _ int) {
				ownersOf(src).created(src, id)
				clients.signedIn(src)
			},
			OnAllocationDeleted: func(src, _ net.Addr, _, _, _ string) {
				ownersOf(src).deleted(src)
				clients.signedOut(src)
			},
			OnChannelCreated: func(src, _ net.Addr, _, _, _ string, _, _ net.Addr, _ uint16) { ownersOf(src).channels(src, 1) },
			OnChannelDeleted: func(src, _ net.Addr, _, _, _ string, _, _ net.Addr, _ uint16) { ownersOf(src).channels(src, -1) },
		},
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn: vitalConn{udp}, RelayAddressGenerator: sessions, PermissionHandler: overUDP.mayReach,
		}},
		ListenerConfigs: []turn.ListenerConfig{{
			Listener: clients, RelayAddressGenerator: sessions, PermissionHandler: overTCP.mayReach,
		}},
	})
}

// The library leaves its read loop for good on any error, so a lost socket ends the
// process instead: ShipIt then starts a new relay.
type vitalConn struct{ net.PacketConn }

func (c vitalConn) ReadFrom(b []byte) (int, net.Addr, error) {
	n, addr, err := c.PacketConn.ReadFrom(b)
	if err != nil && !errors.Is(err, net.ErrClosed) {
		log.Fatalf("[preview-relay] the UDP port failed: %v", err)
	}
	return n, addr, err
}
