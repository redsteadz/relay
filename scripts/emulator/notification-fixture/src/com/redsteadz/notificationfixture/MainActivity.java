package com.redsteadz.notificationfixture;

import android.app.Activity;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Small manual panel for a person holding the emulator or a test phone.
 *
 * Automated runs drive the same code through {@link PostNotificationReceiver}; this screen exists
 * so the fixture is a launchable app (the source selector lists launchable apps) and can be used by
 * hand during debugging.
 */
public final class MainActivity extends Activity {
  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      requestPermissions(new String[] {android.Manifest.permission.POST_NOTIFICATIONS}, 1);
    }

    LinearLayout layout = new LinearLayout(this);
    layout.setOrientation(LinearLayout.VERTICAL);
    int padding = Math.round(20 * getResources().getDisplayMetrics().density);
    layout.setPadding(padding, padding, padding, padding);

    TextView heading = new TextView(this);
    heading.setText("Relay notification fixture\nPosts synthetic notifications only.");
    heading.setTextSize(18);
    layout.addView(heading);

    layout.addView(
        button(
            "Post short notification",
            () -> {
              Bundle extras = new Bundle();
              extras.putInt("id", 101);
              extras.putString("title", "Fixture order");
              extras.putString("text", "Your parcel is at the front desk.");
              NotificationPoster.post(this, extras);
            }));

    layout.addView(
        button(
            "Post long expanded notification",
            () -> {
              Bundle extras = new Bundle();
              extras.putInt("id", 102);
              extras.putString("title", "Fixture long message");
              extras.putString("text", "Long notification, tap to expand");
              extras.putInt("longChars", 5000);
              NotificationPoster.post(this, extras);
            }));

    layout.addView(
        button(
            "Clear fixture notifications",
            () -> NotificationPoster.clear(this, new Bundle())));

    setContentView(layout);
  }

  private Button button(String label, Runnable action) {
    Button button = new Button(this);
    button.setText(label);
    button.setOnClickListener((View view) -> action.run());
    return button;
  }
}
