#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ai_proxy.py — 本地 OpenAI 兼容接口 CORS 转发代理（纯 Python 标准库，零依赖）

用途：
    部分大模型服务商（或公司网关）不允许浏览器网页直接跨域调用接口，浏览器会报 CORS / 网络错误。
    在本机运行本脚本后，浏览器请求 http://127.0.0.1:8787/v1/chat/completions，
    由本脚本在本机转发到真正的模型服务商接口。

最简用法（在 scripts 目录下运行）：
    python ai_proxy.py --upstream https://api.deepseek.com/v1 --key sk-你的Key
    python ai_proxy.py   # 默认转发到 https://api.deepseek.com/v1，不固定 Key，直接透传浏览器带来的 Key

然后在工具的「设置 → AI 接口」中选择「本地代理（防浏览器跨域）」预设：
    Base URL: http://127.0.0.1:8787/v1
    模型 Model: 与上游服务商一致的模型名（如 deepseek-chat）
    API Key: 若启动时传了 --key，这里随便填（例如 local）；若没传 --key，这里填你的真实 Key。

安全说明：
    - 默认只监听 127.0.0.1（本机回环地址），局域网其它设备无法访问。
    - 不会在命令行回显你的 Key；浏览器「仅本次会话有效」策略不受影响。
"""
import argparse
import http.server
import json
import socketserver
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


class ProxyHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "EnglishTrainerLocalProxy/1.0"

    def log_message(self, fmt, *args):
        # 日志不打印 Authorization 头与请求正文
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))
        sys.stderr.flush()

    def _send_cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With")
        self.send_header("Access-Control-Max-Age", "86400")

    def _send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        self._forward()

    def do_POST(self):
        self._forward()

    def _build_upstream_url(self):
        upstream = self.server.upstream.rstrip("/")
        path = self.path.split("?", 1)[0]
        query = ("?" + self.path.split("?", 1)[1]) if "?" in self.path else ""

        # 若前端请求的是 .../v1/chat/completions，而 upstream 已以 /v1（或自定义版本前缀）结尾，去掉重复的 /v1
        parsed_up = urllib.parse.urlparse(upstream)
        up_path = parsed_up.path.rstrip("/")
        if up_path and path.startswith("/v1/") and up_path.endswith("/v1"):
            path = path[len("/v1"):]
        elif up_path and path.startswith(up_path + "/"):
            # 前端直接拼了完整上游路径的情况，避免重复拼接
            path = path[len(up_path):]

        if not path.startswith("/"):
            path = "/" + path
        return upstream + path + query

    def _forward(self):
        upstream_url = self._build_upstream_url()
        content_length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(content_length) if content_length > 0 else None

        headers = {
            "Content-Type": self.headers.get("Content-Type") or "application/json",
            "Accept": "application/json",
        }
        # 优先使用启动参数指定的 --key；未指定时透传浏览器请求头中的 Authorization
        if self.server.api_key:
            headers["Authorization"] = "Bearer " + self.server.api_key
        elif self.headers.get("Authorization"):
            headers["Authorization"] = self.headers["Authorization"]

        req = urllib.request.Request(upstream_url, data=body, headers=headers, method=self.command)
        started = time.time()
        try:
            with urllib.request.urlopen(req, timeout=self.server.timeout) as resp:
                payload = resp.read()
                status = resp.status
                ctype = resp.headers.get("Content-Type") or "application/json; charset=utf-8"
        except urllib.error.HTTPError as e:
            payload = e.read()
            status = e.code
            ctype = e.headers.get("Content-Type") if e.headers else "application/json; charset=utf-8"
            if not ctype:
                ctype = "application/json; charset=utf-8"
        except Exception as e:
            self.log_message("upstream error: %s", e)
            self._send_json(502, {"error": {"message": "本地代理无法连接上游接口：%s" % e, "type": "proxy_upstream_error"}})
            return

        elapsed = time.time() - started
        self.log_message("%s %s -> %s (%.2fs, %d bytes)", self.command, self.path, status, elapsed, len(payload))
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    ap = argparse.ArgumentParser(description="英语训练器本地 OpenAI 兼容 CORS 代理（仅监听本机 127.0.0.1）")
    ap.add_argument("--upstream", default="https://api.deepseek.com/v1", help="上游 OpenAI 兼容根地址，默认 https://api.deepseek.com/v1")
    ap.add_argument("--key", default="", help="可选：固定使用的 API Key；不传则透传浏览器请求里的 Key")
    ap.add_argument("--port", type=int, default=8787, help="监听端口，默认 8787")
    ap.add_argument("--timeout", type=int, default=120, help="上游请求超时秒数，默认 120")
    args = ap.parse_args()

    parsed = urllib.parse.urlparse(args.upstream)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        print("错误：--upstream 必须是合法的 http/https 地址，例如 https://api.deepseek.com/v1")
        sys.exit(2)

    srv = ThreadingHTTPServer(("127.0.0.1", args.port), ProxyHandler)
    srv.upstream = args.upstream.rstrip("/")
    srv.api_key = args.key.strip()
    srv.timeout = args.timeout

    print("=" * 64)
    print("  英语训练器 · 本地 AI 转发代理已启动")
    print("  监听地址 : http://127.0.0.1:%d/v1" % args.port)
    print("  转发到   : %s" % srv.upstream)
    print("  鉴权方式 : %s" % ("使用 --key 指定的固定 Key" if srv.api_key else "透传浏览器带来的 API Key"))
    print("  停止代理 : 在本窗口按 Ctrl + C")
    print("=" * 64)
    sys.stdout.flush()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n正在停止本地代理…")
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
