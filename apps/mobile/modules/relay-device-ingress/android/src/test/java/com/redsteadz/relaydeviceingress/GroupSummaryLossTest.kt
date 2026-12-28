package com.redsteadz.relaydeviceingress

import android.app.Notification
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The group summary loss in `docs/product/direction.md`: summaries are always skipped, even when
 * an app posts nothing else, so the message never reaches the capture queue.
 */
class GroupSummaryLossTest {
  private val relay = "com.redsteadz.relay"
  private val gmail = "com.google.android.gm"
  private val allowed = setOf(gmail)

  @Test
  fun `a group summary from an allowed application is stored`() =
    expectKnownLoss("ADR-0024: group summaries are always skipped") {
      assertEquals(
        NotificationCaptureDecision.CAPTURE,
        NotificationCapturePolicy.decide(
          gmail,
          relay,
          Notification.FLAG_GROUP_SUMMARY,
          allowed
        )
      )
    }
}
