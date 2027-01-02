package com.redsteadz.notificationfixture;

import android.app.Notification;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

/** Posts a real foreground-service notification so the system sets FLAG_FOREGROUND_SERVICE. */
public final class ForegroundPosterService extends Service {
  static final String ACTION_START = "com.redsteadz.notificationfixture.FG_START";
  private static final long HOLD_MS = 8000;

  private final Handler handler = new Handler(Looper.getMainLooper());
  private int id = 2347;

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    Bundle extras = intent == null || intent.getExtras() == null ? new Bundle() : intent.getExtras();
    id = NotificationPoster.idFor(extras);
    NotificationPoster.ensureChannel(this);
    Notification notification = NotificationPoster.buildNotification(this, extras);
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
    } else {
      startForeground(id, notification);
    }
    handler.removeCallbacksAndMessages(null);
    handler.postDelayed(
        new Runnable() {
          @Override
          public void run() {
            stopForegroundAndSelf();
          }
        },
        HOLD_MS);
    return START_NOT_STICKY;
  }

  private void stopForegroundAndSelf() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      stopForeground(STOP_FOREGROUND_REMOVE);
    } else {
      stopForeground(true);
    }
    stopSelf();
  }

  @Override
  public void onDestroy() {
    handler.removeCallbacksAndMessages(null);
    stopForegroundAndSelf();
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }
}
