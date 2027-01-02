package com.redsteadz.notificationfixture;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import java.nio.charset.StandardCharsets;

/**
 * Posts one synthetic notification with whatever fields the test asked for.
 *
 * Only the framework is used, so the fixture builds with the platform SDK and adds no dependency
 * tree to the repository. Expanded text is attached through the framework styles, which is what
 * real applications do and what the listener under test reads from {@code Notification.extras}.
 */
final class NotificationPoster {
  static final String ACTION_POST = "com.redsteadz.notificationfixture.POST";
  static final String ACTION_CLEAR = "com.redsteadz.notificationfixture.CLEAR";

  private static final String CHANNEL_ID = "fixture";
  private static final String CHANNEL_NAME = "Synthetic notifications";

  private NotificationPoster() {}

  static void ensureChannel(Context context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) return;

    NotificationChannel channel =
        new NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_DEFAULT);
    channel.setDescription("Notifications posted by the Relay notification fixture app.");
    channel.enableVibration(false);
    channel.setSound(null, null);
    manager.createNotificationChannel(channel);
  }

  static int idFor(Bundle extras) {
    return extras.containsKey("id") ? extras.getInt("id") : (int) (System.currentTimeMillis() % 100000);
  }

  static void post(Context context, Bundle extras) {
    ensureChannel(context);
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    if (manager == null) return;
    manager.notify(idFor(extras), buildNotification(context, extras));
  }

  static Notification buildNotification(Context context, Bundle extras) {
    boolean noTitle = extras.getBoolean("noTitle", false);
    boolean noText = extras.getBoolean("noText", false);
    String title = textExtra(extras, "title");
    if (!noTitle && (title == null || title.isEmpty())) title = "Fixture notification";
    String text = textExtra(extras, "text");
    String bigText = textExtra(extras, "bigText");
    int longChars = extras.getInt("longChars", 0);
    String summaryText = textExtra(extras, "summaryText");
    String subText = textExtra(extras, "subText");
    String linesText = textExtra(extras, "lines");
    String[] lines = linesText == null || linesText.isEmpty() ? null : linesText.split("\n");
    boolean ongoing = extras.getBoolean("ongoing", false);
    boolean foregroundService = extras.getBoolean("foregroundService", false);
    boolean mediaStyle = extras.getBoolean("mediaStyle", false);
    String category = textExtra(extras, "category");
    int progressMax = extras.getInt("progressMax", 0);
    int progress = extras.getInt("progress", 0);
    boolean progressIndeterminate = extras.getBoolean("progressIndeterminate", false);
    String conversationTitle = textExtra(extras, "conversationTitle");
    String sender = textExtra(extras, "sender");

    if (longChars > 0 && (bigText == null || bigText.isEmpty())) {
      bigText = longText(longChars);
      if (!noText && (text == null || text.isEmpty())) text = "Long notification, tap to expand";
    }
    if (!noText && (text == null || text.isEmpty())) text = "Synthetic notification body";

    Notification.Builder builder =
        new Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setAutoCancel(false)
            .setOngoing(ongoing);
    if (!noTitle && title != null) builder.setContentTitle(title);
    if (!noText && text != null) builder.setContentText(text);
    if (category != null && !category.isEmpty()) {
      builder.setCategory(category);
    }
    if (progressMax > 0 || progressIndeterminate) {
      builder.setProgress(progressMax, progress, progressIndeterminate);
    }

    if (summaryText != null && !summaryText.isEmpty()) builder.setSubText(summaryText);
    if (subText != null && !subText.isEmpty()) builder.setSubText(subText);

    if (bigText != null && !bigText.isEmpty()) {
      Notification.BigTextStyle style = new Notification.BigTextStyle().bigText(bigText);
      if (summaryText != null && !summaryText.isEmpty()) style.setSummaryText(summaryText);
      builder.setStyle(style);
    } else if (lines != null && lines.length > 0) {
      Notification.InboxStyle style = new Notification.InboxStyle();
      for (String line : lines) style.addLine(line);
      if (summaryText != null && !summaryText.isEmpty()) style.setSummaryText(summaryText);
      builder.setStyle(style);
    }

    Bundle extraFields = new Bundle();
    if (conversationTitle != null && !conversationTitle.isEmpty()) {
      extraFields.putCharSequence(
          Notification.EXTRA_CONVERSATION_TITLE, conversationTitle);
    }
    if (sender != null && !sender.isEmpty()) {
      Bundle message = new Bundle();
      message.putCharSequence("sender", sender);
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        message.putParcelable(
            "sender_person", new android.app.Person.Builder().setName(sender).build());
      }
      message.putCharSequence("text", text == null ? "" : text);
      message.putLong("time", System.currentTimeMillis());
      extraFields.putParcelableArray(Notification.EXTRA_MESSAGES, new Bundle[] {message});
    }
    if (!extraFields.isEmpty()) builder.addExtras(extraFields);
    if (mediaStyle) {
      builder.setStyle(new Notification.MediaStyle());
    }

    Notification notification = builder.build();
    if (mediaStyle) {
      // Notification.Style normally writes this template name; set it explicitly so the capture
      // policy sees a real MediaStyle template even on framework versions that defer it.
      notification.extras.putCharSequence(
          Notification.EXTRA_TEMPLATE, "android.app.Notification$MediaStyle");
    }
    return notification;
  }

  static void clear(Context context, Bundle extras) {
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    if (manager == null) return;
    if (extras != null && extras.containsKey("id")) {
      manager.cancel(extras.getInt("id"));
    } else {
      manager.cancelAll();
    }
  }

  /** Deterministic text with a start and an end marker, longer than the requested size. */
  private static String longText(int minimumLength) {
    StringBuilder text = new StringBuilder(Math.max(minimumLength + 48, 256));
    text.append("LONG-START ");
    int index = 0;
    while (text.length() < minimumLength) {
      text.append("expanded-segment-").append(index).append(' ');
      index += 1;
    }
    text.append("LONG-END");
    return text.toString();
  }

  /**
   * Reads a string extra from {@code name} or its base64 form {@code nameB64}.
   *
   * adb passes broadcast extras through a remote shell, where spaces, quotes and long expanded
   * bodies are easy to mangle. The harness always sends base64; the app's own panel still uses the
   * plain form.
   */
  private static String textExtra(Bundle extras, String name) {
    String encoded = extras.getString(name + "B64");
    if (encoded != null && !encoded.isEmpty()) {
      byte[] decoded = Base64.decode(encoded, Base64.DEFAULT);
      return new String(decoded, StandardCharsets.UTF_8);
    }
    return extras.getString(name);
  }

  private static String valueOr(String value, String fallback) {
    return value == null || value.isEmpty() ? fallback : value;
  }
}
