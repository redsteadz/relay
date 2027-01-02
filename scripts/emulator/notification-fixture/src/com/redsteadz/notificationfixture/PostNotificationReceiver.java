package com.redsteadz.notificationfixture;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Entry point for adb: posts or clears a notification without opening the fixture UI. */
public final class PostNotificationReceiver extends BroadcastReceiver {
  @Override
  public void onReceive(Context context, Intent intent) {
    String action = intent.getAction();
    if (NotificationPoster.ACTION_CLEAR.equals(action)) {
      context.stopService(new Intent(context, ForegroundPosterService.class));
      NotificationPoster.clear(context, intent.getExtras());
      return;
    }
    if (NotificationPoster.ACTION_POST.equals(action)) {
      NotificationPoster.post(
          context, intent.getExtras() == null ? new android.os.Bundle() : intent.getExtras());
    }
  }
}
