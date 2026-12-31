"""本地代理桥 — 给 Chrome 提供免认证的本地代理入口, 上游认证在此注入。

Chrome 的 --proxy-server 不支持账密认证, DrissionPage set_proxy 同样不支持。
桥监听 127.0.0.1 随机端口, Chrome 连桥, 桥再连上游 http/socks5 代理并带认证。
支持 CONNECT (HTTPS) 与普通 HTTP 绝对 URI 请求。
"""
from __future__ import annotations

import base64
import logging
import select
import socket
import struct
import threading
from urllib.parse import unquote, urlparse

logger = logging.getLogger(__name__)


class ProxyBridge:
    def __init__(self, upstream_url: str):
        self.upstream = urlparse(upstream_url)
        self._server: socket.socket | None = None
        self._thread: threading.Thread | None = None
        self.port: int | None = None

    def start(self) -> int:
        self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(128)
        self.port = self._server.getsockname()[1]
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()
        logger.info("[proxy-bridge] listening 127.0.0.1:%s -> %s://%s:%s",
                    self.port, self.upstream.scheme, self.upstream.hostname, self.upstream.port)
        return self.port

    def stop(self) -> None:
        if self._server:
            try:
                self._server.close()
            except OSError:
                pass
            self._server = None

    def _serve(self) -> None:
        while self._server:
            try:
                client, _ = self._server.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    # ── 上游连接 ──

    def _connect_upstream(self, target_host: str, target_port: int) -> socket.socket:
        up = self.upstream
        sock = socket.create_connection((up.hostname, up.port), timeout=30)
        if up.scheme in ("socks5", "socks5h"):
            self._socks5_handshake(sock, target_host, target_port)
        else:  # http / https 上游代理走 CONNECT
            lines = [
                f"CONNECT {target_host}:{target_port} HTTP/1.1",
                f"Host: {target_host}:{target_port}",
            ]
            if up.username:
                cred = f"{unquote(up.username)}:{unquote(up.password or '')}"
                lines.append("Proxy-Authorization: Basic " + base64.b64encode(cred.encode()).decode())
            lines.append("Proxy-Connection: Keep-Alive")
            sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
            resp = self._read_until(sock, b"\r\n\r\n")
            if b" 200" not in resp.split(b"\r\n")[0]:
                sock.close()
                raise ConnectionError(f"上游代理 CONNECT 失败: {resp.splitlines()[0]!r}")
        return sock

    def _socks5_handshake(self, sock: socket.socket, target_host: str, target_port: int) -> None:
        up = self.upstream
        if up.username:
            sock.sendall(b"\x05\x02\x00\x02")
        else:
            sock.sendall(b"\x05\x01\x00")
        ver, method = self._recv_exact(sock, 2)
        if ver != 5 or method == 0xFF:
            raise ConnectionError("SOCKS5 握手失败")
        if method == 2:
            user = unquote(up.username or "").encode()
            pwd = unquote(up.password or "").encode()
            sock.sendall(b"\x01" + bytes([len(user)]) + user + bytes([len(pwd)]) + pwd)
            _, status = self._recv_exact(sock, 2)
            if status != 0:
                raise ConnectionError("SOCKS5 认证失败")
        host_bytes = target_host.encode()
        try:
            addr = socket.inet_aton(target_host)
            req = b"\x05\x01\x00\x01" + addr
        except OSError:
            req = b"\x05\x01\x00\x03" + bytes([len(host_bytes)]) + host_bytes
        req += struct.pack(">H", target_port)
        sock.sendall(req)
        head = self._recv_exact(sock, 4)
        if head[1] != 0:
            raise ConnectionError(f"SOCKS5 连接失败 rep={head[1]}")
        atyp = head[3]
        if atyp == 1:
            self._recv_exact(sock, 4)
        elif atyp == 3:
            self._recv_exact(sock, self._recv_exact(sock, 1)[0])
        elif atyp == 4:
            self._recv_exact(sock, 16)
        self._recv_exact(sock, 2)

    @staticmethod
    def _recv_exact(sock: socket.socket, n: int) -> bytes:
        data = b""
        while len(data) < n:
            chunk = sock.recv(n - len(data))
            if not chunk:
                raise ConnectionError("连接已关闭")
            data += chunk
        return data

    @staticmethod
    def _read_until(sock: socket.socket, marker: bytes, limit: int = 65536) -> bytes:
        data = b""
        while marker not in data and len(data) < limit:
            chunk = sock.recv(4096)
            if not chunk:
                break
            data += chunk
        return data

    # ── 客户端处理 ──

    def _handle(self, client: socket.socket) -> None:
        upstream: socket.socket | None = None
        try:
            client.settimeout(60)
            header = self._read_until(client, b"\r\n\r\n")
            if not header:
                return
            head, _, rest = header.partition(b"\r\n\r\n")
            request_line = head.split(b"\r\n")[0].decode(errors="replace")
            parts = request_line.split(" ")
            if len(parts) < 2:
                return
            method, target = parts[0].upper(), parts[1]

            if method == "CONNECT":
                host, _, port_s = target.rpartition(":")
                upstream = self._connect_upstream(host, int(port_s or 443))
                client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                if rest:
                    upstream.sendall(rest)
            else:
                # 普通 HTTP: 绝对 URI
                parsed = urlparse(target)
                host = parsed.hostname or ""
                port = parsed.port or 80
                if self.upstream.scheme in ("socks5", "socks5h"):
                    upstream = self._connect_upstream(host, port)
                    path = parsed.path or "/"
                    if parsed.query:
                        path += "?" + parsed.query
                    lines = head.decode(errors="replace").split("\r\n")
                    lines[0] = f"{method} {path} HTTP/1.1"
                    upstream.sendall(("\r\n".join(lines) + "\r\n\r\n").encode() + rest)
                else:
                    # HTTP 上游代理: 原样转发并注入认证头
                    up = self.upstream
                    upstream = socket.create_connection((up.hostname, up.port), timeout=30)
                    lines = head.decode(errors="replace").split("\r\n")
                    if up.username:
                        cred = f"{unquote(up.username)}:{unquote(up.password or '')}"
                        lines.append("Proxy-Authorization: Basic " + base64.b64encode(cred.encode()).decode())
                    upstream.sendall(("\r\n".join(lines) + "\r\n\r\n").encode() + rest)
            self._relay(client, upstream)
        except Exception as e:
            logger.debug("[proxy-bridge] 连接处理失败: %s", e)
            try:
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
            except OSError:
                pass
        finally:
            for s in (client, upstream):
                if s:
                    try:
                        s.close()
                    except OSError:
                        pass

    @staticmethod
    def _relay(a: socket.socket, b: socket.socket) -> None:
        a.setblocking(False)
        b.setblocking(False)
        socks = [a, b]
        while True:
            try:
                readable, _, _ = select.select(socks, [], [], 120)
            except (OSError, ValueError):
                return
            if not readable:
                return
            for s in readable:
                try:
                    data = s.recv(65536)
                except OSError:
                    return
                if not data:
                    return
                other = b if s is a else a
                try:
                    other.sendall(data)
                except OSError:
                    return
