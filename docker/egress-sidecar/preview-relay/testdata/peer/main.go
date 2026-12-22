// Command peer stands in for the containers around the relay in docker_test.go.
//
//	peer echo PORT...            answer on UDP and TCP with "NAME:" and the bytes received
//	peer probe NET ADDR:PORT [SOURCE]   print "answered ..." or "silent ..."
//	peer stun NET ADDR:PORT      the same with a STUN request, which any TURN server answers
//	peer forward PORT ADDR:PORT   pass TCP connections on
//	peer turn NET RELAY USER PASSWORD ADDR:PORT   the same, through the relay
package main

import (
	"fmt"
	"io"
	"net"
	"os"
	"time"

	"github.com/pion/logging"
	"github.com/pion/turn/v5"
)

func main() {
	switch os.Args[1] {
	case "echo":
		name := os.Getenv("PEER_NAME")
		for _, port := range os.Args[2:] {
			udp, err := net.ListenPacket("udp4", ":"+port)
			check(err)
			tcp, err := net.Listen("tcp4", ":"+port)
			check(err)
			go serveUDP(udp, name)
			go serveTCP(tcp, name)
		}
		fmt.Println("ready")
		select {}
	case "probe":
		probe(os.Args[2], os.Args[3], os.Args[4:], []byte("probe"))
	case "stun":
		// A Binding request: type, length 0, magic cookie, transaction id.
		probe(os.Args[2], os.Args[3], nil, append([]byte{0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42}, "123456789012"...))
	case "forward":
		forward(os.Args[2], os.Args[3])
	case "turn":
		throughRelay(os.Args[2], os.Args[3], os.Args[4], os.Args[5], os.Args[6])
	}
}

func check(err error) {
	if err != nil {
		fmt.Println(err)
		os.Exit(1)
	}
}

func serveUDP(c net.PacketConn, name string) {
	b := make([]byte, 2048)
	for {
		n, from, err := c.ReadFrom(b)
		if err != nil {
			return
		}
		fmt.Printf("got udp %s from %s\n", b[:n], from)
		_, _ = c.WriteTo([]byte(name+":"+string(b[:n])), from)
	}
}

func serveTCP(l net.Listener, name string) {
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		_, _ = c.Write([]byte(name + ":tcp"))
		_ = c.Close()
	}
}

func forward(port, target string) {
	l, err := net.Listen("tcp4", ":"+port)
	check(err)
	for {
		in, err := l.Accept()
		check(err)
		go func() {
			defer in.Close()
			out, err := net.Dial("tcp4", target)
			if err != nil {
				return
			}
			defer out.Close()
			go func() { _, _ = io.Copy(out, in); _ = out.Close() }()
			_, _ = io.Copy(in, out)
		}()
	}
}

func throughRelay(network, relay, user, password, target string) {
	var conn net.PacketConn
	if network == "tcp" {
		c, err := net.DialTimeout("tcp4", relay, 2*time.Second)
		if err != nil {
			fmt.Println("silent", err)
			return
		}
		conn = turn.NewSTUNConn(c)
	} else {
		c, err := net.ListenPacket("udp4", ":0")
		check(err)
		conn = c
	}
	client, err := turn.NewClient(&turn.ClientConfig{
		STUNServerAddr: relay, TURNServerAddr: relay, Conn: conn, RTO: 300 * time.Millisecond,
		Username: user, Password: password, LoggerFactory: logging.NewDefaultLoggerFactory(),
	})
	check(err)
	check(client.Listen())
	relayed, err := client.Allocate()
	if err != nil {
		fmt.Println("refused", err)
		return
	}
	addr, err := net.ResolveUDPAddr("udp4", target)
	check(err)
	_, _ = relayed.WriteTo([]byte("probe"), addr)
	_ = relayed.SetReadDeadline(time.Now().Add(1500 * time.Millisecond))
	b := make([]byte, 2048)
	n, _, err := relayed.ReadFrom(b)
	if err != nil {
		fmt.Println("silent", err)
		return
	}
	fmt.Println("answered", string(b[:n]))
}

func probe(network, target string, source []string, message []byte) {
	d := net.Dialer{Timeout: 2 * time.Second}
	if len(source) > 0 {
		a, err := net.ResolveUDPAddr(network, source[0])
		check(err)
		d.LocalAddr = a
	}
	c, err := d.Dial(network, target)
	if err != nil {
		fmt.Println("silent", err)
		return
	}
	if _, err := c.Write(message); err != nil {
		fmt.Println("silent", err)
		return
	}
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	b := make([]byte, 2048)
	n, err := c.Read(b)
	if err != nil {
		fmt.Println("silent", err)
		return
	}
	fmt.Println("answered", string(b[:n]))
}
