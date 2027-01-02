#!/usr/bin/env python3
"""Drive device model-rule checks on the Android emulator and record evidence.

This runs on the same emulator harness as inbox-check.py and reuses its helpers. A fake
OpenAI-compatible endpoint (fake-jev-server.py) is started by model-gate.sh at
127.0.0.1:18080 (a second sink endpoint at 127.0.0.1:18081), and adb reverse makes them reachable
from the app. Every request is written to a JSONL log; the control file switches modes between
cases.

Groups:
  model-fake      fresh install: rules before a model, older-message agreement, unsure first rule
                  then matching second rule, failing first rule does not block the second,
                  redirect refusal with an empty sink log, retry, error display and clearing,
                  Activity, Disclosure history and Test button failure messages
  model-real      real Jev through OpenRouter with the user's key (env OPENROUTER_API_KEY, never
                  logged or put in evidence) on two synthetic messages, then switch back to the
                  fake endpoint so rollback never calls a paid provider
  model-rollback  run after the previous APK is installed over the data: check saved messages,
                  rules and conversations still open and the schema was not damaged
  rule-screens    new Lagoon rule screens: a rule built from apps plus the sentence "someone asks
                  me to call them back" keeps the whole sentence as the model question (an
                  unrelated message from the same app must not match), and deleting a saved rule
                  removes every version, saved answer and waiting entry while filed messages and
                  disclosure records stay and no further model calls are made for the rule
  keyboard-check  new Lagoon screens: with the Android keyboard open, the rule editor Save bar
                  and the model sheet Connect button must both stay above the keyboard, and the
                  focused text field must stay visible above it
  android-fixes   Android checks for the fixed screens: Save while the rename field is focused and
                  open keeps the new name, replacing the API key keeps the model and older-messages
                  setting, and a Try request shows up in Activity
  release-upgrade upgraded install from the seeded 819784a release: schema, messages, filing,
                  categories and rule stay, and a model connects through the new sheet
  keyboard-category  keyboard in the category editor: focused field and Save category stay above
                  it, and the form returns to its closed position with no gap after it closes
  keyboard-settings  keyboard in the Settings delete-all dialog: focused field and both buttons
                  stay above it, and the dialog returns to its closed position after it closes

Synthetic only: message text and fake keys are made up. The real key never appears in a log line,
screenshot or UI tree because no snapshot is taken while it is typed or before the dialog closes.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
_SPEC = importlib.util.spec_from_file_location("inbox_check", HERE / "inbox-check.py")
assert _SPEC is not None and _SPEC.loader is not None
inbox_check = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(inbox_check)

CheckFailure = inbox_check.CheckFailure
InboxRunner = inbox_check.InboxRunner
FIXTURE_PACKAGE = inbox_check.FIXTURE_PACKAGE
PACKAGE = inbox_check.PACKAGE
TENANT = inbox_check.TENANT
local_pkt = inbox_check.local_pkt

ALPHA_RULE = "A message about a travel refund"
BETA_RULE = "A parcel delivery message"
ALPHA_INTENT = "a message about a travel refund"
BETA_INTENT = "a parcel delivery message"
FIXTURE_APP_LABEL = "Relay Notification Fixture"
OLD_MESSAGE = "Can you pick up the parcel today? It is urgent."
SECOND_MESSAGE = "Second parcel notice is urgent."
THIRD_MESSAGE = "Third parcel notice is urgent."
LIVE_PARCEL_MESSAGE = "Your parcel is out for delivery today."
LIVE_LUNCH_MESSAGE = "Team lunch moved to Thursday at noon."


class ModelRunner(InboxRunner):
    def __init__(self, out_dir: Path, device_sh: Path, bundled: bool = False) -> None:
        super().__init__(out_dir, device_sh, bundled)
        self.control = Path(os.environ.get("RELAY_FAKE_MODEL_CONTROL", str(out_dir / "fake-model-control.json")))
        self.fake_log = Path(os.environ.get("RELAY_FAKE_MODEL_LOG", str(out_dir / "fake-model-requests.jsonl")))
        self.sink_log = Path(os.environ.get("RELAY_FAKE_MODEL_SINK_LOG", str(out_dir / "redirect-sink-requests.jsonl")))
        self.live_key = os.environ.get("OPENROUTER_API_KEY", "")
        self.expected_messages: list[dict[str, str]] = []
        self.rule_builder_rule: dict[str, str] = {}
        self.test_visibility_blocked = False
        self.model_ui = "old"

    def launch_to_inbox(self, fresh: bool = False) -> None:
        # A fresh install clears app data, so messages recorded by an earlier group no longer exist
        # for the rollback ledger.
        if fresh:
            self.expected_messages = []
        super().launch_to_inbox(fresh=fresh)

    # ---- fake endpoint helpers ----------------------------------------------------------------
    def set_control(self, **values) -> None:
        self.control.write_text(json.dumps(values), encoding="utf-8")
        time.sleep(0.15)

    def log_entries(self, path: Path | None = None) -> list[dict]:
        target = path if path is not None else self.fake_log
        if not target.exists():
            return []
        entries: list[dict] = []
        for line in target.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict):
                entries.append(parsed)
        return entries

    def clear_logs(self) -> None:
        for path in (self.fake_log, self.sink_log):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("", encoding="utf-8")

    def wait_request_count(self, count: int, timeout: float = 45) -> list[dict]:
        deadline = time.time() + timeout
        while time.time() < deadline:
            entries = self.log_entries()
            if len(entries) >= count:
                return entries
            time.sleep(0.5)
        return self.log_entries()

    def db(self, sql: str) -> str:
        return self.app_sql("files/SQLite/relay-local.db", sql).strip()

    # ---- UI helpers --------------------------------------------------------------------------
    def input_node(self, xml: str, label: str, index: int):
        node = self.find_node(xml, desc=label)
        if node is None:
            node = self.find_node(xml, text=label)
            if node is not None and node.attrib.get("class", "").endswith("EditText"):
                return node
            node = None
        if node is not None and node.attrib.get("class", "").endswith("EditText"):
            return node
        edits = [n for n in self.nodes(xml) if n.attrib.get("class", "").endswith("EditText")]
        return edits[index] if index < len(edits) else None

    def type_field(self, label: str, text: str, index: int = 0, clear: bool = False) -> None:
        # The soft keyboard covers the lower dialog fields, so close it before tapping the next one.
        self.dismiss_keyboard()
        time.sleep(0.25)
        xml = self.dump_xml()
        node = self.input_node(xml, label, index)
        if node is None:
            self.snapshot("input-miss", include_full_logcat=True)
            raise CheckFailure(f"input {label!r} not found")
        self.tap_node(node)
        time.sleep(0.35)
        if clear:
            self.shell("input keyevent 123")
            self.shell("for i in $(seq 1 220); do input keyevent 67; done")
            time.sleep(0.3)
        self.shell("input text " + text.replace(" ", "%s"))
        time.sleep(0.45)

    def tap_label(self, label: str, xml: str | None = None) -> bool:
        current = xml if xml is not None else self.dump_xml()
        if self.tap_desc(label, current):
            return True
        return self.tap_text(label, current)

    def tap_desc_prefix(self, prefix: str, xml: str | None = None) -> bool:
        current = xml if xml is not None else self.dump_xml()
        for node in self.nodes(current):
            if node.attrib.get("content-desc", "").startswith(prefix):
                self.tap_node(node)
                return True
        return False

    def open_model_dialog(self) -> str:
        self.open_settings()
        for _ in range(8):
            xml = self.dump_xml()
            node = next(
                (n for n in self.nodes(xml) if n.attrib.get("content-desc", "").startswith("Model on this phone")),
                None,
            )
            if node is None:
                node = self.find_node(xml, text="Model on this phone")
            if node is not None:
                self.tap_node(node)
                break
            self.shell("input swipe 540 1750 540 650 300")
            time.sleep(0.5)
        else:
            self.snapshot("model-card-miss", include_full_logcat=True)
            raise CheckFailure("Model on this phone card not found in Settings")
        dialog = self.wait_until(
            lambda x: x if "Where it answers" in x and "Save" in x and "Cancel" in x else None,
            15,
            overlay=False,
        )
        if dialog is None:
            self.snapshot("model-dialog-miss", include_full_logcat=True)
            raise CheckFailure("Model on this phone dialog did not open")
        return dialog

    def dialog_gone(self, timeout: float = 15) -> str:
        xml = self.wait_until(
            lambda x: x if "Where it answers" not in x and "Model on this phone" in x else None,
            timeout,
            overlay=False,
        )
        if xml is None:
            self.snapshot("model-dialog-stuck", include_full_logcat=True)
            raise CheckFailure("Model on this phone dialog did not close")
        return xml

    def settings_xml(self) -> str:
        return self.open_settings()

    def fill_model(
        self,
        *,
        preset: str | None = None,
        protocol: str = "Decision engine",
        base_url: str,
        model: str,
        key: str | None = None,
        key_was_configured: bool = False,
    ) -> None:
        if preset is not None:
            xml = self.dump_xml()
            if not self.tap_label(preset, xml):
                # Presets can sit below the fold on a smaller screen; scroll the dialog content.
                found = False
                for _ in range(3):
                    self.shell("input swipe 540 1700 540 800 250")
                    time.sleep(0.4)
                    if self.tap_label(preset):
                        found = True
                        break
                if not found:
                    self.snapshot("preset-miss", include_full_logcat=True)
                    raise CheckFailure(f"model preset {preset!r} not found")
        if not self.tap_label(protocol):
            raise CheckFailure(f"model protocol chip {protocol!r} not found")
        self.type_field("Where it answers", base_url, 0, clear=True)
        self.type_field("Model", model, 1, clear=True)
        if key is not None:
            key_label = (
                "Key (leave blank to keep the saved one)" if key_was_configured else "Key (optional)"
            )
            self.type_field(key_label, key, 2, clear=False)
        self.dismiss_keyboard()

    def press_dialog_test(self, expected: str, timeout: float = 25) -> str:
        xml = self.dump_xml()
        if not self.tap_label("Test", xml):
            raise CheckFailure("Test button not found in model dialog")
        deadline = time.time() + timeout
        while time.time() < deadline:
            xml = self.dump_xml()
            if expected in xml:
                return xml
            time.sleep(0.6)
        self.snapshot("model-test-miss", include_full_logcat=True)
        raise CheckFailure(f"Test result did not show {expected!r}")

    def press_dialog_test_soft(
        self, expected: str, name: str, timeout: float = 12, *, record: bool = True
    ) -> str:
        """Press Test and check the outcome notice, without stopping the group when it is missing."""
        xml = self.dump_xml()
        if not self.tap_label("Test", xml):
            raise CheckFailure("Test button not found in model dialog")
        deadline = time.time() + timeout
        last = xml
        while time.time() < deadline:
            last = self.dump_xml()
            if expected in last:
                if record:
                    self.pass_check(name, f"dialog shows {expected!r}")
                return last
            time.sleep(0.5)
        if record:
            self.snapshot("model-test-miss", include_full_logcat=True)
            self.fail_check(name, f"Test result did not show {expected!r}")
        return last

    def save_model_dialog(self) -> str:
        xml = self.dump_xml()
        if not self.tap_desc("Save", xml) and not self.tap_text("Save", xml):
            raise CheckFailure("Save button not found in model dialog")
        return self.dialog_gone()

    def cancel_model_dialog(self) -> str:
        xml = self.dump_xml()
        if not self.tap_desc("Cancel", xml) and not self.tap_text("Cancel", xml):
            raise CheckFailure("Cancel button not found in model dialog")
        return self.dialog_gone()

    # ---- model panel helpers (old dialog or Lagoon model sheet) ------------------------------
    def open_model_panel(self) -> str:
        self.open_settings()
        for _ in range(8):
            xml = self.dump_xml()
            node = next(
                (n for n in self.nodes(xml) if n.attrib.get("content-desc", "").startswith("Model on this phone")),
                None,
            )
            if node is None:
                node = self.find_node(xml, text="Model on this phone")
            if node is not None and node.attrib.get("enabled", "true") != "false":
                self.tap_node(node)
                break
            if node is None:
                self.shell("input swipe 540 1750 540 650 300")
            time.sleep(0.6)
        else:
            self.snapshot("model-card-miss", include_full_logcat=True)
            raise CheckFailure("Model on this phone card not found or not ready in Settings")
        panel = self.wait_until(
            lambda x: x
            if ("Where it answers" in x or "Add a model" in x or "Remove model" in x or "Connected" in x)
            else None,
            15,
            overlay=False,
        )
        if panel is None:
            self.snapshot("model-panel-miss", include_full_logcat=True)
            raise CheckFailure("Model on this phone panel did not open")
        self.model_ui = "old" if "Where it answers" in panel else "new"
        return panel

    def close_model_panel(self) -> str:
        if self.model_ui == "old":
            return self.cancel_model_dialog()
        xml = self.dump_xml()
        if not self.tap_smallest_desc("Close", xml):
            self.snapshot("model-sheet-close-miss", include_full_logcat=True)
            raise CheckFailure("Close button not found on model sheet")
        closed = self.wait_until(
            lambda x: x
            if "Model on this phone" in x
            and "Add a model" not in x
            and "Remove model" not in x
            and "Check older messages" not in x
            and "What the model sees" not in x
            else None,
            15,
            overlay=False,
        )
        if closed is None:
            self.snapshot("model-sheet-close-stuck", include_full_logcat=True)
            raise CheckFailure("model sheet did not close")
        return closed

    def sheet_remove_model(self) -> str:
        if not self.tap_desc("Remove model"):
            self.snapshot("model-remove-miss", include_full_logcat=True)
            raise CheckFailure("Remove model button not found on connected sheet")
        confirm = self.wait_until(
            lambda x: x if "Remove model?" in x and "Remove" in x else None,
            10,
            overlay=False,
        )
        if confirm is None:
            self.snapshot("model-remove-confirm-miss", include_full_logcat=True)
            raise CheckFailure("Remove model confirmation did not appear")
        if not self.tap_desc("Remove", confirm):
            raise CheckFailure("Remove confirm button not found")
        providers = self.wait_until(
            lambda x: x if "Add a model" in x and "Remove model?" not in x and "Connected" not in x else None,
            15,
            overlay=False,
        )
        if providers is None:
            self.snapshot("model-remove-stuck", include_full_logcat=True)
            raise CheckFailure("model was not removed from the sheet")
        return providers

    def sheet_open_other_form(self, xml: str) -> str:
        if not self.tap_desc_prefix("Add Other", xml):
            for _ in range(2):
                self.shell("input swipe 540 1700 540 900 260")
                time.sleep(0.45)
                current = self.dump_xml()
                if self.tap_desc_prefix("Add Other", current):
                    break
            else:
                self.snapshot("rule-screens-model-other-miss", include_full_logcat=True)
                raise CheckFailure("Other provider was not shown in the model sheet")
        form = self.wait_until(
            lambda x: x if "Connect" in x and "Address" in x and "Decision engine" in x else None,
            12,
            overlay=False,
        )
        if form is None:
            self.snapshot("rule-screens-model-form-miss", include_full_logcat=True)
            raise CheckFailure("model form did not open for Other")
        self.require("Chat model" in form, "both model kinds shown", "Decision engine and Chat model are offered")
        return form

    def sheet_fill_other(self, *, base_url: str, model: str, key: str) -> None:
        self.require(self.tap_label("Decision engine"), "Decision engine choice found", "type segmented button tapped")
        time.sleep(0.3)
        self.require(self.tap_label("OpenAI"), "OpenAI format choice found", "format segmented button tapped")
        time.sleep(0.3)
        self.type_field("Address", base_url, 0, clear=True)
        self.type_field("Model", model, 1, clear=True)
        self.type_field("API key", key, 2, clear=True)
        self.dismiss_keyboard()
        time.sleep(0.3)

    def sheet_press_connect(
        self,
        *,
        expect_connected: bool = True,
        expect_text: str | None = None,
        timeout: float = 30,
        snapshot_failure: bool = True,
    ) -> str:
        self.dismiss_keyboard()
        time.sleep(0.2)
        if not self.tap_label("Connect"):
            self.snapshot("model-connect-miss", include_full_logcat=True)
            raise CheckFailure("Connect button not found in model sheet")
        if expect_connected:
            result = self.wait_until(
                lambda x: x if "Connected" in x and "Add a model" not in x and "Checking" not in x else None,
                timeout,
                overlay=False,
            )
        else:
            result = self.wait_until(
                lambda x: x
                if expect_text is not None and expect_text in x and "Checking" not in x
                else None,
                timeout,
                overlay=False,
            )
        if result is None:
            if snapshot_failure:
                self.snapshot("model-connect-result-miss", include_full_logcat=True)
            expected = "Connected" if expect_connected else repr(expect_text)
            raise CheckFailure(f"model sheet did not show {expected} after Connect")
        return result

    def sheet_other_model(
        self,
        *,
        base_url: str,
        model: str,
        key: str,
        current: str | None = None,
    ) -> str:
        """From the provider list add Other and connect. Leaves the connected view open."""
        xml = current if current is not None else self.dump_xml()
        if "Remove model" in xml:
            xml = self.sheet_remove_model()
        if "Add a model" not in xml:
            self.snapshot("model-provider-list-miss", include_full_logcat=True)
            raise CheckFailure("model provider list not shown")
        form = self.sheet_open_other_form(xml)
        self.sheet_fill_other(base_url=base_url, model=model, key=key)
        return self.sheet_press_connect()

    def open_other_form_from_connected(self) -> str:
        xml = self.dump_xml()
        if "Remove model" not in xml:
            self.snapshot("model-connected-miss", include_full_logcat=True)
            raise CheckFailure("connected model sheet not shown")
        if not self.tap_desc_prefix("Model:"):
            self.snapshot("model-row-miss", include_full_logcat=True)
            raise CheckFailure("Model row not found on connected sheet")
        form = self.wait_until(
            lambda x: x if "Connect" in x and "Address" in x and "Decision engine" in x else None,
            12,
            overlay=False,
        )
        if form is None:
            self.snapshot("model-edit-form-miss", include_full_logcat=True)
            raise CheckFailure("model form did not open from the connected sheet")
        return form

    def sheet_switch_state(self, desc: str = "Check older messages", xml: str | None = None) -> str | None:
        current = xml if xml is not None else self.dump_xml()
        for node in self.nodes(current):
            if node.attrib.get("content-desc") == desc:
                checked = node.attrib.get("checked")
                if checked in ("true", "false"):
                    return checked
        match = re.search(rf'<node\b[^>]*content-desc="{re.escape(desc)}"[^>]*>', current)
        if match is not None:
            checked = re.search(r'checked="(true|false)"', match.group(0))
            if checked is not None:
                return checked.group(1)
        return None

    def open_rules(self) -> str:
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found")
        xml = self.wait_until(
            lambda x: x if "New rule" in x and "Rules" in x else None,
            15,
            overlay=False,
        )
        if xml is None:
            self.snapshot("rules-miss", include_full_logcat=True)
            raise CheckFailure("Rules screen did not open")
        return xml

    def create_rule(self, name: str, intent: str, category: str) -> str:
        xml = self.open_rules()
        if not self.tap_label("New rule", xml) and not self.tap_desc("New rule", xml):
            raise CheckFailure("New rule button not found")
        editor = self.wait_until(
            lambda x: x
            if "Save" in x and ("What should match" in x or "What it should match" in x)
            else None,
            15,
            overlay=False,
        )
        if editor is None:
            self.snapshot("rule-editor-miss", include_full_logcat=True)
            raise CheckFailure("Rule editor did not open")
        if "What should match" in editor:
            # New Lagoon builder: apps + one sentence, with the rule name derived from the sentence.
            rule_id = self.create_rule_from_builder(
                FIXTURE_APP_LABEL, intent, category, editor=editor, label="model"
            )
            stored_name = self.db(
                f"SELECT name FROM filter_rules WHERE tenant_id = '{TENANT}' AND id = '{rule_id}';"
            )
            self.check(
                stored_name == name,
                f"builder rule named {name!r}",
                f"stored rule name: {stored_name!r}",
            )
            return rule_id
        if "What it should match" not in editor or "Save v1" not in editor:
            self.snapshot("rule-editor-miss", include_full_logcat=True)
            raise CheckFailure("Rule editor did not open")
        self.type_field("Name", name, 0)
        self.type_field("What it should match", intent, 1)
        self.dismiss_keyboard()
        time.sleep(0.6)
        xml = self.dump_xml()
        if "Model clause" not in xml:
            self.snapshot("rule-compile-miss", include_full_logcat=True)
            raise CheckFailure(f"rule editor did not show a model clause for {intent!r}")
        found_category = False
        for _ in range(4):
            xml = self.dump_xml()
            node = self.find_node(xml, desc=category) or self.find_node(xml, text=category)
            if node is not None:
                self.tap_node(node)
                found_category = True
                break
            self.shell("input swipe 540 1750 540 700 280")
            time.sleep(0.5)
        if not found_category:
            self.snapshot("rule-category-miss", include_full_logcat=True)
            raise CheckFailure(f"category chip {category!r} not found")
        xml, save_node = self.scroll_detail_to(label="Save v1", max_swipes=16)
        if save_node is None:
            save_node = self.find_node(xml, desc="Save v1") or self.find_node(xml, text="Save v1")
        if save_node is None:
            self.snapshot("rule-save-miss", include_full_logcat=True)
            raise CheckFailure("Save v1 button not found")
        self.tap_node(save_node)
        saved = self.wait_until(
            lambda x: x if name in x and "Rules" in x and "Save v1" not in x else None,
            20,
            overlay=False,
        )
        if saved is None:
            self.snapshot("rule-saved-miss", include_full_logcat=True)
            raise CheckFailure(f"Rules list did not show {name!r} after save")
        row = self.db(
            "SELECT id || '|' || enabled || '|' || COALESCE(category_id, '') || '|' || plan "
            f"FROM filter_rules WHERE tenant_id = '{TENANT}' AND name = '{name}' "
            "ORDER BY version DESC LIMIT 1;"
        )
        if not row or "semantic" not in row:
            self.snapshot("rule-row-miss", include_full_logcat=True)
            raise CheckFailure(f"saved rule {name!r} has no semantic plan: {row[:200]!r}")
        self.pass_check(f"rule saved {name}", "stored active with a semantic plan")
        return row.split("|", 1)[0]

    def rule_id(self, name: str) -> str:
        return self.db(
            f"SELECT id FROM filter_rules WHERE tenant_id = '{TENANT}' AND name = '{name}' "
            "ORDER BY version DESC LIMIT 1;"
        )

    def ensure_rules(self) -> tuple[str, str]:
        alpha = self.rule_id(ALPHA_RULE)
        if not alpha:
            alpha = self.create_rule(ALPHA_RULE, ALPHA_INTENT, "Promotions")
        beta = self.rule_id(BETA_RULE)
        if not beta:
            beta = self.create_rule(BETA_RULE, BETA_INTENT, "Deliveries")
        return alpha, beta

    def post_and_record(self, ident: int, title: str, text: str, sender: str = "Parcel Shop") -> str:
        created = self.post(ident=ident, sender=sender, title=title, text=text)
        archive_id = created[0]["id"]
        self.expected_messages.append({"archive_id": archive_id, "text": text})
        return archive_id

    def wait_classification(self, archive_id: str, timeout: float = 40) -> tuple[str, str, str, str]:
        deadline = time.time() + timeout
        query = (
            "SELECT COALESCE(c.filter_rule_id, '') || '|' || COALESCE(cat.slug, '') || '|' || "
            "COALESCE(c.method, '') || '|' || COALESCE(c.origin, '') "
            "FROM classifications c LEFT JOIN categories cat "
            "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{archive_id}' AND c.superseded_at IS NULL;"
        )
        while time.time() < deadline:
            row = self.db(query)
            if row:
                parts = (row + "|||").split("|")
                return parts[0], parts[1], parts[2], parts[3]
            time.sleep(0.8)
        return "", "", "", ""

    def source_id(self, archive_id: str) -> str:
        return self.db(
            f"SELECT id FROM source_items WHERE tenant_id = '{TENANT}' AND archive_id = '{archive_id}';"
        )

    def disclosures_for_source(self, archive_id: str) -> list[dict[str, str]]:
        source = self.source_id(archive_id)
        raw = self.db(
            "SELECT filter_rule_id || '~' || decision || '~' || disclosed || '~' || "
            "COALESCE(failure_reason, '') || '~' || disclosed_fields || '~' || endpoint_host || "
            "'~' || model || '~' || COALESCE(confidence, '') "
            f"FROM ai_disclosures WHERE tenant_id = '{TENANT}' AND source_item_id = '{source}' "
            "ORDER BY created_at, rowid;"
        )
        rows: list[dict[str, str]] = []
        for line in raw.splitlines():
            parts = line.split("~")
            if len(parts) < 8:
                continue
            rows.append(
                {
                    "rule": parts[0],
                    "decision": parts[1],
                    "disclosed": parts[2],
                    "failure": parts[3],
                    "fields": parts[4],
                    "host": parts[5],
                    "model": parts[6],
                    "confidence": parts[7],
                }
            )
        return rows

    def open_activity(self) -> str:
        if not self.tap_tab("Today"):
            raise CheckFailure("Today tab not found")
        xml = self.wait_until(
            lambda x: x if "Open the activity ledger" in x else None,
            15,
            overlay=False,
        )
        if xml is None:
            self.snapshot("today-miss", include_full_logcat=True)
            raise CheckFailure("Today screen did not show the activity ledger button")
        if not self.tap_desc("Open the activity ledger", xml):
            raise CheckFailure("activity ledger button not found")
        activity = self.wait_until(
            lambda x: x
            if "What Relay did on this phone" in x or 'text="Activity"' in x
            else None,
            15,
            overlay=False,
        )
        if activity is None:
            self.snapshot("activity-miss", include_full_logcat=True)
            raise CheckFailure("Activity screen did not open")
        return activity

    def collect_activity(self, max_swipes: int = 12) -> str:
        chunks = [self.dump_xml()]
        for _ in range(max_swipes):
            self.shell("input swipe 540 1750 540 700 350")
            time.sleep(0.55)
            current = self.dump_xml()
            chunks.append(current)
            if "No more" in current:
                break
        return "\n".join(chunks)

    def press_activity_filter(self, label: str) -> str:
        xml = self.dump_xml()
        node = None
        for candidate in self.nodes(xml):
            desc = candidate.attrib.get("content-desc", "")
            if desc == label or desc.startswith(label + ","):
                node = candidate
                break
        if node is None:
            node = self.find_node(xml, text=label)
        if node is None:
            raise CheckFailure(f"activity filter {label!r} not found")
        self.tap_node(node)
        time.sleep(0.8)
        return self.dump_xml()

    def back_from_activity(self) -> None:
        xml = self.dump_xml()
        if not self.tap_desc("Go back", xml):
            self.shell("input keyevent 4")
        self.wait_until(
            lambda x: x
            if "Open the activity ledger" in x or "Today" in x
            else None,
            12,
            overlay=False,
        )

    def open_disclosures_from_message(self, needle: str) -> str:
        if not self.tap_tab("Inbox"):
            raise CheckFailure("Inbox tab not found")
        self.wait_inbox_ready(20)
        detail = self.open_message_detail(needle)
        for _ in range(8):
            xml = self.dump_xml()
            if "Why Relay did this" in xml:
                break
            self.shell("input swipe 540 1750 540 650 300")
            time.sleep(0.5)
        if not self.tap_label("Why Relay did this"):
            self.snapshot("why-card-miss", include_full_logcat=True)
            raise CheckFailure("Why Relay did this card not found on the message")
        time.sleep(0.6)
        xml = self.dump_xml()
        if not self.tap_label("See what was disclosed", xml):
            self.snapshot("disclose-link-miss", include_full_logcat=True)
            raise CheckFailure("See what was disclosed link not found")
        screen = self.wait_until(
            lambda x: x if "Disclosure history" in x and "What rules on this phone sent" in x else None,
            15,
            overlay=False,
        )
        if screen is None:
            self.snapshot("disclosures-miss", include_full_logcat=True)
            raise CheckFailure("Disclosure history screen did not open")
        return screen

    def collect_disclosures(self, max_swipes: int = 10) -> str:
        chunks = [self.dump_xml()]
        for _ in range(max_swipes):
            self.shell("input swipe 540 1750 540 650 350")
            time.sleep(0.55)
            current = self.dump_xml()
            chunks.append(current)
            if "No more" in current:
                break
        return "\n".join(chunks)

    # ---- ledger for rollback -----------------------------------------------------------------
    def write_model_ledger(self) -> None:
        rows = self.db(
            "SELECT id || '|' || series_id || '|' || version || '|' || name || '|' || enabled || "
            "'|' || COALESCE(category_id, 'NULL') || '|' || hex(plan) FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' ORDER BY id;"
        )
        ledger = {
            "message_texts": [item["text"] for item in self.expected_messages],
            "archive_ids": [item["archive_id"] for item in self.expected_messages],
            "rule_rows": [line for line in rows.splitlines() if line.strip()],
            "disclosure_count": self.db(
                f"SELECT COUNT(*) FROM ai_disclosures WHERE tenant_id = '{TENANT}';"
            ),
            "classification_count": self.db(
                f"SELECT COUNT(*) FROM classifications WHERE tenant_id = '{TENANT}';"
            ),
            "schema_version": self.db("PRAGMA user_version;"),
        }
        (self.out / "model-ledger.json").write_text(json.dumps(ledger, indent=2), encoding="utf-8")

    # ---- groups ------------------------------------------------------------------------------
    def group_model_fake(self) -> None:
        self.current_group = "model-fake"
        self.log("=== group model-fake ===")
        self.set_timezone()
        self.set_clock(local_pkt(2027, 1, 2, 12, 0))
        self.wake_screen()
        self.clear_logs()
        self.set_control(mode="match", expect_key="fake-jev-key")
        self.launch_to_inbox(fresh=True)

        # Rules exist before the model, so a message saved now is an "older" message later.
        alpha_id, beta_id = self.ensure_rules()
        self.require(bool(alpha_id and beta_id), "two model rules created", "Alpha and Beta rules saved before a model")
        self.set_clock(local_pkt(2027, 1, 2, 12, 5))
        old_archive = self.post_and_record(2001, "Parcel notice", OLD_MESSAGE)
        time.sleep(3)
        self.relaunch_inbox()
        time.sleep(2)
        prefiled = self.db(
            "SELECT COUNT(*) FROM classifications c JOIN source_items si "
            "ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{old_archive}' AND c.superseded_at IS NULL;"
        )
        self.check(prefiled == "0", "no model rule files without a model", f"classifications for old message: {prefiled!r}")
        self.check(len(self.log_entries()) == 0, "no request without a model", "fake endpoint received 0 requests")

        # Configure the fake endpoint through the real model screen.
        panel = self.open_model_panel()
        if self.model_ui == "old":
            self.require("Decision engine" in panel and "Chat model" in panel, "model dialog kinds", "both model kinds are offered")
            self.fill_model(base_url="http://127.0.0.1:18080/v1", model="jev-latest", key="fake-jev-key")
            test_xml = self.press_dialog_test_soft(
                "Works. The model answered.", "model test works", timeout=15
            )
            if "Works. The model answered." not in test_xml:
                self.test_visibility_blocked = True
                self.log(
                    "BLOCKED Test outcome: Test resets the dialog fields and clears its result "
                    "(DeviceModelDialog effect resets on every parent render while testing flips)"
                )
            # Fill the fields again before saving: Test may have reset the form to defaults.
            self.fill_model(base_url="http://127.0.0.1:18080/v1", model="jev-latest", key="fake-jev-key")
            settings = self.save_model_dialog()
            self.check("On this phone" in settings, "model saved on this phone", "Settings row reads On this phone")
            self.check(
                "Only new messages are checked. Older ones stay waiting for a model." in settings,
                "older messages held by default",
                "Settings says only new messages are checked",
            )
        else:
            form = self.sheet_open_other_form(panel)
            self.require("Decision engine" in form and "Chat model" in form, "model sheet kinds", "both model kinds are offered")
            self.sheet_fill_other(base_url="http://127.0.0.1:18080/v1", model="jev-latest", key="fake-jev-key")
            connected = self.sheet_press_connect(timeout=20)
            self.pass_check("model test works", "Connect tested and saved the model")
            older_switch = self.sheet_switch_state("Check older messages")
            if older_switch is not None:
                self.check(
                    older_switch == "false",
                    "older messages held by default",
                    f"Check older messages switch is {older_switch!r}",
                )
            else:
                self.log("NOTE Check older messages switch state not exposed in UI tree")
            settings = self.close_model_panel()
            self.check(
                "Model on this phone, jev-latest" in settings,
                "model saved on this phone",
                "Settings row reads Model on this phone, jev-latest",
            )
        test_entries = self.log_entries()
        self.require(len(test_entries) == 1, "test call logged once", f"fake endpoint saw {len(test_entries)} request(s)")
        first = test_entries[0]
        self.check(
            first.get("path", "").endswith("/systemone")
            and first.get("body_shape", {}).get("model") == "jev-latest"
            and first.get("key_matches") is True
            and "Does this test message say Relay?" in (first.get("question") or ""),
            "test request shape",
            f"path={first.get('path')} model={first.get('body_shape', {}).get('model')} key_matches={first.get('key_matches')}",
        )
        self.snapshot("model-configured")
        self.write_model_ledger()

        # A message saved before the model is still held back until the agreement is given.
        time.sleep(3)
        self.relaunch_inbox()
        time.sleep(3)
        held_entries = self.log_entries()
        self.check(
            len(held_entries) == 1,
            "older message not sent without agreement",
            f"fake endpoint still has {len(held_entries)} request(s) since setup",
        )
        held_disclosures = self.db(f"SELECT COUNT(*) FROM ai_disclosures WHERE tenant_id = '{TENANT}';")
        self.check(held_disclosures == "0", "no disclosure while held", f"ai_disclosures rows: {held_disclosures}")

        # Agree to check older messages, then the first model rule is unsure and the second matches.
        if self.model_ui == "old":
            settings = self.open_settings()
            xml, older_button = self.scroll_detail_to(label="Also check older messages", max_swipes=8)
            if older_button is None:
                older_button = self.find_node(xml, text="Also check older messages")
            self.require(older_button is not None, "older-messages control shown", "Also check older messages is on the model card")
            self.tap_node(older_button)
            agree_dialog = self.wait_until(
                lambda x: x if "Check older messages too?" in x and "Messages already saved on this phone" in x else None,
                12,
                overlay=False,
            )
            self.require(agree_dialog is not None, "older-messages dialog copy", "dialog explains older messages before allowing them")
            self.snapshot("older-messages-dialog")
            if not self.tap_label("Check older messages", agree_dialog):
                raise CheckFailure("Check older messages confirm button not found")
            agreed = self.wait_until(
                lambda x: x if "Messages saved before this model was set up can be checked too." in x else None,
                12,
                overlay=False,
            )
            self.require(agreed is not None, "older-messages agreement saved", "Settings now says older messages can be checked too")
        else:
            panel = self.open_model_panel()
            self.require(
                "Check older messages" in panel,
                "older-messages control shown",
                "Check older messages switch is on the model sheet",
            )
            if not self.tap_desc("Check older messages", panel):
                raise CheckFailure("Check older messages switch not found")
            time.sleep(1.2)
            state = self.sheet_switch_state("Check older messages")
            if state is not None:
                self.check(state == "true", "older-messages agreement saved", f"switch is {state!r}")
            else:
                self.log("NOTE Check older messages switch state not exposed in UI tree")
            self.snapshot("older-messages-sheet")
            self.close_model_panel()

        self.set_control(
            mode="match",
            expect_key="fake-jev-key",
            question_modes=[
                {"contains": "travel refund", "mode": "not-sure"},
                {"contains": "parcel delivery", "mode": "match"},
            ],
        )
        before_count = len(self.log_entries())
        self.set_clock(local_pkt(2027, 1, 2, 12, 10))
        self.relaunch_inbox()
        rule, slug, method, origin = self.wait_classification(old_archive)
        self.require(
            rule == beta_id and slug == "delivery",
            "first model rule unsure, second one matches",
            f"old message filed by Beta into {slug!r} (rule {rule!r}, expected {beta_id!r})",
        )
        entries = self.wait_request_count(before_count + 2)
        self.require(len(entries) >= before_count + 2, "two model call requests", f"fake endpoint saw {len(entries) - before_count} new request(s)")
        alpha_call, beta_call = entries[before_count], entries[before_count + 1]
        alpha_question = alpha_call.get("question") or ""
        beta_question = beta_call.get("question") or ""
        self.check(
            "Does this message match the rule" in alpha_question and "travel refund" in alpha_question,
            "first rule question wording",
            f"question: {alpha_question[:140]!r}",
        )
        self.check(
            "Does this message match the rule" in beta_question and "parcel delivery" in beta_question,
            "second rule question wording",
            f"question: {beta_question[:140]!r}",
        )
        self.check(
            alpha_call.get("mode") == "not-sure" and beta_call.get("mode") == "match",
            "rule order with unsure first",
            f"modes in order: {alpha_call.get('mode')} then {beta_call.get('mode')}",
        )
        for name, call in (("first", alpha_call), ("second", beta_call)):
            state = (call.get("body") or {}).get("state") or {}
            self.check(
                "sender" in state and "subject" in state and "body" in state,
                f"{name} request sends sender subject body",
                f"state fields: {sorted(state.keys())}",
            )
        disclosures = self.disclosures_for_source(old_archive)
        self.check(
            len(disclosures) >= 2
            and disclosures[0]["decision"] == "undecided"
            and disclosures[0]["failure"] == ""
            and disclosures[1]["decision"] == "match",
            "disclosures record unsure then match",
            f"rows: {[(d['decision'], d['failure']) for d in disclosures]}",
        )
        if disclosures:
            fields = json.loads(disclosures[1]["fields"])
            self.check(
                {"sender", "subject", "body"}.issubset(set(fields)),
                "disclosure records full fields",
                f"disclosed fields: {fields}",
            )
        self.snapshot("model-rules-filed")
        self.write_model_ledger()

        # Activity shows rule names, decisions and fields from on-phone data.
        activity = self.open_activity()
        expanded_fields = ""
        if self.model_ui == "new":
            with_fields = self.wait_until(
                lambda x: x if "Show fields sent" in x else None,
                8,
                overlay=False,
            )
            if with_fields is not None and self.tap_desc("Show fields sent", with_fields):
                time.sleep(0.5)
                expanded_fields = self.dump_xml()
        collected = self.collect_activity()
        if expanded_fields:
            collected += "\n" + expanded_fields
        for expected in (
            f"{ALPHA_RULE} · model call",
            f"{BETA_RULE} · model call",
            "Not sure",
            "Matched",
            "sender",
            "subject",
            "body",
            "Rule created",
            f"{ALPHA_RULE} · v1",
            f"{BETA_RULE} · v1",
        ):
            self.check(expected in collected, f"activity shows {expected}", f"Activity timeline contains {expected!r}")
        self.snapshot("activity-model")
        self.back_from_activity()

        # Disclosure history is reachable from a model-filed message and shows metadata only.
        disclosures_screen = self.open_disclosures_from_message("Can you pick up the parcel")
        self.check("Rule checked by your model" in disclosures_screen, "disclosure card purpose", "shows Rule checked by your model")
        self.check("Model: jev-latest" in disclosures_screen, "disclosure card model", "shows jev-latest")
        self.check("Sent to 127.0.0.1" in disclosures_screen, "disclosure card host", "shows the endpoint host")
        self.check(
            "sender" in disclosures_screen and "subject" in disclosures_screen and "body" in disclosures_screen,
            "disclosure card field names",
            "renders sender, subject and body chips",
        )
        self.snapshot("disclosures")
        # Disclosure history was opened from the message detail; step back twice to the Inbox.
        for _ in range(2):
            self.tap_desc("Go back") or self.shell("input keyevent 4")
            time.sleep(0.7)
        self.wait_inbox_ready(15)
        leaked = self.db(
            "SELECT COUNT(*) FROM ai_disclosures WHERE tenant_id = '"
            + TENANT
            + "' AND (disclosed_fields LIKE '%parcel%' OR disclosed_fields LIKE '%Can you pick up%' "
            "OR redactions LIKE '%Can you pick up%');"
        )
        self.check(leaked == "0", "disclosure history stores metadata only", "no message text in ai_disclosures")

        # A failing first rule does not block the second.
        self.set_control(
            mode="match",
            expect_key="fake-jev-key",
            question_modes=[{"contains": "travel refund", "mode": "reject"}],
        )
        before_count = len(self.log_entries())
        self.set_clock(local_pkt(2027, 1, 2, 12, 15))
        second_archive = self.post_and_record(2002, "Second parcel", SECOND_MESSAGE)
        self.relaunch_inbox()
        rule, slug, _, _ = self.wait_classification(second_archive)
        self.require(
            rule == beta_id and slug == "delivery",
            "failing first rule does not block second",
            f"second message filed by Beta into {slug!r} (rule {rule!r})",
        )
        entries = self.wait_request_count(before_count + 2)
        self.require(len(entries) >= before_count + 2, "requests for failing first rule", f"new requests: {len(entries) - before_count}")
        self.check(
            entries[before_count].get("status") == 401 and entries[before_count + 1].get("status") == 200,
            "first request refused second answered",
            f"statuses: {entries[before_count].get('status')} then {entries[before_count + 1].get('status')}",
        )
        second_disclosures = self.disclosures_for_source(second_archive)
        self.check(
            len(second_disclosures) >= 2
            and second_disclosures[0]["failure"] == "bad-key"
            and second_disclosures[1]["decision"] == "match",
            "filing stores specific failure reason",
            f"rows: {[(d['decision'], d['failure']) for d in second_disclosures]}",
        )
        self.open_rules()
        if self.model_ui == "new":
            rules_xml = self.wait_text_with_scroll("rejected the key")
            self.check(
                "Your model rejected the key (401)" in rules_xml,
                "rule card names bad key",
                "failing rule card shows the 401 message",
            )
        else:
            rules_xml = self.wait_text_with_scroll("Model error")
            self.check("Model error" in rules_xml, "rule card shows model error", "Rules list marks the failing rule")
            self.check(
                "Your model rejected the key (401)" in rules_xml,
                "rule card names bad key",
                "failing rule card shows the 401 message",
            )
        self.snapshot("rules-model-error")
        self.write_model_ledger()
        self.open_activity()
        self.press_activity_filter("Errors")
        errors_xml = self.collect_activity(max_swipes=6)
        self.check(f"{ALPHA_RULE}: model error" in errors_xml, "activity names failing rule", f"Errors filter lists {ALPHA_RULE}: model error")
        self.check(f"{BETA_RULE}: model error" not in errors_xml, "matching rule not an error", "Errors filter has no entry for Beta")
        self.snapshot("activity-errors")
        self.back_from_activity()

        # Redirect refusal: 307 from the main endpoint to a second address must reach nothing.
        sink_before = len(self.log_entries(self.sink_log))
        self.set_control(
            mode="redirect",
            redirect_to="http://127.0.0.1:18081/v1/systemone",
        )
        before_count = len(self.log_entries())
        self.set_clock(local_pkt(2027, 1, 2, 12, 20))
        third_archive = self.post_and_record(2003, "Third parcel", THIRD_MESSAGE)
        self.write_model_ledger()
        self.relaunch_inbox()
        entries = self.wait_request_count(before_count + 2, timeout=45)
        self.require(len(entries) >= before_count + 2, "redirect attempts logged", f"new requests: {len(entries) - before_count}")
        time.sleep(2.5)
        self.check(
            all(entry.get("status") == 307 for entry in entries[before_count : before_count + 2]),
            "redirect answered 307",
            f"statuses: {[entry.get('status') for entry in entries[before_count:before_count + 2]]}",
        )
        sink_after = self.log_entries(self.sink_log)
        self.require(
            len(sink_after) == sink_before,
            "redirect sends nothing to the second address",
            f"second address request count stayed {sink_before}",
        )
        third_disclosures = self.disclosures_for_source(third_archive)
        self.check(
            len(third_disclosures) >= 2
            and all(row["failure"] == "endpoint-unreachable" for row in third_disclosures),
            "redirect reported as failure",
            f"reasons: {[row['failure'] for row in third_disclosures]}",
        )
        settings = self.open_settings()
        settings = self.wait_text_with_scroll("Last model error")
        self.check("Last model error" in settings, "settings shows latest failure", "Settings displays Last model error after redirect")
        self.check(
            "Relay could not reach your model" in settings,
            "settings names unreachable model",
            "Last model error explains the reachability problem",
        )
        self.snapshot("settings-model-error")

        # Saving the model settings clears an older error.
        time.sleep(1.2)
        if self.model_ui == "old":
            self.open_model_dialog()
            self.save_model_dialog()
        else:
            self.set_control(mode="match", expect_key="fake-jev-key")
            self.open_model_panel()
            self.open_other_form_from_connected()
            self.sheet_press_connect(timeout=20)
            self.close_model_panel()
        time.sleep(1.5)
        settings_after_save = self.open_settings()
        self.check(
            "Last model error" not in settings_after_save,
            "saving settings clears stale error",
            "Settings no longer shows Last model error after Save",
        )

        # Test or Connect failure messages match the shared refusal reasons.
        if self.model_ui == "old":
            self.open_model_dialog()
            blocked_labels: list[str] = []
            for control, expected, label in (
                ({"mode": "reject", "expect_key": "fake-jev-key"}, "The endpoint rejected the key", "bad key"),
                ({"mode": "redirect", "redirect_to": "http://127.0.0.1:18081/v1/systemone"}, "Relay could not reach that address", "redirect"),
                ({"mode": "forbidden"}, "The provider refused access (403)", "forbidden"),
                ({"mode": "not-found"}, "The address or model name is wrong", "wrong address or model"),
            ):
                self.set_control(**control)
                xml = self.press_dialog_test_soft(
                    expected,
                    f"Test failure message {label}",
                    timeout=8,
                    record=not self.test_visibility_blocked,
                )
                if expected not in xml:
                    blocked_labels.append(label)
            if self.test_visibility_blocked:
                self.log(f"BLOCKED Test failure messages: {', '.join(blocked_labels)} (cleared by the Test reset)")
            self.set_control(mode="match", expect_key="fake-jev-key")
            xml = self.press_dialog_test_soft(
                "Works. The model answered.",
                "Test succeeds again after failure modes",
                timeout=8,
                record=not self.test_visibility_blocked,
            )
            if self.test_visibility_blocked and "Works. The model answered." not in xml:
                self.log("BLOCKED Test recovery message (cleared by the Test reset)")
            self.snapshot("model-test-sick")
            self.cancel_model_dialog()
        else:
            self.open_model_panel()
            self.open_other_form_from_connected()
            for control, expected, label in (
                (
                    {"mode": "reject", "expect_key": "fake-jev-key"},
                    "Wrong key. Check it and try again.",
                    "bad key",
                ),
                (
                    {"mode": "redirect", "redirect_to": "http://127.0.0.1:18081/v1/systemone"},
                    "Could not reach that address.",
                    "redirect",
                ),
                ({"mode": "forbidden"}, "That key is not allowed to use this model.", "forbidden"),
                (
                    {"mode": "not-found"},
                    "That model didn't answer. Check the address and model.",
                    "wrong address or model",
                ),
            ):
                self.set_control(**control)
                self.sheet_press_connect(expect_connected=False, expect_text=expected, timeout=15)
                self.pass_check(f"Connect failure message {label}", f"sheet shows {expected!r}")
            self.set_control(mode="match", expect_key="fake-jev-key")
            self.sheet_press_connect(timeout=20)
            self.pass_check("Connect succeeds again after failure modes", "sheet shows Connected")
            self.snapshot("model-test-sick")
            self.close_model_panel()

        # The failed redirect capture is still eligible and files once the model answers again.
        self.set_control(
            mode="match",
            expect_key="fake-jev-key",
            question_modes=[
                {"contains": "travel refund", "mode": "not-sure"},
                {"contains": "parcel delivery", "mode": "match"},
            ],
        )
        self.relaunch_inbox()
        rule, slug, _, _ = self.wait_classification(third_archive)
        self.require(
            rule == beta_id and slug == "delivery",
            "failed capture retries after model is fixed",
            f"third message filed by Beta into {slug!r} (rule {rule!r})",
        )
        self.write_model_ledger()
        self.pass_check("model-fake complete", "all fake endpoint checks finished")

    def wait_external_ready(self, host: str = "openrouter.ai", timeout: float = 90) -> bool:
        """Wait until the emulator can resolve the host and open a TCP connection to it."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            out = self.adb_quiet(
                "shell",
                f"(ping -c 1 -W 3 {host} >/dev/null 2>&1 && "
                f"nc -w 5 {host} 443 </dev/null >/dev/null 2>&1 && echo ready) || true",
                timeout=20,
            )
            if "ready" in out:
                return True
            time.sleep(2)
        return False

    def group_model_real(self) -> None:
        if not self.live_key:
            raise CheckFailure("OPENROUTER_API_KEY is not set; the real Jev run needs the user's key in the environment")
        self.resume_session("model-real", local_pkt(2027, 1, 2, 13, 0))
        self.ensure_rules()

        # The emulator's DNS can be slow to settle after boot; wait for the host to resolve and
        # accept TCP before spending real model calls on a request that would time out at 8 s.
        self.check(
            self.wait_external_ready("openrouter.ai", timeout=90),
            "emulator network reaches openrouter.ai",
            "resolved openrouter.ai and opened TCP 443 before the real calls",
        )

        panel = self.open_model_panel()
        if self.model_ui == "old":
            self.cancel_model_dialog()
            self.open_model_dialog()
            # No snapshot until after Save: the key field is filled in this dialog.
            self.fill_model(
                preset="Jev via OpenRouter",
                protocol="Decision engine",
                base_url="https://openrouter.ai/api/v1",
                model="jev-latest",
                key=self.live_key,
                key_was_configured=True,
            )
            settings = self.save_model_dialog()
            self.check(
                "Only new messages are checked. Older ones stay waiting for a model." in settings,
                "new host resets older-messages choice",
                "switching to the real endpoint starts a new activeSince boundary",
            )
            self.snapshot("real-model-configured")
        else:
            # The Lagoon sheet switches provider by removing the saved model, then adding OpenRouter.
            providers = self.sheet_remove_model() if "Remove model" in panel else panel
            if not self.tap_desc_prefix("Add OpenRouter", providers) and not self.tap_desc_prefix(
                "OpenRouter", providers
            ):
                self.snapshot("real-provider-miss", include_full_logcat=True)
                raise CheckFailure("OpenRouter provider was not shown in the model sheet")
            form = self.wait_until(
                lambda x: x if "Connect" in x and "API key" in x and "Address" not in x else None,
                12,
                overlay=False,
            )
            if form is None:
                self.snapshot("real-form-miss", include_full_logcat=True)
                raise CheckFailure("OpenRouter key form did not open")
            # No snapshot while the key field is on screen.
            self.type_field("API key", self.live_key, 0, clear=True)
            self.dismiss_keyboard()
            model_form = None
            last_error = ""
            for attempt in range(1, 4):
                if not self.tap_label("Connect"):
                    raise CheckFailure("Connect button not found on OpenRouter form")
                deadline = time.time() + 45
                while time.time() < deadline:
                    current = self.dump_xml()
                    if "Model:" in current and "Checking" not in current:
                        model_form = current
                        break
                    if "Checking" not in current and (
                        "Could not reach" in current or "Wrong key" in current or "Try again" in current
                    ):
                        last_error = "model list load failed"
                        break
                    time.sleep(0.8)
                if model_form is not None:
                    break
                self.log(f"RETRY OpenRouter model list load attempt {attempt}: {last_error or 'still loading'}")
                time.sleep(2)
                self.wait_external_ready("openrouter.ai", timeout=30)
            if model_form is None:
                # Do not snapshot: the API key field is still on screen.
                raise CheckFailure("OpenRouter model list did not load")
            self.check(
                "jev" in model_form.lower() and "Model:" in model_form,
                "OpenRouter model list picks Jev",
                "the Jev decision model is selected in the model sheet",
            )
            connected = self.sheet_press_connect(timeout=30, snapshot_failure=False)
            self.check(
                "Jev via OpenRouter" in connected and "openrouter.ai" in connected,
                "real model saved on the sheet",
                "connected sheet reads Jev via OpenRouter at openrouter.ai",
            )
            older_switch = self.sheet_switch_state("Check older messages", connected)
            if older_switch is not None:
                self.check(
                    older_switch == "false",
                    "new host resets older-messages choice",
                    f"Check older messages switch is {older_switch!r} after switching host",
                )
            else:
                self.log("NOTE Check older messages switch state not exposed in UI tree")
            self.snapshot("real-model-configured")
            settings = self.close_model_panel()
            self.check(
                "Model on this phone, Jev via OpenRouter" in settings,
                "real model shown in Settings",
                "Settings card reads Model on this phone, Jev via OpenRouter",
            )
        self.write_model_ledger()

        def transient_only(archive_id: str) -> bool:
            rows = self.disclosures_for_source(archive_id)
            return bool(rows) and all(
                row["failure"] in ("timed-out", "endpoint-unreachable") for row in rows
            )

        # Two synthetic messages: a parcel delivery (match) and a lunch invite (no match).
        self.set_clock(local_pkt(2027, 1, 2, 13, 5))
        parcel_archive = self.post_and_record(2101, "Delivery update", LIVE_PARCEL_MESSAGE)
        self.write_model_ledger()
        beta_id = self.rule_id(BETA_RULE)
        rule = slug = ""
        for attempt in range(1, 4):
            self.wait_external_ready("openrouter.ai", timeout=60)
            self.relaunch_inbox()
            rule, slug, _, _ = self.wait_classification(parcel_archive, timeout=45)
            if rule:
                break
            if attempt < 3 and transient_only(parcel_archive):
                self.log(f"RETRY parcel classification after transient failure (attempt {attempt})")
                time.sleep(3)
                continue
            break
        self.require(
            rule == beta_id and slug == "delivery",
            "real Jev files a matching message",
            f"parcel message filed by Beta into {slug!r} (rule {rule!r}); "
            f"disclosures: {[(r['decision'], r['failure']) for r in self.disclosures_for_source(parcel_archive)]}",
        )
        self.set_clock(local_pkt(2027, 1, 2, 13, 8))
        lunch_archive = self.post_and_record(2102, "Lunch", LIVE_LUNCH_MESSAGE, sender="Team")
        self.write_model_ledger()

        # The no-match message has no classification; wait for its two semantic decisions.
        decisions = ""
        for attempt in range(1, 4):
            self.wait_external_ready("openrouter.ai", timeout=60)
            self.relaunch_inbox()
            deadline = time.time() + 45
            while time.time() < deadline:
                decisions = self.db(
                    "SELECT sd.decision || '~' || sd.model || '~' || COALESCE(sd.filter_rule_id, '') "
                    "FROM semantic_decisions sd JOIN source_items si "
                    "ON si.tenant_id = sd.tenant_id AND si.id = sd.source_item_id "
                    f"WHERE si.archive_id = '{lunch_archive}' ORDER BY sd.filter_rule_id;"
                )
                if len(decisions.splitlines()) >= 2 and "no-match" in decisions:
                    break
                if len(decisions.splitlines()) >= 2 and not transient_only(lunch_archive):
                    break
                time.sleep(1.0)
            if decisions.count("no-match") >= 2:
                break
            if attempt < 3 and transient_only(lunch_archive):
                self.log(f"RETRY lunch classification after transient failure (attempt {attempt})")
                time.sleep(3)
                continue
            break
        self.check(
            decisions.count("no-match") >= 2,
            "real Jev rejects a non-matching message",
            f"semantic decisions: {decisions.replace(chr(10), '; ')[:200]!r}",
        )
        for archive_id, label in ((parcel_archive, "parcel"), (lunch_archive, "lunch")):
            rows = self.disclosures_for_source(archive_id)
            openrouter_rows = [
                row
                for row in rows
                if row["host"] == "openrouter.ai" and "jev" in row["model"].lower()
            ]
            self.check(
                len(openrouter_rows) >= 2
                and all(row["failure"] == "" and row["disclosed"] == "1" for row in openrouter_rows),
                f"real Jev disclosures recorded for {label}",
                f"hosts/models: {[(r['host'], r['model'], r['decision'], r['failure']) for r in rows]}",
            )
            for row in openrouter_rows:
                fields = json.loads(row["fields"])
                self.check(
                    {"sender", "subject", "body"}.issubset(set(fields)),
                    f"real Jev sent full fields for {label}",
                    f"fields: {fields}",
                )
        self.snapshot("real-model-filed")
        self.write_model_ledger()
        self.open_activity()
        real_activity = self.collect_activity()
        self.check(f"{BETA_RULE} · model call" in real_activity, "activity shows real model call", f"{BETA_RULE} model call is listed")
        self.check("Matched" in real_activity and "No match" in real_activity, "activity shows match and no match", "real Jev decisions appear in Activity")
        self.snapshot("real-model-activity")
        self.back_from_activity()

        # Point back at the local fake endpoint so rollback launches never call the paid provider.
        self.set_control(mode="match", expect_key="fake-jev-key")
        if self.model_ui == "old":
            self.open_model_dialog()
            self.fill_model(
                protocol="Decision engine",
                base_url="http://127.0.0.1:18080/v1",
                model="jev-latest",
                key="fake-jev-key",
                key_was_configured=True,
            )
            self.save_model_dialog()
        else:
            panel = self.open_model_panel()
            self.sheet_other_model(
                base_url="http://127.0.0.1:18080/v1",
                model="jev-latest",
                key="fake-jev-key",
                current=panel,
            )
            self.close_model_panel()
        self.set_control(mode="match", expect_key="fake-jev-key", question_modes=[
            {"contains": "travel refund", "mode": "not-sure"},
            {"contains": "parcel delivery", "mode": "match"},
        ])
        self.write_model_ledger()
        self.pass_check("model-real complete", "real Jev run finished and model restored to the fake endpoint")

    def group_model_rollback(self) -> None:
        self.current_group = "model-rollback"
        self.log("=== group model-rollback ===")
        ledger_path = self.out / "model-ledger.json"
        if not ledger_path.exists():
            raise CheckFailure("model-ledger.json missing; roll back from the model run output directory")
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        self.set_timezone()
        self.set_clock(local_pkt(2027, 1, 2, 14, 0))
        self.wake_screen()
        before_version = self.db("PRAGMA user_version;")
        before_archive = self.app_sql("databases/relay-capture.db", "SELECT COUNT(*) FROM capture_archive;").strip()
        before_source = self.db("SELECT COUNT(*) FROM source_items;")
        before_rules = len(
            [line for line in self.db(f"SELECT id FROM filter_rules WHERE tenant_id = '{TENANT}';").splitlines() if line]
        )
        before_disclosures = self.db(f"SELECT COUNT(*) FROM ai_disclosures WHERE tenant_id = '{TENANT}';")
        before_crashes = self.relay_crash_count()
        self.log(
            f"ROLLBACK before launch: schema v{before_version}, {before_archive} archive rows, "
            f"{before_source} source rows, {before_rules} rule revisions, {before_disclosures} disclosures"
        )
        for attempt in (1, 2):
            self.adb_quiet("shell", f"am force-stop {PACKAGE}")
            self.launch_direct() if self.bundled else self.launch_dev_url()
            self._finish_launch_to_inbox()
            inbox = self.wait_until(
                lambda x: x if "Search the inbox" in x and "All" in x else None,
                20,
                overlay=False,
            )
            self.require(inbox is not None, f"rollback opens saved Inbox attempt {attempt}", "previous build opens to Inbox")
            if attempt == 1:
                chunks = [inbox]
                for _ in range(18):
                    current = self.dump_xml()
                    chunks.append(current)
                    self.swipe("up")
                    after = self.dump_xml()
                    if "No older messages" in after and after == current:
                        break
                collected = "\n".join(chunks)
                missing = [text for text in ledger.get("message_texts", []) if text not in collected]
                self.require(
                    not missing,
                    "rollback keeps every model-run message visible",
                    f"Inbox shows {len(ledger.get('message_texts', [])) - len(missing)}/"
                    f"{len(ledger.get('message_texts', []))} messages"
                    + (f"; missing: {missing[:4]!r}" if missing else ""),
                )
                ids = ledger.get("archive_ids", [])
                if ids:
                    quoted = ",".join(f"'{row_id}'" for row_id in ids)
                    archive_ids = self.app_sql(
                        "databases/relay-capture.db",
                        f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});",
                    ).strip()
                    source_ids = self.db(
                        f"SELECT COUNT(*) FROM source_items WHERE tenant_id = '{TENANT}' AND archive_id IN ({quoted});"
                    )
                    self.require(
                        archive_ids == str(len(ids)) and source_ids == str(len(ids)),
                        "rollback keeps model-run capture rows",
                        f"archive {archive_ids}/{len(ids)}, source_items {source_ids}/{len(ids)}",
                    )
        after_version = self.db("PRAGMA user_version;")
        after_archive = self.app_sql("databases/relay-capture.db", "SELECT COUNT(*) FROM capture_archive;").strip()
        after_source = self.db("SELECT COUNT(*) FROM source_items;")
        after_rules = len(
            [line for line in self.db(f"SELECT id FROM filter_rules WHERE tenant_id = '{TENANT}';").splitlines() if line]
        )
        current_rule_rows = set(
            line.strip()
            for line in self.db(
                "SELECT id || '|' || series_id || '|' || version || '|' || name || '|' || enabled || "
                "'|' || COALESCE(category_id, 'NULL') || '|' || hex(plan) FROM filter_rules "
                f"WHERE tenant_id = '{TENANT}';"
            ).splitlines()
            if line.strip()
        )
        missing_rules = [row for row in ledger.get("rule_rows", []) if row not in current_rule_rows]
        self.require(
            after_version == before_version,
            "rollback keeps schema after reading",
            f"schema stayed v{after_version} (was v{before_version})",
        )
        self.require(
            after_archive == before_archive and after_source == before_source,
            "rollback keeps capture rows",
            f"archive {after_archive}/{before_archive}, source_items {after_source}/{before_source}",
        )
        self.require(
            after_rules == before_rules and not missing_rules,
            "rollback keeps rules",
            f"{after_rules}/{before_rules} rule revisions remain"
            + (f"; missing: {missing_rules[:2]!r}" if missing_rules else ""),
        )
        self.check(
            self.relay_crash_count() <= before_crashes,
            "rollback no new crash",
            "no Relay crash appeared while opening the previous build",
        )
        self.snapshot("model-rollback-inbox")
        self.pass_check("model-rollback complete", "previous build opened all saved model-run data")


    # ---- new rule screen checks (feat/rule-model-screens) ------------------------------------
    def xml_has_regex(self, xml: str, pattern: str) -> bool:
        return re.search(pattern, xml, re.I) is not None

    def wait_regex(self, pattern: str, timeout: float = 12, overlay: bool = False) -> str:
        xml = self.wait_until(
            lambda x: x if self.xml_has_regex(x, pattern) else None,
            timeout,
            overlay=overlay,
        )
        return xml or ""

    def tap_regex(
        self,
        patterns: list[str],
        xml: str | None = None,
        *,
        max_swipes: int = 0,
        exclude: str | None = None,
    ) -> bool:
        current = xml if xml is not None else self.dump_xml()
        for attempt in range(max_swipes + 1):
            if attempt:
                self.shell("input swipe 540 1750 540 650 280")
                time.sleep(0.45)
                current = self.dump_xml()
            for pattern in patterns:
                regex = re.compile(pattern, re.I)
                excluded = re.compile(exclude, re.I) if exclude else None
                for node in self.nodes(current):
                    text = node.attrib.get("text", "")
                    desc = node.attrib.get("content-desc", "")
                    combined = f"{text}\n{desc}".strip()
                    if not combined or len(combined) > 160:
                        continue
                    if excluded and excluded.search(combined):
                        continue
                    if any(regex.search(part) for part in (text, desc, combined) if part):
                        self.tap_node(node)
                        return True
        return False

    def bounds(self, node) -> tuple[int, int, int, int]:
        match = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.attrib.get("bounds", ""))
        if match is None:
            return (0, 0, 0, 0)
        return tuple(int(part) for part in match.groups())  # type: ignore[return-value]

    def tap_smallest_desc(self, desc: str, xml: str | None = None) -> bool:
        """Tap the smallest node with this description.

        Bottom sheets have a full-screen Close backdrop behind a small header Close button. The
        backdrop's centre sits on the sheet, so only the header button reliably closes it.
        """
        current = xml if xml is not None else self.dump_xml()
        matches = [n for n in self.nodes(current) if n.attrib.get("content-desc") == desc]
        if not matches:
            return False
        node = min(matches, key=lambda n: (lambda b: max(0, b[2] - b[0]) * max(0, b[3] - b[1]))(self.bounds(n)))
        self.tap_node(node)
        return True

    def find_visible_node(self, xml: str, *, text: str | None = None, desc: str | None = None):
        for node in self.nodes(xml):
            if text is not None and node.attrib.get("text") != text:
                continue
            if desc is not None and node.attrib.get("content-desc") != desc:
                continue
            x1, y1, x2, y2 = self.bounds(node)
            if y2 > y1 and x2 > x1 and y1 >= 0 and x1 >= 0 and y2 <= 2400 and x2 <= 1080:
                return node
        return None

    def connect_fake_model_for_rule_screens(self) -> str:
        panel = self.open_model_panel()
        if self.model_ui == "old":
            self.fill_model(base_url="http://127.0.0.1:18080/v1", model="jev-latest", key="fake-jev-key")
            self.press_dialog_test("Works. The model answered.")
            return self.save_model_dialog()

        connected = self.sheet_other_model(
            base_url="http://127.0.0.1:18080/v1", model="jev-latest", key="fake-jev-key", current=panel
        )
        self.snapshot("rule-screens-model-connected")
        closed = self.close_model_panel()
        self.pass_check("rule screen model connected", "fake model saved from the Lagoon model sheet")
        return closed

    # ---- Android keyboard overlap check ------------------------------------------------------
    def keyboard_shown(self) -> bool:
        out = self.adb_quiet(
            "shell", "dumpsys input_method 2>/dev/null | grep -m1 'mInputShown='", timeout=15
        )
        return "mInputShown=true" in out

    def wait_keyboard(self, show: bool, timeout: float = 8) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.keyboard_shown() is show:
                return True
            time.sleep(0.4)
        return self.keyboard_shown() is show

    def keyboard_top(self, xml: str) -> tuple[int | None, str]:
        """Return the top y of the visible IME from WindowManager insets, or None with a reason."""
        candidates: list[int] = []
        out = self.adb_quiet("shell", "dumpsys window 2>/dev/null", timeout=25)
        for line in out.splitlines():
            if "type=ime" not in line or "visible=true" not in line:
                continue
            match = re.search(r"frame=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", line)
            if match is None:
                continue
            x1, y1, x2, y2 = (int(part) for part in match.groups())
            if x2 - x1 > 300 and y2 - y1 > 120 and y1 > 0:
                candidates.append(y1)
        if candidates:
            return min(candidates), "dumpsys window InsetsSource type=ime"
        return None, "no visible type=ime InsetsSource in dumpsys window"

    def focused_field_node(self, xml: str):
        for node in self.nodes(xml):
            if node.attrib.get("focused") == "true":
                return node
        return None

    def check_keyboard_overlap(
        self, target_desc: str, name: str, field_desc: str | None = None
    ) -> None:
        self.require(self.wait_keyboard(True), f"{name} keyboard shown", "soft keyboard opened for the focused field")
        time.sleep(0.8)
        top: int | None = None
        source = ""
        xml = ""
        for _ in range(10):
            xml = self.dump_xml()
            top, source = self.keyboard_top(xml)
            if top is not None:
                break
            time.sleep(0.4)
        target = self.find_node(xml, desc=target_desc)
        if target is None:
            target = self.find_node(xml, text=target_desc)
        self.require(target is not None, f"{name} target visible", f"{target_desc} button is in the UI tree")
        _, _, _, y2 = self.bounds(target)  # type: ignore[misc]
        focus = self.focused_field_node(xml)
        self.snapshot(f"keyboard-{name}")
        present = top is not None
        self.check(present, f"{name} keyboard geometry", f"keyboard top from {source}: {top}")
        if not present:
            return
        if focus is None:
            self.check(False, f"{name} focused field present", "no node is focused in the UI tree")
        else:
            actual = focus.attrib.get("content-desc", "") or focus.attrib.get("text", "")
            if field_desc is not None:
                self.check(
                    actual == field_desc,
                    f"{name} focused field is {field_desc}",
                    f"focused node label is {actual!r}",
                )
            _, f1, _, f2 = self.bounds(focus)  # type: ignore[misc]
            self.check(
                f2 <= top,  # type: ignore[operator]
                f"{name} focused field above keyboard",
                f"focused {actual!r} bounds=[{f1},{f2}] keyboard top={top} (from {source})",
            )
        self.check(
            y2 <= top,  # type: ignore[operator]
            f"{name} not covered by keyboard",
            f"{target_desc} bottom={y2} keyboard top={top} (from {source})",
        )

    def group_keyboard_check(self) -> None:
        self.current_group = "keyboard-check"
        self.log("=== group keyboard-check ===")
        self.set_timezone()
        self.set_clock(local_pkt(2027, 1, 2, 11, 0))
        self.wake_screen()
        self.launch_to_inbox(fresh=True)

        # Rule editor: the pinned Save bar must stay above the Android keyboard.
        xml = self.open_rules_new()
        if not self.tap_desc("New rule", xml) and not self.tap_label("New rule", xml):
            raise CheckFailure("New rule button not found on Rules")
        editor = self.wait_until(
            lambda x: x
            if ("WHEN" in x and "THEN" in x and "Save" in x and "What should match" in x)
            else None,
            15,
            overlay=False,
        )
        if editor is None:
            self.snapshot("keyboard-editor-miss", include_full_logcat=True)
            raise CheckFailure("new rule editor did not open for keyboard check")
        if not self.tap_desc("What should match"):
            raise CheckFailure("sentence field not found for keyboard check")
        self.shell("input text " + "call%sme%sback")
        self.check_keyboard_overlap("Save", "rule-save", field_desc="What should match")
        self.dismiss_keyboard()
        # Discard the draft so we can leave the editor.
        if not self.tap_desc("Go back"):
            self.shell("input keyevent 4")
        discard = self.wait_until(
            lambda x: x if "Discard changes?" in x and "Discard" in x else None,
            8,
            overlay=False,
        )
        if discard is not None and not self.tap_desc("Discard", discard):
            self.shell("input keyevent 4")
        self.wait_until(
            lambda x: x if "What should match" not in x and "Rules" in x else None,
            10,
            overlay=False,
        )

        # Model sheet: Connect sits at the bottom of the Lagoon sheet; check it above the keyboard.
        panel = self.open_model_panel()
        if self.model_ui != "new":
            self.snapshot("keyboard-old-model-ui", include_full_logcat=True)
            raise CheckFailure("new model sheet is required for the keyboard check")
        form = self.sheet_open_other_form(panel)
        self.require("Connect" in form, "Connect button on model form", "model form has Connect")
        self.type_field("API key", "synthetic-key", 2, clear=False)
        self.check_keyboard_overlap("Connect", "model-connect", field_desc="API key")
        self.dismiss_keyboard()
        self.close_model_panel()
        self.pass_check("keyboard checks complete", "Save and Connect both stay above the keyboard")

    def open_saved_rule_editor(self, name: str) -> str:
        rules_xml = self.wait_until(
            lambda x: x if name in x and "New rule" in x and "Rules" in x else None,
            12,
            overlay=False,
        )
        if rules_xml is None:
            self.open_rules_new()
            rules_xml = self.wait_until(
                lambda x: x if name in x and "New rule" in x and "Rules" in x else None,
                12,
                overlay=False,
            )
        if rules_xml is None:
            self.snapshot("saved-rule-row-miss", include_full_logcat=True)
            raise CheckFailure(f"saved rule {name!r} not shown on Rules list")
        if not self.tap_desc_prefix(name, rules_xml) and not self.tap_regex([re.escape(name)], rules_xml):
            self.snapshot("saved-rule-open-miss", include_full_logcat=True)
            raise CheckFailure(f"could not open saved rule {name!r} from Rules list")
        edit = self.wait_until(
            lambda x: x if "What should match" in x and "Rule menu" in x else None,
            12,
            overlay=False,
        )
        if edit is None:
            self.snapshot("saved-rule-editor-miss", include_full_logcat=True)
            raise CheckFailure("saved rule editor did not open")
        return edit

    def group_android_fixes(self) -> None:
        self.current_group = "android-fixes"
        self.log("=== group android-fixes ===")
        self.set_timezone()
        self.set_clock(local_pkt(2027, 1, 2, 15, 0))
        self.wake_screen()
        self.clear_logs()
        original_key = "fake-jev-key"
        new_key = "fake-jev-key-2"
        self.set_control(mode="match", expect_key=original_key)
        self.launch_to_inbox(fresh=True)

        panel = self.open_model_panel()
        if self.model_ui != "new":
            self.snapshot("android-fixes-old-model-ui", include_full_logcat=True)
            raise CheckFailure("new Lagoon model sheet is required for the Android checks")
        self.sheet_open_other_form(panel)
        self.sheet_fill_other(
            base_url="http://127.0.0.1:18080/v1", model="jev-latest", key=original_key
        )
        connected = self.sheet_press_connect(timeout=20)
        self.require("Remove model" in connected, "fake model connected", "connected model sheet is open")
        if not self.tap_desc("Check older messages", connected):
            raise CheckFailure("Check older messages switch not found on connected sheet")
        time.sleep(1.2)
        state = self.sheet_switch_state("Check older messages")
        self.require(
            state == "true",
            "older messages enabled before key replace",
            f"Check older messages switch is {state!r}",
        )

        # Replace the API key row; the new key is tested and the model/settings stay as they were.
        _, api_key_row = self.scroll_detail_to(desc="API key: Replace", max_swipes=4)
        if api_key_row is None:
            self.snapshot("replace-key-row-miss", include_full_logcat=True)
            raise CheckFailure("API key row not found on connected sheet")
        self.tap_node(api_key_row)
        key_view = self.wait_until(
            lambda x: x if "Save key" in x and "API key" in x else None, 10, overlay=False
        )
        if key_view is None:
            self.snapshot("replace-key-view-miss", include_full_logcat=True)
            raise CheckFailure("API key entry view did not open")
        self.set_control(mode="match", expect_key=new_key)
        self.type_field("API key", new_key, 0, clear=True)
        self.dismiss_keyboard()
        before_replace = len(self.log_entries())
        if not self.tap_label("Save key"):
            self.snapshot("replace-key-save-miss", include_full_logcat=True)
            raise CheckFailure("Save key button not found")
        replaced = self.wait_until(
            lambda x: x if "Connected" in x and "Remove model" in x and "Save key" not in x else None,
            20,
            overlay=False,
        )
        if replaced is None:
            self.snapshot("replace-key-stuck", include_full_logcat=True)
            raise CheckFailure("model sheet did not return to Connected after key replacement")
        entries = self.wait_request_count(before_replace + 1, timeout=15)
        self.check(
            len(entries) >= before_replace + 1,
            "replacing a key tests the new key",
            f"fake endpoint saw {len(entries) - before_replace} new request(s)",
        )
        latest = entries[-1] if entries else {}
        self.check(
            latest.get("key_matches") is True,
            "replacing a key sends the new key",
            f"latest request key_matches={latest.get('key_matches')!r}",
        )
        self.check(
            "Model: jev-latest" in replaced,
            "replacing a key keeps the model",
            "connected sheet still shows Model: jev-latest",
        )
        kept_state = self.sheet_switch_state("Check older messages", replaced)
        self.check(
            kept_state == "true",
            "replacing a key keeps older-messages setting",
            f"Check older messages switch is {kept_state!r}",
        )
        self.snapshot("replace-key-kept-settings")
        self.close_model_panel()

        # A paused rule is saved, then renamed with the name field open and Save tapped directly.
        sentence = ALPHA_INTENT
        self.create_rule_from_builder(FIXTURE_APP_LABEL, sentence, "Deliveries", label="android")
        rule_name = self.rule_builder_rule["name"]
        edit = self.open_saved_rule_editor(rule_name)
        if not self.tap_desc("Pause rule", edit):
            self.snapshot("android-pause-miss", include_full_logcat=True)
            raise CheckFailure("Pause rule switch not found")
        time.sleep(0.5)
        edit = self.dump_xml()
        if not self.tap_desc("Rename rule", edit):
            self.snapshot("android-rename-miss", include_full_logcat=True)
            raise CheckFailure("Rename rule button not found")
        if self.wait_until(
            lambda x: x if self.find_node(x, desc="Rule name") is not None else None,
            8,
            overlay=False,
        ) is None:
            self.snapshot("android-rename-input-miss", include_full_logcat=True)
            raise CheckFailure("Rule name field did not open")
        new_name = "Refund request rule"
        self.type_field("Rule name", new_name, 0, clear=True)
        time.sleep(0.4)
        open_xml = self.dump_xml()
        focus = self.focused_field_node(open_xml)
        focus_label = focus.attrib.get("content-desc", "") if focus is not None else ""
        self.require(
            self.wait_keyboard(True, timeout=4),
            "rename keyboard open at Save",
            "soft keyboard is shown while the name field is focused",
        )
        self.require(
            focus_label == "Rule name",
            "name field still focused at Save",
            f"focused field is {focus_label!r}",
        )
        save_node = self.find_node(open_xml, desc="Save")
        if save_node is None:
            save_node = self.find_node(open_xml, text="Save")
        if save_node is None:
            self.snapshot("android-rename-save-miss", include_full_logcat=True)
            raise CheckFailure("Save button not found while renaming")
        self.snapshot("rename-keyboard-open")
        self.tap_node(save_node)
        saved = self.wait_until(
            lambda x: x
            if "What should match" not in x
            and "Rules" in x
            and "New rule" in x
            and new_name in x
            else None,
            20,
            overlay=False,
        )
        if saved is None:
            self.snapshot("android-rename-saved-miss", include_full_logcat=True)
            raise CheckFailure("Rules list did not show the renamed rule after Save with keyboard open")
        stored = self.db(
            "SELECT name || '~' || enabled FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND series_id = '{self.rule_builder_rule['series']}' "
            "ORDER BY version DESC, rowid DESC LIMIT 1;"
        )
        stored_parts = (stored + "~~").split("~")
        self.check(
            stored_parts[0] == new_name,
            "Save with name field open keeps new name",
            f"saved name: {stored_parts[0]!r}",
        )
        self.check(
            stored_parts[1] == "0",
            "paused state kept with rename",
            f"saved enabled: {stored_parts[1]!r}",
        )
        self.snapshot("rename-saved")
        rule_name = new_name
        current_rule_id = self.db(
            "SELECT id FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND series_id = '{self.rule_builder_rule['series']}' "
            "ORDER BY version DESC, rowid DESC LIMIT 1;"
        )

        # Paused rule: a new message is captured without any model call, then Try records one.
        self.set_control(mode="match", expect_key=new_key)
        self.set_clock(local_pkt(2027, 1, 2, 15, 5))
        message_archive = self.post_and_record(
            4101, "Refund request", "Can I get a refund for this order?", sender="Shop"
        )
        deadline = time.time() + 15
        while time.time() < deadline and not self.source_id(message_archive):
            time.sleep(0.8)
        self.require(bool(self.source_id(message_archive)), "paused-rule message captured", "new message is in source_items")
        before_try_requests = len(self.log_entries())
        time.sleep(2.5)
        self.check(
            len(self.log_entries()) == before_try_requests,
            "paused rule does not call the model for a new message",
            f"fake endpoint requests before={before_try_requests} after={len(self.log_entries())}",
        )
        before_try_disclosures = self.db(
            f"SELECT COUNT(*) FROM ai_disclosures WHERE tenant_id = '{TENANT}';"
        )
        self.require(
            before_try_disclosures == "0",
            "no disclosures before Try",
            f"ai_disclosures rows before Try: {before_try_disclosures}",
        )

        edit = self.open_saved_rule_editor(rule_name)

        def try_button(candidate: str):
            node = self.find_node(candidate, desc="Try")
            if node is None and "Recent messages" in candidate:
                node = self.find_node(candidate, text="Try")
            if node is not None and node.attrib.get("enabled", "true") != "false":
                return node
            return None

        try_node = self.wait_until(
            lambda x: x if try_button(x) is not None else None, 15, overlay=False
        )
        if try_node is None:
            self.snapshot("try-button-miss", include_full_logcat=True)
            raise CheckFailure("Try button did not become enabled on the saved rule")
        node = try_button(try_node)
        bounds = self.bounds(node) if node is not None else None
        if bounds is not None and bounds[3] > 2250:
            for _ in range(4):
                self.shell("input swipe 540 1900 540 800 300")
                time.sleep(0.5)
                try_node = self.dump_xml()
                node = try_button(try_node)
                bounds = self.bounds(node) if node is not None else None
                if bounds is not None and bounds[1] >= 0 and bounds[3] <= 2250:
                    break
        if node is None:
            self.snapshot("try-button-miss", include_full_logcat=True)
            raise CheckFailure("Try button disappeared before tapping")
        before_try_count = len(self.log_entries())
        self.tap_node(node)
        entries = self.wait_request_count(before_try_count + 1, timeout=30)
        self.check(
            len(entries) >= before_try_count + 1,
            "Try sends a model request",
            f"fake endpoint saw {len(entries) - before_try_count} new request(s)",
        )
        done = self.wait_until(
            lambda x: x if ("Try again" in x or "No matches" in x) and "Checking" not in x else None,
            20,
            overlay=False,
        )
        if done is None:
            self.snapshot("try-result-miss", include_full_logcat=True)
            raise CheckFailure("Try did not finish on the rule screen")
        self.snapshot("try-result")
        disclosure_rows = self.db(
            "SELECT COALESCE(filter_rule_id, '') || '~' || source_item_id || '~' || purpose || '~' || decision "
            f"FROM ai_disclosures WHERE tenant_id = '{TENANT}' ORDER BY created_at DESC, rowid DESC;"
        )
        rows = [line.split("~") for line in disclosure_rows.splitlines() if line.strip()]
        self.check(
            len(rows) == 1
            and rows[0][0] == current_rule_id
            and rows[0][1] == message_archive
            and rows[0][2] == "filter-semantic-clause",
            "Try writes a disclosure for the rule and message",
            f"rows: {rows}",
        )
        self.check(
            bool(rows) and rows[0][3] == "match",
            "Try disclosure records the decision",
            f"decision: {rows[0][3] if rows else 'missing'!r}",
        )

        # Leave the editor; Try is not a draft change.
        if not self.tap_desc("Go back"):
            self.shell("input keyevent 4")
        self.wait_until(
            lambda x: x if "What should match" not in x and "New rule" in x and "Rules" in x else None,
            12,
            overlay=False,
        )
        self.open_activity()
        collected = ""
        deadline = time.time() + 20
        while time.time() < deadline:
            collected = self.collect_activity(max_swipes=8)
            if f"{rule_name} · model call" in collected and "Matched" in collected:
                break
            time.sleep(0.8)
        self.check(
            f"{rule_name} · model call" in collected,
            "Try shows in Activity",
            f"Activity timeline contains {rule_name!r} model call",
        )
        self.check(
            "Matched" in collected,
            "Try result shows in Activity",
            "Activity shows the Try result tag",
        )
        self.snapshot("try-in-activity")
        self.back_from_activity()
        self.pass_check("Android checks complete", "rename, key replace and Try Activity checks finished")

    def group_release_upgrade(self) -> None:
        state_path = self.out / "seed-state.json"
        if not state_path.exists():
            raise CheckFailure("seed-state.json missing; run category-seed on 819784a first")
        state = json.loads(state_path.read_text(encoding="utf-8"))
        self.resume_session("release-upgrade", local_pkt(2027, 1, 1, 11, 30))

        version = self.app_sql("files/SQLite/relay-local.db", "PRAGMA user_version;\n").strip()
        self.require(
            version == "10",
            "upgrade schema v10",
            f"local store schema version after upgrade is {version}",
        )
        tables = set(
            self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT name FROM sqlite_master WHERE type='table';\n",
            ).splitlines()
        )
        expected_tables = {
            "filing_marks",
            "filing_pending",
            "semantic_decisions",
            "local_imports",
            "deleted_filter_series",
        }
        self.require(
            expected_tables.issubset(tables),
            "upgrade new tables present",
            f"expected tables present: {sorted(expected_tables & tables)}",
        )
        old_ids = state["archive_ids"]
        quoted = ",".join(f"'{row_id}'" for row_id in old_ids)
        archive_present = self.app_sql(
            "databases/relay-capture.db",
            f"SELECT COUNT(*) FROM capture_archive WHERE envelope_id IN ({quoted});\n",
        ).strip()
        source_present = self.app_sql(
            "files/SQLite/relay-local.db",
            f"SELECT COUNT(*) FROM source_items WHERE archive_id IN ({quoted});\n",
        ).strip()
        self.require(
            archive_present == str(len(old_ids)) and source_present == str(len(old_ids)),
            "upgrade keeps all seeded rows",
            f"after upgrade {archive_present}/{len(old_ids)} archive rows and "
            f"{source_present}/{len(old_ids)} local source rows remain",
        )
        prefs = self.sanitized_prefs()
        self.require(
            FIXTURE_PACKAGE in prefs and 'name="paused" value="false"' in prefs,
            "upgrade keeps saved app choice",
            "saved notification app and active capture survive the upgrade",
        )
        filed_id = state["filed_archive_id"]
        classification = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT COALESCE(c.filter_rule_id, '') || '|' || COALESCE(cat.slug, '') || '|' || "
            "COALESCE(c.origin, '') FROM classifications c LEFT JOIN categories cat "
            "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{filed_id}' AND c.superseded_at IS NULL;\n",
        ).strip()
        self.require(
            classification == state["filed_classification"]
            and classification.endswith("|delivery|device"),
            "upgrade keeps seeded filing",
            f"filed classification after upgrade: {classification!r}",
        )
        rule_id = state["rule_id"]
        rule_row = self.app_sql(
            "files/SQLite/relay-local.db",
            "SELECT fr.id || '|' || fr.enabled || '|' || fr.name || '|' || COALESCE(cat.slug, '') || "
            "'|' || fr.version FROM filter_rules fr LEFT JOIN categories cat ON cat.tenant_id = fr.tenant_id "
            "AND cat.id = fr.category_id WHERE fr.tenant_id = '" + TENANT + "' AND fr.id = '"
            + rule_id + "' ORDER BY fr.version DESC LIMIT 1;\n",
        ).strip()
        self.require(
            rule_row
            == f"{rule_id}|1|{state['rule_name']}|delivery|{state['rule_version']}",
            "upgrade keeps seeded rule",
            f"rule row after upgrade: {rule_row!r}",
        )
        category_rows = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT id || '|' || slug || '|' || name || '|' || is_system || '|' || "
                "COALESCE(sort_order, 'NULL') || '|' || COALESCE(description, '') || '|' || "
                "COALESCE(archived_at, 'NULL') FROM categories WHERE tenant_id = '" + TENANT + "';\n",
            ).splitlines()
            if line.strip()
        )
        self.require(
            category_rows == state.get("category_rows", []),
            "upgrade keeps categories unchanged",
            f"all {len(category_rows)} category rows remain byte-identical",
        )
        rule_rows = sorted(
            line.strip()
            for line in self.app_sql(
                "files/SQLite/relay-local.db",
                "SELECT id || '|' || series_id || '|' || version || '|' || name || '|' || enabled || "
                "'|' || COALESCE(category_id, 'NULL') || '|' || hex(plan) FROM filter_rules "
                "WHERE tenant_id = '" + TENANT + "';\n",
            ).splitlines()
            if line.strip()
        )
        self.require(
            rule_rows == state.get("rule_rows", []),
            "upgrade keeps rule revisions byte-identical",
            f"all {len(rule_rows)} rule revision row(s) are byte-identical",
        )

        self.open_today()
        counts = state.get("today_counts", [6, 1, 5])
        today = self.wait_today_counts(
            "upgrade Today counts", int(counts[0]), int(counts[1]), int(counts[2])
        )
        self.require(
            state.get("source_card", f"{FIXTURE_APP_LABEL}, 6 today, needs you") in today,
            "upgrade Today source card",
            "Today source card keeps the seeded count after the upgrade",
        )
        self.snapshot("upgrade-today")
        if not self.tap_tab("Inbox"):
            raise CheckFailure("Inbox tab not found after upgrade")
        inbox = self.wait_until(
            lambda candidate: candidate
            if "3 copies" in candidate
            and "Old message saved before the update." in candidate
            and "Rule filed parcel update." in candidate
            else None,
            12,
            overlay=False,
        )
        if inbox is None:
            self.snapshot("upgrade-inbox-miss", include_full_logcat=True)
        self.require(
            inbox is not None,
            "upgrade keeps old inbox messages visible",
            "Inbox shows the seeded repeat group, saved message and rule-filed message",
        )
        filed_row = next(
            (desc for desc in self.row_descs(inbox or "") if "Rule filed parcel update." in desc),
            "",
        )
        self.require(
            "Deliveries" in filed_row,
            "upgrade keeps filed row in Deliveries",
            f"filed inbox row after upgrade: {filed_row[:300]!r}",
        )
        self.snapshot("upgrade-inbox")
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found after upgrade")
        rules = self.wait_until(
            lambda candidate: candidate if "ProbeRule" in candidate and "New rule" in candidate else None,
            12,
            overlay=False,
        )
        self.require(rules is not None, "upgrade keeps rule in Rules list", "Rules list shows ProbeRule")
        self.snapshot("upgrade-rules")

        self.set_control(mode="match", expect_key="fake-jev-key")
        before = len(self.log_entries())
        panel = self.open_model_panel()
        if self.model_ui != "new":
            self.snapshot("upgrade-old-model-ui", include_full_logcat=True)
            raise CheckFailure("new Lagoon model sheet expected after upgrade")
        self.sheet_open_other_form(panel)
        self.sheet_fill_other(
            base_url="http://127.0.0.1:18080/v1", model="jev-latest", key="fake-jev-key"
        )
        connected = self.sheet_press_connect(timeout=20)
        entries = self.wait_request_count(before + 1, timeout=15)
        self.check(
            len(entries) >= before + 1,
            "model connect sends a test request",
            f"fake endpoint saw {len(entries) - before} new request(s)",
        )
        latest = entries[-1] if entries else {}
        self.check(
            latest.get("key_matches") is True,
            "model connect uses the entered key",
            f"latest request key_matches={latest.get('key_matches')!r}",
        )
        self.require(
            "Connected" in connected and "Remove model" in connected,
            "model connects after upgrade",
            "new model sheet shows Connected after Connect",
        )
        self.check(
            "Model: jev-latest" in connected,
            "connected model shown",
            "connected sheet reads Model: jev-latest",
        )
        self.snapshot("upgrade-model-connected")
        settings = self.close_model_panel()
        self.check(
            "Model on this phone, jev-latest" in settings,
            "model saved in Settings after upgrade",
            "Settings card reads Model on this phone, jev-latest",
        )
        self.snapshot("upgrade-settings-model")
        self.pass_check("release upgrade complete", "seeded data kept and a model connected after upgrade")

    def release_form_scroll_bounds(self, xml: str) -> tuple[int, int, int, int] | None:
        for node in self.nodes(xml):
            if not node.attrib.get("class", "").endswith("ScrollView"):
                continue
            bounds = self.bounds(node)
            if bounds[3] - bounds[1] > 500 and bounds[1] > 0:
                return bounds
        return None

    def group_keyboard_category(self) -> None:
        self.resume_session("keyboard-category", local_pkt(2027, 1, 2, 16, 10))
        if not self.tap_inbox_list("Categories"):
            raise CheckFailure("Inbox Categories list control not found")
        xml = self.wait_until(
            lambda candidate: candidate if "Manage categories" in candidate else None,
            12,
            overlay=False,
        )
        if xml is None:
            raise CheckFailure("Inbox Categories list did not show Manage categories")
        if not self.tap_label("Manage categories", xml):
            raise CheckFailure("Manage categories button not found")
        xml = self.wait_until(
            lambda candidate: candidate if "Saved on this phone. No account needed." in candidate else None,
            12,
            overlay=False,
        )
        if xml is None:
            self.snapshot("category-keyboard-manage-miss", include_full_logcat=True)
            raise CheckFailure("Manage categories screen did not open")
        if not self.tap_desc("New category", xml) and not self.tap_text("New category", xml):
            self.snapshot("category-keyboard-new-miss", include_full_logcat=True)
            raise CheckFailure("New category button not found")
        form = self.wait_until(
            lambda candidate: candidate
            if "New category" in candidate
            and "Save category" in candidate
            and "Note (optional)" in candidate
            else None,
            12,
            overlay=False,
        )
        if form is None:
            self.snapshot("category-keyboard-form-miss", include_full_logcat=True)
            raise CheckFailure("New category editor did not open")

        scroll_before = self.release_form_scroll_bounds(form)
        save_before_node = self.find_node(form, desc="Save category") or self.find_node(
            form, text="Save category"
        )
        self.require(
            scroll_before is not None and save_before_node is not None,
            "category editor closed layout found",
            f"scroll bounds {scroll_before}, Save category present",
        )
        save_before = self.bounds(save_before_node)
        self.log(f"category closed: scroll={scroll_before} save={save_before}")

        name_node = self.find_node(form, desc="Name")
        if name_node is None:
            self.snapshot("category-keyboard-name-miss", include_full_logcat=True)
            raise CheckFailure("Name field not found in category editor")
        self.tap_node(name_node)
        self.shell("input text Home%sprojects")
        self.require(
            self.wait_keyboard(True, timeout=6),
            "category keyboard shown",
            "soft keyboard opened for the Name field",
        )
        time.sleep(0.8)
        open_xml = self.dump_xml()
        top, source = self.keyboard_top(open_xml)
        self.require(top is not None, "category keyboard geometry", f"keyboard top from {source}: {top}")
        focus = self.focused_field_node(open_xml)
        focus_label = focus.attrib.get("content-desc", "") if focus is not None else ""
        self.require(
            focus_label == "Name",
            "category focused field is Name",
            f"focused node label is {focus_label!r}",
        )
        _, _, _, focus_bottom = self.bounds(focus)  # type: ignore[arg-type]
        self.check(
            focus_bottom <= top,  # type: ignore[operator]
            "category Name field above keyboard",
            f"Name bottom={focus_bottom} keyboard top={top} (from {source})",
        )
        save_open_node = self.find_node(open_xml, desc="Save category") or self.find_node(
            open_xml, text="Save category"
        )
        self.require(save_open_node is not None, "category Save visible in tree", "Save category node present")
        save_open = self.bounds(save_open_node)
        self.check(
            save_open[3] <= top,  # type: ignore[operator]
            "category Save button above keyboard",
            f"Save category bottom={save_open[3]} keyboard top={top} (from {source})",
        )
        scroll_open = self.release_form_scroll_bounds(open_xml)
        self.require(scroll_open is not None, "category open scroll bounds", f"scroll bounds {scroll_open}")
        self.check(
            scroll_open[3] <= top + 70,  # type: ignore[operator]
            "category form ends above keyboard",
            f"ScrollView bottom={scroll_open[3]} keyboard top={top} (allowing the 63px navigation inset)",
        )
        self.snapshot("category-keyboard-name-open")

        note_node = self.find_node(open_xml, desc="Note (optional)")
        if note_node is None:
            self.snapshot("category-keyboard-note-miss", include_full_logcat=True)
            raise CheckFailure("Note field not found in category editor")
        self.tap_node(note_node)
        time.sleep(0.5)
        note_xml = self.dump_xml()
        note_focus = self.focused_field_node(note_xml)
        note_label = note_focus.attrib.get("content-desc", "") if note_focus is not None else ""
        self.require(
            note_label == "Note (optional)",
            "category focused field is Note",
            f"focused node label is {note_label!r}",
        )
        _, _, _, note_bottom = self.bounds(note_focus)  # type: ignore[arg-type]
        self.check(
            note_bottom <= top,  # type: ignore[operator]
            "category Note field above keyboard",
            f"Note bottom={note_bottom} keyboard top={top} (from {source})",
        )
        note_save_node = self.find_node(note_xml, desc="Save category") or self.find_node(
            note_xml, text="Save category"
        )
        self.require(note_save_node is not None, "category Save visible with Note focused", "Save category node present")
        note_save = self.bounds(note_save_node)
        self.check(
            note_save[3] <= top,  # type: ignore[operator]
            "category Save stays above keyboard with Note focused",
            f"Save category bottom={note_save[3]} keyboard top={top}",
        )
        self.snapshot("category-keyboard-note-open")

        self.dismiss_keyboard()
        self.require(
            self.wait_keyboard(False, timeout=6),
            "category keyboard closes",
            "soft keyboard hidden after Back",
        )
        time.sleep(0.5)
        closed_xml = self.dump_xml()
        scroll_after = self.release_form_scroll_bounds(closed_xml)
        save_after_node = self.find_node(closed_xml, desc="Save category") or self.find_node(
            closed_xml, text="Save category"
        )
        self.require(
            scroll_after is not None and save_after_node is not None,
            "category editor closed layout after keyboard",
            f"scroll bounds {scroll_after}, Save category present",
        )
        save_after = self.bounds(save_after_node)
        self.log(f"category reopened: scroll={scroll_after} save={save_after}")
        self.check(
            abs(scroll_after[3] - scroll_before[3]) <= 6,
            "category no gap after keyboard closes",
            f"ScrollView bottom before={scroll_before[3]} after={scroll_after[3]}",
        )
        self.check(
            max(abs(save_after[i] - save_before[i]) for i in range(4)) <= 6,
            "category Save returns to closed position",
            f"Save category before={save_before} after={save_after}",
        )
        self.check(
            scroll_after[3] >= 2200,
            "category content reaches screen bottom after keyboard closes",
            f"ScrollView bottom={scroll_after[3]}",
        )
        self.snapshot("category-keyboard-closed")
        if not self.tap_desc("Go back", closed_xml):
            self.shell("input keyevent 4")
        self.wait_until(
            lambda candidate: candidate
            if "Saved on this phone. No account needed." in candidate and "New category" in candidate
            else None,
            10,
            overlay=False,
        )
        self.pass_check("category keyboard complete", "category editor field and Save stay above keyboard with no gap after close")

    def group_keyboard_settings(self) -> None:
        self.resume_session("keyboard-settings", local_pkt(2027, 1, 2, 16, 20))
        self.open_settings()
        xml, row = self.scroll_detail_to(desc="Delete all data on this phone", max_swipes=8)
        if row is None:
            self.snapshot("settings-dialog-row-miss", include_full_logcat=True)
            raise CheckFailure("Delete all data on this phone row not found in Settings")
        self.tap_node(row)
        dialog = self.wait_until(
            lambda candidate: candidate
            if "Delete all data on this phone?" in candidate
            and "Cancel" in candidate
            and "Delete everything" in candidate
            else None,
            10,
            overlay=False,
        )
        if dialog is None:
            self.snapshot("settings-dialog-miss", include_full_logcat=True)
            raise CheckFailure("Delete all data Settings dialog did not open")

        def dialog_nodes(candidate: str):
            title = self.find_node(candidate, text="Delete all data on this phone?")
            field = self.find_node(candidate, desc="Type DELETE to confirm")
            cancel = self.find_node(candidate, desc="Cancel") or self.find_node(candidate, text="Cancel")
            delete = self.find_node(candidate, desc="Delete everything") or self.find_node(
                candidate, text="Delete everything"
            )
            return title, field, cancel, delete

        title_before, field_before, cancel_before, delete_before = dialog_nodes(dialog)
        self.require(
            all(node is not None for node in (title_before, field_before, cancel_before, delete_before)),
            "settings dialog nodes present",
            "title, fields and both buttons are in the UI tree",
        )
        title_b = self.bounds(title_before)  # type: ignore[arg-type]
        field_b = self.bounds(field_before)  # type: ignore[arg-type]
        cancel_b = self.bounds(cancel_before)  # type: ignore[arg-type]
        delete_b = self.bounds(delete_before)  # type: ignore[arg-type]
        self.log(f"settings closed: title={title_b} field={field_b} cancel={cancel_b} delete={delete_b}")

        self.tap_node(field_before)  # type: ignore[arg-type]
        self.require(
            self.wait_keyboard(True, timeout=6),
            "settings dialog keyboard shown",
            "soft keyboard opened for the Delete confirmation field",
        )
        time.sleep(0.8)
        open_xml = self.dump_xml()
        top, source = self.keyboard_top(open_xml)
        self.require(top is not None, "settings keyboard geometry", f"keyboard top from {source}: {top}")
        title_open, field_open, cancel_open, delete_open = dialog_nodes(open_xml)
        self.require(
            all(node is not None for node in (title_open, field_open, cancel_open, delete_open)),
            "settings dialog visible with keyboard",
            "dialog title, field and buttons remain in the UI tree",
        )
        focus = self.focused_field_node(open_xml)
        focus_label = focus.attrib.get("content-desc", "") if focus is not None else ""
        self.require(
            focus_label == "Type DELETE to confirm",
            "settings focused field",
            f"focused node label is {focus_label!r}",
        )
        _, _, _, focus_bottom = self.bounds(focus)  # type: ignore[arg-type]
        self.check(
            focus_bottom <= top,  # type: ignore[operator]
            "settings dialog field above keyboard",
            f"field bottom={focus_bottom} keyboard top={top} (from {source})",
        )
        cancel_open_b = self.bounds(cancel_open)  # type: ignore[arg-type]
        delete_open_b = self.bounds(delete_open)  # type: ignore[arg-type]
        title_open_b = self.bounds(title_open)  # type: ignore[arg-type]
        self.check(
            cancel_open_b[3] <= top,  # type: ignore[operator]
            "settings Cancel above keyboard",
            f"Cancel bottom={cancel_open_b[3]} keyboard top={top} (from {source})",
        )
        self.check(
            delete_open_b[3] <= top,  # type: ignore[operator]
            "settings Delete everything above keyboard",
            f"Delete everything bottom={delete_open_b[3]} keyboard top={top} (from {source})",
        )
        self.check(
            title_open_b[3] <= top,  # type: ignore[operator]
            "settings dialog title above keyboard",
            f"title bottom={title_open_b[3]} keyboard top={top} (from {source})",
        )
        self.snapshot("settings-dialog-keyboard-open")

        self.dismiss_keyboard()
        self.require(
            self.wait_keyboard(False, timeout=6),
            "settings dialog keyboard closes",
            "soft keyboard hidden after Back",
        )
        time.sleep(0.5)
        closed_xml = self.dump_xml()
        self.require(
            "Delete all data on this phone?" in closed_xml and "Cancel" in closed_xml,
            "settings dialog stays open after keyboard closes",
            "dialog still shown with its buttons",
        )
        title_after, field_after, cancel_after, delete_after = dialog_nodes(closed_xml)
        self.require(
            all(node is not None for node in (title_after, field_after, cancel_after, delete_after)),
            "settings dialog nodes after close",
            "title, field and buttons present after keyboard closes",
        )
        title_a = self.bounds(title_after)  # type: ignore[arg-type]
        field_a = self.bounds(field_after)  # type: ignore[arg-type]
        cancel_a = self.bounds(cancel_after)  # type: ignore[arg-type]
        delete_a = self.bounds(delete_after)  # type: ignore[arg-type]
        self.log(f"settings after: title={title_a} field={field_a} cancel={cancel_a} delete={delete_a}")
        self.check(
            max(abs(title_a[i] - title_b[i]) for i in range(4)) <= 8,
            "settings dialog returns to closed position",
            f"title before={title_b} after={title_a}",
        )
        self.check(
            max(abs(field_a[i] - field_b[i]) for i in range(4)) <= 8,
            "settings dialog field returns to closed position",
            f"field before={field_b} after={field_a}",
        )
        self.check(
            max(abs(cancel_a[i] - cancel_b[i]) for i in range(4)) <= 8
            and max(abs(delete_a[i] - delete_b[i]) for i in range(4)) <= 8,
            "settings dialog buttons return to closed position",
            f"Cancel before={cancel_b} after={cancel_a}; Delete before={delete_b} after={delete_a}",
        )
        self.snapshot("settings-dialog-keyboard-closed")
        if not self.tap_desc("Cancel", closed_xml):
            raise CheckFailure("Cancel button not found on Settings dialog")
        gone = self.wait_until(
            lambda candidate: candidate
            if "Delete all data on this phone?" not in candidate
            and "Delete everything" not in candidate
            and "Appearance" in candidate
            else None,
            10,
            overlay=False,
        )
        if gone is None:
            self.snapshot("settings-dialog-cancel-stuck", include_full_logcat=True)
            raise CheckFailure("Settings dialog did not close after Cancel")
        self.pass_check("settings dialog keyboard complete", "field and both buttons stay above keyboard with no gap after close")

    def open_rules_new(self) -> str:
        if not self.tap_tab("Rules"):
            raise CheckFailure("Rules tab not found")
        xml = self.wait_until(
            lambda x: x if self.xml_has_regex(x, r"New rule") and "Rules" in x else None,
            15,
            overlay=False,
        )
        if xml is None:
            self.snapshot("rule-screens-rules-miss", include_full_logcat=True)
            raise CheckFailure("Rules screen did not open")
        return xml

    def create_rule_from_builder(
        self,
        app_label: str,
        sentence: str,
        category: str,
        *,
        editor: str | None = None,
        label: str = "call-them-back",
    ) -> str:
        if editor is None:
            xml = self.open_rules_new()
            if not self.tap_desc("New rule", xml) and not self.tap_label("New rule", xml):
                raise CheckFailure("New rule button not found on Rules")
            editor = self.wait_until(
                lambda x: x
                if ("WHEN" in x and "THEN" in x and "Save" in x and "What should match" in x)
                else None,
                15,
                overlay=False,
            )
            if editor is None:
                self.snapshot("rule-screens-builder-miss", include_full_logcat=True)
                raise CheckFailure("New rule screen with WHEN/THEN blocks did not open")
            self.pass_check("new rule builder opened", "one screen shows WHEN, THEN and Save")
        else:
            self.pass_check("new rule builder opened", "one screen shows WHEN, THEN and Save")

        # WHEN: choose the app from the Apps bottom sheet.
        if not self.tap_desc_prefix("Apps,", editor) and not self.tap_label("Choose apps", editor):
            self.snapshot("rule-screens-apps-row-miss", include_full_logcat=True)
            raise CheckFailure("Apps row not found in WHEN block")
        apps_sheet = self.wait_until(
            lambda x: x if "Search apps" in x and "Done" in x else None,
            10,
            overlay=False,
        )
        if apps_sheet is None:
            self.snapshot("rule-screens-apps-sheet-miss", include_full_logcat=True)
            raise CheckFailure("Apps sheet did not open")
        if self.find_visible_node(apps_sheet, desc=app_label) is None:
            # FlatList virtualizes the list: filter with the search field to bring the fixture app in.
            search = self.find_node(apps_sheet, desc="Search apps") or next(
                (n for n in self.nodes(apps_sheet) if n.attrib.get("class", "").endswith("EditText")),
                None,
            )
            if search is not None:
                self.tap_node(search)
                time.sleep(0.3)
                self.shell("input text " + app_label.split()[0])
                time.sleep(0.8)
                self.dismiss_keyboard()
                time.sleep(0.3)
                apps_sheet = self.dump_xml()
        app_node = self.find_visible_node(apps_sheet, desc=app_label) or self.find_visible_node(
            apps_sheet, text=app_label
        )
        if app_node is None:
            self.snapshot("rule-screens-app-miss", include_full_logcat=True)
            raise CheckFailure(f"app {app_label!r} not found in Apps sheet")
        self.tap_node(app_node)
        time.sleep(0.5)
        self.dismiss_keyboard()
        done = self.wait_until(
            lambda x: x if "Done" in x and "Search apps" in x else None,
            6,
            overlay=False,
        )
        if done is None or not self.tap_desc("Done", done):
            self.snapshot("rule-screens-apps-done-miss", include_full_logcat=True)
            raise CheckFailure("Apps sheet Done button not found")
        closed = self.wait_until(
            lambda x: x if "Search apps" not in x and "What should match" in x else None,
            10,
            overlay=False,
        )
        if closed is None:
            self.snapshot("rule-screens-apps-stuck", include_full_logcat=True)
            raise CheckFailure("Apps sheet did not close")
        self.require(
            "Apps, 1 chosen" in closed,
            "fixture app stays selected",
            "WHEN block now shows one chosen app",
        )

        # WHEN sentence: type the whole sentence; the fixture app must stay selected.
        self.type_field("What should match", sentence, 0, clear=True)
        self.dismiss_keyboard()
        time.sleep(0.6)
        typed = self.dump_xml()
        self.require(
            sentence.split()[0] in typed and "Apps, 1 chosen" in typed,
            "sentence typed with app selected",
            f"editor holds {sentence!r} and one chosen app",
        )

        # THEN: choose the category from its bottom sheet.
        if not self.tap_desc_prefix("Category,"):
            self.snapshot("rule-screens-category-row-miss", include_full_logcat=True)
            raise CheckFailure("category row not found in THEN block")
        cats = self.wait_until(
            lambda x: x if "Categories" in x and category in x else None,
            10,
            overlay=False,
        )
        if cats is None:
            self.snapshot("rule-screens-categories-miss", include_full_logcat=True)
            raise CheckFailure("Categories sheet did not open")
        cat_node = self.find_visible_node(cats, desc=category) or self.find_visible_node(
            cats, text=category
        )
        if cat_node is None:
            swipe_found = False
            for _ in range(4):
                self.shell("input swipe 540 1750 540 750 260")
                time.sleep(0.45)
                cats = self.dump_xml()
                cat_node = self.find_visible_node(cats, desc=category) or self.find_visible_node(
                    cats, text=category
                )
                if cat_node is not None:
                    swipe_found = True
                    break
            if not swipe_found:
                self.snapshot("rule-screens-category-miss", include_full_logcat=True)
                raise CheckFailure(f"category {category!r} not found in Categories sheet")
        self.tap_node(cat_node)
        chosen = self.wait_until(
            lambda x: x
            if "Categories" not in x and f"Category, {category}" in x and "What should match" in x
            else None,
            10,
            overlay=False,
        )
        if chosen is None:
            self.snapshot("rule-screens-category-stuck", include_full_logcat=True)
            raise CheckFailure(f"category {category!r} was not selected")

        self.dismiss_keyboard()
        xml = self.dump_xml()
        if not self.tap_desc("Save", xml) and not self.tap_label("Save", xml):
            self.snapshot("rule-screens-save-miss", include_full_logcat=True)
            raise CheckFailure("Save button not found on New rule")
        saved = self.wait_until(
            lambda x: x
            if "What should match" not in x
            and "Rules" in x
            and "New rule" in x
            and not self.xml_has_regex(x, r"Pick a category")
            else None,
            25,
            overlay=False,
        )
        if saved is None:
            self.snapshot("rule-screens-saved-miss", include_full_logcat=True)
            raise CheckFailure("did not return to Rules list after Save")

        needle = sentence.replace("'", "''").replace("%", "").replace("_", "")
        row = self.db(
            "SELECT id || '~' || series_id || '~' || name || '~' || intent || '~' || plan FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND intent LIKE '%{needle}%' "
            "ORDER BY created_at DESC, rowid DESC LIMIT 1;"
        )
        if not row:
            self.snapshot("rule-screens-row-miss", include_full_logcat=True)
            raise CheckFailure("saved builder rule not found in filter_rules")
        parts = row.split("~", 4)
        rule_id, series_id, rule_name, intent, plan_text = (parts + ["", "", "", "", ""])[:5]
        self.check(
            sentence in intent,
            f"{label} rule keeps the whole sentence",
            f"stored intent: {intent[:180]!r}",
        )
        try:
            plan = json.loads(plan_text)
        except json.JSONDecodeError:
            plan = {}
        semantic = plan.get("semantic") if isinstance(plan, dict) else None
        question = semantic.get("question", "") if isinstance(semantic, dict) else ""
        self.check(
            bool(semantic) and sentence in question,
            f"{label} sentence becomes one model question",
            f"semantic question: {question[:180]!r}",
        )
        deterministic = plan.get("deterministic") if isinstance(plan, dict) else None
        self.check(
            deterministic is not None,
            "builder rule still limits matching to the chosen app",
            f"deterministic part: {json.dumps(deterministic)[:160]}",
        )
        self.rule_builder_rule = {
            "id": rule_id,
            "series": series_id,
            "name": rule_name,
            "sentence": sentence,
        }
        self.pass_check(f"{label} rule saved", f"rule {rule_id} keeps apps and sentence")
        return rule_id

    def wait_filing_by_rule(self, archive_id: str, rule_id: str, timeout: float = 45) -> tuple[str, str, str, str]:
        deadline = time.time() + timeout
        query = (
            "SELECT COALESCE(c.filter_rule_id, '') || '|' || COALESCE(cat.slug, '') || '|' || "
            "COALESCE(c.method, '') || '|' || COALESCE(c.origin, '') "
            "FROM classifications c LEFT JOIN categories cat "
            "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{archive_id}' AND c.superseded_at IS NULL "
            "ORDER BY c.created_at DESC LIMIT 1;"
        )
        last = ("", "", "", "")
        while time.time() < deadline:
            row = self.db(query)
            if row:
                last = tuple((row + "|||").split("|")[:4])
                if last[0] == rule_id:
                    return last  # type: ignore[return-value]
                if last[2]:
                    return last  # type: ignore[return-value]
            time.sleep(0.8)
        return last  # type: ignore[return-value]

    def group_rule_screens(self) -> None:
        self.current_group = "rule-screens"
        self.log("=== group rule-screens ===")
        self.set_timezone()
        self.set_clock(local_pkt(2027, 1, 2, 14, 0))
        self.wake_screen()
        self.clear_logs()
        self.set_control(mode="match", expect_key="fake-jev-key")
        self.launch_to_inbox(fresh=True)

        self.connect_fake_model_for_rule_screens()
        self.set_control(mode="match", expect_key="fake-jev-key")
        sentence = "someone asks me to call them back"
        fixture_label = "Relay Notification Fixture"
        rule_id = self.create_rule_from_builder(fixture_label, sentence, "Deliveries")

        before = len(self.log_entries())
        match_archive = self.post_and_record(
            3301,
            "Dinner",
            "Hey, can you call me back when you get a chance?",
            sender="Sam",
        )
        rule, slug, method, origin = self.wait_filing_by_rule(match_archive, rule_id, timeout=45)
        self.check(
            rule == rule_id and slug == "delivery",
            "matching message follows the rule's model clause",
            f"filed by rule={rule!r} category={slug!r} method={method!r}",
        )
        entries = self.wait_request_count(before + 1, timeout=25)
        new_entries = entries[before:]
        self.require(bool(new_entries), "matching message called the model", "fake endpoint received a request")
        questions = [entry.get("question") or "" for entry in new_entries]
        self.check(
            any("call them back" in q for q in questions),
            "model request asks the full call-them-back sentence",
            f"question: {questions[-1][:180]!r}",
        )

        # Regression: an unrelated message from the same app must not be auto-filed by the app match.
        self.set_control(mode="nomatch", expect_key="fake-jev-key")
        before_other = len(self.log_entries())
        other_archive = self.post_and_record(
            3302,
            "Order",
            "Your parcel was delivered this morning.",
            sender="Shop",
        )
        entries = self.wait_request_count(before_other + 1, timeout=30)
        other_entries = entries[before_other:]
        other_questions = [entry.get("question") or "" for entry in other_entries]
        self.check(
            bool(other_entries) and any("call them back" in q for q in other_questions),
            "unrelated message from the same app asks the model",
            f"question: {other_questions[-1][:180] if other_questions else '(no request)'!r}",
        )
        other_rule, other_slug, _, _ = self.wait_filing_by_rule(other_archive, "", timeout=8)
        self.check(
            other_rule != rule_id and other_slug != "delivery",
            "unrelated message is not matched by the call-them-back rule",
            f"unrelated message resolved to rule={other_rule!r} category={other_slug!r}",
        )
        self.snapshot("rule-screens-sentence-check")

        # Prepare data a delete must clean up or preserve: a saved answer, a waiting entry,
        # a filed classification and disclosure rows.
        self.set_control(mode="forbidden", expect_key="fake-jev-key")
        pending_archive = self.post_and_record(
            3303,
            "Notice",
            "Please call them back after five.",
            sender="Sam",
        )
        waiting_deadline = time.time() + 15
        waiting_before = "0"
        while time.time() < waiting_deadline:
            waiting_before = self.db(
                "SELECT COUNT(*) FROM filing_waiting WHERE tenant_id = "
                f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
            )
            if waiting_before != "0":
                break
            time.sleep(0.8)
        time.sleep(3)
        self.set_control(mode="match", expect_key="fake-jev-key")
        rule_count_before = self.db(
            f"SELECT COUNT(*) FROM filter_rules WHERE tenant_id = '{TENANT}' AND series_id = "
            f"'{self.rule_builder_rule['series']}';"
        )
        disclosures_before = self.db(
            "SELECT COUNT(*) FROM ai_disclosures WHERE tenant_id = "
            f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
        )
        answers_before = self.db(
            "SELECT COUNT(*) FROM semantic_decisions WHERE tenant_id = "
            f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
        )
        pending_before = self.db(
            "SELECT COUNT(*) FROM filing_pending WHERE tenant_id = "
            f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
        )
        self.log(
            f"before delete: versions={rule_count_before} disclosures={disclosures_before} "
            f"saved_answers={answers_before} filing_waiting={waiting_before} "
            f"filing_pending={pending_before}"
        )
        self.require(int(rule_count_before) >= 1, "rule has a stored version before delete", f"versions={rule_count_before}")
        self.require(int(answers_before) >= 1, "saved model answer exists before delete", f"answers={answers_before}")
        self.require(int(disclosures_before) >= 1, "disclosure exists before delete", f"disclosures={disclosures_before}")
        self.require(int(waiting_before) >= 1, "waiting row exists before delete", f"filing_waiting={waiting_before}")

        # Open the saved rule and delete it from its menu with one confirmation.
        self.open_rules_new()
        rule_name = self.rule_builder_rule["name"]
        rules_xml = self.wait_until(
            lambda x: x if (rule_name in x or sentence in x) and "New rule" in x else None,
            12,
            overlay=False,
        )
        if rules_xml is None:
            self.snapshot("rule-screens-row-missing", include_full_logcat=True)
            raise CheckFailure(f"saved rule {rule_name!r} not shown on Rules list")
        if not self.tap_desc_prefix(rule_name, rules_xml) and not self.tap_regex(
            [re.escape(rule_name), re.escape(sentence)], rules_xml
        ):
            self.snapshot("rule-screens-open-rule-miss", include_full_logcat=True)
            raise CheckFailure(f"could not open saved rule {rule_name!r} from Rules list")
        edit = self.wait_until(
            lambda x: x if "What should match" in x and "Rule menu" in x and "Edit rule" in x else None,
            12,
            overlay=False,
        )
        if edit is None:
            self.snapshot("rule-screens-edit-miss", include_full_logcat=True)
            raise CheckFailure("saved rule editor did not open")
        self.require(
            f"Apps, 1 chosen" in edit and f"Category, Deliveries" in edit,
            "saved rule reopens with its app and category",
            "editor shows one chosen app and Deliveries",
        )
        if not self.tap_desc("Rule menu", edit):
            self.snapshot("rule-screens-menu-miss", include_full_logcat=True)
            raise CheckFailure("rule menu button not found on saved rule")
        menu = self.wait_until(
            lambda x: x if "Delete rule" in x and "Delete this rule?" not in x else None,
            10,
            overlay=False,
        )
        self.require(bool(menu), "rule menu shows Delete", "saved rule menu has a Delete action")
        self.snapshot("rule-screens-delete-menu")
        if not self.tap_desc("Delete rule", menu):
            raise CheckFailure("Delete action not found in rule menu")
        confirm = self.wait_until(
            lambda x: x if "Delete this rule?" in x and "Delete rule" in x and "Cancel" in x else None,
            10,
            overlay=False,
        )
        if confirm is None:
            self.snapshot("rule-screens-delete-confirm-miss", include_full_logcat=True)
            raise CheckFailure("Delete confirmation did not appear")
        self.snapshot("rule-screens-delete-confirm")
        if not self.tap_desc("Cancel", confirm):
            raise CheckFailure("Cancel button not found in Delete confirmation")
        back = self.wait_until(
            lambda x: x if "Delete this rule?" not in x and "What should match" in x else None,
            8,
            overlay=False,
        )
        if back is None:
            self.snapshot("rule-screens-cancel-stuck", include_full_logcat=True)
            raise CheckFailure("Delete confirmation did not close after Cancel")
        time.sleep(1.0)
        still_there = self.db(
            f"SELECT COUNT(*) FROM filter_rules WHERE tenant_id = '{TENANT}' AND "
            f"series_id = '{self.rule_builder_rule['series']}';"
        )
        self.check(still_there == rule_count_before, "Cancel keeps the rule", f"versions after Cancel: {still_there}")
        disclosed_still = self.db(
            "SELECT COUNT(*) FROM ai_disclosures WHERE tenant_id = "
            f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
        )
        self.check(
            disclosed_still == disclosures_before,
            "Cancel keeps disclosures",
            f"disclosures after Cancel: {disclosed_still}",
        )

        # Reopen menu and confirm Delete.
        edit = self.dump_xml()
        if not self.tap_desc("Rule menu", edit):
            raise CheckFailure("rule menu button not found after Cancel")
        menu = self.wait_until(
            lambda x: x if "Delete rule" in x and "Delete this rule?" not in x else None,
            10,
            overlay=False,
        )
        if menu is None or not self.tap_desc("Delete rule", menu):
            raise CheckFailure("Delete action not found after Cancel")
        confirm = self.wait_until(
            lambda x: x if "Delete this rule?" in x and "Delete rule" in x and "Cancel" in x else None,
            10,
            overlay=False,
        )
        if confirm is None:
            self.snapshot("rule-screens-delete-confirm2-miss", include_full_logcat=True)
            raise CheckFailure("Delete confirmation did not appear after Cancel")
        if not self.tap_desc("Delete rule", confirm):
            raise CheckFailure("confirm Delete button not found")
        gone = self.wait_until(
            lambda x: x
            if "What should match" not in x
            and "Rules" in x
            and "New rule" in x
            and rule_name not in x
            else None,
            20,
            overlay=False,
        )
        if gone is None:
            self.snapshot("rule-screens-deleted-miss", include_full_logcat=True)
            raise CheckFailure("Rules list did not drop the deleted rule")

        rules_after = self.db(
            f"SELECT COUNT(*) FROM filter_rules WHERE tenant_id = '{TENANT}' AND "
            f"series_id = '{self.rule_builder_rule['series']}';"
        )
        self.check(rules_after == "0", "Delete removes every version of the rule", f"versions left: {rules_after}")
        tombstone = self.db(
            "SELECT COUNT(*) FROM deleted_filter_series WHERE tenant_id = "
            f"'{TENANT}' AND series_id = '{self.rule_builder_rule['series']}';"
        )
        self.check(tombstone == "1", "Delete records the series tombstone", f"tombstone rows: {tombstone}")
        answers_after = self.db(
            "SELECT COUNT(*) FROM semantic_decisions WHERE tenant_id = "
            f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
        )
        self.check(answers_after == "0", "Delete removes saved model answers", f"saved answers left: {answers_after}")
        waiting_after = self.db(
            "SELECT COUNT(*) FROM filing_waiting WHERE tenant_id = "
            f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
        )
        self.check(waiting_after == "0", "Delete removes waiting rows", f"filing_waiting left: {waiting_after}")
        pending_after = self.db(
            "SELECT COUNT(*) FROM filing_pending WHERE tenant_id = "
            f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
        )
        self.check(pending_after == "0", "Delete removes pending rows", f"filing_pending left: {pending_after}")
        disclosures_after = self.db(
            "SELECT COUNT(*) FROM ai_disclosures WHERE tenant_id = "
            f"'{TENANT}' AND filter_rule_id = '{rule_id}';"
        )
        self.check(
            disclosures_after == disclosures_before,
            "Delete keeps the record of what was sent to the model",
            f"disclosures before={disclosures_before} after={disclosures_after}",
        )
        classified = self.db(
            "SELECT COALESCE(cat.slug, '') FROM classifications c LEFT JOIN categories cat "
            "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{match_archive}' AND c.superseded_at IS NULL "
            "ORDER BY c.created_at DESC LIMIT 1;"
        )
        self.check(
            classified == "delivery",
            "Delete keeps filed messages where they are",
            f"matched message category after delete: {classified!r}",
        )
        # After delete, no further model call is made for this rule or app, and new messages stay unfiled.
        self.set_control(mode="match", expect_key="fake-jev-key")
        before_after_delete = len(self.log_entries())
        after_archive = self.post_and_record(3304, "After delete", "Please call them back tomorrow.", sender="Sam")
        time.sleep(5)
        captured_after = self.db(
            f"SELECT COUNT(*) FROM source_items WHERE tenant_id = '{TENANT}' AND archive_id = '{after_archive}';"
        )
        self.check(captured_after == "1", "new message still captured after delete", f"source rows: {captured_after}")
        self.check(
            len(self.log_entries()) == before_after_delete,
            "Delete stops model calls for the removed rule",
            f"requests after delete: {len(self.log_entries()) - before_after_delete}",
        )
        filed_after = self.db(
            "SELECT COALESCE(cat.slug, '') FROM classifications c LEFT JOIN categories cat "
            "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{after_archive}' AND c.superseded_at IS NULL "
            "ORDER BY c.created_at DESC LIMIT 1;"
        )
        self.check(
            filed_after != "delivery",
            "Delete stops filing new messages",
            f"new message category after delete: {filed_after!r}",
        )
        classified_after_pass = self.db(
            "SELECT COALESCE(cat.slug, '') FROM classifications c LEFT JOIN categories cat "
            "ON cat.tenant_id = c.tenant_id AND cat.id = c.category_id "
            "JOIN source_items si ON si.tenant_id = c.tenant_id AND si.id = c.source_item_id "
            f"WHERE si.archive_id = '{match_archive}' AND c.superseded_at IS NULL "
            "ORDER BY c.created_at DESC LIMIT 1;"
        )
        self.check(
            classified_after_pass == "delivery",
            "Delete keeps filed messages after the next sorting pass",
            f"previously filed message category after next pass: {classified_after_pass!r}",
        )
        self.snapshot("rule-screens-after-delete")
        self.pass_check("rule screens checks complete", "call-them-back sentence and Delete verified")

    def group_model_timing_setup(self) -> None:
        """Configure real Jev via OpenRouter and one model rule bound to the fixture app for the
        forced-Doze timing run. The API key is typed straight into the model sheet and never logged."""
        if not self.live_key:
            raise CheckFailure(
                "OPENROUTER_API_KEY is not set; the model timing run needs the user's key in the environment"
            )
        self.resume_session("model-timing-setup", local_pkt(2027, 1, 2, 15, 30))
        self.require(
            self.wait_external_ready("openrouter.ai", timeout=90),
            "model timing network reaches openrouter.ai",
            "resolved openrouter.ai and opened TCP 443 before saving the model",
        )
        panel = self.open_model_panel()
        providers = self.sheet_remove_model() if "Remove model" in panel else panel
        if not self.tap_desc_prefix("Add OpenRouter", providers) and not self.tap_desc_prefix(
            "OpenRouter", providers
        ):
            self.snapshot("model-timing-provider-miss", include_full_logcat=True)
            raise CheckFailure("OpenRouter provider was not shown in the model sheet")
        form = self.wait_until(
            lambda x: x if "Connect" in x and "API key" in x and "Address" not in x else None,
            12,
            overlay=False,
        )
        if form is None:
            self.snapshot("model-timing-form-miss", include_full_logcat=True)
            raise CheckFailure("OpenRouter key form did not open")
        # No snapshot while the key field is on screen.
        self.type_field("API key", self.live_key, 0, clear=True)
        self.dismiss_keyboard()
        model_form = None
        last_error = ""
        for attempt in range(1, 4):
            if not self.tap_label("Connect"):
                raise CheckFailure("Connect button not found on OpenRouter form")
            deadline = time.time() + 45
            while time.time() < deadline:
                current = self.dump_xml()
                if "Model:" in current and "Checking" not in current:
                    model_form = current
                    break
                if "Checking" not in current and (
                    "Could not reach" in current or "Wrong key" in current or "Try again" in current
                ):
                    last_error = "model list load failed"
                    break
                time.sleep(0.8)
            if model_form is not None:
                break
            self.log(f"RETRY OpenRouter model list load attempt {attempt}: {last_error or 'still loading'}")
            time.sleep(2)
            self.wait_external_ready("openrouter.ai", timeout=30)
        if model_form is None:
            # Do not snapshot: the API key field may still be on screen.
            raise CheckFailure("OpenRouter model list did not load")
        self.require(
            "jev" in model_form.lower() and "Model:" in model_form,
            "model timing OpenRouter picks Jev",
            "the Jev decision model is selected in the model sheet",
        )
        connected = self.sheet_press_connect(timeout=30, snapshot_failure=False)
        self.require(
            "Jev via OpenRouter" in connected and "openrouter.ai" in connected,
            "model timing real model saved",
            "connected sheet reads Jev via OpenRouter at openrouter.ai",
        )
        self.snapshot("model-timing-configured")
        settings = self.close_model_panel()
        self.require(
            "Model on this phone, Jev via OpenRouter" in settings,
            "model timing Settings shows real model",
            "Settings card reads Model on this phone, Jev via OpenRouter",
        )
        rule_id = self.rule_id(BETA_RULE)
        if not rule_id:
            rule_id = self.create_rule(BETA_RULE, BETA_INTENT, "Deliveries")
        row = self.db(
            "SELECT enabled || '|' || COALESCE(category_id, '') || '|' || plan FROM filter_rules "
            f"WHERE tenant_id = '{TENANT}' AND id = '{rule_id}';"
        )
        self.require(
            bool(rule_id) and row.startswith("1|") and "semantic" in row,
            "model timing model rule saved",
            f"rule {BETA_RULE!r} id={rule_id!r} has a semantic plan: {row[:160]!r}",
        )
        self.snapshot("model-timing-rule-saved")
        self.pass_check("model timing setup complete", "real Jev configured and fixture model rule saved")

    def run_groups(self, groups: list[str]) -> int:
        mapping = {
            "android-fixes": self.group_android_fixes,
            "keyboard-category": self.group_keyboard_category,
            "keyboard-check": self.group_keyboard_check,
            "keyboard-settings": self.group_keyboard_settings,
            "model-fake": self.group_model_fake,
            "model-real": self.group_model_real,
            "model-rollback": self.group_model_rollback,
            "model-timing-setup": self.group_model_timing_setup,
            "release-upgrade": self.group_release_upgrade,
            "rule-screens": self.group_rule_screens,
        }
        for name in groups:
            if name not in mapping:
                raise SystemExit(f"unknown group: {name}")
            self.run_group(name, mapping[name])
        summary = (
            f"summary: {len(self.lines) - len(self.failures)} log lines, "
            f"{len(self.failures)} failure(s), {len(self.crashes)} crash(es)"
        )
        result = "pass" if not self.failures else "fail"
        self.log(summary)
        for failure in self.failures:
            self.log(f"FAILED {failure}")
        (self.out / "RESULT").write_text(
            f"RESULT {result}\n" + ("\n".join(self.failures) + "\n" if self.failures else ""),
            encoding="utf-8",
        )
        return 0 if not self.failures else 1


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--device-sh", required=True)
    parser.add_argument("--groups", default="model-fake,model-real")
    parser.add_argument("--bundled", action="store_true")
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    checks = out / "checks.log"
    if checks.exists():
        checks.unlink()
    runner = ModelRunner(out, Path(args.device_sh), bundled=args.bundled)
    groups = [part.strip() for part in args.groups.split(",") if part.strip()]
    status = runner.run_groups(groups)
    # Never leave the live key in evidence if a UI tree accidentally captured it.
    if runner.live_key:
        for path in out.rglob("*"):
            if path.is_file() and path.suffix in {".log", ".txt", ".xml", ".json", ".jsonl"}:
                try:
                    text = path.read_text(encoding="utf-8")
                except (UnicodeDecodeError, OSError):
                    continue
                if runner.live_key in text:
                    path.write_text(text.replace(runner.live_key, "[redacted-key]"), encoding="utf-8")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
