import base64
import json
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

USER_ID = "638ce145-a77d-4c32-b798-cb398e881fc9"


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
payload = b64url(
    json.dumps(
        {
            "sub": USER_ID,
            "aud": "authenticated",
            "role": "authenticated",
            "email": "tester@example.com",
            "exp": int(time.time()) + 7200,
        }
    ).encode()
)
access_token = f"{header}.{payload}.c3ludGhldGlj"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"{self.command} {self.path} -> {fmt % args}", flush=True)

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def read_body(self):
        length = int(self.headers.get("content-length") or 0)
        if length:
            self.rfile.read(length)

    def reply(self, status, body=None):
        self.send_response(status)
        self.send_header("access-control-allow-origin", "*")
        self.send_header("access-control-allow-headers", "*")
        self.send_header("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
        if body is not None:
            raw = json.dumps(body).encode()
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        else:
            self.end_headers()

    def do_POST(self):
        self.read_body()
        if self.path.startswith("/auth/v1/otp"):
            self.reply(200, {})
        elif self.path.startswith("/auth/v1/token"):
            self.reply(
                200,
                {
                    "access_token": access_token,
                    "token_type": "bearer",
                    "expires_in": 3600,
                    "expires_at": int(time.time()) + 3600,
                    "refresh_token": "synthetic-refresh-token",
                    "user": {
                        "id": USER_ID,
                        "aud": "authenticated",
                        "role": "authenticated",
                        "email": "tester@example.com",
                        "email_confirmed_at": "2026-12-28T00:00:00Z",
                        "app_metadata": {"provider": "email", "providers": ["email"]},
                        "user_metadata": {},
                        "created_at": "2026-12-28T00:00:00Z",
                        "updated_at": "2026-12-28T00:00:00Z",
                    },
                },
            )
        elif self.path.startswith("/auth/v1/logout"):
            self.reply(204)
        else:
            self.reply(404, {"message": "synthetic mock has no route"})

    def do_GET(self):
        if self.path.startswith("/rest/v1/"):
            # Sync reads expect empty tables; returning 404 would raise a dev LogBox error toast
            # over the tab bar and block UI taps during the sign-out check.
            self.reply(200, [])
            return
        self.reply(404, {"message": "synthetic mock has no route"})


HTTPServer(("127.0.0.1", 55321), Handler).serve_forever()
