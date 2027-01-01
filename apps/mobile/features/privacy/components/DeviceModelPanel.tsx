import { useState } from "react";

import { AppButton, AppText, EditorialSurface } from "@/components/ui";

import { useDeviceModel } from "../hooks/useDeviceModel";
import { deviceModelSummary } from "../models/deviceModelPresentation";
import { DeviceModelSheet } from "./DeviceModelSheet";

/**
 * The model this phone asks, on the account privacy screen.
 *
 * Kept beside the server credential panel because the two are separate: this one is used by rules
 * on the phone, while the server's lets the pipeline ask a model. Removing either leaves the other
 * alone, and the copy says so.
 */
export function DeviceModelPanel({ tenantId }: { tenantId: string | undefined }) {
  const model = useDeviceModel(tenantId);
  const [editing, setEditing] = useState(false);
  const configured = model.config !== undefined;

  return (
    <EditorialSurface
      icon="brain"
      meta={configured ? "On this phone" : "Not set up"}
      title="Model on this phone"
    >
      <AppText tone="muted">{deviceModelSummary(model.config)}</AppText>
      <AppText tone="muted" variant="caption">
        Rules that ask a model are decided here, as captures arrive, without Relay&apos;s servers
        seeing the question. Point it at a model you run and nothing leaves your network. This is
        separate from the key saved to your account — removing one does not remove the other.
      </AppText>

      <AppButton
        disabled={tenantId === undefined || model.loading || model.saving}
        label={configured ? "Change model" : "Set up a model"}
        onPress={() => setEditing(true)}
        tone={configured ? "secondary" : "primary"}
      />

      <DeviceModelSheet model={model} onDismiss={() => setEditing(false)} visible={editing} />
    </EditorialSurface>
  );
}
