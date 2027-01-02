#!/usr/bin/env python3
"""Summarise quiet-probe-check.py q8 (probe v6 method C 50 idle + 50 loaded) results.json."""
from __future__ import annotations

import json
import statistics
import sys
from pathlib import Path


def fmt(v, nd=0):
    if v is None:
        return "-"
    if isinstance(v, bool):
        return "yes" if v else "no"
    if isinstance(v, float):
        return f"{v:.{nd}f}"
    return str(v)


def as_bool(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, str):
        low = v.strip().lower()
        if low == "true":
            return True
        if low == "false":
            return False
    return None


def stats(vals):
    vals = [v for v in vals if v is not None]
    if not vals:
        return {"n": 0, "min": None, "median": None, "max": None, "mean": None}
    return {
        "n": len(vals),
        "min": min(vals),
        "median": statistics.median(vals),
        "max": max(vals),
        "mean": sum(vals) / len(vals),
    }


def sfmt(s):
    if not s["n"]:
        return "none"
    return f"n={s['n']} min={fmt(s['min'])} med={fmt(s['median'])} mean={fmt(s['mean'], 1)} max={fmt(s['max'])}"


def main():
    if len(sys.argv) < 2:
        print("usage: quiet-probe-50-summary.py <run-dir>", file=sys.stderr)
        raise SystemExit(2)
    run_dir = Path(sys.argv[1])
    data = json.loads((run_dir / "results.json").read_text(encoding="utf-8"))
    env_rows = [r for r in data if r.get("group") == "env"]
    states = [r for r in data if r.get("group") == "state"]
    baselines = [r for r in data if r.get("group") == "q8-baseline"]
    tests = [r for r in data if r.get("group") == "q8"]
    out = []
    out.append("# Quiet probe v6: method C 50 idle + 50 CPU-loaded (screen on)")
    out.append("")
    if env_rows:
        dev = env_rows[0].get("device", {})
        apks = env_rows[0].get("apks", {})
        out.append(
            f"Device: Android {dev.get('android')} SDK {dev.get('sdk')} ({dev.get('serial')}), "
            f"headless emulator -no-audio. Probe sha256 `{apks.get('probe', {}).get('sha256')}`, "
            f"sender sha256 `{apks.get('sender', {}).get('sha256')}`."
        )
        out.append("")
    out.append(
        "Method C, screen on/unlocked. Each test message uses `hold=5 s`, `decide=1 s`; "
        "decision alternates quiet/allow. `post->hold` is the snooze (hide) request; "
        "`snoozed check` confirms Android listed it as snoozed 150 ms later. "
        "A `HeadsUpViewBinder: start binding` in the SystemUI NotifHeadsUpLog is counted "
        "as a near miss whether or not it aborted; an actual heads-up state event is a banner."
    )
    out.append("")

    for env in ("idle", "loaded"):
        erows = [r for r in tests if r.get("env") == env]
        brows = [r for r in baselines if r.get("env") == env]
        if not erows and not brows:
            continue
        out.append(f"## {env.upper()}")
        out.append("")
        load_states = [s for s in states if s.get("env") == env and "loadavg" in s]
        if env == "loaded":
            for s in load_states:
                out.append(
                    f"- {s.get('case')}: cores={s.get('cores')} workers={s.get('workers')} "
                    f"loadavg={s.get('loadavg')}"
                )
            if any(s.get("case") == "q8-load-stopped" for s in load_states):
                done = next(s for s in load_states if s.get("case") == "q8-load-stopped")
                out.append(f"- load stopped: loadavg={done.get('loadavg')}")
            out.append("")
        if brows:
            base_offsets = [
                r.get("arrival_first_start_binding_offset_ms")
                for r in brows
                if r.get("arrival_first_start_binding_offset_ms") is not None
            ]
            base_head_offsets = [
                r.get("heads_up_first_offset_ms")
                for r in brows
                if r.get("heads_up_first_offset_ms") is not None
            ]
            out.append(
                f"- Unheld baselines ({len(brows)}): arrival->HeadsUpViewBinder start "
                f"{sfmt(stats(base_offsets))}; arrival->heads-up state event "
                f"{sfmt(stats(base_head_offsets))}"
            )
        base_median = None
        if brows:
            bo = [
                r.get("arrival_first_start_binding_offset_ms")
                for r in brows
                if r.get("arrival_first_start_binding_offset_ms") is not None
            ]
            if bo:
                base_median = statistics.median(bo)
        quiet = [r for r in erows if r.get("decision_label") == "quiet"]
        allow = [r for r in erows if r.get("decision_label") == "allow"]
        out.append(
            f"- Test runs: {len(erows)} total, quiet={len(quiet)}, allow={len(allow)}"
        )
        for label, rows in (("quiet", quiet), ("allow", allow)):
            if not rows:
                continue
            out.append(f"- {label} post->received: " + sfmt(stats([r.get("received_wall_offset_ms") for r in rows])))
            out.append(f"- {label} post->hold (hide request): " + sfmt(stats([r.get("hold_wall_offset_ms") for r in rows])))
            out.append(f"- {label} post->snoozed check: " + sfmt(stats([r.get("snoozed_check_hold_offset_ms") for r in rows])))
            out.append(f"- {label} post->decision: " + sfmt(stats([r.get("decision_wall_offset_ms") for r in rows])))
        snz_ok = sum(1 for r in erows if as_bool(r.get("snoozed_check_hold")) is True)
        near = [r for r in erows if r.get("near_miss_arrival_start_binding")]
        near_quiet = [r for r in quiet if r.get("near_miss_arrival_start_binding")]
        near_allow = [r for r in allow if r.get("near_miss_arrival_start_binding")]
        actual_arr_banner = [r for r in erows if r.get("heads_up_shown_before_return")]
        quiet_arr_banner = [r for r in quiet if r.get("banner_at_arrival_failure")]
        out.append(
            f"- Snoozed confirmed: {snz_ok}/{len(erows)}; "
            f"near misses (any arrival HeadsUpViewBinder start): {len(near)}/{len(erows)} "
            f"(quiet {len(near_quiet)}/{len(quiet)}, allow {len(near_allow)}/{len(allow)}); "
            f"actual arrival heads-up state event: {len(actual_arr_banner)}/{len(erows)}; "
            f"quiet arrival banner/start failure: {len(quiet_arr_banner)}/{len(quiet)}"
        )
        gaps = [
            r.get("arrival_gap_banner_minus_hold_ms")
            for r in erows
            if r.get("arrival_gap_banner_minus_hold_ms") is not None
        ]
        out.append(
            "- Gap (arrival start-binding minus hold request) when a start occurred: "
            + sfmt(stats(gaps))
            + " (negative means the banner binding started before the snooze request)"
        )
        hide_stats = stats([r.get("hold_wall_offset_ms") for r in erows])
        if base_median is not None and hide_stats["median"] is not None:
            out.append(
                f"- Median hide request {fmt(hide_stats['median'])} ms vs baseline banner start "
                f"{fmt(base_median)} ms -> median headroom {fmt(base_median - hide_stats['median'])} ms"
            )
        # return behaviour
        ret_missing = [r for r in erows if r.get("returned_wall_offset_ms") is None]
        ret_late = stats([r.get("returned_lateness_ms") for r in erows])
        mismatch = [
            r
            for r in erows
            if r.get("returned_content_matches_decision") is False
        ]
        accepted_false = [
            r
            for r in erows
            if (r.get("decision_label") == "quiet" and as_bool(r.get("early_quiet_accepted")) is False)
            or (r.get("decision_label") == "allow" and as_bool(r.get("early_finish_accepted")) is False)
        ]
        out.append(
            f"- Returns: present {len(erows) - len(ret_missing)}/{len(erows)}, lateness "
            f"{sfmt(ret_late)}; content mismatch {len(mismatch)}; early request refused {len(accepted_false)}"
        )
        q_return_bind = [r for r in quiet if r.get("return_start_binding_count")]
        q_return_banner = [r for r in quiet if r.get("heads_up_shown_at_return")]
        a_return_bind = [r for r in allow if r.get("return_start_binding_count")]
        a_return_banner = [r for r in allow if r.get("heads_up_shown_at_return")]
        out.append(
            f"- Return HeadsUpViewBinder starts: quiet {len(q_return_bind)}/{len(quiet)}, "
            f"allow {len(a_return_bind)}/{len(allow)}; return heads-up state events: "
            f"quiet {len(q_return_banner)}/{len(quiet)}, allow {len(a_return_banner)}/{len(allow)}"
        )
        out.append(
            f"- Quiet sound: {sum(1 for r in quiet if r.get('audio_started'))}/{len(quiet)}; "
            f"quiet vibration: {sum(1 for r in quiet if r.get('vibrated'))}/{len(quiet)}; "
            f"allow sound: {sum(1 for r in allow if r.get('audio_started'))}/{len(allow)}; "
            f"allow ring event: {sum(1 for r in allow if r.get('ring_event'))}/{len(allow)}; "
            f"OS vibrator history entries: quiet {sum(1 for r in quiet if r.get('vibrated'))}/{len(quiet)}, "
            f"allow {sum(1 for r in allow if r.get('vibrated'))}/{len(allow)} "
            f"(probe ring logged vibrateStarted=true; headless AVD has no vibrator hardware, not a finding)"
        )
        # failures list
        failures = []
        for r in erows:
            msgs = []
            if r.get("decision_label") == "quiet":
                if r.get("audio_started"):
                    msgs.append("quiet sound")
                if r.get("vibrated"):
                    msgs.append("quiet vibration")
                if r.get("banner_at_arrival_failure"):
                    msgs.append("quiet arrival banner/binding")
                if r.get("return_start_binding_count"):
                    msgs.append("quiet return binding")
                if r.get("heads_up_shown_at_return"):
                    msgs.append("quiet return banner")
                if not r.get("mute_event"):
                    msgs.append("no quiet mute event")
            else:
                if not r.get("audio_started"):
                    msgs.append("allow no sound")
                if not r.get("ring_event"):
                    msgs.append("allow no ring event")
                if r.get("banner_at_arrival_failure"):
                    msgs.append("allow arrival banner/binding")
            if r.get("returned_wall_offset_ms") is None:
                msgs.append("no return")
            if r.get("returned_content_matches_decision") is False:
                msgs.append("return content mismatch")
            if (r.get("decision_label") == "quiet" and as_bool(r.get("early_quiet_accepted")) is False) or (
                r.get("decision_label") == "allow" and as_bool(r.get("early_finish_accepted")) is False
            ):
                msgs.append("early snooze refused")
            if msgs:
                failures.append((r, msgs))
        if failures:
            out.append("")
            out.append(f"### Hard findings ({len(failures)} runs)")
            out.append("")
            out.append("| Case | Findings |")
            out.append("|---|---|")
            for r, msgs in failures:
                out.append(f"| {r.get('case')} | {', '.join(msgs)} |")
        out.append("")

    # per-run table
    out.append("## Per-run measurements")
    out.append("")
    out.append(
        "| Case | Env | Decision | received | hold | snoozed | near miss | arrival start-bind | gap start-hold | arrival banner | returned | late | match | return start-bind (from return) | return banner | ring/audio/vib |"
    )
    out.append("|---|---|---|---:|---:|---:|---|---:|---:|---|---:|---:|---|---:|---|---|")
    for r in sorted(tests, key=lambda x: (x.get("env", ""), x.get("rep", 0))):
        rsb = r.get("return_start_binding_offsets_from_return_ms")
        out.append(
            "| {case} | {env} | {dec} | {recv} | {hold} | {snz} | {near} | {astart} | {gap} | {abanner} | {ret} | {late} | {match} | {rsb} | {rbanner} | {ring}/{audio}/{vib} |".format(
                case=r.get("case"),
                env=r.get("env"),
                dec=r.get("decision_label"),
                recv=fmt(r.get("received_wall_offset_ms")),
                hold=fmt(r.get("hold_wall_offset_ms")),
                snz=fmt(r.get("snoozed_check_hold_offset_ms")),
                near=fmt(bool(r.get("near_miss_arrival_start_binding"))),
                astart=fmt(r.get("arrival_first_start_binding_offset_ms")),
                gap=fmt(r.get("arrival_gap_banner_minus_hold_ms")),
                abanner=fmt(bool(r.get("heads_up_shown_before_return"))),
                ret=fmt(r.get("returned_wall_offset_ms")),
                late=fmt(r.get("returned_lateness_ms")),
                match=fmt(r.get("returned_content_matches_decision")),
                rsb=(
                    ",".join(fmt(x) for x in rsb) if rsb else "-"
                ),
                rbanner=fmt(bool(r.get("heads_up_shown_at_return"))),
                ring=fmt(bool(r.get("ring_event"))),
                audio=fmt(bool(r.get("audio_started"))),
                vib=fmt(bool(r.get("vibrated"))),
            )
        )
    out.append("")
    (run_dir / "SUMMARY.md").write_text("\n".join(out) + "\n", encoding="utf-8")
    print("\n".join(out))


if __name__ == "__main__":
    main()
