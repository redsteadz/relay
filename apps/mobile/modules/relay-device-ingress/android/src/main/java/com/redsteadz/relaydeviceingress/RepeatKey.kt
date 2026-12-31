package com.redsteadz.relaydeviceingress

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import org.json.JSONObject

/**
 * The opaque grouping key for identical complete archive rows.
 *
 * ADR-0026: a versioned HMAC over the app (or SMS), the display title source (group name, else
 * sender, else headline) and the whole stored message text. It is device-wide under the Keystore
 * HMAC key and stores no plaintext; the read path adds the local calendar day and evaluator filters.
 * Any failure is the caller's to catch: a missing key or malformed legacy JSON leaves the row
 * ungrouped and must never block saving a capture.
 */
internal object RepeatKey {
  const val VERSION = "v1"
  private const val ALIAS = "relay.repeat.v1"
  private val MESSAGE_COUNT_SUFFIX = Regex("""(?i)\s*\(\s*\d+\s+messages?\s*\)\s*$""")

  /** Removes a trailing platform message count such as "(3 messages)" from a group title. */
  fun stripMessageCount(raw: String?): String =
    raw.orEmpty().trim().replace(MESSAGE_COUNT_SUFFIX, "").trim()

  /** The owner's own reply marker Android's messaging fallback produced, never a real author. */
  fun isOwnSender(raw: String?): Boolean = raw?.trim().equals("you", ignoreCase = true)

  fun realSender(raw: String?): String? {
    val value = raw?.trim().orEmpty()
    return if (value.isEmpty() || isOwnSender(value)) null else value
  }

  fun compute(envelopeJson: String, contentJson: String, sourceKind: String): String? {
    val envelope = JSONObject(envelopeJson)
    val content = JSONObject(contentJson)
    val app = resolveApp(envelope, content, sourceKind) ?: return null
    val conversationTitle =
      stripMessageCount(content.optString("conversationTitle")).takeIf { it.isNotEmpty() }
        ?: stripMessageCount(envelope.optString("conversationTitle")).takeIf { it.isNotEmpty() }
    val sender =
      realSender(content.optString("sender"))
        ?: realSender(envelope.optString("sender"))
        ?: realSender(envelope.optJSONObject("attributes")?.optString("sender"))
    val headlineRaw =
      content.optString("subject").takeIf { it.isNotBlank() } ?: envelope.optString("subject")
    val headline = stripMessageCount(headlineRaw).takeIf { it.isNotEmpty() }
    val title = conversationTitle ?: sender ?: headline ?: ""
    val text = fullText(content, envelope)
    val payload = buildString {
      append(VERSION)
      append('\u0000').append(app.length).append(':').append(app)
      append('\u0000').append(title.length).append(':').append(title)
      append('\u0000').append(text.length).append(':').append(text)
    }
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(hmacKey())
    val digest = mac.doFinal(payload.toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
  }

  private fun resolveApp(
    envelope: JSONObject,
    content: JSONObject,
    sourceKind: String
  ): String? {
    val envelopeSource = envelope.optJSONObject("source")
    val kind =
      content.optString("sourceKind").takeIf { it.isNotBlank() }
        ?: sourceKind.takeIf { it.isNotBlank() }
        ?: envelopeSource?.optString("kind").orEmpty()
    if (kind == "sms") return "sms"
    val packageName =
      content.optString("applicationId").takeIf { it.isNotBlank() }
        ?: envelopeSource?.optString("applicationId")?.takeIf { it.isNotBlank() }
        ?: envelope.optString("applicationId").takeIf { it.isNotBlank() }
    return packageName
  }

  /** The newest message text Android kept in the structured conversation, when present. */
  private fun newestMessageText(content: JSONObject): String? {
    val messages = content.optJSONArray("messages") ?: return null
    if (messages.length() == 0) return null
    val newest = messages.optJSONObject(messages.length() - 1) ?: return null
    return newest.optString("text").takeIf { it.isNotEmpty() }
  }

  /**
   * The stored body, extended to the newest chat message when Android capped the short text.
   *
   * Android stops EXTRA_TEXT at 1,024 UTF-16 units, so a long chat body is a strict prefix of the
   * full newest message in `messages`. Use the full message then, in both the read and the key so
   * two long chats sharing the same opening do not group as identical.
   */
  fun bodyText(content: JSONObject, fallback: String): String {
    val body =
      sequenceOf("body", "expandedText", "shortText")
        .map { content.optString(it) }
        .firstOrNull { it.isNotEmpty() }
        ?: fallback
    val newest = newestMessageText(content) ?: return body
    return if (body.isNotEmpty() && newest.length > body.length && newest.startsWith(body)) {
      newest
    } else {
      body
    }
  }

  private fun fullText(content: JSONObject, envelope: JSONObject): String =
    bodyText(content, envelope.optString("body"))

  @Synchronized
  private fun hmacKey(): SecretKey {
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (keyStore.getKey(ALIAS, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
        .setKeySize(256)
        .build()
    )
    return generator.generateKey()
  }
}
