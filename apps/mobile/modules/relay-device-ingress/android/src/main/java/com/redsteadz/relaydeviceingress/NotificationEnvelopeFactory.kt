package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.app.Person
import android.os.Build
import android.os.Bundle
import android.service.notification.StatusBarNotification
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal data class CapturedNotification(
  val envelopeId: String,
  val capturedAt: Long,
  val json: String,
  /** Full device-only record of every field Android supplied. Never uploaded. */
  val content: String,
  val groupKey: String? = null,
  val groupSummary: Boolean = false,
  val ongoing: Boolean = false,
)

internal data class NotificationMessage(
  val sender: String?,
  val text: String?,
  val timestamp: Long?,
)

/**
 * Every text field read out of a notification, whole.
 *
 * Extracted once and shared, because every caller needs to agree on these values: the capture path
 * that builds an envelope and its device record, the identity derivation, the listener deciding
 * whether to quiet the notification, and the later lookup that finds it again by re-deriving its
 * identity. A second extraction would be a second answer to "what is this notification", and the
 * answer a rule was evaluated against has to be the one that identifies the capture.
 */
internal data class NotificationView(
  val subject: String?,
  val body: String?,
  val sender: String?,
  val shortText: String? = null,
  val expandedText: String? = null,
  val titleBig: String? = null,
  val textLines: List<String> = emptyList(),
  val messages: List<NotificationMessage> = emptyList(),
  val historicMessages: List<NotificationMessage> = emptyList(),
  val subText: String? = null,
  val summaryText: String? = null,
  val infoText: String? = null,
  val conversationTitle: String? = null,
  val senders: List<String> = emptyList(),
)

internal object NotificationEnvelopeFactory {
  // The upload envelope keeps the fields and bounds the hosted API has always received. The archive
  // content record holds every field whole; only uploads are shortened.
  private const val MAX_SUBJECT_LENGTH = 4096
  private const val MAX_BODY_LENGTH = 4096
  private const val MAX_SENDER_LENGTH = 1024

  /**
   * The app's group key without Android's system override group key.
   *
   * Matches StatusBarNotification.groupKey() string for string when no override is set, including
   * the priority fallback before API 26 when only a sort key is present. A system override can be
   * set after capture when a notification is regrouped, so identity uses the app's own grouping and
   * stays stable across that change.
   */
  internal fun appGroupKey(notification: StatusBarNotification): String =
    appGroupKey(notification, Build.VERSION.SDK_INT)

  internal fun appGroupKey(notification: StatusBarNotification, apiLevel: Int): String {
    val posted = notification.notification
    val group = posted.group
    val sortKey = posted.sortKey
    if (group == null && sortKey == null) return notification.key
    @Suppress("DEPRECATION")
    val prefix = notification.userId.toString() + "|" + notification.packageName + "|"
    if (group != null) return prefix + "g:" + group
    return if (apiLevel >= Build.VERSION_CODES.O) {
      prefix + "c:" + posted.channelId
    } else {
      @Suppress("DEPRECATION") prefix + "p:" + posted.priority
    }
  }

  /** The capture identity for one posted notification, over every stored text field. */
  fun envelopeId(notification: StatusBarNotification): String {
    val view = view(notification.notification)
    val ongoing = isOngoingOrProgress(notification.notification)
    val flags = notification.notification.flags
    val groupSummary = flags and Notification.FLAG_GROUP_SUMMARY != 0
    val groupKey = appGroupKey(notification)
    return envelopeId(
      packageName = notification.packageName,
      key = notification.key,
      view = view,
      postTime = if (ongoing) null else notification.postTime,
      ongoing = ongoing,
      groupKey = groupKey,
      groupSummary = groupSummary,
    )
  }

  /**
   * Backwards-compatible identity helper for callers and tests that supply only the visible fields.
   *
   * Production capture uses the full [NotificationView] and post time. Passing no post time keeps
   * the historical behaviour of treating an unchanged notification as one observation.
   */
  fun envelopeId(
    packageName: String,
    key: String,
    subject: String?,
    body: String?,
    sender: String? = null,
    postTime: Long? = null,
    ongoing: Boolean = false,
    groupKey: String? = null,
    groupSummary: Boolean = false,
  ): String =
    envelopeId(
      packageName = packageName,
      key = key,
      view = NotificationView(subject = subject, body = body, sender = sender),
      postTime = postTime,
      ongoing = ongoing,
      groupKey = groupKey,
      groupSummary = groupSummary,
    )

  /**
   * Identity covers the posting slot and every stored text field.
   *
   * Android reuses one notification key while rewriting a notification in place, so the slot is
   * package plus key. A new posting gets a new post time and is stored as a new arrival even when
   * its text matches an earlier one; a reconnect sweep that re-reads the same posting reproduces
   * the same identity and adds nothing. Ongoing and progress notifications are the exception:
   * downloads and media players repost constantly, so post time is left out and the notification is
   * stored again only when its text changes.
   */
  fun envelopeId(
    packageName: String,
    key: String,
    view: NotificationView,
    postTime: Long?,
    ongoing: Boolean,
    groupKey: String?,
    groupSummary: Boolean,
  ): String {
    val digest = MessageDigest.getInstance("SHA-256")
    digestField(digest, "package", packageName)
    digestField(digest, "key", key)
    digestField(digest, "postTime", if (ongoing) null else postTime?.toString())
    digestField(digest, "ongoing", ongoing.toString())
    digestField(digest, "groupKey", groupKey)
    digestField(digest, "groupSummary", groupSummary.toString())
    digestField(digest, "subject", view.subject)
    digestField(digest, "body", view.body)
    digestField(digest, "shortText", view.shortText)
    digestField(digest, "expandedText", view.expandedText)
    digestField(digest, "titleBig", view.titleBig)
    digestField(digest, "subText", view.subText)
    digestField(digest, "summaryText", view.summaryText)
    digestField(digest, "infoText", view.infoText)
    digestField(digest, "conversationTitle", view.conversationTitle)
    digestField(digest, "sender", view.sender)
    digestField(digest, "textLines", view.textLines.size.toString())
    view.textLines.forEach { digestField(digest, "line", it) }
    digestField(digest, "messages", view.messages.size.toString())
    view.messages.forEach { digestMessage(digest, it) }
    digestField(digest, "historicMessages", view.historicMessages.size.toString())
    view.historicMessages.forEach { digestMessage(digest, it) }
    digestField(digest, "senders", view.senders.size.toString())
    view.senders.forEach { digestField(digest, "senderList", it) }
    val fingerprint = digest.digest().joinToString("") { byte -> "%02x".format(byte) }
    val sourceIdentity = "$packageName\u0000$key\u0000$fingerprint"
    return UUID.nameUUIDFromBytes(sourceIdentity.toByteArray(StandardCharsets.UTF_8)).toString()
  }

  private fun digestMessage(digest: MessageDigest, message: NotificationMessage) {
    digestField(digest, "messageSender", message.sender)
    digestField(digest, "messageText", message.text)
    digestField(digest, "messageTime", message.timestamp?.toString())
  }

  private fun digestField(digest: MessageDigest, name: String, value: String?) {
    val bytes = value.orEmpty().toByteArray(StandardCharsets.UTF_8)
    digest.update(name.toByteArray(StandardCharsets.UTF_8))
    digest.update(0.toByte())
    digest.update(bytes.size.toString().toByteArray(StandardCharsets.US_ASCII))
    digest.update(0.toByte())
    digest.update(bytes)
    digest.update(0.toByte())
  }

  /**
   * Whether this notification is ongoing or actually shows progress.
   *
   * These repost themselves constantly. Their identity stays stable while their text is unchanged
   * so the archive does not fill with progress ticks; any change to the text is a new capture.
   *
   * Android's notification builders always populate the progress extras, with zero max and
   * indeterminate false on an ordinary notification, so their presence alone means nothing. A
   * notification counts as progress only when it carries a real bar (max above zero), is
   * indeterminate, or is categorized as progress.
   */
  fun isOngoingOrProgress(notification: Notification): Boolean {
    if (notification.flags and Notification.FLAG_ONGOING_EVENT != 0) return true
    if (notification.category == Notification.CATEGORY_PROGRESS) return true
    val extras = notification.extras
    if (extras.getInt(Notification.EXTRA_PROGRESS_MAX, 0) > 0) return true
    return extras.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE, false)
  }

  /**
   * The sender Android itself identified, or nothing.
   *
   * `MessagingStyle` carries a structured sender per message, which is a value the posting
   * application decided rather than text this adapter guessed at. The notification title is
   * deliberately not used: it is the headline for every notification, not a sender, and reporting it
   * as one would put undecided free text into the fact model that ADR-0010 keeps out.
   */
  @Suppress("DEPRECATION")
  private fun structuredSender(extras: Bundle, messages: List<NotificationMessage>): String? {
    val latest = rawMessages(extras, Notification.EXTRA_MESSAGES).lastOrNull()
    if (latest != null) {
      val fromPerson =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          latest.getParcelable<Person>("sender_person")?.name?.toString()
        } else {
          null
        }
      val sender = fromPerson ?: latest.getCharSequence("sender")?.toString()
      RepeatKey.realSender(sender)?.let { return it }
    }
    // Android's EXTRA_MESSAGING_PERSON is the phone owner, not a message author, so it is never a
    // sender fallback (ADR-0026 / TC-15). No message author means no sender.
    return null
  }

  @Suppress("DEPRECATION")
  private fun rawMessages(extras: Bundle, key: String): List<Bundle> {
    val raw = extras.get(key) ?: return emptyList()
    val items: List<Any?> =
      when (raw) {
        is Array<*> -> raw.toList()
        is Iterable<*> -> raw.toList()
        else -> emptyList<Any?>()
      }
    return items.filterIsInstance<Bundle>()
  }

  private fun messages(extras: Bundle, key: String): List<NotificationMessage> {
    return rawMessages(extras, key).mapNotNull { item ->
      @Suppress("DEPRECATION")
      val senderPerson =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          item.getParcelable<Person>("sender_person")
        } else {
          null
        }
      val sender =
        senderPerson?.name?.toString() ?: item.getCharSequence("sender")?.toString()
      val text = item.getCharSequence("text")?.toString()
      val timestamp =
        if (item.containsKey("time") && item.get("time") is Number) item.getLong("time") else null
      if (sender == null && text == null && timestamp == null) null
      else NotificationMessage(sender, text, timestamp)
    }
  }

  private fun textLines(extras: Bundle, key: String): List<String> {
    val raw = extras.get(key) ?: return emptyList()
    val values: List<Any?> =
      when (raw) {
        is Array<*> -> raw.toList()
        is Iterable<*> -> raw.toList()
        is CharSequence -> listOf(raw)
        else -> emptyList<Any?>()
      }
    return values.mapNotNull { it?.toString() }.filter { it.isNotEmpty() }
  }

  /**
   * Every visible text field Android supplied, whole.
   *
   * `subject` is the title and `body` is the expanded text when present, otherwise the short text;
   * both are kept in full with no shortening. The remaining fields stay separate on the view so
   * identity covers each distinct field and the device record can preserve them all.
   */
  fun view(notification: Notification): NotificationView {
    val extras = notification.extras
    val subject = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
    val shortText = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()
    val expandedText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
    val currentMessages = messages(extras, Notification.EXTRA_MESSAGES)
    val historicMessages = messages(extras, Notification.EXTRA_HISTORIC_MESSAGES)
    val sender = structuredSender(extras, currentMessages)
    val senders = buildList {
      currentMessages.forEach { message ->
        RepeatKey.realSender(message.sender)?.takeIf { it !in this }?.let { add(it) }
      }
      historicMessages.forEach { message ->
        RepeatKey.realSender(message.sender)?.takeIf { it !in this }?.let { add(it) }
      }
      sender?.takeIf { it !in this }?.let { add(it) }
    }
    return NotificationView(
      subject = subject,
      body = expandedText ?: shortText,
      sender = sender,
      shortText = shortText,
      expandedText = expandedText,
      titleBig = extras.getCharSequence(Notification.EXTRA_TITLE_BIG)?.toString(),
      textLines = textLines(extras, Notification.EXTRA_TEXT_LINES),
      messages = currentMessages,
      historicMessages = historicMessages,
      subText = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString(),
      summaryText = extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT)?.toString(),
      infoText = extras.getCharSequence(Notification.EXTRA_INFO_TEXT)?.toString(),
      conversationTitle = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)?.toString(),
      senders = senders,
    )
  }

  fun create(notification: StatusBarNotification, capturedAt: Long): CapturedNotification {
    val visible = view(notification.notification)
    val ongoing = isOngoingOrProgress(notification.notification)
    val groupSummary = notification.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0
    val groupKey = appGroupKey(notification)
    val id = envelopeId(
      packageName = notification.packageName,
      key = notification.key,
      view = visible,
      postTime = if (ongoing) null else notification.postTime,
      ongoing = ongoing,
      groupKey = groupKey,
      groupSummary = groupSummary,
    )

    // The uploaded envelope keeps today's fields and length limits exactly. Everything else lives
    // only in the encrypted device record below.
    val uploadSubject = visible.subject?.take(MAX_SUBJECT_LENGTH)
    val uploadBody = visible.shortText?.take(MAX_BODY_LENGTH)
    val uploadSender = visible.sender?.take(MAX_SENDER_LENGTH)
    val attributes = JSONObject()
    if (uploadSender != null) attributes.put("sender", uploadSender)
    val source = JSONObject()
      .put("kind", "notification")
      .put("externalId", id)
      .put("applicationId", notification.packageName)
    val envelope = JSONObject()
      .put("schemaVersion", 1)
      .put("id", id)
      .put("occurredAt", Instant.ofEpochMilli(notification.postTime).toString())
      .put("capturedAt", Instant.ofEpochMilli(capturedAt).toString())
      .put("source", source)
      .put("attributes", attributes)
    if (!uploadSubject.isNullOrBlank()) envelope.put("subject", uploadSubject)
    if (!uploadBody.isNullOrBlank()) envelope.put("body", uploadBody)

    val content = fullContentRecord(notification, visible, capturedAt, ongoing, groupSummary)
    return CapturedNotification(
      envelopeId = id,
      capturedAt = capturedAt,
      json = envelope.toString(),
      content = content.toString(),
      groupKey = groupKey,
      groupSummary = groupSummary,
      ongoing = ongoing,
    )
  }

  private fun fullContentRecord(
    notification: StatusBarNotification,
    visible: NotificationView,
    capturedAt: Long,
    ongoing: Boolean,
    groupSummary: Boolean,
  ): JSONObject {
    val content = JSONObject()
    val resolvedGroupKey = appGroupKey(notification)
    putText(content, "subject", visible.subject)
    putText(content, "body", visible.body)
    putText(content, "shortText", visible.shortText)
    putText(content, "expandedText", visible.expandedText)
    putText(content, "titleBig", visible.titleBig)
    putText(content, "subText", visible.subText)
    putText(content, "summaryText", visible.summaryText)
    putText(content, "infoText", visible.infoText)
    putText(content, "conversationTitle", visible.conversationTitle)
    putText(content, "sender", visible.sender)
    if (visible.textLines.isNotEmpty()) {
      content.put("textLines", JSONArray(visible.textLines))
    }
    if (visible.messages.isNotEmpty()) {
      content.put("messages", messagesJson(visible.messages))
    }
    if (visible.historicMessages.isNotEmpty()) {
      content.put("historicMessages", messagesJson(visible.historicMessages))
    }
    if (visible.senders.isNotEmpty()) {
      content.put("senders", JSONArray(visible.senders))
    }
    content.put("applicationId", notification.packageName)
    content.put("notificationKey", notification.key)
    if (resolvedGroupKey != null) content.put("groupKey", resolvedGroupKey)
    content.put("groupSummary", groupSummary)
    content.put("postTime", notification.postTime)
    content.put("capturedAt", capturedAt)
    content.put("sourceKind", "notification")
    content.put("ongoing", ongoing)
    return content
  }

  private fun messagesJson(messages: List<NotificationMessage>): JSONArray {
    val array = JSONArray()
    for (message in messages) {
      val item = JSONObject()
      putText(item, "sender", message.sender)
      putText(item, "text", message.text)
      if (message.timestamp != null) item.put("time", message.timestamp)
      array.put(item)
    }
    return array
  }

  private fun putText(target: JSONObject, key: String, value: String?) {
    if (value != null && value.isNotEmpty()) target.put(key, value)
  }
}
