package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.os.Bundle
import android.os.Process
import android.service.notification.StatusBarNotification
import org.junit.Assert.assertNotEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The identity loss in `docs/product/direction.md`: a repeat, or a message that differs only in
 * expanded text, counts as a duplicate and the second observation is dropped.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NotificationIdentityLossesTest {
  private val packageName = "com.example.syntheticchat"
  private val keyId = 1

  private fun notification(shortText: String, expandedText: String? = null): Notification {
    val notification = Notification()
    notification.extras = Bundle().apply {
      putCharSequence(Notification.EXTRA_TITLE, "Synthetic title")
      putCharSequence(Notification.EXTRA_TEXT, shortText)
      if (expandedText != null) {
        putCharSequence(Notification.EXTRA_BIG_TEXT, expandedText)
      }
    }
    return notification
  }

  private fun posted(
    notification: Notification,
    postedAt: Long
  ): StatusBarNotification = StatusBarNotification(
    packageName,
    packageName,
    keyId,
    null,
    10001,
    1,
    0,
    notification,
    Process.myUserHandle(),
    postedAt
  )

  @Test
  fun `two messages differing only in expanded text are separate captures`() =
    expectKnownLoss("ADR-0024: expanded text is not part of the capture identity") {
      val postedAt = 1_800_000_000_000L
      val first = NotificationEnvelopeFactory.create(
        posted(notification("Short preview", "First expanded message"), postedAt),
        postedAt
      )
      val second = NotificationEnvelopeFactory.create(
        posted(notification("Short preview", "Second expanded message"), postedAt),
        postedAt
      )

      assertNotEquals(
        "The second message was counted as a duplicate of the first",
        first.envelopeId,
        second.envelopeId
      )
    }

  @Test
  fun `a repeat of the same notification is stored as a new arrival`() =
    expectKnownLoss("ADR-0024: a repeat is counted as a duplicate") {
      val first = NotificationEnvelopeFactory.create(
        posted(notification("Short preview"), 1_800_000_000_000L),
        1_800_000_000_000L
      )
      val repeat = NotificationEnvelopeFactory.create(
        posted(notification("Short preview"), 1_800_000_005_000L),
        1_800_000_005_000L
      )

      assertNotEquals(
        "The repeat was counted as a duplicate of the earlier arrival",
        first.envelopeId,
        repeat.envelopeId
      )
    }
}
