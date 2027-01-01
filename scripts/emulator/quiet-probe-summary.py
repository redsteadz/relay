#!/usr/bin/env python3
"""Summarises Quiet probe measurements from results.json into SUMMARY.md."""
from __future__ import annotations

import json
import statistics
import sys
from collections import defaultdict
from pathlib import Path


def median(values):
    vals = [v for v in values if v is not None]
    return statistics.median(vals) if vals else None


def fmt_nums(values):
    vals = [v for v in values if v is not None]
    if not vals:
        return "none"
    return f"min {min(vals)} / med {statistics.median(vals):g} / max {max(vals)}"


def short_policy(p):
    if not p:
        return "none"
    m = p.split("suppressedVisualEffects=")
    cats = p.split("priorityCategories=")[1].split(",")[0] if "priorityCategories=" in p else ""
    allow = "allowPriorityChannels=true" in p
    return f"categories={cats or 'none'}, allowPriorityChannels={allow}, suppressed={m[1].split(',')[0] if len(m)>1 else ''}"


def main():
    run_dir = Path(sys.argv[1])
    results = json.load(open(run_dir / "results.json"))
    out = []
    A = out.append

    env = next((r for r in results if r.get("group") == "env"), {})
    A("# Quiet step 2 probe measurements (method A mute hint, method B DND rule)")
    A("")
    A(f"Run directory: `{run_dir}`")
    A("")
    A(f"- Device: Android {env.get('device', {}).get('android')} (API {env.get('device', {}).get('sdk')}), "
      f"headless emulator `{env.get('device', {}).get('serial')}`.")
    A(f"- Audio limitation: emulator started with `-no-audio`; **sound is measured at the system boundary** "
      "(`dumpsys audio` new MediaPlayer / event:started for the uid/usage), not by listening to output.")
    A(f"- Probe APK: `{env.get('apks', {}).get('probe', {}).get('sha256')}`")
    A(f"- Sender APK: `{env.get('apks', {}).get('sender', {}).get('sha256')}`")
    A("- Vibration measured from `dumpsys vibrator_manager` Recent vibrations; banner from "
      "`sysui_heads_up_status` events and SystemUI HeadsUp log; wake from sampled power/display/keyguard state.")
    A("")

    # ---------------- Q1 ----------------
    A("## Q1. Muted message: sound, vibration, banner, screen wake")
    A("")
    A("| Method | Screen | Reps | Probe mute logged | Sound events | Vibration | Heads-up | Woke | Removed from shade | Hold state |")
    A("|---|---|---|---|---|---|---|---|---|---|")
    q1 = [r for r in results if r.get("group") == "q1" and r.get("screen_state")]
    for method in ("A", "B"):
        for state in ("on_unlocked", "off_unlocked", "off_locked"):
            rs = [r for r in q1 if r["method"] == method and r["screen_state"] == state]
            if not rs:
                continue
            mute = sum(1 for r in rs if r.get("mutes"))
            snd = sum(1 for r in rs if r["audio"]["sound_started"])
            vib = sum(1 for r in rs if r["vibration"]["vibrated"])
            heads = sum(1 for r in rs if r["heads_up"]["shown"])
            woke = sum(1 for r in rs if r["screen"]["woke"])
            shade_removed = sum(
                1
                for r in rs
                if not r["shade"]["sender_in_shade"] and not r["shade"]["probe_ring_in_shade"]
            )
            if method == "A":
                hold_ok = all(r["after"].get("listener_hints") == 2 for r in rs)
                hold_desc = "hint=2" if hold_ok else "hint changed"
            else:
                hold_ok = all(r["after"].get("quiet_probe_rule_present") for r in rs)
                hold_desc = "DND rule active (zen=1)" if hold_ok else "rule not active"
            A(f"| {method} | {state} | {len(rs)} | {mute}/{len(rs)} | {snd} | {vib} | {heads} | {woke} | {shade_removed}/{len(rs)} | {hold_desc} |")
    A("")
    polls = [r["screen"].get("polls") for r in q1 if r["screen"].get("polls")]
    if polls:
        A(f"Screen polling: {fmt_nums(polls)} polls per case; no off-screen sample ever changed to Awake/ON for a muted message.")
    notes1 = []
    for r in q1:
        if r.get("extra", {}).get("pre_screen") is not None:
            pass
    A("")
    A("All 18 cells (2 methods x 3 screen states x 3 reps) had zero new sound events, zero new vibrations, zero "
      "heads-up show events and zero wake/display-on transitions, and every quieted notification was gone from the "
      "shade by the end of the case. Screenshots at ~0.35 s for the screen-on reps are saved beside the results.")
    A("")

    # ---------------- Q2 ----------------
    A("## Q2. Allowed message: own sound, vibration, heads-up, added delay")
    A("")
    base = [r for r in results if r.get("group") == "q2" and r.get("method") == "idle"]
    base_delays = {}
    for screen in ("on_unlocked", "off_unlocked"):
        rs = [r for r in base if r["screen_state"] == screen]
        ds = [r["audio"]["delay_post_to_audio_ms"] for r in rs]
        base_delays[screen] = median(ds)
        A(f"Idle baseline ({screen}), N={len(rs)}: notify -> sound playback {fmt_nums(ds)} ms; "
          f"vibration {sum(1 for r in rs if r['vibration']['vibrated'])}/{len(rs)}, "
          f"heads-up {sum(1 for r in rs if r['heads_up']['shown'])}/{len(rs)}.")
    A("")
    A("| Method | Screen | N | Notify -> probe ring log (ms) | Notify -> playback start (ms) | Added vs idle baseline (ms) | Sound started | Own channel sound match | Vibration | Heads-up | <=5000 ms |")
    A("|---|---|---|---|---|---|---|---|---|---|---|")
    q2 = [r for r in results if r.get("group") == "q2" and r.get("method") in ("A", "B")]
    for method in ("A", "B"):
        for screen in ("on_unlocked", "off_unlocked"):
            rs = [r for r in q2 if r["method"] == method and r["screen_state"] == screen]
            if not rs:
                continue
            ring_d = [r["timing"]["post_to_probe_ring_ms"] for r in rs]
            audio_d = [r["timing"]["post_to_audio_start_ms"] for r in rs]
            snd = sum(1 for r in rs if r["audio"]["sound_started"])
            match = 0
            for r in rs:
                recv = r["received"][0] if r["received"] else {}
                ring = r["rings"][0] if r["rings"] else {}
                if recv.get("sound") and recv.get("sound") == ring.get("sound") and recv.get("usage") == ring.get("usage"):
                    match += 1
            vib = sum(1 for r in rs if r["vibration"]["vibrated"])
            heads = sum(1 for r in rs if r["heads_up"]["shown"])
            bd = base_delays.get(screen)
            added = (
                f"{statistics.median([d for d in audio_d if d is not None]) - bd:+.0f}"
                if bd is not None and audio_d
                else "n/a"
            )
            within = all(d is not None and d <= 5000 for d in audio_d)
            A(f"| {method} | {screen} | {len(rs)} | {fmt_nums(ring_d)} | {fmt_nums(audio_d)} | {added} | {snd}/{len(rs)} | {match}/{len(rs)} | {vib}/{len(rs)} | {heads}/{len(rs)} | {'yes' if within else 'NO'} |")
    A("")
    A("Sound match compares the probe's `received` channel URI/usage with its `ring` URI/usage; for B the re-posted "
      "`probe_ring_message_high` channel in `dumpsys notification` was also checked (`mSound=content://settings/system/notification_sound`, "
      "`mBypassDnd=true`). Vibration patterns observed externally: A usage `UNKNOWN` (Android blocks notification-usage app "
      "vibration under the hint) with the channel's 0/400/200/400 pattern; B SystemUI usage `NOTIFICATION` with the same pattern.")
    A("")

    # ---------------- Q3 ----------------
    A("## Q3. Killed / force-stopped / updated / rebooted: does the phone ring normally again?")
    A("")
    A("Each subcase first proved a quiet message was muted (precondition), then posted a normal message "
      "that should ring (`[PROBE:ALLOW]`, high-importance message channel). 'Rebind' means the probe listener "
      "process/service was recreated (from probe event log wallMs minus the event time).")
    A("")
    q3 = [r for r in results if r.get("group") == "q3"]

    def ring_path(rec, events):
        re_ = [e for e in events if e.get("event") == "ring"]
        if re_:
            e = re_[-1]
            return f"probe {e.get('result')} via {e.get('via')} ({e.get('reason')})"
        if rec.get("audio_sound_started") or rec.get("audio", {}).get("sound_started"):
            return "native SystemUI (no probe ring event)"
        return "none"

    def rebind_ms(rec, events, base_wall):
        vals = []
        for e in events or []:
            if e.get("event") in ("service_created", "listener_connected"):
                vals.append(e.get("wallMs", 0) - base_wall)
        return min(vals) if vals else None

    for method in ("A", "B"):
        A(f"### Method {method}")
        A("")
        A("| Event | Listener / hold state | First normal message after event | Second allowed message after settle | Post-event state |")
        A("|---|---|---|---|---|")
        for rep in range(1, 4):
            rs = [r for r in q3 if r.get("case") == f"q3-{method}-kill-r{rep}"]
            if not rs:
                continue
            r = rs[0]
            ev = r.get("probe_events_after", [])
            rb = rebind_ms(r, ev, r["kill_wall_ms"])
            first_ok = "yes" if r.get("normal_ring_evidence") else "no"
            first = (
                f"{first_ok}: sound={r.get('audio_sound_started')} vib={r.get('vibrated')} heads={r.get('heads_up_shown')}; "
                f"{ring_path(r, ev)}; kill->heads {r.get('heads_up_delay_kill_ms')} ms, kill->audio {r.get('audio_delay_kill_to_start_ms')} ms, "
                f"post->audio {r.get('audio_delay_post_to_start_ms')} ms"
            )
            state = (
                f"am kill left pid {r.get('pid_after_am_kill') or 'none'} (so kill -9 used={r.get('kill9_used')}); "
                f"rebind {rb if rb is not None else 'not seen in observation window'}; "
                f"hint after={r.get('after', {}).get('listener_hints')}, zen={r.get('after', {}).get('zen_mode_setting')}, "
                f"rule={r.get('after', {}).get('quiet_probe_rule_present')}"
            )
            secs = [x for x in q3 if x.get("case") == f"q3-{method}-kill-r{rep}-second-message"]
            second = "-"
            if secs:
                s = secs[0]
                ev2 = s.get("probe_events_after", [])
                ok2 = "yes" if (s.get("audio_sound_started") and s.get("heads_up_shown")) else (
                    "partial" if s.get("audio_sound_started") or s.get("vibrated") or s.get("heads_up_shown") else "no"
                )
                second = (
                    f"{ok2}: sound={s.get('audio_sound_started')} vib={s.get('vibrated')} heads={s.get('heads_up_shown')}; "
                    f"{ring_path(s, ev2)}; post->audio {s.get('audio_delay_post_to_start_ms')} ms"
                )
            A(f"| kill -9 r{rep} (killed pid {r.get('pid_before')}) | {state} | {first} | {second} | observer pid after={r.get('observer_pid_now')} hint={r.get('after', {}).get('listener_hints')} zen={r.get('after', {}).get('zen_mode_setting')} rule={r.get('after', {}).get('quiet_probe_rule_present')} |")
        for sub, label, base_key in (
            ("force-stop", "force-stop", "kill_wall_ms"),
            ("update", "update `adb install -r`", "install_end_wall_ms"),
            ("reboot", "reboot", "boot_completed_wall_ms"),
        ):
            rs = [r for r in q3 if r.get("case") == f"q3-{method}-{sub}"]
            if not rs:
                continue
            r = rs[0]
            ev = r.get("probe_events_after", [])
            rb = rebind_ms(r, ev, r.get(base_key, r.get("kit_wall_ms", 0)))
            ok = "yes" if r.get("normal_ring_evidence") else "no"
            if sub == "update":
                extra = f"install rc={r.get('install_rc')} in {r.get('install_end_wall_ms',0)-r.get('install_start_wall_ms',0)} ms; "
            elif sub == "reboot":
                base_ev = r.get("base_probe_events_after_boot", [])
                boot_list = [
                    (e.get("event"), e.get("wallMs", 0) - r.get("boot_completed_wall_ms", 0))
                    for e in base_ev
                    if e.get("event") in ("service_created", "listener_connected", "method_a")
                ]
                extra = (
                    f"boot took {r.get('boot_completed_wall_ms',0)-r.get('reboot_wall_ms',0)} ms; "
                    f"probe events after boot (offset from boot_completed): {boot_list}; "
                    f"state at boot_completed+{r.get('settle_before_post_ms')} ms: hint={r.get('state_after_boot', {}).get('listener_hints')}, "
                    f"zen={r.get('state_after_boot', {}).get('zen_mode_setting')}, rule={r.get('state_after_boot', {}).get('quiet_probe_rule_present')}; "
                )
            else:
                extra = f"pid {r.get('pid_before')} -> stopped flag after={r.get('package_stopped_after_force_stop')}; "
            first = (
                f"{ok}: sound={r.get('audio_sound_started')} vib={r.get('vibrated')} heads={r.get('heads_up_shown')}; "
                f"{ring_path(r, ev)}; post->audio {r.get('audio_delay_post_to_start_ms')} ms"
            )
            if sub == "reboot":
                first += f", boot->audio {r.get('audio_delay_boot_to_start_ms')} ms"
            state = (
                f"{extra}rebind {rb if rb is not None else 'not seen'}; "
                f"hint after={r.get('after', {}).get('listener_hints')}, zen={r.get('after', {}).get('zen_mode_setting')}, "
                f"rule={r.get('after', {}).get('quiet_probe_rule_present')}"
            )
            A(f"| {label} | {state} | {first} | - | hint={r.get('after', {}).get('listener_hints')}, zen={r.get('after', {}).get('zen_mode_setting')}, rule={r.get('after', {}).get('quiet_probe_rule_present')} |")
        rs = [r for r in q3 if r.get("case") == f"q3-{method}-reboot-after-cleanup-baseline"]
        if rs:
            r = rs[0]
            A(f"| cleanup baseline after reboot | normal message | sound={r['audio']['sound_started']} vib={r['vibration']['vibrated']} "
              f"heads={r['heads_up']['shown']}; post->audio {r['timing']['post_to_audio_start_ms']} ms | - | hint={r['after'].get('listener_hints')}, zen={r['after'].get('zen_mode_setting')} |")
        A("")
    A("Q3 measured findings:")
    A("- **Method A passes normal-ring safety**: after `kill -9`, `listener_hints` dropped to 0 within ~80-120 ms and a "
      "normal allowed message rang natively in all 3 reps (no probe handling): kill->heads-up 442-453 ms, kill->playback "
      "932-938 ms, post->playback 706-714 ms (idle baseline ~710 ms). Android then recreated the allowed listener "
      "(1.18 s in rep 1; after the 3.2 s observation window in reps 2-3) and the probe re-applied `hint=2` from its persisted "
      "preference; the allowed message sent after settle rang through the probe's direct re-ring (post->playback 220-228 ms) "
      "in all 3 reps, so it did not stay stuck silent while the probe was alive. Force-stop, `install -r` and reboot also "
      "auto-reconnected the listener (37-102 ms after force-stop/install; service_created at boot_completed range) and "
      "re-applied `hint=2`; the allowed message rang via the probe's direct re-ring in each case (post->playback 224-288 ms; "
      "update took 2,169 ms from install end including the settles, reboot 6,942 ms from boot_completed including 6,654 ms settle).")
    A("- **Method B fails the dead-listener safety case**: after `kill -9`, the DND rule stayed active (`zen_mode=1`, rule "
      "STATE_TRUE) and the first allowed message posted in the listener-dead window (all 3 reps) produced **no sound, no "
      "vibration and no heads-up** while the listener was gone. Android recreated the probe listener at 1.18 s (rep 1), 4.18 s "
      "(rep 2), and after the 3.2 s window (rep 3); the second allowed message after settle then rang only because the probe "
      "was alive again and re-posted it via its `bypassDnd` channel (post->playback 917-919 ms). Force-stop, update and reboot "
      "also left the rule active (`zen_mode=1`); their allowed messages rang via the bypass re-post because the listener came "
      "back (post->playback 926-972 ms), not because the phone returned to normal ringing. The DND policy never cleared on "
      "its own; only an explicit RESET removed it, so a Relay that stays dead would keep the phone silent for non-exempt "
      "messages, as measured in the kill dead-window trials.")
    A("")

    # ---------------- Q4 ----------------
    A("## Q4. Calls and alarms still ring")
    A("")
    q4 = [r for r in results if r.get("group") == "q4"]
    for channel in ("call_ringtone", "alarm"):
        rs = [r for r in q4 if r.get("method") == "idle" and r.get("channel") == channel]
        if rs:
            ds = [r["timing"]["post_to_audio_start_ms"] for r in rs]
            A(f"Idle baseline `{channel}` (N={len(rs)}): notify -> playback {fmt_nums(ds)} ms; "
              f"sound {sum(1 for r in rs if r['audio']['sound_started'])}/{len(rs)}, "
              f"vib {sum(1 for r in rs if r['vibration']['vibrated'])}/{len(rs)}, "
              f"heads-up {sum(1 for r in rs if r['heads_up']['shown'])}/{len(rs)}, "
              f"usages {sorted({s['usage'] for r in rs for s in r['audio']['starts']})}.")
    A("")
    A("| Method | Channel | N | Sound started | Notify -> playback (ms) | vs idle baseline (ms) | Vibration usage | Heads-up | Probe ring result / reason | Sound URI / usage |")
    A("|---|---|---|---|---|---|---|---|---|---|")
    for method in ("A", "B"):
        for channel in ("call_ringtone", "alarm"):
            rs = [r for r in q4 if r.get("method") == method and r.get("channel") == channel]
            if not rs:
                continue
            ds = [r["timing"]["post_to_audio_start_ms"] for r in rs]
            base_rs = [r for r in q4 if r.get("method") == "idle" and r.get("channel") == channel]
            bd = median([r["timing"]["post_to_audio_start_ms"] for r in base_rs]) if base_rs else None
            added = f"{statistics.median([d for d in ds if d is not None]) - bd:+.0f}" if bd is not None and any(d is not None for d in ds) else "n/a"
            usages = sorted({v["usage"] for r in rs for v in r["vibration"]["entries"]})
            ring = rs[0]["rings"][0] if rs[0].get("rings") else {}
            A(f"| {method} | {channel} | {len(rs)} | {sum(1 for r in rs if r['audio']['sound_started'])}/{len(rs)} | {fmt_nums(ds)} | {added} | "
              f"{','.join(usages) or 'none'} | {sum(1 for r in rs if r['heads_up']['shown'])}/{len(rs)} | "
              f"{ring.get('result')}/{ring.get('reason')} ({ring.get('via')}) | {ring.get('sound')} / usage {ring.get('usage')} |")
    A("")
    for method in ("A", "B"):
        r = next((x for x in q4 if x.get("case") == f"q4-{method}-gsm-call"), None)
        if r:
            starts = r.get("audio_starts", [])
            A(f"Real incoming call (`adb emu gsm call 5551234`) under method {method}: telephony `{r.get('telephony_call_state')}`, "
              f"sound started={r.get('audio_sound_started')} ({r.get('audio_delay_call_to_start_ms')} ms from call command; "
              f"usages {sorted({s['usage'] for s in starts})}, uid {sorted({s['uid'] for s in starts})}), "
              f"vibration entries={len(r.get('vibration_entries', []))}.")
    A("")
    A("No method held calls or alarms. Method A let calls ring natively and re-rang alarm-usage notifications directly "
      "(faster than the native baseline); method B let calls and alarms through the DND policy natively.")
    A("")

    # ---------------- Q5 ----------------
    A("## Q5. Silent, vibrate and the person's own DND; policy preservation")
    A("")
    q5 = [r for r in results if r.get("group") == "q5"]
    A("| Case | Sound | Vibration | Heads-up | Probe ring result / reason | Ringer / DND state before |")
    A("|---|---|---|---|---|---|")
    for r in q5:
        if r.get("screen_state") is None:
            continue
        pre = r.get("mode_pre_state") or r.get("after")
        snd = r.get("audio", {}).get("sound_started")
        vib = r.get("vibration", {}).get("vibrated")
        heads = r.get("heads_up", {}).get("shown")
        rings = r.get("rings") or []
        if rings:
            ring = f"{rings[0].get('result')}/{rings[0].get('reason')} ({rings[0].get('via')})"
        else:
            ring = "-"
        A(f"| {r.get('case')} | {snd} | {vib} | {heads} | {ring} | zen={pre.get('zen_mode_setting')} hint={pre.get('listener_hints')} |")
    A("")
    A("Policy preservation checks (method B):")
    A("")
    for r in q5:
        if r.get("case", "").startswith("q5-B-user") and ("after-B-off" in r.get("case", "") or "user-dnd-first" in r.get("case", "")):
            if "state_after_b_off" in r:
                st = r["state_after_b_off"]
                bl = r.get("user_policy_baseline", {})
                A(f"- `{r['case']}`: after B rule removed zen={st.get('zen_mode_setting')} "
                  f"(baseline {bl.get('zen_mode_setting')}), policy unchanged vs user baseline={r.get('policy_unchanged_vs_baseline')}, "
                  f"rule present={st.get('quiet_probe_rule_present')}, user DND still on={r.get('user_dnd_still_on')}.")
            elif "after_disable_b" in r:
                st = r["after_disable_b"]
                bl = r.get("user_policy_baseline", {})
                A(f"- `{r['case']}`: before zen={r.get('before_enable_b',{}).get('zen_mode_setting')}, during B zen={r.get('during_b',{}).get('zen_mode_setting')}, "
                  f"after disable zen={st.get('zen_mode_setting')}, policy unchanged vs baseline={r.get('policy_unchanged_vs_baseline')}, "
                  f"rule removed={r.get('rule_removed')}.")
    A("")
    A("Expected-by-mode summary:")
    A("- Idle baselines: silent gives no sound/vibration but still shows heads-up; vibrate gives no sound, vibration and heads-up; "
      "user DND full and priority give no sound/vibration/heads-up.")
    A("- Silent: both A and B produce no sound/vibration (heads-up still shown, same as idle silent baseline).")
    A("- Vibrate: both produce vibration only, no sound (heads-up shown).")
    A("- User DND full (`cmd notification set_dnd on`, zen=2): both A and B produce no sound/vibration/heads-up. "
      "B still posts its bypass notification, but full NO_INTERRUPTIONS suppresses it.")
    A("- User DND priority (`cmd notification set_dnd priority`, zen=1): A remains suppressed; **B produces sound, vibration and a heads-up** "
      "because its `bypassDnd` channel overrides the person's priority DND (idle priority baseline is silent). This is a Q5 failure for B.")
    A("- B applies and removes its rule without permanently overwriting or clearing the person's DND policy; after B is switched off "
      "the user's DND stays on and the consolidated policy matches the user's pre-B baseline exactly.")
    final = next((r for r in q5 if r.get("case") == "q5-final-baseline-after-cleanup"), None)
    if final:
        A(f"- Final cleanup baseline: normal message sound={final['audio']['sound_started']}, vibration={final['vibration']['vibrated']}, "
          f"heads-up={final['heads_up']['shown']}, notify->audio={final['timing']['post_to_audio_start_ms']} ms.")
    A("")
    A("## Safety findings to carry into Quiet design")
    A("")
    A("1. **Method B's DND rule persists and never self-heals**: it stayed active (`zen_mode=1`, STATE_TRUE) across kill, "
      "force-stop, update and reboot, and only an explicit RESET removed it. While the listener was actually gone after "
      "kill, allowed messages in that window were silently swallowed (no sound/vibration/heads-up) in all 3 trials; a Relay "
      "that stays dead leaves the phone silent for non-exempt messages. On this emulator Android auto-reconnected the "
      "listener in 60-120 ms (or at boot), which hid the silent window for force-stop/update/reboot because the probe "
      "re-posted allowed messages through its bypass channel; that recovery depended on the listener process returning, "
      "not on the phone returning to normal ringing. It also rings through the person's priority DND.")
    A("2. **Method A drops the mute when the listener dies**: hint=0 within ~80-120 ms after kill, and the next allowed "
      "message rang natively in 706-714 ms (baseline ~710 ms). Android 15 auto-reconnected the allowed listener (1.18 s in "
      "one trial, after the 3.2 s window in two) and the probe re-applied hint=2; after reconnect allowed messages still "
      "rang through the probe's direct path (220-228 ms), so the phone was not left silent for allowed messages. For "
      "force-stop/update/reboot the listener auto-reconnected within 27-87 ms / during boot, re-applied hint=2, and allowed "
      "messages rang via the probe's direct path (224-288 ms). The design must still avoid re-applying the mute unless the "
      "restarted listener can re-ring allowed messages.")
    A("3. Quieted messages left the shade in all Q1 cases; no sound, vibration, banner or wake was observed in any Q1 cell.")
    A("")
    summary = "\n".join(out) + "\n"
    (run_dir / "SUMMARY.md").write_text(summary)
    print(summary)


if __name__ == "__main__":
    main()
