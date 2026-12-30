package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.app.Person
import android.os.Bundle
import android.os.Process
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * Step 1 slice 2: every text field is captured whole, identity covers all of it and the post time,
 * ongoing notifications collapse reposts, and SMS keeps the whole body.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SliceTwoCaptureTest {
  private val packageName = "com.example.syntheticchat"

  private fun posted(
    notification: Notification,
    postedAt: Long,
    keyId: Int = 1,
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

  private fun baseNotification(
    title: String = "Synthetic title",
    shortText: String = "Synthetic short text",
    expandedText: String? = null,
    flags: Int = 0,
  ): Notification =
    Notification().apply {
      this.flags = flags
      extras = Bundle().apply {
        putCharSequence(Notification.EXTRA_TITLE, title)
        putCharSequence(Notification.EXTRA_TEXT, shortText)
        if (expandedText != null) putCharSequence(Notification.EXTRA_BIG_TEXT, expandedText)
      }
    }

  @Test
  fun `captures every text field whole in the device record while upload keeps legacy bounds`() {
    val longTitle = "Title ".repeat(800) // 4,800 characters
    val longBody = "Expanded body ".repeat(500) // 7,000 characters
    val message = Bundle().apply {
      putParcelable("sender_person", Person.Builder().setName("Sam").build())
      putCharSequence("text", "Hello from Sam")
      putLong("time", 1_800_000_000_000L)
    }
    val historic = Bundle().apply {
      putCharSequence("sender", "Alex")
      putCharSequence("text", "Earlier message")
      putLong("time", 1_799_999_900_000L)
    }
    val notification = Notification().apply {
      extras = Bundle().apply {
        putCharSequence(Notification.EXTRA_TITLE, longTitle)
        putCharSequence(Notification.EXTRA_TEXT, "Short preview")
        putCharSequence(Notification.EXTRA_BIG_TEXT, longBody)
        putCharSequence(Notification.EXTRA_TITLE_BIG, "Big title")
        putCharSequence(Notification.EXTRA_SUB_TEXT, "Sub text")
        putCharSequence(Notification.EXTRA_SUMMARY_TEXT, "Summary text")
        putCharSequence(Notification.EXTRA_INFO_TEXT, "Info text")
        putCharSequence(Notification.EXTRA_CONVERSATION_TITLE, "Synthetic chat")
        putParcelableArray(Notification.EXTRA_MESSAGES, arrayOf(message))
        putParcelableArray(Notification.EXTRA_HISTORIC_MESSAGES, arrayOf(historic))
        putCharSequenceArrayList(
          Notification.EXTRA_TEXT_LINES,
          arrayListOf("First line", "Second line")
        )
      }
    }
    val postedAt = 1_800_000_000_000L
    val capturedAt = postedAt + 1_000L

    val view = NotificationEnvelopeFactory.view(notification)
    assertEquals(longTitle, view.subject)
    assertEquals(longBody, view.body)
    assertEquals("Short preview", view.shortText)
    assertEquals(longBody, view.expandedText)
    assertEquals(listOf("First line", "Second line"), view.textLines)
    assertEquals("Sub text", view.subText)
    assertEquals("Summary text", view.summaryText)
    assertEquals("Synthetic chat", view.conversationTitle)
    assertEquals("Sam", view.sender)
    assertEquals(listOf("Sam", "Alex"), view.senders)
    assertEquals(1, view.messages.size)
    assertEquals("Hello from Sam", view.messages.first().text)
    assertEquals(1, view.historicMessages.size)
    assertEquals("Alex", view.historicMessages.first().sender)

    val capture = NotificationEnvelopeFactory.create(
      posted(notification, postedAt, keyId = 44),
      capturedAt
    )
    val content = JSONObject(capture.content)
    assertEquals(longTitle, content.getString("subject"))
    assertEquals(longBody, content.getString("body"))
    assertEquals("Short preview", content.getString("shortText"))
    assertEquals(longBody, content.getString("expandedText"))
    assertEquals("Big title", content.getString("titleBig"))
    assertEquals("Sub text", content.getString("subText"))
    assertEquals("Summary text", content.getString("summaryText"))
    assertEquals("Info text", content.getString("infoText"))
    assertEquals("Synthetic chat", content.getString("conversationTitle"))
    assertEquals("First line", content.getJSONArray("textLines").getString(0))
    assertEquals("Sam", content.getJSONArray("messages").getJSONObject(0).getString("sender"))
    assertEquals("Alex", content.getJSONArray("historicMessages").getJSONObject(0).getString("sender"))
    assertEquals(packageName, content.getString("applicationId"))
    assertEquals(posted(notification, postedAt, keyId = 44).key, content.getString("notificationKey"))
    assertEquals(postedAt, content.getLong("postTime"))
    assertEquals(capturedAt, content.getLong("capturedAt"))
    assertEquals("notification", content.getString("sourceKind"))

    // Uploads keep today's fields and bounds: a short text body and a 4096-character title.
    val envelope = JSONObject(capture.json)
    assertEquals(4_096, envelope.getString("subject").length)
    assertEquals("Short preview", envelope.getString("body"))
    assertEquals("Sam", envelope.getJSONObject("attributes").getString("sender"))
  }

  @Test
  fun `phone owner messaging person is never saved as the sender`() {
    val postedAt = 1_800_000_000_000L
    val notification = Notification().apply {
      extras = Bundle().apply {
        putCharSequence(Notification.EXTRA_TITLE, "Ada Lovelace")
        putCharSequence(Notification.EXTRA_TEXT, "On my way")
        putParcelable(
          Notification.EXTRA_MESSAGING_PERSON,
          Person.Builder().setName("You").build()
        )
      }
    }
    val capture = NotificationEnvelopeFactory.create(posted(notification, postedAt), postedAt + 1_000L)
    val content = JSONObject(capture.content)
    assertFalse(content.has("sender"))
    val envelope = JSONObject(capture.json)
    assertFalse(envelope.getJSONObject("attributes").has("sender"))

    val ownMessage = Bundle().apply {
      putCharSequence("sender", "You")
      putCharSequence("text", "On my way")
      putLong("time", postedAt)
    }
    val withOwnMessage = Notification().apply {
      extras = Bundle().apply {
        putCharSequence(Notification.EXTRA_TITLE, "Ada Lovelace")
        putCharSequence(Notification.EXTRA_TEXT, "On my way")
        putParcelableArray(Notification.EXTRA_MESSAGES, arrayOf(ownMessage))
      }
    }
    assertFalse(
      JSONObject(NotificationEnvelopeFactory.create(posted(withOwnMessage, postedAt), postedAt + 1_000L).content)
        .has("sender")
    )
  }

  @Test
  fun `identity changes with expanded text, conversation history, group metadata and post time`() {
    val postedAt = 1_800_000_000_000L
    val base = posted(baseNotification("Title", "Short"), postedAt, keyId = 1)
    val baseId = NotificationEnvelopeFactory.envelopeId(base)

    val expanded = posted(
      baseNotification("Title", "Short", expandedText = "Full expanded"),
      postedAt,
      keyId = 1
    )
    assertNotEquals(baseId, NotificationEnvelopeFactory.envelopeId(expanded))

    val message = Bundle().apply {
      putCharSequence("sender", "Sam")
      putCharSequence("text", "New message")
      putLong("time", postedAt)
    }
    val withMessage = baseNotification("Title", "Short").apply {
      extras.putParcelableArray(Notification.EXTRA_MESSAGES, arrayOf(message))
    }
    assertNotEquals(
      baseId,
      NotificationEnvelopeFactory.envelopeId(posted(withMessage, postedAt, keyId = 1))
    )

    assertNotEquals(
      baseId,
      NotificationEnvelopeFactory.envelopeId(
        posted(baseNotification("Title", "Short").apply { flags = Notification.FLAG_GROUP_SUMMARY }, postedAt, 1)
      )
    )
    assertNotEquals(
      baseId,
      NotificationEnvelopeFactory.envelopeId(posted(baseNotification("Title", "Short"), postedAt + 5_000, 1))
    )
    assertEquals(
      baseId,
      NotificationEnvelopeFactory.envelopeId(posted(baseNotification("Title", "Short"), postedAt, 1))
    )
  }

  @Test
  fun `ongoing and progress notifications repost with the same identity until text changes`() {
    val postedAt = 1_800_000_000_000L
    val ongoing = baseNotification("Download", "42%", flags = Notification.FLAG_ONGOING_EVENT)
    val first = NotificationEnvelopeFactory.envelopeId(posted(ongoing, postedAt, 2))
    val repost = NotificationEnvelopeFactory.envelopeId(
      posted(baseNotification("Download", "42%", flags = Notification.FLAG_ONGOING_EVENT), postedAt + 1_000, 2)
    )
    val changed = NotificationEnvelopeFactory.envelopeId(
      posted(baseNotification("Download", "43%", flags = Notification.FLAG_ONGOING_EVENT), postedAt + 2_000, 2)
    )
    assertEquals(first, repost)
    assertNotEquals(first, changed)

    val progress = baseNotification("Playing", "Track A").apply {
      extras.putInt(Notification.EXTRA_PROGRESS, 10)
      extras.putInt(Notification.EXTRA_PROGRESS_MAX, 100)
    }
    val progressId = NotificationEnvelopeFactory.envelopeId(posted(progress, postedAt, 3))
    val progressRepost = baseNotification("Playing", "Track A").apply {
      extras.putInt(Notification.EXTRA_PROGRESS, 40)
      extras.putInt(Notification.EXTRA_PROGRESS_MAX, 100)
    }
    assertEquals(
      progressId,
      NotificationEnvelopeFactory.envelopeId(posted(progressRepost, postedAt + 5_000, 3))
    )
    val progressChanged = baseNotification("Playing", "Track B").apply {
      extras.putInt(Notification.EXTRA_PROGRESS, 60)
      extras.putInt(Notification.EXTRA_PROGRESS_MAX, 100)
    }
    assertNotEquals(
      progressId,
      NotificationEnvelopeFactory.envelopeId(posted(progressChanged, postedAt + 6_000, 3))
    )
  }

  @Test
  fun `a repeated message built with the real notification builder is a new arrival`() {
    val context = RuntimeEnvironment.getApplication()
    fun message(postedAt: Long): StatusBarNotification =
      posted(
        NotificationCompat.Builder(context, "synthetic")
          .setSmallIcon(android.R.drawable.ic_dialog_info)
          .setContentTitle("Synthetic chat")
          .setContentText("Same message")
          .build(),
        postedAt,
        6
      )
    val first = message(1_800_000_000_000L)
    val second = message(1_800_000_005_000L)
    assertFalse(
      "The real builder must not make an ordinary message look ongoing or in progress",
      NotificationEnvelopeFactory.isOngoingOrProgress(first.notification)
    )
    assertNotEquals(
      NotificationEnvelopeFactory.envelopeId(first),
      NotificationEnvelopeFactory.envelopeId(second)
    )
  }

  @Test
  fun `a real progress bar keeps identity between ticks and changes with text`() {
    val context = RuntimeEnvironment.getApplication()
    fun download(progress: Int, text: String, postedAt: Long): StatusBarNotification =
      posted(
        NotificationCompat.Builder(context, "synthetic")
          .setSmallIcon(android.R.drawable.ic_dialog_info)
          .setContentTitle("Download")
          .setContentText(text)
          .setProgress(100, progress, false)
          .build(),
        postedAt,
        8
      )
    val first = download(10, "42%", 1_800_000_000_000L)
    assertTrue(NotificationEnvelopeFactory.isOngoingOrProgress(first.notification))
    assertEquals(
      NotificationEnvelopeFactory.envelopeId(first),
      NotificationEnvelopeFactory.envelopeId(download(40, "42%", 1_800_000_005_000L))
    )
    assertNotEquals(
      NotificationEnvelopeFactory.envelopeId(first),
      NotificationEnvelopeFactory.envelopeId(download(40, "43%", 1_800_000_005_000L))
    )
    val indeterminate =
      NotificationCompat.Builder(context, "synthetic")
        .setSmallIcon(android.R.drawable.ic_dialog_info)
        .setProgress(0, 0, true)
        .build()
    assertTrue(NotificationEnvelopeFactory.isOngoingOrProgress(indeterminate))
  }

  @Test
  fun `SMS keeps the whole body in the device record while upload keeps its legacy bound`() {
    val longBody = "s".repeat(40_000)
    val capture = SmsEnvelopeFactory.create(
      SmsProviderMessage(7, "+923001234567", longBody, 1_800_000_000_000L),
      "account-synthetic",
      1_800_000_001_000L
    )
    val content = JSONObject(capture.content)
    assertEquals(40_000, content.getString("body").length)
    assertEquals("+923001234567", content.getString("sender"))
    assertEquals(7L, content.getLong("providerId"))
    assertEquals("sms", content.getString("sourceKind"))

    val envelope = JSONObject(capture.json)
    assertEquals(32_768, envelope.getString("body").length)
  }
}
