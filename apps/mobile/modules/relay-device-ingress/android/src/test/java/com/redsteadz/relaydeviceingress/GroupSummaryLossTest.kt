package com.redsteadz.relaydeviceingress

import android.app.Notification
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The group summary is stored like any other notification; listing hides it only when a child from
 * the same group was captured.
 */
class GroupSummaryLossTest {
  private val relay = "com.redsteadz.relay"
  private val gmail = "com.google.android.gm"

  @Test
  fun `a group summary from an allowed application is stored`() {
    assertEquals(
      NotificationCaptureDecision.CAPTURE,
      NotificationCapturePolicy.decide(
        gmail,
        relay,
        NotificationCaptureFacts(flags = Notification.FLAG_GROUP_SUMMARY),
        emptySet()
      )
    )
  }
}
