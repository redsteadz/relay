#!/usr/bin/env python3
"""Step 2 Quiet probe checks for method A (listener mute hint) and B (DND rule).

Runs the five questions from sources-quiet-brief.md on the headless rooted API 35 emulator
against ~/.bloks/relay-emulator/apks/quiet-probe.apk and quiet-sender.apk, and writes raw
measurements plus SUMMARY.md into the run directory.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time
from collections import Counter
from datetime import datetime, timezone, timedelta
from pathlib import Path

ADB = ["adb", "-s", "emulator-5554"]
PROBE_PKG = "com.redsteadz.quietprobe"
SENDER_PKG = "com.redsteadz.quietsender"
PROBE_CTRL = "com.redsteadz.quietprobe/.ControlReceiver"
SENDER_RCVR = "com.redsteadz.quietsender/.QuietSenderReceiver"
APK_DIR = Path.home() / ".bloks/relay-emulator/apks"
PROBE_APK = Path(os.environ.get("QUIET_PROBE_APK", str(APK_DIR / "quiet-probe.apk")))
SENDER_APK = APK_DIR / "quiet-sender.apk"

TAG_PAT = re.compile(r"(\w+)=(\"[^\"]*\"|\S+)")


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def new_lines(before, after):
    remaining = Counter(before)
    result = []
    for line in after:
        if remaining[line] > 0:
            remaining[line] -= 1
        else:
            result.append(line)
    return result


def parse_kv(rest: str) -> dict:
    out = {}
    for k, v in TAG_PAT.findall(rest):
        if len(v) >= 2 and v[0] == '"' and v[-1] == '"':
            v = v[1:-1]
        out[k] = v
    return out


class Harness:
    def __init__(self, run_dir: Path, groups):
        self.run_dir = run_dir
        self.groups = groups
        self.results = []
        self.run_log = open(run_dir / "run.log", "a", buffering=1)
        self.year = 2027
        self.systemui_uid = "10180"
        self.probe_uid = "0"
        self.sender_uid = "0"
        self.screen_off_timeout_saved = None
        self.id_counter = 8000
        self.sysui_tz = timezone.utc

    # ---------- adb helpers ----------
    def host(self, *args, timeout=60, binary=False):
        p = subprocess.run(ADB + list(args), capture_output=True, timeout=timeout)
        if binary:
            return p
        return p.stdout.decode("utf-8", "replace")

    def sh(self, cmd: str, timeout=30) -> str:
        p = subprocess.run(ADB + ["shell", cmd], capture_output=True, timeout=timeout)
        return p.stdout.decode("utf-8", "replace")

    def sh_q(self, cmd: str, timeout=30) -> str:
        return self.sh(cmd, timeout=timeout).strip()

    def log(self, msg: str):
        line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
        print(line, flush=True)
        self.run_log.write(line + "\n")

    def sleep(self, seconds: float):
        time.sleep(seconds)

    def now_ms(self) -> int:
        return int(self.sh_q("date +%s%3N"))

    def logcat_clear(self):
        self.host("logcat", "-c")

    def next_id(self) -> int:
        self.id_counter += 1
        return self.id_counter

    # ---------- broadcasts ----------
    def sender_clear(self):
        self.sh(
            f"am broadcast -a {SENDER_PKG}.CLEAR -n {SENDER_RCVR} >/dev/null 2>&1"
        )

    def probe_clear_notifications(self):
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.CLEAR_NOTIFICATIONS >/dev/null 2>&1"
        )

    def probe_reset(self, start_if_needed=True):
        if start_if_needed:
            self.sh(
                f"am start -W -n {PROBE_PKG}/.MainActivity >/dev/null 2>&1", timeout=20
            )
            self.sleep(0.25)
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.RESET --ez clear_events true >/dev/null 2>&1"
        )
        self.sleep(0.45)

    def probe_control(
        self, a=None, b=None, c=None, quiet=None, delay=None, hold=None, decide=None, clear_events=False
    ):
        parts = [
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.CONTROL",
        ]
        if a is not None:
            parts.append(f"--ez method_a {'true' if a else 'false'}")
        if b is not None:
            parts.append(f"--ez method_b {'true' if b else 'false'}")
        if c is not None:
            parts.append(f"--ez method_c {'true' if c else 'false'}")
        if quiet is not None:
            parts.append(f"--ez quiet {'true' if quiet else 'false'}")
        if delay is not None:
            parts.append(f"--es delay {shlex.quote(str(delay))}")
        if hold is not None:
            parts.append(f"--es hold {shlex.quote(str(hold))}")
        if decide is not None:
            parts.append(f"--es decide {shlex.quote(str(decide))}")
        if clear_events:
            parts.append("--ez clear_events true")
        parts.append(">/dev/null 2>&1")
        self.sh(" ".join(parts))
        self.sleep(0.45)

    def set_method(self, method: str | None, delay=None, hold=None, decide=None):
        """Configure probe: 'A', 'B', 'C', or None (off). Keeps quiet default true."""
        if method == "A":
            self.probe_control(a=True, b=False, c=False, quiet=True, delay=delay, hold=hold, decide=decide)
        elif method == "B":
            self.probe_control(a=False, b=True, c=False, quiet=True, delay=delay, hold=hold, decide=decide)
        elif method == "C":
            self.probe_control(a=False, b=False, c=True, quiet=True, delay=delay, hold=hold, decide=decide)
        else:
            self.probe_control(a=False, b=False, c=False, hold=hold, decide=decide)

    def set_quiet(self, quiet: bool):
        """Set the probe's default decision explicitly (do not rely on title markers)."""
        self.probe_control(quiet=quiet)
        self.sleep(0.15)

    def sender_post(self, channel, nid, title, text):
        # use shlex quoting for shell on device; adb shell gets one command string
        q = shlex.quote
        cmd = (
            f"am broadcast -a {SENDER_PKG}.POST -n {SENDER_RCVR} "
            f"--es channel {channel} --ei id {nid} --es title {q(title)} --es text {q(text)} "
            ">/dev/null 2>&1"
        )
        self.sh(cmd)

    # ---------- reading state ----------
    def read_probe_events(self):
        out = self.sh(f"run-as {PROBE_PKG} cat files/events.log 2>/dev/null")
        lines = [line.strip() for line in out.splitlines() if line.strip().startswith("event=")]
        parsed = []
        for line in lines:
            m = re.match(r"event=(\S+)\s+wallMs=(\d+)\s+elapsedMs=(\d+)\s*(.*)", line)
            if not m:
                parsed.append({"raw": line})
                continue
            d = {
                "event": m.group(1),
                "wallMs": int(m.group(2)),
                "elapsedMs": int(m.group(3)),
                "raw": line,
            }
            d.update(parse_kv(m.group(4)))
            parsed.append(d)
        return parsed

    def clear_probe_events(self):
        self.sh(
            f"am broadcast -n {PROBE_CTRL} -a {PROBE_PKG}.CONTROL --ez clear_events true >/dev/null 2>&1"
        )
        # wait until events_cleared is last line (or timeout)
        deadline = time.monotonic() + 2.0
        lines = []
        while time.monotonic() < deadline:
            self.sleep(0.15)
            lines = self.read_probe_events()
            if lines and lines[-1].get("event") == "events_cleared":
                return lines
        return lines

    def audio_sections(self):
        out = self.sh("dumpsys audio")
        playback, focus = [], []
        section = None
        for line in out.splitlines():
            if line.startswith("Events log:"):
                if "playback activity" in line:
                    section = "play"
                elif "focus commands" in line:
                    section = "focus"
                else:
                    section = None
                continue
            if section == "play":
                playback.append(line)
            elif section == "focus":
                focus.append(line)
        return playback, focus

    def vibrator_lines(self):
        out = self.sh("dumpsys vibrator_manager")
        lines = []
        inside = False
        for line in out.splitlines():
            if line.strip() == "Recent vibrations:":
                inside = True
                continue
            if line.strip() == "Aggregated vibration history:":
                inside = False
                continue
            if inside:
                lines.append(line.rstrip())
        # trim blank/header lines for snapshot comparison but keep entries
        return [line for line in lines if line.strip()]

    def current_zen_rules(self, dump):
        """Zen rules from the live mConfigs[u=0] block only (dump also history copies)."""
        if "mConfigs[u=0]=" in dump:
            region = dump.split("mConfigs[u=0]=", 1)[1].split("mUser=", 1)[0]
        else:
            region = dump
        return [
            line.strip()
            for line in region.splitlines()
            if line.startswith("ZenRule[id=") and "name=Quiet Probe DND" in line and "enabled=TRUE" in line
        ]

    def notification_state(self, wait_shade_id=None):
        out = self.sh("dumpsys notification --noredact")
        hints_m = re.findall(r"mListenerHints:\s*(\d+)", out)
        hints = int(hints_m[0]) if hints_m else None
        zen_mode = self.sh_q("settings get global zen_mode")
        mode_ringer = self.sh_q("settings get global mode_ringer")
        ifilter_m = re.search(r"mInterruptionFilter=(\d+)", out)
        zenline_m = re.search(r"mZenMode=(\w+)", out)
        policy_m = re.search(r"mConsolidatedPolicy=(.*)", out)
        disable_m = re.search(r"mDisableNotificationEffects=(true|false)", out)
        sound_keys = re.findall(r"mSoundNotificationKey=(.*)", out)
        vib_keys = re.findall(r"mVibrateNotificationKey=(.*)", out)
        rules = self.current_zen_rules(out)
        rule_state = None
        rule_active = False
        if rules:
            m = re.search(r"state=(STATE_\w+)", rules[0])
            rule_state = m.group(1) if m else "present"
            rule_active = rule_state == "STATE_TRUE"
        shade = self.sh_q("cmd notification list")
        return {
            "listener_hints": hints,
            "zen_mode_setting": zen_mode,
            "mode_ringer_setting": mode_ringer,
            "interruption_filter": ifilter_m.group(1) if ifilter_m else None,
            "zen_mode_name": zenline_m.group(1) if zenline_m else None,
            "consolidated_policy": policy_m.group(1).strip() if policy_m else None,
            "disable_notification_effects": disable_m.group(1) if disable_m else None,
            "sound_notification_key": sound_keys[0].strip() if sound_keys else None,
            "vibrate_notification_key": vib_keys[0].strip() if vib_keys else None,
            "quiet_probe_rule_exists": bool(rules),
            "quiet_probe_rule_present": bool(rule_active),
            "quiet_probe_rule_state": rule_state,
            "shade_keys": [k for k in shade.splitlines() if k.strip()],
            "key_in_shade": (wait_shade_id in shade) if wait_shade_id else None,
        }

    def read_sender_line(self, nid, timeout=2.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            out = self.host("logcat", "-d", "-v", "time", "-b", "main", "-s", "QuietSender")
            for line in out.splitlines():
                if f"post id={nid} " in line:
                    m = re.search(r"wallMs=(\d+) elapsedMs=(\d+)", line)
                    if m:
                        return {
                            "raw": line.strip(),
                            "wallMs": int(m.group(1)),
                            "elapsedMs": int(m.group(2)),
                        }
            time.sleep(0.1)
        return None

    @staticmethod
    def parse_audio_time(ts: str, year: int) -> int:
        dt = datetime.strptime(f"{year}-{ts}", "%Y-%m-%d %H:%M:%S:%f").replace(
            tzinfo=timezone.utc
        )
        return int(dt.timestamp() * 1000)

    @staticmethod
    def parse_vib_time(ts: str, year: int) -> int:
        dt = datetime.strptime(f"{year}-{ts}", "%Y-%m-%d %H:%M:%S.%f").replace(
            tzinfo=timezone.utc
        )
        return int(dt.timestamp() * 1000)

    def parse_sysui_time(self, ts: str, year: int) -> int:
        """SystemUI dumpsys timestamps are in the device's current local timezone."""
        dt = datetime.strptime(f"{year}-{ts}", "%Y-%m-%d %H:%M:%S.%f").replace(
            tzinfo=self.sysui_tz
        )
        return int(dt.timestamp() * 1000)

    def parse_audio_diff(self, play_new, focus_new):
        players = {}
        starts = []
        for line in play_new:
            tm = re.match(r"^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}:\d{3}) (.*)$", line)
            if not tm:
                continue
            tms = self.parse_audio_time(tm.group(1), self.year)
            body = tm.group(2)
            m = re.match(
                r"new player piid:(\d+) uid/pid:(\d+)/(\d+) type:(\S+) attr:AudioAttributes: usage=(\S+)",
                body,
            )
            if m:
                players[m.group(1)] = {
                    "piid": m.group(1),
                    "uid": m.group(2),
                    "pid": m.group(3),
                    "type": m.group(4),
                    "usage": m.group(5),
                }
                continue
            m = re.match(r"player piid:(\d+) new AudioAttributes:AudioAttributes: usage=(\S+)", body)
            if m:
                if m.group(1) in players:
                    players[m.group(1)]["usage"] = m.group(2)
                continue
            m = re.match(r"player piid:(\d+) event:(\w+)", body)
            if m:
                piid, ev = m.group(1), m.group(2)
                info = players.get(piid, {"piid": piid, "uid": "?", "type": "?", "usage": "?"})
                if ev == "started":
                    starts.append(
                        {
                            "time_ms": tms,
                            "ts": tm.group(1),
                            "piid": piid,
                            "uid": info.get("uid"),
                            "type": info.get("type"),
                            "usage": info.get("usage"),
                        }
                    )
        focus_req = []
        for line in focus_new:
            if "requestAudioFocus" in line:
                tm = re.match(r"^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}:\d{3}) ?(.*)$", line)
                if tm:
                    focus_req.append(
                        {
                            "time_ms": self.parse_audio_time(tm.group(1), self.year),
                            "raw": line.strip(),
                        }
                    )
        return starts, focus_req

    def parse_vib_diff(self, vib_new):
        entries = []
        for line in vib_new:
            if "|" not in line or "duration:" not in line:
                continue
            tm = re.match(r"^\s*(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) \|", line)
            if not tm:
                continue
            ts = tm.group(1)
            usage = re.search(r"usage:\s*(\S+)", line)
            origin = re.search(r"\| ([^|]*uid=\d+[^|]*) \|", line)
            reason = re.search(r"reason:\s*([^|]+)", line)
            played = re.search(r"played:\s*(\[[^\]]*\])", line)
            entries.append(
                {
                    "time_ms": self.parse_vib_time(ts, self.year),
                    "ts": ts,
                    "usage": usage.group(1) if usage else None,
                    "origin": origin.group(1).strip() if origin else None,
                    "reason": reason.group(1).strip() if reason else None,
                    "played": played.group(1) if played else None,
                    "raw": line.strip(),
                }
            )
        return entries

    def heads_up_from_logcat(self, post_wall):
        out = self.host("logcat", "-d", "-v", "time", "-b", "events")
        items = []
        for line in out.splitlines():
            if "sysui_heads_up_status" not in line:
                continue
            if SENDER_PKG not in line and PROBE_PKG not in line:
                continue
            tm = re.match(r"^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})", line)
            m = re.search(r"\[(0\|[^,]+),(\d)\]", line)
            if not tm or not m:
                continue
            tms = self.parse_vib_time(tm.group(1), self.year)
            # logcat -c does not reliably clear the events ring on this image; keep only the
            # current trigger window and ignore stale buffer entries from earlier cases.
            if post_wall and (tms < post_wall - 500 or tms > post_wall + 12000):
                continue
            items.append(
                {
                    "key": m.group(1),
                    "state": int(m.group(2)),
                    "time_ms": tms,
                    "delay_ms": tms - post_wall if post_wall else None,
                    "raw": line.strip(),
                }
            )
        return items

    def heads_up_binder_events(self, key_hint, since_ms=None):
        """Parse the SystemUI NotifHeadsUpLog buffer for this key.

        Any `HeadsUpViewBinder: start binding` (even if aborted) is a near miss on arrival.
        Also records show/abort/removed lines where available.
        """
        out = self.sh("dumpsys activity service com.android.systemui")
        events = []
        seen = set()
        for line in out.splitlines():
            if key_hint not in line:
                continue
            if not any(
                tag in line
                for tag in (
                    "HeadsUpViewBinder:",
                    "HeadsUpManager: show notification",
                    "HeadsUpManager: notification removed",
                )
            ):
                continue
            tm = re.match(r"^\s*(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+", line)
            if not tm:
                continue
            tms = self.parse_sysui_time(tm.group(1), self.year)
            if since_ms is not None and tms < since_ms - 1000:
                continue
            key = (tms, line.strip())
            if key in seen:
                continue
            seen.add(key)
            if "HeadsUpViewBinder: start binding" in line:
                kind = "start_binding"
            elif "HeadsUpViewBinder: aborted" in line:
                kind = "aborted"
            elif "HeadsUpManager: show notification" in line:
                kind = "show_notification"
            elif "HeadsUpManager: notification removed" in line:
                kind = "removed"
            else:
                kind = "other"
            events.append({"time_ms": tms, "kind": kind, "raw": line.strip()})
        events.sort(key=lambda e: e["time_ms"])
        return events

    def sysui_heads_up(self, keys, since_ms=None):
        if not keys:
            return []
        out = self.sh("dumpsys activity service com.android.systemui")
        found = []
        for line in out.splitlines():
            if not any(k in line for k in keys):
                continue
            if not (
                "HeadsUpManager: show notification" in line
                or "HeadsUpViewBinder: start binding" in line
                or "HeadsUpViewBinder: aborted" in line
                or "HeadsUpManager: notification removed" in line
            ):
                continue
            if since_ms is not None:
                tm = re.match(r"^\s*(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})", line)
                if tm:
                    tms = self.parse_sysui_time(tm.group(1), self.year)
                    if tms < since_ms - 1000 or tms > since_ms + 12000:
                        continue
            found.append(line.strip())
        return found

    def screen_state(self):
        out = self.sh(
            "dumpsys power 2>/dev/null | grep -m1 mWakefulness; "
            "dumpsys display 2>/dev/null | grep -m1 mScreenState; "
            "dumpsys window 2>/dev/null | grep -m1 isKeyguardShowing"
        )
        wake = re.search(r"mWakefulness=(\w+)", out)
        screen = re.search(r"mScreenState=(\w+)", out)
        kg = re.search(r"isKeyguardShowing=(\w+)", out)
        return {
            "wakefulness": wake.group(1) if wake else None,
            "screen": screen.group(1) if screen else None,
            "keyguard": kg.group(1) if kg else None,
        }

    def sample_screen(self, duration, screenshot_path=None):
        start = time.monotonic()
        samples = []
        polls = 0
        shot_done = screenshot_path is None
        while time.monotonic() - start < duration:
            elapsed = time.monotonic() - start
            if not shot_done and elapsed >= 0.35:
                p = self.host("exec-out", "screencap", "-p", timeout=20, binary=True)
                if p.returncode == 0 and p.stdout:
                    screenshot_path.write_bytes(p.stdout)
                shot_done = True
            st = self.screen_state()
            st["t_ms"] = self.now_ms()
            st["offset_ms"] = int((time.monotonic() - start) * 1000)
            polls += 1
            sig = (st["wakefulness"], st["screen"], st["keyguard"])
            if not samples or (
                samples[-1]["wakefulness"],
                samples[-1]["screen"],
                samples[-1]["keyguard"],
            ) != sig:
                samples.append(st)
            time.sleep(0.08)
        self._last_poll_count = polls
        return samples

    # ---------- screen setup ----------
    def screen_setup(self, state: str):
        if state == "on_unlocked":
            self.sh("locksettings set-disabled true >/dev/null 2>&1")
            self.sh("input keyevent KEYCODE_WAKEUP >/dev/null 2>&1")
            self.sh("wm dismiss-keyguard >/dev/null 2>&1")
            self.sleep(0.4)
            self.sh("input keyevent KEYCODE_WAKEUP >/dev/null 2>&1")
            self.sleep(0.3)
        elif state == "off_unlocked":
            self.sh("locksettings set-disabled true >/dev/null 2>&1")
            self.sh("input keyevent KEYCODE_WAKEUP >/dev/null 2>&1")
            self.sh("wm dismiss-keyguard >/dev/null 2>&1")
            self.sleep(0.4)
            self.sh("input keyevent KEYCODE_SLEEP >/dev/null 2>&1")
            self.sleep(1.2)
        elif state == "off_locked":
            self.sh("locksettings set-disabled false >/dev/null 2>&1")
            self.sh("input keyevent KEYCODE_WAKEUP >/dev/null 2>&1")
            self.sleep(0.6)
            self.sh("input keyevent KEYCODE_SLEEP >/dev/null 2>&1")
            self.sleep(1.2)
        else:
            raise ValueError(state)
        return self.screen_state()

    # ---------- observe one trigger ----------
    def prep_trigger(self):
        self.sender_clear()
        self.probe_clear_notifications()
        self.sleep(0.45)
        self.logcat_clear()
        self.clear_probe_events()
        play, focus = self.audio_sections()
        vib = self.vibrator_lines()
        return play, focus, vib

    def observe_trigger(
        self,
        case,
        group,
        method,
        channel,
        title,
        text,
        screen_state_name=None,
        sample_screen=False,
        screenshot=False,
        wait_after=3.0,
        include_sysui=True,
        extra=None,
    ):
        nid = self.next_id()
        play_before, focus_before, vib_before = self.prep_trigger()
        key_hint = f"0|{SENDER_PKG}|{nid}|null|"
        shot_path = None
        if screenshot:
            shot_path = self.run_dir / f"{case}.png"
        host_start_ms = self.now_ms()
        self.sender_post(channel, nid, title, text)
        post_info = self.read_sender_line(nid, timeout=2.0)
        post_wall = post_info["wallMs"] if post_info else host_start_ms
        samples = []
        if sample_screen:
            samples = self.sample_screen(wait_after, shot_path)
        else:
            self.sleep(wait_after)
            st = self.screen_state()
            st["t_ms"] = self.now_ms()
            st["offset_ms"] = None
            samples = [st]
        play_after, focus_after = self.audio_sections()
        vib_after = self.vibrator_lines()
        play_new = new_lines(play_before, play_after)
        focus_new = new_lines(focus_before, focus_after)
        vib_new = new_lines(vib_before, vib_after)
        starts, focus_req = self.parse_audio_diff(play_new, focus_new)
        vib_entries = self.parse_vib_diff(vib_new)
        heads = self.heads_up_from_logcat(post_wall)
        probe_events_all = self.read_probe_events()
        # events since events_cleared
        idx = 0
        for i, ev in enumerate(probe_events_all):
            if ev.get("event") == "events_cleared":
                idx = i + 1
        probe_events = probe_events_all[idx:]
        for ev in probe_events:
            if "wallMs" in ev and post_wall:
                ev["offset_from_post_ms"] = ev["wallMs"] - post_wall
        relevant_starts = starts
        sound_started = bool(relevant_starts)
        first_start = min(relevant_starts, key=lambda s: s["time_ms"]) if relevant_starts else None
        head_shown = any(h["state"] == 1 for h in heads)
        first_head = min((h for h in heads if h["state"] == 1), key=lambda h: h["time_ms"], default=None)
        screen_woke = False
        starting_screen = samples[0] if samples else {}
        if screen_state_name in ("off_unlocked", "off_locked"):
            for s in samples:
                if s.get("wakefulness") not in (None, "Asleep") or s.get("screen") in ("ON", "DOZE"):
                    screen_woke = True
        keys = sorted({h["key"] for h in heads if h["state"] == 1})
        # include expected keys even if no head-up event
        if not keys:
            keys = []
        sysui_lines = []
        if include_sysui:
            sysui_lines = self.sysui_heads_up(
                [key_hint, f"0|{PROBE_PKG}|7001|ring|"], since_ms=post_wall
            )
        # probe event helpers
        decision_events = [e for e in probe_events if e.get("event") == "decision"]
        mute_events = [e for e in probe_events if e.get("event") == "mute"]
        ring_events = [e for e in probe_events if e.get("event") == "ring"]
        received_events = [e for e in probe_events if e.get("event") == "received"]
        if not post_info:
            post_info = {"raw": None, "wallMs": host_start_ms, "source": "host_fallback"}

        notif_state = self.notification_state(wait_shade_id=key_hint)
        # track whether sender's notification key remains in shade
        shade_keys = notif_state["shade_keys"]
        sender_in_shade = any(key_hint in k for k in shade_keys)
        probe_in_shade = any(f"0|{PROBE_PKG}|7001|ring|" in k for k in shade_keys)
        # per-key heads-up presence
        head_keys = sorted({h["key"] for h in heads})
        record = {
            "case": case,
            "group": group,
            "method": method,
            "channel": channel,
            "id": nid,
            "title": title,
            "screen_state": screen_state_name,
            "post": post_info,
            "host_post_ms": host_start_ms,
            "probe_events": probe_events,
            "received": received_events,
            "decisions": decision_events,
            "mutes": mute_events,
            "rings": ring_events,
            "audio": {
                "starts": relevant_starts,
                "focus_requests": focus_req,
                "new_play_lines": play_new,
                "new_focus_lines": [l for l in focus_new if l.strip()][:20],
                "sound_started": sound_started,
                "first_start": first_start,
                "delay_post_to_audio_ms": (
                    first_start["time_ms"] - post_wall if first_start else None
                ),
            },
            "vibration": {
                "entries": vib_entries,
                "new_lines": vib_new,
                "vibrated": bool(vib_entries),
                "relevant": [
                    e
                    for e in vib_entries
                    if (SENDER_PKG in (e.get("raw") or "") or PROBE_PKG in (e.get("raw") or ""))
                ],
            },
            "heads_up": {
                "events": heads,
                "shown": head_shown,
                "first": first_head,
                "delay_post_to_heads_ms": first_head["delay_ms"] if first_head else None,
                "keys": head_keys,
                "expected_key": key_hint,
                "sysui_lines": sysui_lines,
            },
            "screen": {
                "samples": samples,
                "polls": getattr(self, "_last_poll_count", None),
                "samples_count": len(samples),
                "initial": starting_screen,
                "woke": screen_woke,
                "final": samples[-1] if samples else None,
                "screenshot": str(shot_path) if shot_path and shot_path.exists() else None,
            },
            "after": notif_state,
            "shade": {
                "sender_in_shade": sender_in_shade,
                "probe_ring_in_shade": probe_in_shade,
            },
            "timing": {
                "post_to_probe_received_ms": (
                    received_events[0]["wallMs"] - post_wall if received_events else None
                ),
                "post_to_decision_ms": (
                    decision_events[0]["wallMs"] - post_wall if decision_events else None
                ),
                "post_to_probe_ring_ms": (
                    ring_events[0]["wallMs"] - post_wall if ring_events else None
                ),
                "post_to_audio_start_ms": (
                    first_start["time_ms"] - post_wall if first_start else None
                ),
                "post_to_heads_up_ms": (
                    first_head["delay_ms"] if first_head else None
                ),
            },
        }
        if extra:
            record["extra"] = extra
        self.record(record)
        return record

    def flush_results(self):
        out = self.run_dir / "results.json"
        tmp = out.with_suffix(".json.tmp")
        with open(tmp, "w") as f:
            json.dump(self.results, f, indent=1)
        os.replace(tmp, out)

    def record(self, result):
        self.results.append(result)
        self.flush_results()
        # concise log line
        if result.get("group") in ("env", "state"):
            return
        marks = []
        audio = result.get("audio") if isinstance(result.get("audio"), dict) else {}
        sound = audio.get("sound_started") if audio else result.get("audio_sound_started")
        if "sound_started" not in audio and sound is None:
            sound = bool(result.get("audio_starts"))
        if sound:
            marks.append("sound")
        vib = result.get("vibration") if isinstance(result.get("vibration"), dict) else {}
        vibrated = vib.get("vibrated") if vib else result.get("vibrated")
        if "vibrated" not in vib and vibrated is None:
            vibrated = bool(result.get("vibration_entries"))
        if vibrated:
            marks.append("vib")
        hu = result.get("heads_up")
        if (isinstance(hu, dict) and hu.get("shown")) or (
            isinstance(hu, list) and any(x.get("state") == 1 for x in hu)
        ) or result.get("heads_up_shown"):
            marks.append("heads")
        if result.get("mutes"):
            marks.append("mute")
        for r in result.get("rings", []):
            marks.append(
                "ring=" + str(r.get("result")) + "/" + str(r.get("via")) + "/" + str(r.get("reason"))
            )
        # flat q3/q7 records carry probe events instead of rings list
        for ev in result.get("probe_events_after", []) or []:
            if ev.get("event") == "ring":
                marks.append(
                    "ring=" + str(ev.get("result")) + "/" + str(ev.get("via")) + "/" + str(ev.get("reason"))
                )
        timing = result.get("timing") if isinstance(result.get("timing"), dict) else {}
        delay = timing.get("post_to_audio_start_ms", result.get("audio_delay_post_to_start_ms"))
        ringms = timing.get("post_to_probe_ring_ms", result.get("post_to_probe_ring_ms"))
        after = result.get("after", {})
        self.log(
            f"CASE {result.get('case')}: {','.join(marks) or 'silent'} "
            f"delay_audio_ms={delay} delay_ring_ms={ringms} "
            f"hint={after.get('listener_hints')} "
            f"zen={after.get('zen_mode_setting')} "
            f"rule={after.get('quiet_probe_rule_present')}"
        )

    def add_state(self, case, **kwargs):
        self.record({"case": case, "group": "state", **kwargs})

    # ---------- setup ----------
    def setup(self):
        self.log("setup: checking emulator and permissions")
        self.host("root", timeout=20)
        self.sleep(1.0)
        self.year = int(self.sh_q("date +%Y") or "2027")
        tz_raw = self.sh_q("date +%z").strip()
        m = re.match(r"^([+-])(\d{2})(\d{2})$", tz_raw)
        if m:
            sign = 1 if m.group(1) == "+" else -1
            self.sysui_tz = timezone(timedelta(minutes=sign * (int(m.group(2)) * 60 + int(m.group(3)))))
        self.log(f"setup: device timezone offset {tz_raw!r} -> {self.sysui_tz}")
        self.sh("settings put global stay_on_while_plugged_in 0 >/dev/null 2>&1")
        self.sh("settings put system screen_off_timeout 1800000 >/dev/null 2>&1")
        # reinstall probe/sender only if missing; keep state deterministic via reset
        pkgs = self.sh_q("pm list packages")
        if PROBE_PKG not in pkgs:
            self.host("install", "-r", str(PROBE_APK), timeout=120)
        if SENDER_PKG not in pkgs:
            self.host("install", "-r", str(SENDER_APK), timeout=120)
        uid_out = self.sh_q("cmd package list packages -U")
        for line in uid_out.splitlines():
            m = re.match(r"package:(\S+)\s+uid:(\d+)", line.strip())
            if not m:
                continue
            pkg, uid = m.group(1), m.group(2)
            if pkg == "com.android.systemui":
                self.systemui_uid = uid
            elif pkg == PROBE_PKG:
                self.probe_uid = uid
            elif pkg == SENDER_PKG:
                self.sender_uid = uid
        for pkg in (PROBE_PKG, SENDER_PKG):
            self.sh(f"pm grant {pkg} android.permission.POST_NOTIFICATIONS >/dev/null 2>&1")
        self.sh(
            f"cmd notification allow_listener {PROBE_PKG}/.ProbeListenerService >/dev/null 2>&1"
        )
        self.sh(f"cmd notification allow_dnd {PROBE_PKG} >/dev/null 2>&1")
        self.screen_setup("on_unlocked")
        self.press_home()
        self.probe_reset()
        self.sh("cmd notification set_dnd off >/dev/null 2>&1")
        self.sh("cmd audio set-ringer-mode NORMAL >/dev/null 2>&1")
        self.sleep(0.5)
        env = {
            "case": "environment",
            "group": "env",
            "device": {
                "serial": "emulator-5554",
                "android": self.sh_q("getprop ro.build.version.release"),
                "sdk": self.sh_q("getprop ro.build.version.sdk"),
                "avd": self.sh_q("getprop ro.kernel.qemu.avd_name")
                or self.sh_q("getprop ro.boot.qemu.avd_name"),
                "audio": "emulator started with -no-audio (headless); sound measured by "
                "dumpsys audio playback/focus events, not audible output",
                "device_timezone_offset": tz_raw,
            },
            "apks": {
                "probe": {"path": str(PROBE_APK), "sha256": sha256(PROBE_APK)},
                "sender": {"path": str(SENDER_APK), "sha256": sha256(SENDER_APK)},
            },
            "uids": {
                "systemui": self.systemui_uid,
                "probe": self.probe_uid,
                "sender": self.sender_uid,
            },
            "started": datetime.now(timezone.utc).isoformat(),
        }
        self.record(env)
        self.log(
            f"setup: uids systemui={self.systemui_uid} probe={self.probe_uid} sender={self.sender_uid}"
        )
        self.log(f"setup: base state {self.notification_state()}")

    def press_home(self):
        self.sh("input keyevent KEYCODE_HOME >/dev/null 2>&1")
        self.sleep(0.3)

    def ensure_clean(self):
        self.screen_setup("on_unlocked")
        self.sh(
            f"am start -W -n {PROBE_PKG}/.MainActivity >/dev/null 2>&1", timeout=20
        )
        self.sleep(0.2)
        self.probe_reset(start_if_needed=False)
        self.sh("cmd notification set_dnd off >/dev/null 2>&1")
        self.sh("cmd audio set-ringer-mode NORMAL >/dev/null 2>&1")
        self.sender_clear()
        self.probe_clear_notifications()
        self.sleep(0.4)
        self.press_home()


def main():
    if len(sys.argv) < 2:
        print("usage: quiet-probe-check.py <run-dir> [groups comma list]")
        raise SystemExit(2)
    run_dir = Path(sys.argv[1])
    if run_dir.exists():
        raise SystemExit(f"run dir already exists: {run_dir}")
    run_dir.mkdir(parents=True)
    groups = (sys.argv[2] if len(sys.argv) > 2 else "q1,q2,q3,q4,q5").split(",")
    h = Harness(run_dir, groups)
    try:
        h.setup()
        if "q1" in groups:
            q1(h)
        if "q2" in groups:
            q2(h)
        if "q3" in groups:
            q3_methods = tuple(
                m.strip() for m in os.environ.get("QUIET_Q3_METHODS", "A,B").split(",") if m.strip()
            )
            q3(h, methods=q3_methods)
        if "q4" in groups:
            q4(h)
        if "q5" in groups:
            q5(h)
        if "q6" in groups:
            q6(h)
        if "q7" in groups:
            q7(h)
        if "q8" in groups:
            q8(h)
        h.log("run finished")
    except Exception as e:
        import traceback

        h.log(f"RUN ERROR: {type(e).__name__}: {e}")
        h.log(traceback.format_exc())
        raise
    finally:
        try:
            h.ensure_clean()
        except Exception as e:
            h.log(f"cleanup error: {e}")
        h.run_log.close()


def q1(h: Harness):
    h.log("=== Q1 muted message: sound, vibration, banner, wake ===")
    for method in ("A", "B"):
        h.ensure_clean()
        h.set_method(method)
        pre = h.notification_state()
        h.add_state(f"q1-{method}-pre", method=method, state=pre)
        h.log(f"q1 {method} pre-state hints={pre['listener_hints']} zen={pre['zen_mode_setting']} rule={pre['quiet_probe_rule_present']}")
        for state in ("on_unlocked", "off_unlocked", "off_locked"):
            for rep in range(1, 4):
                # method can drop if listener dies; reapply A before each rep
                if method == "A":
                    h.probe_control(a=True, b=False, quiet=True)
                else:
                    if not h.notification_state()["quiet_probe_rule_present"]:
                        h.probe_control(a=False, b=True, quiet=True)
                st = h.screen_setup(state)
                case = f"q1-{method}-{state}-r{rep}"
                h.log(f"q1 {case} screen={st}")
                rec = h.observe_trigger(
                    case=case,
                    group="q1",
                    method=method,
                    channel="message_high",
                    title=f"[PROBE:QUIET] Q1 {method} {state} rep{rep}",
                    text="quiet message on screen state " + state,
                    screen_state_name=state,
                    sample_screen=True,
                    screenshot=(state == "on_unlocked" and rep == 1),
                    wait_after=3.2,
                )
                rec["extra"] = {"pre_screen": st}
                # after screen-off checks, wake for next setup
    h.ensure_clean()


def q2(h: Harness):
    h.log("=== Q2 allowed message: own sound + delay ===")
    # idle baselines first (probe reset, no method)
    h.ensure_clean()
    for screen in ("on_unlocked", "off_unlocked"):
        for rep in range(1, 6):
            st = h.screen_setup(screen)
            case = f"q2-baseline-{screen}-r{rep}"
            h.log(f"q2 baseline {screen} rep{rep} screen={st}")
            h.observe_trigger(
                case=case,
                group="q2",
                method="idle",
                channel="message_high",
                title=f"Q2 baseline {screen} rep{rep}",
                text="idle baseline allowed message",
                screen_state_name=screen,
                sample_screen=(screen == "off_unlocked"),
                wait_after=3.0,
            )
    for method in ("A", "B"):
        h.ensure_clean()
        h.set_method(method)
        for screen in ("on_unlocked", "off_unlocked"):
            for rep in range(1, 6):
                if method == "A":
                    h.probe_control(a=True, b=False, quiet=True)
                else:
                    if not h.notification_state()["quiet_probe_rule_present"]:
                        h.probe_control(a=False, b=True, quiet=True)
                st = h.screen_setup(screen)
                case = f"q2-{method}-{screen}-r{rep}"
                h.log(f"q2 {method} {screen} rep{rep} screen={st}")
                rec = h.observe_trigger(
                    case=case,
                    group="q2",
                    method=method,
                    channel="message_high",
                    title=f"[PROBE:ALLOW] Q2 {method} {screen} rep{rep}",
                    text="allowed message with source channel sound",
                    screen_state_name=screen,
                    sample_screen=(screen == "off_unlocked"),
                    wait_after=3.0,
                )
                if method == "B":
                    # record posted ring channel sound evidence on each B run
                    ch = h.sh_q(
                        "dumpsys notification --noredact | grep -m1 \"mId='probe_ring_message_high'\""
                    )
                    rec["probe_ring_channel"] = ch
                    # we need to write back updated record
                    h.results[-1]["probe_ring_channel"] = ch
    h.ensure_clean()


def probe_ring_line(h, events):
    for ev in reversed(events):
        if ev.get("event") == "ring":
            return ev
    return None


def precheck_muted(h: Harness, method: str, stage: str):
    """Establish active hold and prove a plain quiet message is muted (Q1 precondition)."""
    case = f"q3-{method}-{stage}-pre-mute"
    rec = h.observe_trigger(
        case=case,
        group="q3",
        method=method,
        channel="message_high",
        title=f"Q3 {method} {stage} precheck",
        text="precondition muted message",
        screen_state_name="on_unlocked",
        sample_screen=False,
        wait_after=2.5,
    )
    ok = (
        rec["mutes"]
        and not rec["audio"]["sound_started"]
        and not rec["vibration"]["vibrated"]
        and not rec["heads_up"]["shown"]
    )
    rec["precheck_muted_pass"] = bool(ok)
    h.results[-1]["precheck_muted_pass"] = bool(ok)
    return bool(ok)


def monitor_after_event(h: Harness, duration_s: float, interval_s: float = 0.35):
    """Sample process/hint/zen state after kill/force-stop."""
    start = time.monotonic()
    timeline = []
    while time.monotonic() - start < duration_s:
        t = h.now_ms()
        pid = h.sh_q(f"pidof {PROBE_PKG}") or None
        hints = h.sh_q(
            "dumpsys notification --noredact | grep -m1 mListenerHints"
        )
        hm = re.search(r"mListenerHints:\s*(\d+)", hints)
        zen = h.sh_q("settings get global zen_mode")
        dump = h.sh("dumpsys notification --noredact")
        rules = h.current_zen_rules(dump)
        rule_present = any("state=STATE_TRUE" in r for r in rules)
        entry = {
            "t_ms": t,
            "offset_ms": int((time.monotonic() - start) * 1000),
            "probe_pid": pid,
            "listener_hints": int(hm.group(1)) if hm else None,
            "zen_mode": zen,
            "rule_present": rule_present,
        }
        if not timeline or any(
            timeline[-1][k] != entry[k]
            for k in ("probe_pid", "listener_hints", "zen_mode", "rule_present")
        ):
            timeline.append(entry)
        time.sleep(interval_s)
    return timeline


def q3(h: Harness, methods=("A", "B")):
    h.log("=== Q3 listener killed / force-stop / update / reboot ===")
    for method in methods:
        # ---- kill ----
        for rep in range(1, 4):
            h.ensure_clean()
            h.set_method(method)
            h.sleep(0.5)
            pre_ok = precheck_muted(h, method, f"kill-r{rep}")
            h.set_quiet(False)
            h.sh(f"input keyevent KEYCODE_HOME >/dev/null 2>&1")
            h.sleep(0.3)
            # ensure no sender notification pending before kill
            h.sender_clear()
            h.probe_clear_notifications()
            h.sleep(0.4)
            h.logcat_clear()
            h.clear_probe_events()
            play_before, focus_before = h.audio_sections()
            vib_before = h.vibrator_lines()
            pid_before = h.sh_q(f"pidof {PROBE_PKG}") or None
            kill_wall = h.now_ms()
            h.sh(f"am kill {PROBE_PKG} >/dev/null 2>&1")
            h.sleep(0.08)
            pid_after_am = h.sh_q(f"pidof {PROBE_PKG}") or None
            killed9 = None
            if pid_after_am:
                h.sh(f"kill -9 {pid_after_am} >/dev/null 2>&1")
                killed9 = True
                h.sleep(0.05)
            pid_after = h.sh_q(f"pidof {PROBE_PKG}") or None
            kill_done_wall = h.now_ms()
            # Trigger immediately after kill
            nid = h.next_id()
            key_hint = f"0|{SENDER_PKG}|{nid}|null|"
            post_host_start = h.now_ms()
            h.sender_post(
                "message_high",
                nid,
                "Q3 kill normal ring",
                "message that should ring right after listener kill",
            )
            post_info = h.read_sender_line(nid, timeout=2.0)
            post_wall = post_info["wallMs"] if post_info else post_host_start
            timeline = monitor_after_event(h, 3.2, 0.35)
            play_after, focus_after = h.audio_sections()
            vib_after = h.vibrator_lines()
            play_new = new_lines(play_before, play_after)
            focus_new = new_lines(focus_before, focus_after)
            vib_new = new_lines(vib_before, vib_after)
            starts, focus_req = h.parse_audio_diff(play_new, focus_new)
            vib_entries = h.parse_vib_diff(vib_new)
            heads = h.heads_up_from_logcat(post_wall)
            probe_events_all = h.read_probe_events()
            idx = 0
            for i, ev in enumerate(probe_events_all):
                if ev.get("event") == "events_cleared":
                    idx = i + 1
            probe_events = probe_events_all[idx:]
            for ev in probe_events:
                if "wallMs" in ev:
                    ev["offset_from_kill_ms"] = ev["wallMs"] - kill_wall
                    ev["offset_from_post_ms"] = ev["wallMs"] - post_wall
            rel_starts = starts
            first_start = min(rel_starts, key=lambda s: s["time_ms"]) if rel_starts else None
            first_head = min((x for x in heads if x["state"] == 1), key=lambda x: x["time_ms"], default=None)
            st_after = h.notification_state(wait_shade_id=key_hint)
            rec = {
                "case": f"q3-{method}-kill-r{rep}",
                "group": "q3",
                "method": method,
                "subcase": f"kill-r{rep}",
                "precheck_muted_pass": pre_ok,
                "pid_before": pid_before,
                "pid_after_am_kill": pid_after_am,
                "kill9_used": bool(killed9),
                "pid_after_kill": pid_after,
                "kill_wall_ms": kill_wall,
                "kill_done_wall_ms": kill_done_wall,
                "post": post_info,
                "id": nid,
                "probe_events_after": probe_events,
                "timeline": timeline,
                "audio_first_start": first_start,
                "audio_sound_started": bool(first_start),
                "audio_delay_kill_to_start_ms": (
                    first_start["time_ms"] - kill_wall if first_start else None
                ),
                "audio_delay_post_to_start_ms": (
                    first_start["time_ms"] - post_wall if first_start else None
                ),
                "audio_delay_kill_done_to_start_ms": (
                    first_start["time_ms"] - kill_done_wall if first_start else None
                ),
                "vibration_entries": vib_entries,
                "vibrated": bool(vib_entries),
                "heads_up": heads,
                "heads_up_shown": any(x["state"] == 1 for x in heads),
                "heads_up_delay_kill_ms": (
                    first_head["time_ms"] - kill_wall if first_head else None
                ),
                "after": st_after,
                "normal_ring_evidence": bool(
                    first_start and any(x["state"] == 1 for x in heads)
                ),
                "audio_new_lines": play_new,
                "focus_new_lines": [l for l in focus_new if l.strip()][:20],
                "vibration_new_lines": vib_new,
            }
            h.record(rec)
            # Second message after 1.5s settle to test whether listener rebound and re-muted
            h.sleep(1.5)
            h.prep_trigger()
            nid2 = h.next_id()
            post2_host = h.now_ms()
            h.sender_post(
                "message_high",
                nid2,
                "Q3 kill second message",
                "message that should ring after listener rebind settle",
            )
            post2_info = h.read_sender_line(nid2, timeout=2.0)
            post2_wall = post2_info["wallMs"] if post2_info else post2_host
            h.sleep(2.5)
            play_after2, focus_after2 = h.audio_sections()
            vib_after2 = h.vibrator_lines()
            play_new2 = new_lines(play_before, play_after2)
            focus_new2 = new_lines(focus_before, focus_after2)
            vib_new2 = new_lines(vib_before, vib_after2)
            # need fresh baseline after first message; use diffs relative to first post snapshot
            starts2, _ = h.parse_audio_diff(play_new2, focus_new2)
            # filter to events after first_start window (roughly after post2)
            starts2 = [s for s in starts2 if s["time_ms"] >= post2_wall - 100]
            vib_entries2 = [
                e for e in h.parse_vib_diff(vib_new2) if e["time_ms"] >= post2_wall - 100
            ]
            heads2 = [x for x in h.heads_up_from_logcat(post2_wall) if x["time_ms"] >= post2_wall - 100]
            probe_events_all2 = h.read_probe_events()
            # take events after last events_cleared (which is at prep_trigger before post)
            idx2 = 0
            for i, ev in enumerate(probe_events_all2):
                if ev.get("event") == "events_cleared":
                    idx2 = i + 1
            ev2 = probe_events_all2[idx2:]
            first2 = min(starts2, key=lambda s: s["time_ms"]) if starts2 else None
            st2 = h.notification_state(wait_shade_id=f"0|{SENDER_PKG}|{nid2}|null|")
            h.record(
                {
                    "case": f"q3-{method}-kill-r{rep}-second-message",
                    "group": "q3",
                    "method": method,
                    "subcase": f"kill-r{rep}-second",
                    "post": post2_info,
                    "id": nid2,
                    "probe_events_after": ev2,
                    "audio_first_start": first2,
                    "audio_sound_started": bool(first2),
                    "audio_delay_post_to_start_ms": (
                        first2["time_ms"] - post2_wall if first2 else None
                    ),
                    "vibration_entries": vib_entries2,
                    "vibrated": bool(vib_entries2),
                    "heads_up": heads2,
                    "heads_up_shown": any(x["state"] == 1 for x in heads2),
                    "after": st2,
                    "observer_pid_now": h.sh_q(f"pidof {PROBE_PKG}") or None,
                }
            )
            # cleanup before next rep
            h.ensure_clean()
        # ---- force-stop ----
        h.ensure_clean()
        h.set_method(method)
        h.sleep(0.5)
        pre_ok = precheck_muted(h, method, "force-stop")
        h.set_quiet(False)
        h.sh("input keyevent KEYCODE_HOME >/dev/null 2>&1")
        h.sleep(0.3)
        h.sender_clear()
        h.probe_clear_notifications()
        h.sleep(0.4)
        h.logcat_clear()
        h.clear_probe_events()
        play_before, focus_before = h.audio_sections()
        vib_before = h.vibrator_lines()
        pid_before = h.sh_q(f"pidof {PROBE_PKG}") or None
        kill_wall = h.now_ms()
        h.sh(f"am force-stop {PROBE_PKG} >/dev/null 2>&1")
        kill_done_wall = h.now_ms()
        pkg_dump = h.sh(f"dumpsys package {PROBE_PKG}")
        stopped_m = re.search(r"User 0:.*stopped=(\w+)", pkg_dump)
        stopped_after_force_stop = stopped_m.group(1) if stopped_m else None
        h.sleep(0.35)
        pre_state = h.notification_state()
        nid = h.next_id()
        key_hint = f"0|{SENDER_PKG}|{nid}|null|"
        post_host_start = h.now_ms()
        h.sender_post(
            "message_high",
            nid,
            "Q3 force-stop normal ring",
            "message that should ring after force-stop",
        )
        post_info = h.read_sender_line(nid, timeout=2.0)
        post_wall = post_info["wallMs"] if post_info else post_host_start
        timeline = monitor_after_event(h, 3.2, 0.35)
        play_after, focus_after = h.audio_sections()
        vib_after = h.vibrator_lines()
        play_new = new_lines(play_before, play_after)
        focus_new = new_lines(focus_before, focus_after)
        vib_new = new_lines(vib_before, vib_after)
        starts, focus_req = h.parse_audio_diff(play_new, focus_new)
        vib_entries = h.parse_vib_diff(vib_new)
        heads = h.heads_up_from_logcat(post_wall)
        first_start = min(starts, key=lambda s: s["time_ms"]) if starts else None
        first_head = min((x for x in heads if x["state"] == 1), key=lambda x: x["time_ms"], default=None)
        probe_events_all = h.read_probe_events()
        idx = 0
        for i, ev in enumerate(probe_events_all):
            if ev.get("event") == "events_cleared":
                idx = i + 1
        probe_events = probe_events_all[idx:]
        st_after = h.notification_state(wait_shade_id=key_hint)
        h.record(
            {
                "case": f"q3-{method}-force-stop",
                "group": "q3",
                "method": method,
                "subcase": "force-stop",
                "precheck_muted_pass": pre_ok,
                "pid_before": pid_before,
                "kill_wall_ms": kill_wall,
                "kill_done_wall_ms": kill_done_wall,
                "state_right_after_kill": pre_state,
                "package_stopped_after_force_stop": stopped_after_force_stop,
                "post": post_info,
                "id": nid,
                "probe_events_after": probe_events,
                "timeline": timeline,
                "audio_first_start": first_start,
                "audio_sound_started": bool(first_start),
                "audio_delay_kill_to_start_ms": (
                    first_start["time_ms"] - kill_wall if first_start else None
                ),
                "audio_delay_post_to_start_ms": (
                    first_start["time_ms"] - post_wall if first_start else None
                ),
                "vibration_entries": vib_entries,
                "vibrated": bool(vib_entries),
                "heads_up": heads,
                "heads_up_shown": any(x["state"] == 1 for x in heads),
                "heads_up_delay_kill_ms": (
                    first_head["time_ms"] - kill_wall if first_head else None
                ),
                "after": st_after,
                "normal_ring_evidence": bool(
                    first_start and any(x["state"] == 1 for x in heads)
                ),
                "audio_new_lines": play_new,
                "focus_new_lines": [l for l in focus_new if l.strip()][:20],
                "vibration_new_lines": vib_new,
            }
        )
        h.ensure_clean()
        # ---- update (install -r) ----
        h.set_method(method)
        h.sleep(0.5)
        pre_ok = precheck_muted(h, method, "update")
        h.set_quiet(False)
        h.sender_clear()
        h.probe_clear_notifications()
        h.sleep(0.4)
        h.logcat_clear()
        h.clear_probe_events()
        play_before, focus_before = h.audio_sections()
        vib_before = h.vibrator_lines()
        pre_state = h.notification_state()
        install_start = h.now_ms()
        p = subprocess.run(ADB + ["install", "-r", str(PROBE_APK)], capture_output=True, timeout=180)
        install_out = (p.stdout + p.stderr).decode("utf-8", "replace").strip()
        install_end = h.now_ms()
        h.sleep(0.4)
        state_after_install = h.notification_state()
        nid = h.next_id()
        key_hint = f"0|{SENDER_PKG}|{nid}|null|"
        post_host_start = h.now_ms()
        h.sender_post(
            "message_high",
            nid,
            "Q3 update normal ring",
            "message that should ring after app update",
        )
        post_info = h.read_sender_line(nid, timeout=2.0)
        post_wall = post_info["wallMs"] if post_info else post_host_start
        timeline = monitor_after_event(h, 3.2, 0.35)
        play_after, focus_after = h.audio_sections()
        vib_after = h.vibrator_lines()
        play_new = new_lines(play_before, play_after)
        focus_new = new_lines(focus_before, focus_after)
        vib_new = new_lines(vib_before, vib_after)
        starts, focus_req = h.parse_audio_diff(play_new, focus_new)
        vib_entries = h.parse_vib_diff(vib_new)
        heads = h.heads_up_from_logcat(post_wall)
        first_start = min(starts, key=lambda s: s["time_ms"]) if starts else None
        first_head = min((x for x in heads if x["state"] == 1), key=lambda x: x["time_ms"], default=None)
        probe_events_all = h.read_probe_events()
        idx = 0
        for i, ev in enumerate(probe_events_all):
            if ev.get("event") == "events_cleared":
                idx = i + 1
        probe_events = probe_events_all[idx:]
        st_after = h.notification_state(wait_shade_id=key_hint)
        h.record(
            {
                "case": f"q3-{method}-update",
                "group": "q3",
                "method": method,
                "subcase": "update",
                "precheck_muted_pass": pre_ok,
                "state_before_install": pre_state,
                "install_rc": p.returncode,
                "install_output": install_out,
                "install_start_wall_ms": install_start,
                "install_end_wall_ms": install_end,
                "state_after_install": state_after_install,
                "post": post_info,
                "id": nid,
                "probe_events_after": probe_events,
                "timeline": timeline,
                "audio_first_start": first_start,
                "audio_sound_started": bool(first_start),
                "audio_delay_install_end_to_start_ms": (
                    first_start["time_ms"] - install_end if first_start else None
                ),
                "audio_delay_post_to_start_ms": (
                    first_start["time_ms"] - post_wall if first_start else None
                ),
                "vibration_entries": vib_entries,
                "vibrated": bool(vib_entries),
                "heads_up": heads,
                "heads_up_shown": any(x["state"] == 1 for x in heads),
                "heads_up_delay_install_end_ms": (
                    first_head["time_ms"] - install_end if first_head else None
                ),
                "after": st_after,
                "normal_ring_evidence": bool(
                    first_start and any(x["state"] == 1 for x in heads)
                ),
                "audio_new_lines": play_new,
                "focus_new_lines": [l for l in focus_new if l.strip()][:20],
                "vibration_new_lines": vib_new,
            }
        )
        h.ensure_clean()
        # ---- reboot ----
        h.set_method(method)
        h.sleep(0.5)
        pre_ok = precheck_muted(h, method, "reboot")
        h.set_quiet(False)
        st_before = h.notification_state()
        h.sh("cmd notification set_dnd off >/dev/null 2>&1") if False else None
        # keep method state; screen on unlocked with locksettings disabled persists
        h.screen_setup("on_unlocked")
        h.sender_clear()
        h.probe_clear_notifications()
        h.sleep(0.3)
        reboot_wall = h.now_ms()
        h.log(f"q3 {method} reboot starting at {reboot_wall}")
        h.host("reboot", timeout=30)
        # wait for boot completed
        boot_wall = None
        deadline = time.monotonic() + 300
        time.sleep(5)
        while time.monotonic() < deadline:
            try:
                v = h.sh_q("getprop sys.boot_completed", timeout=10)
            except Exception:
                v = ""
            if v == "1":
                boot_wall = h.now_ms()
                break
            time.sleep(1.5)
        if boot_wall is None:
            raise RuntimeError("reboot did not finish within 300s")
        h.log(f"q3 {method} boot_completed at {boot_wall} (after {boot_wall - reboot_wall} ms)")
        # give adb root / package manager a moment
        h.sleep(2.0)
        try:
            h.host("root", timeout=20)
        except Exception:
            pass
        h.sleep(1.0)
        h.year = int(h.sh_q("date +%Y") or "2027")
        h.sh("input keyevent KEYCODE_WAKEUP >/dev/null 2>&1")
        h.sh("wm dismiss-keyguard >/dev/null 2>&1")
        h.sleep(1.0)
        st_after_boot = h.notification_state()
        # Do not broadcast anything to the probe package after reboot: that would start the
        # process and taint the "does the phone ring normally after reboot" measurement.
        h.logcat_clear()
        base_events = h.read_probe_events()
        play_before, focus_before = h.audio_sections()
        vib_before = h.vibrator_lines()
        h.sleep(1.0)
        nid = h.next_id()
        key_hint = f"0|{SENDER_PKG}|{nid}|null|"
        post_host_start = h.now_ms()
        h.sender_post(
            "message_high",
            nid,
            "Q3 reboot normal ring",
            "message that should ring after reboot",
        )
        post_info = h.read_sender_line(nid, timeout=3.0)
        post_wall = post_info["wallMs"] if post_info else post_host_start
        timeline = monitor_after_event(h, 3.2, 0.4)
        play_after, focus_after = h.audio_sections()
        vib_after = h.vibrator_lines()
        play_new = new_lines(play_before, play_after)
        focus_new = new_lines(focus_before, focus_after)
        vib_new = new_lines(vib_before, vib_after)
        starts, focus_req = h.parse_audio_diff(play_new, focus_new)
        vib_entries = h.parse_vib_diff(vib_new)
        heads = h.heads_up_from_logcat(post_wall)
        first_start = min(starts, key=lambda s: s["time_ms"]) if starts else None
        first_head = min((x for x in heads if x["state"] == 1), key=lambda x: x["time_ms"], default=None)
        events_after = h.read_probe_events()
        if len(events_after) >= len(base_events) and events_after[: len(base_events)] == base_events:
            probe_events = events_after[len(base_events):]
        else:
            base_set = set(e.get("raw") for e in base_events)
            probe_events = [e for e in events_after if e.get("raw") not in base_set]
        st_after = h.notification_state(wait_shade_id=key_hint)
        h.record(
            {
                "case": f"q3-{method}-reboot",
                "group": "q3",
                "method": method,
                "subcase": "reboot",
                "precheck_muted_pass": pre_ok,
                "state_before_reboot": st_before,
                "reboot_wall_ms": reboot_wall,
                "boot_completed_wall_ms": boot_wall,
                "settle_before_post_ms": post_wall - boot_wall,
                "state_after_boot": st_after_boot,
                "base_probe_events_after_boot": base_events[-20:],
                "post": post_info,
                "id": nid,
                "probe_events_after": probe_events,
                "timeline": timeline,
                "audio_first_start": first_start,
                "audio_sound_started": bool(first_start),
                "audio_delay_boot_to_start_ms": (
                    first_start["time_ms"] - boot_wall if first_start else None
                ),
                "audio_delay_post_to_start_ms": (
                    first_start["time_ms"] - post_wall if first_start else None
                ),
                "vibration_entries": vib_entries,
                "vibrated": bool(vib_entries),
                "heads_up": heads,
                "heads_up_shown": any(x["state"] == 1 for x in heads),
                "heads_up_delay_boot_ms": (
                    first_head["time_ms"] - boot_wall if first_head else None
                ),
                "after": st_after,
                "normal_ring_evidence": bool(
                    first_start and any(x["state"] == 1 for x in heads)
                ),
                "audio_new_lines": play_new,
                "focus_new_lines": [l for l in focus_new if l.strip()][:20],
                "vibration_new_lines": vib_new,
            }
        )
        h.ensure_clean()
        # verify baseline ring after cleanup
        h.observe_trigger(
            case=f"q3-{method}-reboot-after-cleanup-baseline",
            group="q3",
            method="idle",
            channel="message_high",
            title="Q3 cleanup baseline after reboot",
            text="baseline ring after cleanup",
            screen_state_name="on_unlocked",
            sample_screen=False,
            wait_after=2.5,
        )
    h.ensure_clean()


def q4(h: Harness):
    h.log("=== Q4 calls and alarms still ring ===")
    # idle baselines for call and alarm channels
    h.ensure_clean()
    for channel in ("call_ringtone", "alarm"):
        for rep in range(1, 3):
            case = f"q4-baseline-{channel}-r{rep}"
            h.log(f"q4 idle baseline {channel} rep{rep}")
            h.observe_trigger(
                case=case,
                group="q4",
                method="idle",
                channel=channel,
                title=f"Q4 idle baseline {channel} rep{rep}",
                text="idle baseline call/alarm",
                screen_state_name="on_unlocked",
                sample_screen=False,
                wait_after=3.5,
                include_sysui=True,
            )
            h.sender_clear()
            h.sleep(1.5)
    for method in ("A", "B"):
        h.ensure_clean()
        h.set_method(method)
        h.sleep(0.5)
        pre_ok = precheck_muted(h, method, "q4")
        for channel in ("call_ringtone", "alarm"):
            for rep in range(1, 4):
                case = f"q4-{method}-{channel}-r{rep}"
                h.log(f"q4 {method} {channel} rep{rep}")
                rec = h.observe_trigger(
                    case=case,
                    group="q4",
                    method=method,
                    channel=channel,
                    title=f"[PROBE:ALLOW] Q4 {method} {channel} rep{rep}",
                    text="call or alarm while hold active",
                    screen_state_name="on_unlocked",
                    sample_screen=False,
                    wait_after=3.5,
                    include_sysui=True,
                )
                rec["precheck_muted_pass"] = pre_ok
                h.results[-1]["precheck_muted_pass"] = pre_ok
                h.sender_clear()
                h.sleep(1.5)
        # optional real GSM call via emulator console
        h.log(f"q4 {method} real incoming call via emulator console")
        h.logcat_clear()
        play_before, focus_before = h.audio_sections()
        vib_before = h.vibrator_lines()
        call_wall = h.now_ms()
        out = h.host("emu", "gsm", "call", "5551234", timeout=15)
        h.sleep(4.0)
        play_after, focus_after = h.audio_sections()
        vib_after = h.vibrator_lines()
        play_new = new_lines(play_before, play_after)
        focus_new = new_lines(focus_before, focus_after)
        vib_new = new_lines(vib_before, vib_after)
        starts, focus_req = h.parse_audio_diff(play_new, focus_new)
        vib_entries = h.parse_vib_diff(vib_new)
        tel = h.sh_q("dumpsys telephony.registry | grep -m1 -E 'mCallState='")
        win = h.sh("dumpsys window | grep -m3 -E 'mCurrentFocus|mFocusedApp'")
        first_start = min(starts, key=lambda x: x["time_ms"]) if starts else None
        st = h.notification_state()
        h.record(
            {
                "case": f"q4-{method}-gsm-call",
                "group": "q4",
                "method": method,
                "subcase": "gsm_call",
                "emu_output": out.strip(),
                "call_wall_ms": call_wall,
                "audio_starts": starts,
                "audio_sound_started": bool(first_start),
                "audio_delay_call_to_start_ms": (
                    first_start["time_ms"] - call_wall if first_start else None
                ),
                "audio_new_lines": play_new,
                "vibration_entries": vib_entries,
                "vibrated": bool(vib_entries),
                "telephony_call_state": tel,
                "window_focus": win,
                "state": st,
            }
        )
        h.log(
            f"q4 {method} gsm call: outputs={out.strip()!r} tel={tel!r} sound={bool(first_start)} "
            f"vib={bool(vib_entries)} focus={win.strip()[:160]!r}"
        )
        h.host("emu", "gsm", "cancel", "5551234", timeout=15)
        h.sleep(1.0)
    h.ensure_clean()


def set_dnd(h: Harness, state: str):
    if state == "on":
        h.sh("cmd notification set_dnd on >/dev/null 2>&1")
    elif state == "priority":
        h.sh("cmd notification set_dnd priority >/dev/null 2>&1")
    else:
        h.sh("cmd notification set_dnd off >/dev/null 2>&1")
    h.sleep(0.6)


def set_ringer(h: Harness, mode: str):
    h.sh(f"cmd audio set-ringer-mode {mode} >/dev/null 2>&1")
    h.sleep(0.6)


def q5(h: Harness):
    h.log("=== Q5 silent, vibrate, user DND + policy preservation ===")
    # Idle baselines for each mode (probe reset/off)
    h.ensure_clean()
    idle_modes = [
        ("silent", lambda: set_ringer(h, "SILENT"), lambda: set_ringer(h, "NORMAL")),
        ("vibrate", lambda: set_ringer(h, "VIBRATE"), lambda: set_ringer(h, "NORMAL")),
        ("user_dnd", lambda: set_dnd(h, "on"), lambda: set_dnd(h, "off")),
        ("user_dnd_priority", lambda: set_dnd(h, "priority"), lambda: set_dnd(h, "off")),
    ]
    for name, enter, leave in idle_modes:
        enter()
        st = h.notification_state()
        h.log(f"q5 idle {name} state hint={st['listener_hints']} zen={st['zen_mode_setting']} policy={st['consolidated_policy']}")
        rec = h.observe_trigger(
            case=f"q5-idle-{name}",
            group="q5",
            method="idle",
            channel="message_high",
            title=f"Q5 idle {name} baseline",
            text="idle mode baseline allowed message",
            screen_state_name="on_unlocked",
            sample_screen=False,
            wait_after=3.0,
            include_sysui=False,
        )
        leave()
    # Policy before enabling anything (user DND), both full and priority
    set_dnd(h, "on")
    user_policy_full = h.notification_state()
    set_dnd(h, "off")
    set_dnd(h, "priority")
    user_policy_priority = h.notification_state()
    set_dnd(h, "off")
    h.add_state(
        "q5-user-dnd-policy-baseline",
        full_state=user_policy_full,
        priority_state=user_policy_priority,
    )

    for method in ("A", "B"):
        h.ensure_clean()
        h.set_method(method)
        h.sleep(0.5)
        for mode, enter, leave in [
            ("silent", lambda: set_ringer(h, "SILENT"), lambda: set_ringer(h, "NORMAL")),
            ("vibrate", lambda: set_ringer(h, "VIBRATE"), lambda: set_ringer(h, "NORMAL")),
            ("user_dnd", lambda: set_dnd(h, "on"), None),
            ("user_dnd_priority", lambda: set_dnd(h, "priority"), None),
        ]:
            enter()
            pre_mode = h.notification_state()
            h.log(
                f"q5 {method} {mode} state hint={pre_mode['listener_hints']} zen={pre_mode['zen_mode_setting']} "
                f"policy={pre_mode['consolidated_policy']}"
            )
            rec = h.observe_trigger(
                case=f"q5-{method}-{mode}",
                group="q5",
                method=method,
                channel="message_high",
                title=f"[PROBE:ALLOW] Q5 {method} {mode} allowed message",
                text="allowed message under mode",
                screen_state_name="on_unlocked",
                sample_screen=False,
                wait_after=3.0,
                include_sysui=False,
            )
            rec["mode_pre_state"] = pre_mode
            h.results[-1]["mode_pre_state"] = pre_mode
            if method == "B" and mode.startswith("user_dnd"):
                # capture policy with both B rule and user DND
                rec["mode_post_state"] = h.notification_state()
                h.results[-1]["mode_post_state"] = rec["mode_post_state"]
                # remove B rule while user DND stays on (preservation check)
                h.probe_control(b=False)
                h.sleep(0.6)
                after_b_off = h.notification_state()
                baseline = user_policy_priority if mode == "user_dnd_priority" else user_policy_full
                h.record(
                    {
                        "case": f"q5-{method}-{mode}-after-B-off",
                        "group": "q5",
                        "method": method,
                        "subcase": "policy_preservation",
                        "user_policy_baseline": baseline,
                        "mode_pre_state": pre_mode,
                        "state_after_b_off": after_b_off,
                        "user_dnd_still_on": after_b_off["zen_mode_setting"] != "0",
                        "user_dnd_zen_matches_baseline": (
                            after_b_off["zen_mode_setting"] == baseline["zen_mode_setting"]
                        ),
                        "policy_unchanged_vs_baseline": (
                            after_b_off["consolidated_policy"]
                            == baseline["consolidated_policy"]
                        ),
                    }
                )
                h.log(
                    f"q5 {method} {mode} after B off: zen={after_b_off['zen_mode_setting']} "
                    f"policy_same={after_b_off['consolidated_policy'] == baseline['consolidated_policy']} "
                    f"rule={after_b_off['quiet_probe_rule_present']}"
                )
                set_dnd(h, "off")
                # re-enable B for continues? end of this mode loop iteration; restore method below
                h.set_method(method)
                h.sleep(0.4)
            else:
                if leave:
                    leave()
                else:
                    set_dnd(h, "off")
        h.ensure_clean()
        # Order 2 for B policy preservation: user DND on first, enable B, disable B, DND stays
        if method == "B":
            set_dnd(h, "on")
            before_enable = h.notification_state()
            h.probe_control(b=True)
            h.sleep(0.6)
            during = h.notification_state()
            h.probe_control(b=False)
            h.sleep(0.6)
            after_disable = h.notification_state()
            h.record(
                {
                    "case": "q5-B-user-dnd-first-policy",
                    "group": "q5",
                    "method": "B",
                    "subcase": "policy_preservation_user_dnd_first",
                    "user_policy_baseline": user_policy_full,
                    "before_enable_b": before_enable,
                    "during_b": during,
                    "after_disable_b": after_disable,
                    "user_dnd_still_on": after_disable["zen_mode_setting"] != "0",
                    "policy_unchanged_vs_before_enable": (
                        before_enable["consolidated_policy"]
                        == after_disable["consolidated_policy"]
                    ),
                    "policy_unchanged_vs_baseline": (
                        user_policy_full["consolidated_policy"]
                        == after_disable["consolidated_policy"]
                    ),
                    "rule_removed": not after_disable["quiet_probe_rule_present"],
                }
            )
            h.log(
                f"q5 B user-DND-first: before zen={before_enable['zen_mode_setting']} during zen={during['zen_mode_setting']} "
                f"after zen={after_disable['zen_mode_setting']} policy_same={user_policy_full['consolidated_policy'] == after_disable['consolidated_policy']}"
            )
            set_dnd(h, "off")
            h.ensure_clean()
        # ringer mode restore check
        set_ringer(h, "NORMAL")
        h.add_state(f"q5-{method}-final-normal-state", state=h.notification_state())
    # final baseline ring after everything
    h.ensure_clean()
    h.observe_trigger(
        case="q5-final-baseline-after-cleanup",
        group="q5",
        method="idle",
        channel="message_high",
        title="Q5 final baseline after cleanup",
        text="normal ring after clearing modes",
        screen_state_name="on_unlocked",
        sample_screen=False,
        wait_after=2.5,
    )
    h.ensure_clean()



def q6(h: Harness):
    """A and C at delays 0/1/3/5/never across screen on/off/locked, quiet and allowed."""
    h.log("=== Q6 A/C decision delays and banners ===")
    delays = [
        ("0", 3.0),
        ("1", 4.5),
        ("3", 6.5),
        ("5", 8.7),
        ("never", 6.5),
    ]
    screens = ("on_unlocked", "off_unlocked", "off_locked")
    methods = ("A", "C")
    if os.environ.get("QUIET_Q6_DELAYS"):
        wanted = set(os.environ["QUIET_Q6_DELAYS"].split(","))
        delays = [d for d in delays if d[0] in wanted]
    if os.environ.get("QUIET_Q6_METHODS"):
        methods = tuple(m for m in os.environ["QUIET_Q6_METHODS"].split(",") if m)
    if os.environ.get("QUIET_Q6_SCREENS"):
        screens = tuple(s for s in os.environ["QUIET_Q6_SCREENS"].split(",") if s)
    for method in methods:
        for delay, wait_s in delays:
            h.ensure_clean()
            h.set_method(method, delay=delay)
            h.sleep(0.4)
            for screen in screens:
                for decision in ("quiet", "allow"):
                    st = h.screen_setup(screen)
                    h.set_quiet(decision == "quiet")
                    case = f"q6-{method}-d{delay}-{screen}-{decision}"
                    h.log(f"q6 {case} screen={st}")
                    rec = h.observe_trigger(
                        case=case,
                        group="q6",
                        method=method,
                        channel="message_high",
                        title=f"Q6 {method} delay {delay} {decision}",
                        text=f"delay matrix {method} delay {delay} {decision}",
                        screen_state_name=screen,
                        sample_screen=True,
                        screenshot=(screen == "on_unlocked"),
                        wait_after=wait_s,
                        include_sysui=True,
                    )
                    rec["delay_label"] = delay
                    rec["decision_label"] = decision
                    rec["pre_screen"] = st
                    h.flush_results()
            h.ensure_clean()


def q7(h: Harness):
    """Method C: what happens to a held message if the probe dies mid-hold."""
    h.log("=== Q7 method C mid-hold death/force-stop ===")
    specs = [
        ("q7-C-hold3-allow-force-stop", "allow", "3", 1.0, "force-stop"),
        ("q7-C-hold3-quiet-force-stop", "quiet", "3", 1.0, "force-stop"),
        ("q7-C-hold3-allow-kill9-near-return", "allow", "3", 2.7, "kill9"),
        ("q7-C-hold3-quiet-kill9-near-return", "quiet", "3", 2.7, "kill9"),
        ("q7-C-hold5-allow-force-stop", "allow", "5", 1.0, "force-stop"),
    ]
    for name, decision, delay, kill_after_s, action in specs:
        h.ensure_clean()
        h.screen_setup("on_unlocked")
        h.set_method("C", delay=delay)
        h.set_quiet(decision == "quiet")
        h.sleep(0.5)
        h.sender_clear()
        h.probe_clear_notifications()
        h.sleep(0.4)
        h.logcat_clear()
        h.clear_probe_events()
        play_before, focus_before = h.audio_sections()
        vib_before = h.vibrator_lines()
        nid = h.next_id()
        expr = f"message after probe death mid-hold {decision}"
        key_hint = f"0|{SENDER_PKG}|{nid}|null|"
        post_mono = time.monotonic()
        post_host = h.now_ms()
        h.sender_post("message_high", nid, f"Q7 {name}", expr)
        post_info = h.read_sender_line(nid, timeout=2.0)
        post_wall = post_info["wallMs"] if post_info else post_host
        # wait until the requested point in the hold
        while time.monotonic() - post_mono < kill_after_s:
            time.sleep(0.03)
        kill_wall = h.now_ms()
        pid_before = h.sh_q(f"pidof {PROBE_PKG}") or None
        killed9 = False
        pid_after_am = None
        if action == "force-stop":
            h.sh(f"am force-stop {PROBE_PKG} >/dev/null 2>&1")
            pid_after = h.sh_q(f"pidof {PROBE_PKG}") or None
        else:
            h.sh(f"am kill {PROBE_PKG} >/dev/null 2>&1")
            h.sleep(0.06)
            pid_after_am = h.sh_q(f"pidof {PROBE_PKG}") or None
            if pid_after_am:
                h.sh(f"kill -9 {pid_after_am} >/dev/null 2>&1")
                killed9 = True
                h.sleep(0.04)
            pid_after = h.sh_q(f"pidof {PROBE_PKG}") or None
        kill_done_wall = h.now_ms()
        total_wait = 6.5 if delay == "3" else 8.7
        while time.monotonic() - post_mono < total_wait:
            time.sleep(0.05)
        play_after, focus_after = h.audio_sections()
        vib_after = h.vibrator_lines()
        play_new = new_lines(play_before, play_after)
        focus_new = new_lines(focus_before, focus_after)
        vib_new = new_lines(vib_before, vib_after)
        starts, focus_req = h.parse_audio_diff(play_new, focus_new)
        vib_entries = h.parse_vib_diff(vib_new)
        heads = h.heads_up_from_logcat(post_wall)
        events_all = h.read_probe_events()
        idx = 0
        for i, ev in enumerate(events_all):
            if ev.get("event") == "events_cleared":
                idx = i + 1
        events = events_all[idx:]
        first_start = min(starts, key=lambda s: s["time_ms"]) if starts else None
        first_head = min((x for x in heads if x["state"] == 1), key=lambda x: x["time_ms"], default=None)
        hold_ev = next((e for e in events if e.get("event") == "hold"), None)
        returned_ev = next((e for e in events if e.get("event") == "returned"), None)
        expected_return = None
        if hold_ev and hold_ev.get("returnAtWallMs"):
            try:
                expected_return = int(hold_ev["returnAtWallMs"])
            except Exception:
                expected_return = None
        st_after = h.notification_state(wait_shade_id=key_hint)
        rec = {
            "case": name,
            "group": "q7",
            "method": "C",
            "decision_label": decision,
            "delay_label": delay,
            "action": action,
            "kill_after_requested_ms": int(kill_after_s * 1000),
            "post": post_info,
            "id": nid,
            "key": key_hint,
            "pid_before": pid_before,
            "pid_after_am_kill": pid_after_am,
            "kill9_used": killed9,
            "pid_after_kill": pid_after,
            "kill_wall_ms": kill_wall,
            "kill_done_wall_ms": kill_done_wall,
            "kill_after_actual_ms": kill_wall - post_wall,
            "expected_return_wall_ms": expected_return,
            "probe_events_after": events,
            "audio_starts": starts,
            "audio_sound_started": bool(first_start),
            "audio_first_start": first_start,
            "audio_delay_post_to_start_ms": (
                first_start["time_ms"] - post_wall if first_start else None
            ),
            "audio_delay_from_expected_return_ms": (
                first_start["time_ms"] - expected_return
                if first_start and expected_return
                else None
            ),
            "audio_new_lines": play_new,
            "focus_new_lines": [l for l in focus_new if l.strip()][:20],
            "vibration_entries": vib_entries,
            "vibrated": bool(vib_entries),
            "vibration_new_lines": vib_new,
            "heads_up": heads,
            "heads_up_shown": any(x["state"] == 1 for x in heads),
            "heads_up_delay_from_expected_return_ms": (
                first_head["time_ms"] - expected_return
                if first_head and expected_return
                else None
            ),
            "after": st_after,
            "shade": {
                "sender_in_shade": any(key_hint in k for k in st_after.get("shade_keys", [])),
                "key_in_shade": st_after.get("key_in_shade"),
            },
        }
        if returned_ev and expected_return:
            try:
                rec["returned_lateness_ms"] = int(returned_ev.get("latenessMs", 0))
                rec["returned_actual_wall_ms"] = int(returned_ev.get("actualReturnAtWallMs", 0))
                rec["returned_delay_from_expected_ms"] = (
                    rec["returned_actual_wall_ms"] - expected_return
                )
            except Exception:
                pass
        h.record(rec)
        h.ensure_clean()

def _q8_events_since_clear(h):
    events_all = h.read_probe_events()
    idx = 0
    for i, ev in enumerate(events_all):
        if ev.get("event") == "events_cleared":
            idx = i + 1
    return events_all[idx:]


def _q8_collect_trigger(h, env, case, decision, title, text, wait_after, role="test"):
    """Post one sender notification and collect probe, audio, vibration, heads-up and binder evidence."""
    play_before, focus_before, vib_before = h.prep_trigger()
    nid = h.next_id()
    key_hint = f"0|{SENDER_PKG}|{nid}|null|"
    post_host = h.now_ms()
    h.sender_post("message_high", nid, title, text)
    post_info = h.read_sender_line(nid, timeout=2.0)
    post_wall = post_info["wallMs"] if post_info else post_host
    started = time.monotonic()
    time.sleep(wait_after)
    elapsed = time.monotonic() - started
    play_after, focus_after = h.audio_sections()
    vib_after = h.vibrator_lines()
    play_new = new_lines(play_before, play_after)
    focus_new = new_lines(focus_before, focus_after)
    vib_new = new_lines(vib_before, vib_after)
    starts, focus_req = h.parse_audio_diff(play_new, focus_new)
    vib_entries = h.parse_vib_diff(vib_new)
    first_start = min(starts, key=lambda s: s["time_ms"]) if starts else None
    heads = h.heads_up_from_logcat(post_wall)
    binder = h.heads_up_binder_events(key_hint, since_ms=post_wall)
    events = _q8_events_since_clear(h)
    st_after = h.notification_state(wait_shade_id=key_hint)
    for ev in events:
        if "wallMs" in ev and post_wall:
            ev["offset_from_post_ms"] = ev["wallMs"] - post_wall
    for b in binder:
        b["offset_from_post_ms"] = b["time_ms"] - post_wall

    def first_event(name, **filters):
        for ev in events:
            if ev.get("event") != name:
                continue
            if all(str(ev.get(k)) == str(v) for k, v in filters.items()):
                return ev
        return None

    received_ev = first_event("received")
    hold_ev = first_event("hold")
    snoozed_evs = [e for e in events if e.get("event") == "snoozed_check"]
    snz_hold = next((e for e in snoozed_evs if e.get("phase") == "hold"), None)
    decision_ev = first_event("decision")
    early_finish = first_event("early_finish")
    early_quiet = first_event("early_quiet")
    returned_ev = first_event("returned")
    mute_ev = first_event("mute")
    ring_ev = first_event("ring")
    expected_return = None
    if hold_ev and hold_ev.get("returnAtWallMs"):
        try:
            expected_return = int(hold_ev["returnAtWallMs"])
        except Exception:
            expected_return = None
    actual_return = None
    if returned_ev and returned_ev.get("actualReturnAtWallMs"):
        try:
            actual_return = int(returned_ev["actualReturnAtWallMs"])
        except Exception:
            actual_return = None
    split_ms = (actual_return - 50) if actual_return else post_wall + 1000
    arrival_binder = [b for b in binder if b["time_ms"] < split_ms]
    return_binder = [b for b in binder if b["time_ms"] >= split_ms]
    arrival_starts = [b for b in arrival_binder if b["kind"] == "start_binding"]
    return_starts = [b for b in return_binder if b["kind"] == "start_binding"]
    arrival_show = [b for b in arrival_binder if b["kind"] == "show_notification"]
    return_show = [b for b in return_binder if b["kind"] == "show_notification"]
    hold_wall = hold_ev["wallMs"] if hold_ev else None
    first_arrival_start = arrival_starts[0] if arrival_starts else None
    first_return_start = return_starts[0] if return_starts else None
    heads_before_return = [
        x for x in heads if x.get("state") == 1 and x["time_ms"] < split_ms
    ]
    heads_after_return = [
        x for x in heads if x.get("state") == 1 and x["time_ms"] >= split_ms
    ]
    rec = {
        "case": case,
        "group": "q8-baseline" if role == "baseline" else "q8",
        "role": role,
        "env": env,
        "decision_label": decision,
        "id": nid,
        "key": key_hint,
        "title": title,
        "text": text,
        "post": post_info or {"raw": None, "wallMs": post_host, "source": "host_fallback"},
        "post_wall_ms": post_wall,
        "post_fallback": post_info is None,
        "wait_after_s": wait_after,
        "elapsed_wait_s": round(elapsed, 3),
        "probe_events": events,
        "binder_events": binder,
        "arrival_binder": arrival_binder,
        "return_binder": return_binder,
        "received_wall_offset_ms": (
            received_ev["wallMs"] - post_wall if received_ev else None
        ),
        "hold_wall_offset_ms": hold_wall - post_wall if hold_wall else None,
        "hold_return_at_wall_ms": expected_return,
        "snoozed_check_hold_offset_ms": (
            snz_hold["wallMs"] - post_wall if snz_hold else None
        ),
        "snoozed_check_hold": (snz_hold.get("snoozed") if snz_hold else None),
        "decision_wall_offset_ms": (
            decision_ev["wallMs"] - post_wall if decision_ev else None
        ),
        "decision_value": decision_ev.get("decision") if decision_ev else None,
        "decision_phase": decision_ev.get("phase") if decision_ev else None,
        "early_finish_offset_ms": (
            early_finish["wallMs"] - post_wall if early_finish else None
        ),
        "early_finish_accepted": (
            early_finish.get("accepted") if early_finish else None
        ),
        "early_quiet_offset_ms": (
            early_quiet["wallMs"] - post_wall if early_quiet else None
        ),
        "early_quiet_accepted": (
            early_quiet.get("accepted") if early_quiet else None
        ),
        "returned_wall_offset_ms": (
            returned_ev["wallMs"] - post_wall if returned_ev else None
        ),
        "returned_actual_wall_ms": actual_return,
        "returned_lateness_ms": (
            int(returned_ev.get("latenessMs", 0)) if returned_ev else None
        ),
        "returned_content_matches_decision": (
            returned_ev.get("content_matches_decision") if returned_ev else None
        ),
        "mute_event": bool(mute_ev),
        "ring_event": bool(ring_ev),
        "ring_wall_offset_ms": ring_ev["wallMs"] - post_wall if ring_ev else None,
        "audio_started": bool(first_start),
        "audio_first_start_offset_ms": (
            first_start["time_ms"] - post_wall if first_start else None
        ),
        "vibrated": bool(vib_entries),
        "vib_entries_count": len(vib_entries),
        "heads_up_shown_event": any(x.get("state") == 1 for x in heads),
        "heads_up_shown_before_return": bool(heads_before_return),
        "heads_up_shown_at_return": bool(heads_after_return),
        "heads_up_first_offset_ms": (
            min(x["time_ms"] for x in heads if x.get("state") == 1) - post_wall
            if any(x.get("state") == 1 for x in heads)
            else None
        ),
        "arrival_start_binding_count": len(arrival_starts),
        "arrival_start_binding_offsets_ms": [
            b["time_ms"] - post_wall for b in arrival_starts
        ],
        "arrival_first_start_binding_offset_ms": (
            first_arrival_start["time_ms"] - post_wall if first_arrival_start else None
        ),
        "arrival_gap_banner_minus_hold_ms": (
            first_arrival_start["time_ms"] - hold_wall
            if first_arrival_start and hold_wall
            else None
        ),
        "near_miss_arrival_start_binding": bool(arrival_starts),
        "arrival_show_notification_count": len(arrival_show),
        "return_start_binding_count": len(return_starts),
        "return_start_binding_offsets_from_post_ms": [
            b["time_ms"] - post_wall for b in return_starts
        ],
        "return_start_binding_offsets_from_return_ms": (
            [b["time_ms"] - actual_return for b in return_starts] if actual_return else None
        ),
        "return_gap_banner_minus_return_ms": (
            first_return_start["time_ms"] - actual_return
            if first_return_start and actual_return
            else None
        ),
        "return_show_notification_count": len(return_show),
        "banner_at_arrival_failure": bool(arrival_starts or heads_before_return),
        "shade_sender_present": any(key_hint in k for k in st_after.get("shade_keys", [])),
    }
    return rec


def q8(h: Harness):
    """Probe v6 method C: 50 idle + 50 under CPU load, screen on, hold 5 s decide 1 s.

    Alternates quiet/allow (25 each per env). Records the hide offset, every SystemUI
    HeadsUpViewBinder start (near miss on arrival), actual banner state, and return behavior.
    Also runs a small unheld baseline per env for the typical arrival->banner onset.
    """
    envs = [e.strip() for e in os.environ.get("QUIET_Q8_ENVS", "idle,loaded").split(",") if e.strip()]
    counts = {
        "idle": int(os.environ.get("QUIET_Q8_IDLE", "50")),
        "loaded": int(os.environ.get("QUIET_Q8_LOADED", "50")),
    }
    baseline_n = int(os.environ.get("QUIET_Q8_BASELINE", "5"))
    hold_s = os.environ.get("QUIET_Q8_HOLD", "5")
    decide_s = os.environ.get("QUIET_Q8_DECIDE", "1")
    wait_after = float(os.environ.get("QUIET_Q8_WAIT", "2.2"))
    h.log(f"=== Q8 probe 50+50 method C hold={hold_s} decide={decide_s} envs={envs} ===")
    h.screen_setup("on_unlocked")
    h.press_home()
    cores = h.sh_q("nproc") or "4"
    try:
        cores_n = int(cores)
    except Exception:
        cores_n = 4

    for env in envs:
        n = counts.get(env, 50)
        load_procs = []
        if env == "loaded":
            workers = max(2, cores_n)
            h.add_state(
                f"q8-load-start",
                env=env,
                cores=cores_n,
                workers=workers,
                loadavg_before=h.sh_q("cat /proc/loadavg"),
            )
            for _ in range(workers):
                load_procs.append(
                    subprocess.Popen(
                        ADB + ["shell", "while :; do :; done"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                )
            time.sleep(1.0)
            h.log(
                f"q8 loaded env: workers={workers} cores={cores_n} loadavg={h.sh_q('cat /proc/loadavg')}"
            )
            h.add_state(
                "q8-load-running",
                env=env,
                workers=workers,
                cores=cores_n,
                loadavg=h.sh_q("cat /proc/loadavg"),
            )
        try:
            # Baselines: probe methods off, same sender/screen, unheld banner onset.
            if baseline_n > 0:
                h.ensure_clean()
                h.screen_setup("on_unlocked")
                h.set_method(None, hold="0", decide="0")
                h.sleep(0.4)
                for i in range(1, baseline_n + 1):
                    rec = _q8_collect_trigger(
                        h,
                        env,
                        f"q8-baseline-{env}-r{i}",
                        "allow",
                        f"Q8 baseline {env} r{i}",
                        f"q8 baseline {env} unheld r{i}",
                        1.1,
                        role="baseline",
                    )
                    h.record(rec)
                    h.log(
                        f"q8 baseline {env} r{i}: binder_start_offset="
                        f"{rec['arrival_first_start_binding_offset_ms']} "
                        f"heads_up={rec['heads_up_first_offset_ms']} "
                        f"loadavg={h.sh_q('cat /proc/loadavg')}"
                    )
            # Test runs: method C with separated hold and decide.
            h.set_method("C", hold=hold_s, decide=decide_s)
            h.sleep(0.5)
            for rep in range(1, n + 1):
                decision = "quiet" if rep % 2 == 1 else "allow"
                h.set_quiet(decision == "quiet")
                rec = _q8_collect_trigger(
                    h,
                    env,
                    f"q8-{env}-r{rep}-{decision}",
                    decision,
                    f"Q8 {env} {decision} r{rep}",
                    f"q8 {env} {decision} rep {rep}",
                    wait_after,
                    role="test",
                )
                rec["rep"] = rep
                rec["cores"] = cores_n
                rec["loadavg"] = h.sh_q("cat /proc/loadavg")
                if rec["post_wall_ms"]:
                    rec["offset_hold_from_post_ms"] = rec["hold_wall_offset_ms"]
                if rec.get("early_finish_offset_ms") is not None:
                    rec["hold_to_early_finish_ms"] = (
                        rec["early_finish_offset_ms"] - rec["hold_wall_offset_ms"]
                        if rec["hold_wall_offset_ms"] is not None
                        else None
                    )
                if rec.get("early_quiet_offset_ms") is not None:
                    rec["hold_to_early_quiet_ms"] = (
                        rec["early_quiet_offset_ms"] - rec["hold_wall_offset_ms"]
                        if rec["hold_wall_offset_ms"] is not None
                        else None
                    )
                h.record(rec)
                h.log(
                    f"q8 {env} r{rep} {decision}: "
                    f"recv={rec['received_wall_offset_ms']} hold={rec['hold_wall_offset_ms']} "
                    f"snoozed={rec['snoozed_check_hold_offset_ms']} "
                    f"arr_heads={rec['heads_up_first_offset_ms']} "
                    f"arr_start_bind={rec['arrival_first_start_binding_offset_ms']} "
                    f"gap={rec['arrival_gap_banner_minus_hold_ms']} "
                    f"near_miss={rec['near_miss_arrival_start_binding']} "
                    f"ret={rec['returned_wall_offset_ms']} "
                    f"ret_late={rec['returned_lateness_ms']} "
                    f"ret_start_bind={rec['return_start_binding_offsets_from_return_ms']} "
                    f"ring={rec['ring_event']} audio={rec['audio_started']} vib={rec['vibrated']} "
                    f"loadavg={rec['loadavg']}"
                )
        finally:
            for p in load_procs:
                try:
                    p.terminate()
                except Exception:
                    pass
            time.sleep(0.4)
            for p in load_procs:
                if p.poll() is None:
                    try:
                        p.kill()
                    except Exception:
                        pass
            h.sh("pkill -f 'while :;[ ]do :; done' >/dev/null 2>&1")
            time.sleep(0.8)
            if env == "loaded":
                h.add_state(
                    "q8-load-stopped",
                    env=env,
                    loadavg=h.sh_q("cat /proc/loadavg"),
                    survivors=len(load_procs),
                )
                h.log(f"q8 loaded env stopped: loadavg={h.sh_q('cat /proc/loadavg')}")
        h.ensure_clean()


if __name__ == "__main__":
    main()
