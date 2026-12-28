package com.redsteadz.relaydeviceingress

import android.content.Context
import android.provider.BaseColumns
import android.provider.Telephony

internal object SmsInboxSynchronizer {
  private val projection = arrayOf(
    BaseColumns._ID,
    Telephony.Sms.ADDRESS,
    Telephony.Sms.BODY,
    Telephony.Sms.DATE
  )

  fun sync(context: Context, tenantId: String): Int = synchronized(NotificationCaptureStateLock) {
    syncLocked(context, tenantId)
  }

  private fun syncLocked(context: Context, tenantId: String): Int {
    val applicationContext = context.applicationContext
    val settings = SmsCaptureSettings(applicationContext)
    if (!SmsPermissions.areDeclared(applicationContext) || !SmsPermissions.areGranted(applicationContext)) {
      settings.pauseForPermissionLoss()
      return 0
    }
    val configuration = settings.read() ?: return 0
    if (configuration.tenantId != tenantId || configuration.paused) return 0

    val query = SmsInboxCursor.query(configuration.lastProviderId)
    var captured = 0
    var lastProcessed = configuration.lastProviderId

    try {
      applicationContext.contentResolver.query(
        Telephony.Sms.Inbox.CONTENT_URI,
        projection,
        query.selection,
        query.selectionArgs,
        query.sortOrder
      )?.use { cursor ->
        val idColumn = cursor.getColumnIndexOrThrow(BaseColumns._ID)
        val senderColumn = cursor.getColumnIndexOrThrow(Telephony.Sms.ADDRESS)
        val bodyColumn = cursor.getColumnIndexOrThrow(Telephony.Sms.BODY)
        val dateColumn = cursor.getColumnIndexOrThrow(Telephony.Sms.DATE)
        CaptureQueueStore(applicationContext).use { queue ->
          while (true) {
            if (!SmsPermissions.areGranted(applicationContext)) {
              settings.pauseForPermissionLoss()
              break
            }
            val current = settings.read()
            if (current == null || current.tenantId != tenantId || current.paused) break
            if (!cursor.moveToNext()) break
            val providerId = cursor.getLong(idColumn)
            val sender = cursor.getString(senderColumn).orEmpty()
            if (SmsSender.normalize(sender, current.countryIso) in current.allowedSenders) {
              val message = SmsProviderMessage(
                providerId = providerId,
                sender = sender,
                body = cursor.getString(bodyColumn).orEmpty(),
                occurredAt = cursor.getLong(dateColumn)
              )
              val capture = SmsEnvelopeFactory.create(
                message,
                current.sourceAccountId,
                System.currentTimeMillis()
              )
              try {
                // The archive is the save; a failure here leaves the cursor before this row so it
                // is retried when space or the database is available again.
                queue.archiveCapture(
                  tenantId,
                  capture.envelopeId,
                  "sms",
                  capture.capturedAt,
                  capture.json,
                  capture.content
                )
                if (!queue.archivedCopyReadable(tenantId, capture.envelopeId)) {
                  throw IllegalStateException("sms_archive_readback_failed")
                }
              } catch (error: RuntimeException) {
                SmsDebugDiagnostics.failure("sms archive write failed", error)
                lastProcessed = SmsInboxCursor.afterRow(
                  lastProcessed,
                  providerId,
                  completed = false
                )
                break
              }
              captured += 1
              try {
                queue.enqueue(
                  tenantId,
                  capture.envelopeId,
                  "sms",
                  capture.capturedAt,
                  capture.json
                )
              } catch (error: RuntimeException) {
                // The message is already archived; a full or failing upload queue is logged and
                // does not stop the cursor from moving past a safely saved row.
                SmsDebugDiagnostics.failure("sms queue enqueue failed after archive commit", error)
              }
            }
            // Archive-failure exits above before this cursor update, so that row is retried later.
            lastProcessed = SmsInboxCursor.afterRow(lastProcessed, providerId, completed = true)
          }
        }
      }
    } catch (_: SecurityException) {
      settings.pauseForPermissionLoss()
    }

    settings.updateLastProviderId(tenantId, lastProcessed)
    return captured
  }
}
