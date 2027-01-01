package com.redsteadz.relaydeviceingress

import android.app.Notification
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * What Relay will and will not capture when every app is on by default (ADR-0027).
 *
 * A notification reaches Relay by two routes: posted live while the listener is bound, or found on
 * the shade when it connects. These cover the decision both routes make, which is the whole reason
 * it is one function rather than two copies.
 */
class NotificationCapturePolicyTest {
  private val relay = "com.redsteadz.relay"
  private val gmail = "com.google.android.gm"
  private val disabled = setOf("com.linkedin.android")
  private val ordinary = NotificationCaptureFacts(flags = Notification.FLAG_AUTO_CANCEL)

  @Test
  fun `every app is captured unless it was turned off`() {
    assertEquals(
      NotificationCaptureDecision.CAPTURE,
      NotificationCapturePolicy.decide(gmail, relay, ordinary, disabled)
    )
    assertEquals(
      NotificationCaptureDecision.CAPTURE,
      NotificationCapturePolicy.decide(
        "com.example.any.other.app",
        relay,
        ordinary,
        disabled
      )
    )
  }

  @Test
  fun `an application the person turned off is refused`() {
    assertEquals(
      NotificationCaptureDecision.PACKAGE_TURNED_OFF,
      NotificationCapturePolicy.decide("com.linkedin.android", relay, ordinary, disabled)
    )
  }

  // Capturing Relay's own notification would make the adapter observe itself, and every capture it
  // reported would post a notification to observe next.
  @Test
  fun `relay never captures itself even if its package is in the turned-off list`() {
    assertEquals(
      NotificationCaptureDecision.OWN_NOTIFICATION,
      NotificationCapturePolicy.decide(relay, relay, ordinary, disabled + relay)
    )
  }

  @Test
  fun `group summaries are captured`() {
    assertEquals(
      NotificationCaptureDecision.CAPTURE,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = Notification.FLAG_GROUP_SUMMARY),
        disabled
      )
    )
  }

  @Test
  fun `ongoing notifications are skipped`() {
    assertEquals(
      NotificationCaptureDecision.ONGOING,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = Notification.FLAG_ONGOING_EVENT),
        disabled
      )
    )
  }

  @Test
  fun `foreground service notifications are skipped`() {
    assertEquals(
      NotificationCaptureDecision.FOREGROUND_SERVICE,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = Notification.FLAG_FOREGROUND_SERVICE),
        disabled
      )
    )
  }

  @Test
  fun `media notifications are skipped by category or template`() {
    assertEquals(
      NotificationCaptureDecision.MEDIA,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = 0, category = Notification.CATEGORY_TRANSPORT),
        disabled
      )
    )
    assertEquals(
      NotificationCaptureDecision.MEDIA,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(
          flags = 0,
          template = "android.app.Notification\$MediaStyle"
        ),
        disabled
      )
    )
  }

  @Test
  fun `navigation notifications are skipped`() {
    assertEquals(
      NotificationCaptureDecision.NAVIGATION,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = 0, category = Notification.CATEGORY_NAVIGATION),
        disabled
      )
    )
  }

  @Test
  fun `progress notifications are skipped by category, real progress or indeterminate`() {
    assertEquals(
      NotificationCaptureDecision.PROGRESS,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = 0, category = Notification.CATEGORY_PROGRESS),
        disabled
      )
    )
    assertEquals(
      NotificationCaptureDecision.PROGRESS,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = 0, progressMax = 100),
        disabled
      )
    )
    assertEquals(
      NotificationCaptureDecision.PROGRESS,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = 0, progressIndeterminate = true),
        disabled
      )
    )
  }

  @Test
  fun `zeroed progress extras on an ordinary message do not make it progress`() {
    assertEquals(
      NotificationCaptureDecision.CAPTURE,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(
          flags = Notification.FLAG_AUTO_CANCEL,
          progressMax = 0,
          progressIndeterminate = false
        ),
        disabled
      )
    )
  }

  /**
   * The sweep on connect re-reads notifications that are still on screen, so it decides about the
   * same notification more than once over a device's lifetime. Nothing in the decision may depend on
   * when it is asked, or a notification's fate would turn on which route happened to reach it.
   */
  @Test
  fun `the same notification decides the same way every time it is offered`() {
    val first = NotificationCapturePolicy.decide(gmail, relay, ordinary, disabled)
    val again = NotificationCapturePolicy.decide(gmail, relay, ordinary, disabled)

    assertEquals(first, again)
    assertEquals(NotificationCaptureDecision.CAPTURE, again)
  }

  // The capture list is also the per-application control for quieting, re-read when a model's
  // answer arrives. It must agree with the live decision about every application.
  @Test
  fun `a configuration captures every application not turned off while capture is on`() {
    val tenant = "638ce145-a77d-4c32-b798-cb398e881fc9"
    val capturing = NotificationCaptureConfiguration(tenant, disabled, paused = false)

    assertEquals(true, capturing.captures(tenant, gmail, relay))
    assertEquals(false, capturing.captures(tenant, "com.linkedin.android", relay))
    assertEquals(false, capturing.captures(tenant, relay, relay))
    assertEquals(false, capturing.copy(paused = true).captures(tenant, gmail, relay))
    assertEquals(
      false,
      capturing.captures("5e106d7a-85aa-4a08-9a1f-cb13b42df1f8", gmail, relay)
    )
  }
}
