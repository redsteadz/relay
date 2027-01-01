package com.redsteadz.quietsender;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;

/**
 * Independent QA notification sender for the Quiet ring-hold checks.
 *
 * Kept separate from the probe package so a probe listener can be force-stopped without stopping
 * the notification under test. POST takes extras: channel (message_high, call_ringtone, alarm),
 * id, title, text. Every post logs its wall and elapsed realtime before notify().
 */
public final class QuietSenderReceiver extends BroadcastReceiver {
  static final String ACTION_POST = "com.redsteadz.quietsender.POST";
  static final String ACTION_CLEAR = "com.redsteadz.quietsender.CLEAR";
  static final String TAG = "QuietSender";

  static final String CHANNEL_MESSAGE = "message_high";
  static final String CHANNEL_CALL = "call_ringtone";
  static final String CHANNEL_ALARM = "alarm";

  @Override
  public void onReceive(Context context, Intent intent) {
    String action = intent.getAction();
    Bundle extras = intent.getExtras();
    if (extras == null) extras = new Bundle();
    if (ACTION_CLEAR.equals(action)) {
      NotificationManager manager = context.getSystemService(NotificationManager.class);
      if (manager != null) manager.cancelAll();
      return;
    }
    if (!ACTION_POST.equals(action)) return;
    ensureChannels(context);
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    if (manager == null) return;

    String channel = extras.getString("channel", CHANNEL_MESSAGE);
    if (!CHANNEL_CALL.equals(channel) && !CHANNEL_ALARM.equals(channel)) {
      channel = CHANNEL_MESSAGE;
    }
    int id = extras.getInt("id", 9100);
    String title = extras.getString("title", "QA sender message");
    String text = extras.getString("text", "Independent notification sender test");
    long wallMs = System.currentTimeMillis();
    long elapsedMs = SystemClock.elapsedRealtime();
    Log.i(TAG, "post id=" + id + " channel=" + channel + " wallMs=" + wallMs + " elapsedMs=" + elapsedMs);

    Notification.Builder builder =
        new Notification.Builder(context, channel)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(text)
            .setWhen(wallMs)
            .setShowWhen(true)
            .setAutoCancel(false);
    if (CHANNEL_CALL.equals(channel)) {
      builder.setCategory(Notification.CATEGORY_CALL);
    } else if (CHANNEL_ALARM.equals(channel)) {
      builder.setCategory(Notification.CATEGORY_ALARM);
    } else {
      builder.setCategory(Notification.CATEGORY_MESSAGE);
    }
    manager.notify(id, builder.build());
  }

  static void ensureChannels(Context context) {
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    if (manager == null) return;
    createMessage(context, manager);
    createCall(context, manager);
    createAlarm(context, manager);
  }

  private static void createMessage(Context context, NotificationManager manager) {
    if (manager.getNotificationChannel(CHANNEL_MESSAGE) != null) return;
    URIHolder uri = defaultUri(RingtoneManager.TYPE_NOTIFICATION);
    AudioAttributes attributes =
        new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
    NotificationChannel channel =
        new NotificationChannel(CHANNEL_MESSAGE, "QA message", NotificationManager.IMPORTANCE_HIGH);
    channel.setDescription("Independent QA sender message channel");
    channel.setSound(uri.uri, attributes);
    channel.enableVibration(true);
    channel.setVibrationPattern(new long[] {0, 400, 200, 400});
    channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
    manager.createNotificationChannel(channel);
  }

  private static void createCall(Context context, NotificationManager manager) {
    if (manager.getNotificationChannel(CHANNEL_CALL) != null) return;
    URIHolder uri = defaultUri(RingtoneManager.TYPE_RINGTONE);
    AudioAttributes attributes =
        new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
    NotificationChannel channel =
        new NotificationChannel(CHANNEL_CALL, "QA call", NotificationManager.IMPORTANCE_HIGH);
    channel.setDescription("QA ringtone-usage call channel");
    channel.setSound(uri.uri, attributes);
    channel.enableVibration(true);
    channel.setVibrationPattern(new long[] {0, 800, 400, 800});
    channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
    manager.createNotificationChannel(channel);
  }

  private static void createAlarm(Context context, NotificationManager manager) {
    if (manager.getNotificationChannel(CHANNEL_ALARM) != null) return;
    URIHolder uri = defaultUri(RingtoneManager.TYPE_ALARM);
    AudioAttributes attributes =
        new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
    NotificationChannel channel =
        new NotificationChannel(CHANNEL_ALARM, "QA alarm", NotificationManager.IMPORTANCE_HIGH);
    channel.setDescription("QA alarm-usage channel that must re-ring at once");
    channel.setSound(uri.uri, attributes);
    channel.enableVibration(true);
    channel.setVibrationPattern(new long[] {0, 800, 400, 800});
    channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
    manager.createNotificationChannel(channel);
  }

  private static final class URIHolder {
    final Uri uri;

    URIHolder(Uri uri) {
      this.uri = uri;
    }
  }

  private static URIHolder defaultUri(int type) {
    return new URIHolder(RingtoneManager.getDefaultUri(type));
  }
}
