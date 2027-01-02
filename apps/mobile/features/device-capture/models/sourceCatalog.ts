export type SourceId = "gmail" | "notifications" | "sms";

export type SourceDefinition = {
  description: string;
  icon: string;
  id: SourceId;
  name: string;
};

export const sourceCatalog: Record<SourceId, SourceDefinition> = {
  gmail: {
    description: "Restricted-scope mailbox events with minimized delivery.",
    icon: "email-outline",
    id: "gmail",
    name: "Gmail",
  },
  notifications: {
    description: "Notifications from every app except the ones you turn off.",
    icon: "bell-outline",
    id: "notifications",
    name: "Android notifications",
  },
  sms: {
    description: "Incoming SMS from selected contacts in sideload builds.",
    icon: "message-text-outline",
    id: "sms",
    name: "Android SMS",
  },
};

export const gmailDisclosure =
  "Gmail is designed around restricted scopes. Google Pub/Sub delivers mailbox cursors to Relay, not message bodies. The connection flow is not available in this build.";

export function notificationDisclosure(developmentLocal: boolean): string {
  if (developmentLocal) {
    return "Relay saves the title and visible text of notifications from apps on this phone. It skips Relay's own notifications, apps you turn off, and ongoing, foreground-service, media, navigation or progress notifications. Messages stay on this phone and are not uploaded to a Relay account. An AI model sees only what a rule you write sends it. Relay tries to remove phone numbers, card numbers, email addresses and similar details first. Relay never sends the full extras bundle, and it clears a notification only when a quiet rule you allowed says to.";
  }
  return "Relay saves the title and visible text of notifications from apps on this phone, except any apps you turn off. It encrypts matching fields on this device and uploads them to your Relay account. A model is sent only what a rule you write covers. Raw server payloads are deleted after seven days. Relay never uploads the full extras bundle, and it clears a notification only when a quiet rule you allowed says to.";
}

export function smsDisclosure(developmentLocal: boolean): string {
  if (developmentLocal) {
    return "Relay reads incoming SMS only from contacts you select, including the sender, message body, and received time. Messages stay on this phone and are not uploaded to a Relay account. An AI model sees only what a rule you write sends it. Relay tries to remove phone numbers, card numbers, email addresses and similar details first. Relay does not read your contact list or outgoing messages. This access exists only in the internal sideload build.";
  }
  return "Relay reads incoming SMS only from contacts you select, including the sender, message body, and received time. Matching messages are encrypted on this device and are uploaded to your Relay account and deleted from raw server storage after seven days. Relay does not read your contact list or outgoing messages. This access exists only in the internal sideload build.";
}
