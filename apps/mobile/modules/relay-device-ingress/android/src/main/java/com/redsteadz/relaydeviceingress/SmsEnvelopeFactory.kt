package com.redsteadz.relaydeviceingress

import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.UUID
import org.json.JSONObject

internal data class SmsProviderMessage(
  val providerId: Long,
  val sender: String,
  val body: String,
  val occurredAt: Long
)

internal object SmsEnvelopeFactory {
  private const val MAX_UPLOAD_BODY_LENGTH = 32_768
  private const val MAX_UPLOAD_SENDER_LENGTH = 1024

  fun create(
    message: SmsProviderMessage,
    sourceAccountId: String,
    capturedAt: Long
  ): CapturedNotification {
    // The provider row ID is stable on this device. Installation scope prevents two devices with
    // the same row number from producing the same Relay envelope ID.
    val sourceIdentity = "sms\u0000$sourceAccountId\u0000${message.providerId}"
    val id = UUID.nameUUIDFromBytes(sourceIdentity.toByteArray(StandardCharsets.UTF_8)).toString()
    val source = JSONObject()
      .put("kind", "sms")
      .put("externalId", message.providerId.toString())
      .put("accountId", sourceAccountId)
    val envelope = JSONObject()
      .put("schemaVersion", 1)
      .put("id", id)
      .put("occurredAt", Instant.ofEpochMilli(message.occurredAt.coerceAtLeast(0)).toString())
      .put("capturedAt", Instant.ofEpochMilli(capturedAt).toString())
      .put("source", source)
      .put("attributes", JSONObject())
    // The upload envelope keeps today's bounds; the encrypted device record below keeps it whole.
    if (message.sender.isNotBlank()) {
      envelope.put("sender", message.sender.take(MAX_UPLOAD_SENDER_LENGTH))
    }
    if (message.body.isNotBlank()) {
      envelope.put("body", message.body.take(MAX_UPLOAD_BODY_LENGTH))
    }
    val content = JSONObject()
    if (message.sender.isNotBlank()) content.put("sender", message.sender)
    if (message.body.isNotBlank()) content.put("body", message.body)
    content.put("providerId", message.providerId)
    content.put("occurredAt", Instant.ofEpochMilli(message.occurredAt.coerceAtLeast(0)).toString())
    content.put("capturedAt", Instant.ofEpochMilli(capturedAt).toString())
    content.put("accountId", sourceAccountId)
    content.put("sourceKind", "sms")
    return CapturedNotification(id, capturedAt, envelope.toString(), content.toString())
  }
}
