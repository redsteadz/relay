package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.os.Bundle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Check 1 of `docs/operations/testing.md`, at the capture adapter: the text Android gives Relay is
 * kept whole. Each case carries the expected failure marker from ADR-0024.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NotificationTextLossTest {
  private fun notification(
    title: String,
    shortText: String,
    expandedText: String? = null
  ): Notification {
    val notification = Notification()
    notification.extras = Bundle().apply {
      putCharSequence(Notification.EXTRA_TITLE, title)
      putCharSequence(Notification.EXTRA_TEXT, shortText)
      if (expandedText != null) {
        putCharSequence(Notification.EXTRA_BIG_TEXT, expandedText)
      }
    }
    return notification
  }

  @Test
  fun `keeps expanded text instead of only the short line`() =
    expectKnownLoss("ADR-0024: expanded text is never read") {
      val expanded = "The complete message Android shows when the notification is expanded."
      val view = NotificationEnvelopeFactory.view(
        notification("Synthetic title", "Short preview", expanded)
      )

      assertTrue(
        "Expanded text was dropped; the view kept only the short line",
        view.body?.contains(expanded) == true
      )
    }

  @Test
  fun `keeps a title longer than 4096 characters`() =
    expectKnownLoss("ADR-0024: title over 4096 characters is cut") {
      val longTitle = "t".repeat(5_000)
      val view = NotificationEnvelopeFactory.view(
        notification(longTitle, "Short body")
      )

      assertEquals("Title was shortened", 5_000, view.subject?.length)
    }

  @Test
  fun `keeps a body longer than 4096 characters`() =
    expectKnownLoss("ADR-0024: body over 4096 characters is cut") {
      val longBody = "b".repeat(5_000)
      val view = NotificationEnvelopeFactory.view(
        notification("Synthetic title", longBody)
      )

      assertEquals("Body was shortened", 5_000, view.body?.length)
    }
}
