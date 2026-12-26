#!/usr/bin/env python3
"""The bridge of an app sandbox (change public-apps, design.md, D3).

An app sandbox has a network of its own with no route to the box, so traffic crosses it through two
Unix sockets in the run folder of the public app:

- Inbound: the bridge listens on the Unix socket `in.sock` and passes each connection on to the
  public app at 127.0.0.1:<app port>. The public app gate connects to `in.sock`.
- Outbound: the bridge listens on 127.0.0.1:<proxy port> and passes each connection on to the Unix
  socket `out.sock`, where the outbound proxy of the public app service listens.

Usage: public-app-bridge.py <in.sock> <app port> <proxy port> <out.sock>

The bridge runs inside the app sandbox as the Linux user of the public app. It holds no secret and
copies bytes only.
"""
import os
import socket
import sys
import threading

BUFFER = 65536
BACKLOG = 128


def copy(source, target, done):
    """Copy bytes until `source` ends, then end the write side of `target`."""
    try:
        while True:
            data = source.recv(BUFFER)
            if not data:
                break
            target.sendall(data)
    except OSError:
        pass
    try:
        target.shutdown(socket.SHUT_WR)
    except OSError:
        pass
    done.set()


def join(a, b):
    """Pass bytes both ways between two sockets, and close both when both ways have ended."""
    a_done = threading.Event()
    b_done = threading.Event()
    threading.Thread(target=copy, args=(a, b, a_done), daemon=True).start()
    threading.Thread(target=copy, args=(b, a, b_done), daemon=True).start()

    def close():
        a_done.wait()
        b_done.wait()
        for sock in (a, b):
            try:
                sock.close()
            except OSError:
                pass

    threading.Thread(target=close, daemon=True).start()


def serve(listener, dial):
    while True:
        try:
            client, _ = listener.accept()
        except OSError:
            return
        try:
            upstream = dial()
        except OSError:
            client.close()
            continue
        join(client, upstream)


def main():
    if len(sys.argv) != 5:
        sys.exit("usage: public-app-bridge.py <in.sock> <app port> <proxy port> <out.sock>")
    in_sock, app_port, proxy_port, out_sock = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]

    try:
        os.unlink(in_sock)
    except FileNotFoundError:
        pass
    inbound = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    inbound.bind(in_sock)
    os.chmod(in_sock, 0o600)
    inbound.listen(BACKLOG)

    outbound = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    outbound.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    outbound.bind(("127.0.0.1", proxy_port))
    outbound.listen(BACKLOG)

    def dial_app():
        sock = socket.create_connection(("127.0.0.1", app_port), timeout=10)
        # The timeout is for the connect only. A connection of a public app can be idle for a long time.
        sock.settimeout(None)
        return sock

    def dial_proxy():
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.connect(out_sock)
        return sock

    threading.Thread(target=serve, args=(outbound, dial_proxy), daemon=True).start()
    serve(inbound, dial_app)


if __name__ == "__main__":
    main()
