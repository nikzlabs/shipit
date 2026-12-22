// Command peer stands in for the containers around the relay in docker_test.go.
//
//	peer echo PORT...            answer on UDP and TCP with "NAME:" and the bytes received
//	peer probe NET ADDR:PORT [SOURCE]   print "answered ..." or "silent ..."
package main

import (
	"fmt"
	"net"
	"os"
	"time"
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
		probe(os.Args[2], os.Args[3], os.Args[4:])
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

func probe(network, target string, source []string) {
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
	if network == "udp4" {
		if _, err := c.Write([]byte("probe")); err != nil {
			fmt.Println("silent", err)
			return
		}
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
