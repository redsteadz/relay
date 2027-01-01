#!/usr/bin/env python3
"""A synthetic Jev / OpenAI-compatible model endpoint for emulator checks.

Serves both protocols Relay's device semantic path speaks, with the behaviour chosen by a small
control file so one server process can switch between the scenarios a test needs:

  decision engine (system-one):  POST /v1/systemone
  chat model (OpenAI-compatible): POST /v1/chat/completions

Control file:
  {"mode": "match", "expect_key": "fake-jev-key"}
  {"mode": "nomatch"}
  {"mode": "not-sure"}          low confidence, so Relay should file nothing
  {"mode": "reject"}            401, as the hosted endpoint does for a wrong key
  {"mode": "no-credit"}         402, as OpenRouter and Jev answer when the account is out of credit
  {"mode": "timeout", "hold_seconds": 100}
  {"mode": "invalid"}           200 with a body that is not a decision
  {"mode": "rate-limit"}        429
  {"mode": "not-found"}         404, wrong address or model name
  {"mode": "redirect", "redirect_to": "http://127.0.0.1:18081/v1/systemone"}
                                307 pointing at another http address; Relay must refuse it and the
                                second server must receive nothing

`question_modes` overrides the mode per rule wording, matched as a substring of the question Relay
sends (the system-one `instructions` or the chat user question), so one server can answer an unsure
first rule and a matching second rule:

  {"mode": "match",
   "question_modes": [
     {"contains": "travel refund", "mode": "not-sure"},
     {"contains": "urgent parcel", "mode": "match"}
   ]}

Every request is appended to a JSONL log: time, path, authorization presence and a short key hash,
mode used, effective question, status, and the parsed request body. That log is the evidence for
what the app sent, in what order, and to which host.

Synthetic only: it is bound to loopback and reached from the emulator through `adb reverse`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

QUESTION_KEY = "relayFilterMatch"

DEFAULT_CONTROL: dict[str, Any] = {"mode": "match"}


def load_control(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return raw
    except Exception:
        pass
    return dict(DEFAULT_CONTROL)


def key_fingerprint(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]


def protocol_for(path: str) -> str:
    """Which wire shape the request asked for, from the route the app appended."""
    if path.rstrip("/").endswith("/chat/completions"):
        return "chat"
    if path.rstrip("/").endswith("/systemone"):
        return "system-one"
    return "unknown"


def extract_question(parsed_body: Any, protocol: str) -> str | None:
    """The rule question in either wire shape, for per-rule answers and log evidence."""
    if not isinstance(parsed_body, dict):
        return None
    if protocol == "chat":
        messages = parsed_body.get("messages")
        if not isinstance(messages, list):
            return None
        for message in messages:
            if not isinstance(message, dict) or message.get("role") != "user":
                continue
            content = message.get("content")
            if not isinstance(content, str):
                return None
            try:
                user = json.loads(content)
            except Exception:
                return None
            question = user.get("question") if isinstance(user, dict) else None
            return question if isinstance(question, str) else None
        return None
    questions = parsed_body.get("questions")
    if isinstance(questions, dict):
        entry = questions.get(QUESTION_KEY)
        if isinstance(entry, dict) and isinstance(entry.get("instructions"), str):
            return entry["instructions"]
    return None


def resolve_mode(
    base_mode: str, control: dict[str, Any], question: str | None
) -> tuple[str, dict[str, Any]]:
    """Apply a per-question override when the request wording names one."""
    entries = control.get("question_modes")
    if question is None or not isinstance(entries, list):
        return base_mode, control
    lowered = question.casefold()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        needle = entry.get("contains")
        if not isinstance(needle, str) or not needle or needle.casefold() not in lowered:
            continue
        merged = dict(control)
        for key in ("mode", "noul", "confidence", "decision", "delay_ms"):
            if key in entry:
                merged[key] = entry[key]
        return str(merged.get("mode", base_mode)), merged
    return base_mode, control


def system_one_reply(mode: str, control: dict[str, Any]) -> dict[str, Any]:
    if "noul" in control and isinstance(control["noul"], (int, float)):
        noul = float(control["noul"])
    elif mode == "match":
        noul = 0.97
    elif mode == "nomatch":
        noul = 0.03
    elif mode == "not-sure":
        noul = 0.55
    else:
        noul = 0.97
    confidence = control.get("confidence")
    if not isinstance(confidence, (int, float)):
        confidence = abs(noul - 0.5) * 2
        if mode == "not-sure":
            confidence = 0.55
    answer: dict[str, Any] = {"noul": noul}
    if mode in ("match", "nomatch", "not-sure") or "confidence" in control:
        answer["confidence"] = round(float(confidence), 4)
    return {"answers": {QUESTION_KEY: answer}}


def chat_reply(mode: str, control: dict[str, Any]) -> dict[str, Any]:
    if mode == "nomatch":
        decision = "no-match"
        confidence = 0.97
    elif mode == "not-sure":
        decision = "match"
        confidence = 0.55
    else:
        decision = "match"
        confidence = 0.97
    if isinstance(control.get("decision"), str):
        decision = str(control["decision"])
    if isinstance(control.get("confidence"), (int, float)):
        confidence = float(control["confidence"])
    evaluation = {
        "decision": decision,
        "confidence": round(confidence, 4),
        "rationale": "The synthetic message satisfies the synthetic question."
        if decision == "match"
        else "The synthetic message does not satisfy the synthetic question.",
    }
    return {
        "id": "chatcmpl-fake-jev",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": str(control.get("reply_model", "fake-model")),
        "choices": [
            {
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": json.dumps(evaluation, separators=(",", ":")),
                },
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "FakeJev/1.1"
    protocol_version = "HTTP/1.1"

    # Set by main().
    control_path: Path = Path("/dev/null")
    log_path: Path = Path("/dev/null")
    log_lock = threading.Lock()

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Quiet by default; the structured log below is the evidence.
        return

    def _record(self, entry: dict[str, Any]) -> None:
        line = json.dumps(entry, sort_keys=True)
        with Handler.log_lock:
            with Handler.log_path.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self) -> None:  # noqa: N802
        self._send_json(
            200, {"ok": True, "service": "fake-jev", "question": QUESTION_KEY}
        )

    def do_POST(self) -> None:  # noqa: N802
        started = time.time()
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            parsed_body: Any = json.loads(raw.decode("utf-8")) if raw else None
        except Exception:
            parsed_body = None

        control = load_control(self.control_path)
        base_mode = str(control.get("mode", "match"))
        protocol = protocol_for(self.path)
        question = extract_question(parsed_body, protocol)
        mode, control = resolve_mode(base_mode, control, question)
        delay_ms = int(control.get("delay_ms", 0) or 0)
        authorization = self.headers.get("Authorization") or ""
        bearer = authorization[7:] if authorization.lower().startswith("bearer ") else ""
        expected_key = control.get("expect_key")
        key_ok = True
        if expected_key:
            key_ok = authorization == f"Bearer {expected_key}"

        body_shape: dict[str, Any] = {}
        if isinstance(parsed_body, dict):
            body_shape = {
                "has_messages": "messages" in parsed_body,
                "has_state": "state" in parsed_body,
                "model": parsed_body.get("model"),
            }

        base = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(started)),
            "ts_ms": int(started * 1000),
            "method": self.command,
            "path": self.path,
            "protocol": protocol,
            "has_authorization": bool(authorization),
            "key_fingerprint": key_fingerprint(bearer) if bearer else None,
            "key_matches": key_ok if expected_key else None,
            "mode": mode,
            "base_mode": base_mode,
            "question": question,
            "body_shape": body_shape,
            "body": parsed_body,
        }

        if mode == "redirect":
            target = control.get("redirect_to")
            if not isinstance(target, str) or not target:
                target = "http://127.0.0.1:18081/v1/systemone"
            self._record({**base, "status": 307, "redirect_to": target})
            try:
                self.send_response(307)
                self.send_header("Location", target)
                self.send_header("Content-Length", "0")
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError):
                pass
            return

        if mode == "timeout":
            # Hold the request open well past the app's 8 s timeout, then close without a decision.
            hold = float(control.get("hold_seconds", 100))
            self._record({**base, "status": "held", "hold_seconds": hold})
            stop_at = time.time() + hold
            while time.time() < stop_at:
                time.sleep(0.5)
            try:
                self.close_connection = True
            except Exception:
                pass
            return

        if delay_ms > 0:
            time.sleep(delay_ms / 1000.0)

        if mode == "no-credit":
            self._record({**base, "status": 402})
            self._send_json(
                402,
                {
                    "code": 402,
                    "message": "Insufficient credits",
                    "error": {
                        "message": "Insufficient credits. Add more using https://openrouter.ai/settings/credits",
                        "code": 402,
                    },
                },
            )
            return

        if mode == "rate-limit":
            self._record({**base, "status": 429})
            self._send_json(
                429,
                {
                    "code": 429,
                    "message": "Rate limit exceeded",
                    "error": {"message": "Rate limit exceeded", "code": 429},
                },
            )
            return

        if mode == "not-found":
            self._record({**base, "status": 404})
            self._send_json(
                404,
                {
                    "code": 404,
                    "message": "No endpoints found for this model",
                    "error": {"message": "No endpoints found for this model", "code": 404},
                },
            )
            return

        if mode in ("reject", "forbidden") or not key_ok:
            status = 403 if mode == "forbidden" else 401
            self._record({**base, "status": status})
            self._send_json(
                status,
                {
                    "code": -1,
                    "message": "Please sign in to use the playground.",
                    "error": {"message": "Invalid API key", "code": 401},
                },
            )
            return

        if mode == "invalid":
            self._record({**base, "status": 200, "kind": "invalid"})
            if protocol == "chat":
                self._send_json(
                    200,
                    {
                        "choices": [
                            {
                                "message": {"role": "assistant", "content": "not json"},
                                "finish_reason": "stop",
                            }
                        ]
                    },
                )
            else:
                self._send_json(200, {"answers": {"otherQuestion": {"noul": 0.9}}})
            return

        if protocol == "chat":
            reply = chat_reply(mode, control)
        else:
            reply = system_one_reply(mode, control)
        self._record({**base, "status": 200, "reply": reply})
        self._send_json(200, reply)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18080)
    parser.add_argument("--log", required=True)
    parser.add_argument("--control", required=True)
    args = parser.parse_args()

    log_path = Path(args.log)
    control_path = Path(args.control)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    control_path.parent.mkdir(parents=True, exist_ok=True)
    if not control_path.exists():
        control_path.write_text(json.dumps(DEFAULT_CONTROL), encoding="utf-8")

    Handler.control_path = control_path
    Handler.log_path = log_path

    class Server(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    server = Server((args.host, args.port), Handler)

    def stop(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(json.dumps({"listening": f"{args.host}:{args.port}", "log": str(log_path)}), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
