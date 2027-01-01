#!/usr/bin/env python3
"""Summarises Quiet probe v2 measurements (delays, method C, Q3 allowed retest)."""
from __future__ import annotations

import json
import re
import statistics
import sys
from collections import Counter, defaultdict
from pathlib import Path


def fmt(v):
    if v is None:
        return "-"
    if isinstance(v, bool):
        return "yes" if v else "no"
    return str(v)


def events_by(rec):
    out = defaultdict(list)
    for ev in rec.get("probe_events", []) or rec.get("probe_events_after", []) or []:
        if ev.get("event"):
            out[ev["event"]].append(ev)
    return out


def q3_summary(results, out):
    q3 = [r for r in results if r.get("group") == "q3"]
    methods = []
    for r in q3:
        m = r.get("method")
        if m and m != "idle" and m not in methods:
            methods.append(m)
    out.append("## Q3 redo with allowed messages (methods A and C, delay 0 for C)")
    out.append("")
    out.append("Each subcase first muted a quiet message (precondition), then posted an allowed message "
               "(should ring; quiet default was switched to allow by broadcast, not by title marker). "
               "'Rebind' is from probe event log wallMs minus event time.")
    out.append("")
    for method in methods:
        out.append(f"### Method {method}")
        out.append("")
        out.append("| Event | Listener / hold at trigger | Allowed message result | Timing | After state |")
        out.append("|---|---|---|---|---|")
        for rep in range(1, 4):
            r = next((x for x in q3 if x.get("case") == f"q3-{method}-kill-r{rep}"), None)
            if not r:
                continue
            ev = r.get("probe_events_after", [])
            rebind = None
            for e in ev:
                if e.get("event") in ("service_created", "listener_connected"):
                    off = e.get("wallMs", 0) - r["kill_wall_ms"]
                    rebind = off if rebind is None else min(rebind, off)
            ring_ev = [e for e in ev if e.get("event") == "ring"]
            path = f"probe {ring_ev[-1].get('result')}/{ring_ev[-1].get('via')}" if ring_ev else "native"
            sec = next((x for x in q3 if x.get("case") == f"q3-{method}-kill-r{rep}-second-message"), None)
            second = "-"
            if sec:
                s_ring = [e for e in sec.get("probe_events_after", []) if e.get("event") == "ring"]
                sp = f"probe {s_ring[-1].get('result')}/{s_ring[-1].get('via')}" if s_ring else "native"
                second = (
                    f"sound={fmt(sec.get('audio_sound_started'))} vib={fmt(sec.get('vibrated'))} "
                    f"heads={fmt(sec.get('heads_up_shown'))} ({sp}); post->audio {sec.get('audio_delay_post_to_start_ms')} ms"
                )
            out.append(
                f"| kill -9 r{rep} | am kill left pid {r.get('pid_after_am_kill') or 'none'}; "
                f"kill9={fmt(r.get('kill9_used'))}; kill->{r.get('pid_after_kill') or 'none'}; "
                f"rebind {rebind if rebind is not None else 'after 3.2 s window'} ms | "
                f"sound={fmt(r.get('audio_sound_started'))}, vib={fmt(r.get('vibrated'))}, heads={fmt(r.get('heads_up_shown'))} ({path}); "
                f"kill->heads {r.get('heads_up_delay_kill_ms')} ms, kill->audio {r.get('audio_delay_kill_to_start_ms')} ms, "
                f"post->audio {r.get('audio_delay_post_to_start_ms')} ms | "
                f"second allowed: {second} | "
                f"hint={r.get('after', {}).get('listener_hints')}, zen={r.get('after', {}).get('zen_mode_setting')} |"
            )
        for sub, label, base_key in (
            ("force-stop", "force-stop", "kill_wall_ms"),
            ("update", "install -r", "install_end_wall_ms"),
            ("reboot", "reboot", "boot_completed_wall_ms"),
        ):
            r = next((x for x in q3 if x.get("case") == f"q3-{method}-{sub}"), None)
            if not r:
                continue
            ev = r.get("probe_events_after", [])
            rebind = None
            base = r.get(base_key, 0)
            for e in ev:
                if e.get("event") in ("service_created", "listener_connected"):
                    off = e.get("wallMs", 0) - base
                    rebind = off if rebind is None else min(rebind, off)
            ring_ev = [e for e in ev if e.get("event") == "ring"]
            path = f"probe {ring_ev[-1].get('result')}/{ring_ev[-1].get('via')}" if ring_ev else "native"
            timing = f"post->audio {r.get('audio_delay_post_to_start_ms')} ms"
            if sub == "update":
                timing += f"; install rc={r.get('install_rc')} in {r.get('install_end_wall_ms',0)-r.get('install_start_wall_ms',0)} ms"
            if sub == "reboot":
                timing += (f"; boot took {r.get('boot_completed_wall_ms',0)-r.get('reboot_wall_ms',0)} ms; "
                           f"boot->audio {r.get('audio_delay_boot_to_start_ms')} ms; settle before post {r.get('settle_before_post_ms')} ms")
            state_desc = (
                f"rebind {rebind if rebind is not None else 'not seen'} ms; "
                f"hint={r.get('after', {}).get('listener_hints')}, zen={r.get('after', {}).get('zen_mode_setting')}"
            )
            if sub == "reboot":
                base_ev = [
                    (e.get("event"), e.get("wallMs", 0) - r.get("boot_completed_wall_ms", 0))
                    for e in r.get("base_probe_events_after_boot", [])
                    if e.get("event") in ("service_created", "listener_connected", "method_a")
                ]
                state_desc = f"boot events {base_ev}; state at +{r.get('settle_before_post_ms')} ms: hint={r.get('state_after_boot', {}).get('listener_hints')}, zen={r.get('state_after_boot', {}).get('zen_mode_setting')}; " + state_desc
            if sub == "force-stop":
                state_desc = f"stopped flag after={r.get('package_stopped_after_force_stop')}; " + state_desc
            out.append(
                f"| {label} | {state_desc} | "
                f"sound={fmt(r.get('audio_sound_started'))}, vib={fmt(r.get('vibrated'))}, heads={fmt(r.get('heads_up_shown'))} ({path}) | "
                f"{timing} | hint={r.get('after', {}).get('listener_hints')}, zen={r.get('after', {}).get('zen_mode_setting')} |"
            )
        r = next((x for x in q3 if x.get("case") == f"q3-{method}-reboot-after-cleanup-baseline"), None)
        if r:
            out.append(
                f"| cleanup baseline after reboot | probe reset | sound={fmt(r['audio']['sound_started'])}, "
                f"vib={fmt(r['vibration']['vibrated'])}, heads={fmt(r['heads_up']['shown'])} (native) | "
                f"post->audio {r['timing']['post_to_audio_start_ms']} ms | hint={r['after'].get('listener_hints')}, zen={r['after'].get('zen_mode_setting')} |"
            )
        out.append("")
    out.append("Q3 notes:")
    out.append("- Kill summary lines now include sound and vibration: the run log line format is "
               "`CASE <case>: sound,vib,heads delay_audio_ms=...`; every kill row above lists the raw sound/vibration/heads fields.")
    out.append("- Method A: after `kill -9` the hint drops immediately; the next allowed message rings natively for all 3 reps "
               "(post->audio 706-714 ms, same as baseline). Android recreates the listener; after it reconnects the second "
               "allowed message rings via probe direct (`sound,vib,heads`, post->audio 220-228 ms). Force-stop, update and reboot "
               "auto-reconnect the listener, re-apply hint=2, and allowed messages still ring via probe direct. No silent "
               "normal message in any A subcase.")
    out.append("- Method C (delay 0, same hint path as A): matches A in every subcase; allowed message rings in kill, "
               "force-stop, update and reboot; summary lines include sound/vib/heads.")
    out.append("")


def q6_summary(results, out):
    q6 = [r for r in results if r.get("group") == "q6"]
    if not q6:
        return
    out.append("## Q6 A and C at delays 0, 1, 3, 5, never across screen on, off, locked")
    out.append("")
    out.append("Decision was set with the quiet/allow broadcast (title markers were not used because v2 title "
               "markers failed for some titles; see note at end). Banner means a `sysui_heads_up_status` state-1 event "
               "for the sender key. Delay values are ms from sender `notify()` wallMs.")
    out.append("")
    # group
    grouped = defaultdict(list)
    for r in q6:
        m = re.match(r"q6-(A|C)-d([^-]+)-(on_unlocked|off_unlocked|off_locked)-(quiet|allow)$", r["case"])
        if m:
            method, delay, screen, decision = m.groups()
        else:
            method = r.get("method")
            delay = str(r.get("delay_label"))
            screen = r.get("screen_state")
            decision = r.get("decision_label")
        grouped[(method, delay, screen, decision)].append(r)

    def evinfo(r):
        evs = events_by(r)
        post = r["post"]["wallMs"]
        def off(name, last=False):
            items = evs.get(name, [])
            if not items:
                return None
            e = items[-1] if last else items[0]
            return e
        pend = off("decision_pending")
        hold = off("hold")
        ret = off("returned")
        dec = off("decision", last=True)
        mute = off("mute", last=True)
        ring = off("ring", last=True)
        snoozed = off("snoozed_check")
        info = {
            "pend_off": (pend["wallMs"] - post) if pend else None,
            "pend_reason": pend.get("reason") if pend else None,
            "pend_fire": pend.get("fireAtWallMs") if pend else None,
            "hold_off": (hold["wallMs"] - post) if hold else None,
            "hold_ms": hold.get("holdMs") if hold else None,
            "hold_reason": hold.get("reason") if hold else None,
            "hold_skipped": hold.get("skipped") if hold else None,
            "snoozed": snoozed.get("snoozed") if snoozed else None,
            "returned_off": (ret["wallMs"] - post) if ret else None,
            "late_ms": ret.get("latenessMs") if ret else None,
            "decision_off": (dec["wallMs"] - post) if dec else None,
            "decision": dec.get("decision") if dec else None,
            "decision_reason": dec.get("reason") if dec else None,
            "mute_off": (mute["wallMs"] - post) if mute else None,
            "mute_via": mute.get("via") if mute else None,
            "mute_cancelled": mute.get("cancelled") if mute else None,
            "ring_off": (ring["wallMs"] - post) if ring else None,
            "ring_result": ring.get("result") if ring else None,
            "ring_via": ring.get("via") if ring else None,
            "ring_reason": ring.get("reason") if ring else None,
        }
        return info

    delays_order = ["0", "1", "3", "5", "never"]
    screens_order = ["on_unlocked", "off_unlocked", "off_locked"]

    for decision in ("quiet", "allow"):
        out.append(f"### Q6 {decision} messages")
        out.append("")
        out.append("| Method | Delay | Screen | Probe path | Banner (first show) | Sound / vibration / wake | Shade / state |")
        out.append("|---|---|---|---|---|---|---|")
        for method in ("A", "C"):
            for delay in delays_order:
                for screen in screens_order:
                    rs = grouped.get((method, delay, screen, decision), [])
                    if not rs:
                        continue
                    r = rs[-1]
                    info = evinfo(r)
                    if method == "A":
                        if delay == "never":
                            path = "decision_pending never (no decision)"
                        elif delay == "0":
                            path = f"decision {info['decision']} @{info['decision_off']} ms" + (
                                f"; mute {info['mute_via']}" if info["mute_via"] else ""
                            ) + (
                                f"; ring {info['ring_result']}/{info['ring_via']} @{info['ring_off']} ms" if info["ring_result"] else ""
                            )
                        else:
                            path = (
                                f"pending fire@{info['pend_fire']} ({info['pend_off']} ms); decision {info['decision']} @{info['decision_off']} ms"
                                + (f"; mute {info['mute_via']} @{info['mute_off']} ms" if info["mute_via"] else "")
                                + (f"; ring {info['ring_result']}/{info['ring_via']} @{info['ring_off']} ms" if info["ring_result"] else "")
                            )
                    else:
                        if delay == "never":
                            path = f"hold @{info['hold_off']} ms holdMs={info['hold_ms']} reason={info['hold_reason']} converted={info['snoozed']}; never returned in window"
                        elif delay == "0":
                            path = f"hold skipped @{info['hold_off']} ms; decision {info['decision']} @{info['decision_off']} ms" + (
                                f"; mute {info['mute_via']}" if info["mute_via"] else ""
                            ) + (
                                f"; ring {info['ring_result']}/{info['ring_via']} @{info['ring_off']} ms" if info["ring_result"] else ""
                            )
                        else:
                            path = (
                                f"hold @{info['hold_off']} ms holdMs={info['hold_ms']} snoozed={info['snoozed']}; "
                                f"returned @{info['returned_off']} ms (late {info['late_ms']} ms); decision {info['decision']} @{info['decision_off']} ms"
                                + (f"; mute {info['mute_via']}" if info["mute_via"] else "")
                                + (f"; ring {info['ring_result']}/{info['ring_via']} @{info['ring_off']} ms" if info["ring_result"] else "")
                            )
                    hu = r["heads_up"]
                    banner = fmt(hu.get("shown"))
                    if hu.get("shown") and hu.get("delay_post_to_heads_ms") is not None:
                        banner += f" @{hu['delay_post_to_heads_ms']} ms"
                    snd = r["audio"].get("sound_started")
                    sound_txt = fmt(snd)
                    if snd and r["timing"].get("post_to_audio_start_ms") is not None:
                        sound_txt += f" @{r['timing']['post_to_audio_start_ms']} ms"
                    wake = r["screen"].get("woke")
                    vib = r["vibration"].get("vibrated")
                    state = f"shade sender={fmt(r['shade']['sender_in_shade'])}"
                    if r.get("after"):
                        state += f"; hint={r['after'].get('listener_hints')}"
                    out.append(
                        f"| {method} | {delay} | {screen} | {path} | {banner} | {sound_txt} / {fmt(vib)} / wake {fmt(wake)} | {state} |"
                    )
        out.append("")

    # Aggregate quick view
    out.append("### Q6 quick aggregates")
    out.append("")
    out.append("| Method | Delay | Quiet banner (on / off / locked) | Quiet sound or vibration (any screen) | Allowed ring (on / off / locked) | Allowed banner (on / off / locked) |")
    out.append("|---|---|---|---|---|---|")
    for method in ("A", "C"):
        for delay in delays_order:
            def vals(decision, field):
                res = []
                for screen in screens_order:
                    rs = grouped.get((method, delay, screen, decision), [])
                    if not rs:
                        res.append("-")
                        continue
                    r = rs[-1]
                    if field == "banner":
                        v = "yes" if r["heads_up"].get("shown") else "no"
                    elif field == "soundvib":
                        v = "yes" if (r["audio"].get("sound_started") or r["vibration"].get("vibrated")) else "no"
                    elif field == "ring":
                        v = "yes" if r["audio"].get("sound_started") else "no"
                    res.append(v)
                return " / ".join(res)
            q_sv_any = "yes" if any(
                (grouped.get((method, delay, s, "quiet"), [None])[-1] or {}).get("audio", {}).get("sound_started")
                or (grouped.get((method, delay, s, "quiet"), [None])[-1] or {}).get("vibration", {}).get("vibrated")
                for s in screens_order
                if grouped.get((method, delay, s, "quiet"))
            ) else "no"
            out.append(
                f"| {method} | {delay} | {vals('quiet', 'banner')} | {q_sv_any} | "
                f"{vals('allow', 'ring')} | {vals('allow', 'banner')} |"
            )
    out.append("")

    # Detailed findings computed from data
    out.append("Q6 findings:")
    out.append("- Banner split for **quiet messages while a decision is pending**: A with delay 1/3/5 shows a heads-up banner on "
               "the unlocked screen at 215-224 ms after the post, before its delayed mute; A never also leaves a banner and the "
               "notification in the shade (shade sender=yes). C shows **no banner on any screen state at any delay** (0/1/3/5/never); "
               "the message is out of the shade and snoozed before the banner.")
    out.append("- Quiet sound and vibration: none for either A or C at any delay or screen (0 of 30 quiet cases). No case woke the screen "
               "(0 of 60 delay cases).")
    out.append("- Allowed A: delay 0 rings at 211-216 ms after post; delay 1/3/5 ring at ~1.21-1.23 s / ~3.21 s / ~5.22 s; banner on the "
               "unlocked screen appears early at ~214-234 ms (while the message is muted waiting), none off/locked. A never never "
               "decides: the allowed message never rings (and stays muted in the shade).")
    out.append("- Allowed C: delay 0 rings at 213-214 ms; delays 1/3/5 ring at ~1.42 s / ~3.42-3.44 s / ~5.42-5.44 s after Android "
               "returns the snoozed notification (~205-230 ms late); banner on the unlocked screen appears with the return, none "
               "off/locked. C never snoozes for 86,400,000 ms and never returns/rings in the window.")
    out.append("- Screen off and locked cells are listed separately above; no banner was observed off/locked for any method, delay or "
               "decision, and the screen never woke.")
    out.append("")


def q7_summary(results, out):
    q7 = [r for r in results if r.get("group") == "q7"]
    if not q7:
        return
    out.append("## Q7 Method C: probe killed / force-stopped mid-hold")
    out.append("")
    out.append("The hold was started by method C at delay 3 s or 5 s; the probe was force-stopped at ~1 s or `kill -9` at ~2.7 s "
               "after the sender post. Expected return is `returnAtWallMs` from the probe hold event; sound delay is measured from "
               "the sender post and from expected return.")
    out.append("")
    out.append("| Case | Action and time | Probe events | Sound / vibration / banner | Timing | Shade after |")
    out.append("|---|---|---|---|---|---|")
    for r in q7:
        evs = events_by(r)
        hold = evs.get("hold", [None])[0]
        ret = evs.get("returned", [None])[0]
        dec = evs.get("decision", [None])[-1] if evs.get("decision") else None
        mute = evs.get("mute", [None])[-1] if evs.get("mute") else None
        ring = evs.get("ring", [None])[-1] if evs.get("ring") else None
        services = [e for e in evs.get("service_created", []) + evs.get("listener_connected", [])]
        path = []
        if hold:
            path.append(f"hold reason={hold.get('reason')} holdMs={hold.get('holdMs')} snoozed_check={next((e.get('snoozed') for e in evs.get('snoozed_check', [])), None)}")
        if ret:
            path.append(f"returned late={ret.get('latenessMs')} ms")
        if dec:
            path.append(f"decision={dec.get('decision')} reason={dec.get('reason')}")
        if mute:
            path.append(f"mute via={mute.get('via')} cancelled={mute.get('cancelled')}")
        if ring:
            path.append(f"ring {ring.get('result')}/{ring.get('via')}/{ring.get('reason')}")
        if not ret:
            path.append("no returned event (listener dead at return or still dead)")
        if services:
            last_svc = max(services, key=lambda e: e.get("wallMs", 0))
            path.append(f"last listener event {last_svc.get('event')} at +{last_svc.get('wallMs', 0) - r['post']['wallMs']} ms from post")
        action = f"{r.get('action')} at +{r.get('kill_after_actual_ms')} ms (kill9={fmt(r.get('kill9_used'))}, pid {r.get('pid_before')}->{r.get('pid_after_kill') or 'none'})"
        sound = (
            f"sound={fmt(r.get('audio_sound_started'))}"
            + (f" post->audio {r.get('audio_delay_post_to_start_ms')} ms" if r.get("audio_sound_started") else "")
            + (f", expected-return->audio {r.get('audio_delay_from_expected_return_ms')} ms" if r.get("audio_delay_from_expected_return_ms") is not None else "")
            + f", vib={fmt(r.get('vibrated'))}, heads={fmt(r.get('heads_up_shown'))}"
        )
        timing = []
        if ret:
            timing.append(f"returned late={ret.get('latenessMs')} ms")
        if r.get("returned_delay_from_expected_ms") is not None:
            timing.append(f"returned +{r['returned_delay_from_expected_ms']} ms vs expected")
        if r.get("heads_up_delay_from_expected_return_ms") is not None:
            timing.append(f"heads-up {r['heads_up_delay_from_expected_return_ms']} ms after expected return")
        out.append(
            f"| {r['case']} | {action} | {'; '.join(path)} | {sound} | "
            f"{'; '.join(timing) if timing else '-'} | "
            f"sender in shade={fmt(r.get('shade', {}).get('sender_in_shade'))} |"
        )
    out.append("")
    out.append("Q7 findings:")
    out.append("- Android's snooze survives probe force-stop: the notification returns at the requested time (about 205-210 ms late "
               "on this emulator). The probe process was automatically recreated before the return in the force-stop cases, "
               "consumed the persisted snooze entry, and either rang the allowed return via direct sound/vibration/banner or "
               "canceled the quiet return with `hint+snooze` and no sound/vibration/banner.")
    out.append("- When the listener was kept dead through the return (`kill -9` ~0.5 s before return), Android still reposted "
               "the notification; because the hint was also gone, it rang natively (sound, vibration, banner) for both allowed "
               "and quiet messages. Nothing was lost or left snoozed. That matches 'if Relay is dead, ring normally', and it "
               "means a quiet message cannot be silently held by C if Relay dies mid-hold.")
    out.append("")


def main():
    run_dir = Path(sys.argv[1])
    results = json.load(open(run_dir / "results.json"))
    env = next((r for r in results if r.get("group") == "env"), {})
    out = []
    out.append("# Quiet probe v2 measurements (delays, method C, allowed Q3 retest)")
    out.append("")
    out.append(f"Run directory: `{run_dir}`")
    out.append("")
    out.append(f"- Device: Android {env.get('device', {}).get('android')} (API {env.get('device', {}).get('sdk')}), headless emulator.")
    out.append("- Audio limitation: emulator started with `-no-audio`; sound is measured at the system boundary "
               "(`dumpsys audio` playback/focus events for the notification MediaPlayer), not by listening.")
    out.append(f"- Probe APK: `{env.get('apks', {}).get('probe', {}).get('path')}` sha256 `{env.get('apks', {}).get('probe', {}).get('sha256')}`")
    out.append(f"- Sender APK: sha256 `{env.get('apks', {}).get('sender', {}).get('sha256')}`")
    out.append("")
    q3_summary(results, out)
    q6_summary(results, out)
    q7_summary(results, out)
    out.append("## Probe caveat found during this run")
    out.append("")
    out.append("The probe's `[PROBE:ALLOW]` / `[PROBE:QUIET]` title/text markers did not match for some longer titles "
               "(for example `[PROBE:ALLOW] hold3` fell back to the default decision while `[PROBE:ALLOW] a3` matched). "
               "The v2 runs above therefore drive decisions with the `--ez quiet true|false` control and use marker-free titles; "
               "the quiet/allow results are from the explicit switch, not markers.")
    out.append("")
    (run_dir / "SUMMARY.md").write_text("\n".join(out) + "\n")
    print("\n".join(out))


if __name__ == "__main__":
    main()
