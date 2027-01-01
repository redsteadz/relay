package com.redsteadz.relaydeviceingress

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteBlobTooBigException
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject

internal const val CAPTURE_MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000

/**
 * Legacy capture_content bound constants, kept while old tables are migrated.
 *
 * The permanent archive in capture_archive is the source of truth for message text. These limits
 * only describe the old copy and the tests that still check them.
 */
internal const val CAPTURE_CONTENT_MAX_AGE_MS = 30L * 24 * 60 * 60 * 1000
internal const val CAPTURE_CONTENT_MAX_ITEMS = 2000
internal const val CAPTURE_CONTENT_MAX_BYTES = 4 * 1024 * 1024
internal const val CAPTURE_MAX_BYTES = 2 * 1024 * 1024

/**
 * The permanent archive states a row can be read in.
 *
 * COMPLETE: both the upload envelope and the retained content decrypted.
 * INCOMPLETE: one of them is missing (legacy queue-only or content-only row).
 * DERIVED_ONLY: a derived local row with no original text left to read.
 * UNREADABLE: the row is present but decryption or parsing failed; it is never deleted.
 * TOO_LARGE: the row is saved intact but too large to display safely; it is not damaged.
 */
internal const val ARCHIVE_COMPLETE = "complete"
internal const val ARCHIVE_INCOMPLETE = "incomplete"
internal const val ARCHIVE_DERIVED_ONLY = "derived-only"
internal const val ARCHIVE_UNREADABLE = "unreadable"
internal const val ARCHIVE_TOO_LARGE = "too-large"

/**
 * Rows above this plaintext size are reported as too-large instead of decrypted into a page.
 *
 * Android's SQLite CursorWindow is 2 MiB and one oversized row would otherwise fail the whole page.
 * The row stays intact and can be exported or inspected later; this is only the list read boundary.
 */
internal const val ARCHIVE_READ_MAX_BYTES = 1_500_000

private val ARCHIVE_QUIET_SQL = """
  EXISTS (
    SELECT 1 FROM silence_outcome_history history
    WHERE history.tenant_id = capture_archive.tenant_id
      AND history.envelope_id = capture_archive.envelope_id
      AND history.decision IN ('dismissed', 'snoozed')
  )
""".trimIndent()

/**
 * How many queued uploads one pass reads and decrypts.
 *
 * The queue is loaded in batches so a large backlog cannot stall the caller or decryption pass;
 * acknowledged rows leave the queue, so the next pass picks up the next batch.
 */
internal const val CAPTURE_QUEUE_PASS_LIMIT = 50

/**
 * How many quiet decisions one review read returns.
 *
 * The permanent history in silence_outcome_history is never expired or trimmed; this is only the
 * page size the review reader bounds itself to.
 */
internal const val SILENCE_OUTCOME_MAX_ITEMS = 1000

/**
 * The verdict that is not final, and how many of them one pass considers.
 *
 * `MAX_PENDING` is the scan window, not a model-call budget. Everything in it that is no longer on
 * screen is closed as `no-longer-posted` without asking anything, so the window has to be wide
 * enough to clear a backlog faster than it accumulates -- an unscoped rule makes every captured
 * notification a candidate, so candidates arrive as fast as notifications do.
 *
 * What actually bounds the model calls is the shade: only a still-posted candidate is worth asking
 * about, and a device holds a few dozen of those at most.
 */
internal const val PENDING_SILENCE_DECISION = "awaiting-model"
internal const val SILENCE_OUTCOME_MAX_PENDING = 96

internal class CaptureQueueStore(context: Context) :
  SQLiteOpenHelper(context, "relay-capture.db", null, 7) {
  private val crypto = CaptureQueueCrypto()

  /**
   * Opens the database and applies any pending migration, including the permanent archive copy.
   *
   * Called explicitly during capture preparation so a launch always finishes the one-time copy
   * before capture or quieting can run, and an ENOSPC failure is reported instead of surfacing only
   * on the first capture.
   */
  fun ensureMigrated() {
    writableDatabase
  }

  /**
   * Lets a statement wait briefly when another helper connection holds the file lock.
   *
   * The listener and the background job each open their own helper for a capture or sweep, so a
   * read in the module's long-lived helper can meet a short write transaction from another
   * connection. Without a busy timeout SQLite rejects that read immediately.
   */
  override fun onConfigure(db: SQLiteDatabase) {
    super.onConfigure(db)
    db.rawQuery("PRAGMA busy_timeout = 5000", emptyArray()).use { it.moveToFirst() }
  }

  override fun onCreate(db: SQLiteDatabase) {
    db.execSQL("""
      CREATE TABLE capture_queue (
        tenant_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('notification','sms')),
        captured_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        byte_count INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL CHECK(state IN ('pending','failed')),
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        PRIMARY KEY (tenant_id, envelope_id)
      )
    """.trimIndent())
    db.execSQL("CREATE INDEX capture_ready ON capture_queue(tenant_id, state, captured_at)")
    createContentTable(db)
    createSilenceOutcomeTable(db)
    createArchiveTables(db)
  }

  /**
   * The permanent archive of every captured message.
   *
   * It holds the same encrypted envelope and retained content as the upload queue and legacy
   * capture_content, but under its own primary key and with no expires_at, no count cap and no
   * delete path. Encryption stays under the tenant's Keystore key, so the archive is unreadable
   * without the device. Both blobs are nullable because a legacy row can have lost one of them
   * (queue-only or content-only) and is kept marked incomplete rather than dropped.
   */
  private fun createArchiveTables(db: SQLiteDatabase) {
    db.execSQL("""
      CREATE TABLE IF NOT EXISTS capture_archive (
        tenant_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('notification','sms','unknown')),
        captured_at INTEGER NOT NULL,
        byte_count INTEGER NOT NULL DEFAULT 0,
        envelope_nonce BLOB,
        envelope_ciphertext BLOB,
        content_nonce BLOB,
        content_ciphertext BLOB,
        completeness TEXT NOT NULL DEFAULT 'complete'
          CHECK(completeness IN ('complete','incomplete','derived-only')),
        group_key TEXT,
        group_summary INTEGER NOT NULL DEFAULT 0,
        repeat_key TEXT,
        PRIMARY KEY (tenant_id, envelope_id)
      )
    """.trimIndent())
    db.execSQL(
      "CREATE INDEX IF NOT EXISTS capture_archive_recent " +
        "ON capture_archive(tenant_id, captured_at DESC, envelope_id DESC)"
    )
    db.execSQL(
      "CREATE INDEX IF NOT EXISTS capture_archive_captured " +
        "ON capture_archive(captured_at DESC, envelope_id DESC)"
    )
    db.execSQL(
      "CREATE INDEX IF NOT EXISTS capture_archive_group " +
        "ON capture_archive(tenant_id, group_key, group_summary)"
    )
    db.execSQL(
      "CREATE INDEX IF NOT EXISTS capture_archive_repeat " +
        "ON capture_archive(repeat_key, captured_at)"
    )
    db.execSQL("""
      CREATE TABLE IF NOT EXISTS silence_outcome_history (
        tenant_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        application_id TEXT NOT NULL,
        filter_rule_id TEXT,
        decision TEXT NOT NULL,
        decided_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, envelope_id)
      )
    """.trimIndent())
    db.execSQL(
      "CREATE INDEX IF NOT EXISTS silence_outcome_history_recent " +
        "ON silence_outcome_history(tenant_id, decided_at DESC)"
    )
  }

  /**
   * What Relay decided about notifications from applications its rules name.
   *
   * Not encrypted, and deliberately holds nothing that would need to be. A row is an application id,
   * a rule id, a capture identity, and a verdict -- no title, no text, no sender. The application
   * allowlist it is scoped to is already stored in plaintext preferences, so this adds no category of
   * data to the device that was not already there, and the ledger is never uploaded.
   *
   * Keyed by capture identity, derived by the same function that builds the capture, so a verdict
   * can be reviewed against an item a person recognises. A re-decision of one notification replaces
   * its row; an edited notification has a different identity and becomes its own observation,
   * exactly as it does in the queue.
   */
  private fun createSilenceOutcomeTable(db: SQLiteDatabase) {
    db.execSQL("""
      CREATE TABLE IF NOT EXISTS silence_outcome (
        tenant_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        application_id TEXT NOT NULL,
        filter_rule_id TEXT,
        decision TEXT NOT NULL,
        decided_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, envelope_id)
      )
    """.trimIndent())
    db.execSQL(
      "CREATE INDEX IF NOT EXISTS silence_outcome_recent ON silence_outcome(tenant_id, decided_at DESC)"
    )
  }

  private fun createContentTable(db: SQLiteDatabase) {
    db.execSQL("""
      CREATE TABLE IF NOT EXISTS capture_content (
        tenant_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        captured_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        byte_count INTEGER NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        PRIMARY KEY (tenant_id, envelope_id)
      )
    """.trimIndent())
  }

  override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
    if (oldVersion < 2) {
      // Every v1 row was produced by the notification adapter.
      db.execSQL("ALTER TABLE capture_queue ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'notification'")
    }
    if (oldVersion < 3) createContentTable(db)
    if (oldVersion < 4) createSilenceOutcomeTable(db)
    if (oldVersion < 5) {
      createArchiveTables(db)
      migrateLegacyRows(db)
    }
    if (oldVersion >= 5 && oldVersion < 6) {
      db.execSQL("ALTER TABLE capture_archive ADD COLUMN group_key TEXT")
      db.execSQL("ALTER TABLE capture_archive ADD COLUMN group_summary INTEGER NOT NULL DEFAULT 0")
      db.execSQL(
        "CREATE INDEX IF NOT EXISTS capture_archive_group " +
          "ON capture_archive(tenant_id, group_key, group_summary)"
      )
    }
    if (oldVersion >= 5 && oldVersion < 7) {
      db.execSQL("ALTER TABLE capture_archive ADD COLUMN repeat_key TEXT")
    }
    if (oldVersion < 7) {
      db.execSQL(
        "CREATE INDEX IF NOT EXISTS capture_archive_repeat " +
          "ON capture_archive(repeat_key, captured_at)"
      )
    }
  }

  /**
   * Copies every old queue, content and quiet-outcome row into the permanent tables.
   *
   * SQL only and inside SQLiteOpenHelper's upgrade transaction: no Keystore call, because a row
   * whose key has gone missing must still be copied as ciphertext and marked unreadable on read
   * rather than deleted. INSERT OR IGNORE and the left joins make a re-run after a failed or
   * interrupted upgrade idempotent. Old rows are never touched here.
   */
  private fun migrateLegacyRows(db: SQLiteDatabase) {
    db.execSQL("""
      INSERT OR IGNORE INTO capture_archive
        (tenant_id, envelope_id, source_kind, captured_at, byte_count,
         envelope_nonce, envelope_ciphertext, content_nonce, content_ciphertext, completeness)
      SELECT q.tenant_id, q.envelope_id, q.source_kind, q.captured_at, q.byte_count,
             q.nonce, q.ciphertext, c.nonce, c.ciphertext,
             CASE WHEN c.envelope_id IS NULL THEN '$ARCHIVE_INCOMPLETE' ELSE '$ARCHIVE_COMPLETE' END
      FROM capture_queue q
      LEFT JOIN capture_content c
        ON c.tenant_id = q.tenant_id AND c.envelope_id = q.envelope_id
    """.trimIndent())
    db.execSQL("""
      INSERT OR IGNORE INTO capture_archive
        (tenant_id, envelope_id, source_kind, captured_at, byte_count,
         envelope_nonce, envelope_ciphertext, content_nonce, content_ciphertext, completeness)
      SELECT c.tenant_id, c.envelope_id, 'unknown', c.captured_at, c.byte_count,
             NULL, NULL, c.nonce, c.ciphertext, '$ARCHIVE_INCOMPLETE'
      FROM capture_content c
    """.trimIndent())
    // If a content row arrived after its queue row had already been archived, fill only the empty
    // content columns and leave every existing blob untouched.
    db.execSQL("""
      UPDATE capture_archive
      SET content_nonce = (
            SELECT c.nonce FROM capture_content c
             WHERE c.tenant_id = capture_archive.tenant_id
               AND c.envelope_id = capture_archive.envelope_id
          ),
          content_ciphertext = (
            SELECT c.ciphertext FROM capture_content c
             WHERE c.tenant_id = capture_archive.tenant_id
               AND c.envelope_id = capture_archive.envelope_id
          ),
          byte_count = MAX(
            byte_count,
            COALESCE((
              SELECT c.byte_count FROM capture_content c
               WHERE c.tenant_id = capture_archive.tenant_id
                 AND c.envelope_id = capture_archive.envelope_id
            ), 0)
          ),
          completeness = CASE
            WHEN envelope_ciphertext IS NOT NULL THEN '$ARCHIVE_COMPLETE'
            ELSE '$ARCHIVE_INCOMPLETE'
          END
      WHERE content_ciphertext IS NULL
        AND EXISTS (
          SELECT 1 FROM capture_content c
           WHERE c.tenant_id = capture_archive.tenant_id
             AND c.envelope_id = capture_archive.envelope_id
        )
    """.trimIndent())
    db.execSQL("""
      INSERT OR IGNORE INTO silence_outcome_history
        (tenant_id, envelope_id, application_id, filter_rule_id, decision, decided_at)
      SELECT tenant_id, envelope_id, application_id, filter_rule_id, decision, decided_at
      FROM silence_outcome
    """.trimIndent())
  }

  /**
   * Records one decision about one notification in the permanent quiet history.
   *
   * Written before the notification is acted on, never after. Once a notification is cancelled this
   * row is the only remaining evidence that anything happened to it, so a crash between the two must
   * leave a record of an act that did not happen rather than an act with no record.
   *
   * Nothing trims or expires this table. It is the permanent audit of every quiet decision, whether
   * or not the capture that produced it still exists in the upload queue.
   */
  fun recordSilenceOutcome(
    tenantId: String,
    envelopeId: String,
    applicationId: String,
    filterRuleId: String?,
    decision: String,
    decidedAt: Long
  ) {
    writableDatabase.beginTransaction()
    try {
      val values = ContentValues().apply {
        put("tenant_id", tenantId); put("envelope_id", envelopeId)
        put("application_id", applicationId)
        put("filter_rule_id", filterRuleId)
        put("decision", decision)
        put("decided_at", decidedAt)
      }
      writableDatabase.insertWithOnConflict(
        "silence_outcome_history", null, values, SQLiteDatabase.CONFLICT_REPLACE
      )
      writableDatabase.setTransactionSuccessful()
    } finally {
      writableDatabase.endTransaction()
    }
  }

  /** The decisions a person reviews, newest first. */
  fun silenceOutcomes(tenantId: String, limit: Int): List<Map<String, Any>> {
    val bounded = limit.coerceIn(1, SILENCE_OUTCOME_MAX_ITEMS)
    val result = mutableListOf<Map<String, Any>>()
    readableDatabase.query(
      "silence_outcome_history",
      arrayOf("envelope_id", "application_id", "filter_rule_id", "decision", "decided_at"),
      "tenant_id=?", arrayOf(tenantId), null, null, "decided_at DESC", bounded.toString()
    ).use { cursor ->
      while (cursor.moveToNext()) {
        val row = mutableMapOf<String, Any>(
          "envelopeId" to cursor.getString(0),
          "applicationId" to cursor.getString(1),
          "decision" to cursor.getString(3),
          "decidedAt" to cursor.getLong(4)
        )
        if (!cursor.isNull(2)) row["filterRuleId"] = cursor.getString(2)
        result += row
      }
    }
    return result
  }

  /**
   * The notifications whose rule still owes a model's answer, **newest first**.
   *
   * Newest first because quieting is worth something only while the notification is still on
   * screen. This was oldest-first by analogy with the connection sweep, where arrival order is the
   * point because every capture must eventually be delivered. Here it was exactly backwards: a pass
   * spent its whole budget on the oldest candidates -- the ones most likely already dismissed by
   * hand and impossible to act on -- while the notifications still sitting in the shade waited
   * behind them.
   *
   * `awaiting-model` is the only decision read back here because it is the only one that is not
   * final. Every other row is history.
   */
  fun pendingSilenceOutcomes(tenantId: String, limit: Int): List<Map<String, Any>> {
    val bounded = limit.coerceIn(1, SILENCE_OUTCOME_MAX_PENDING)
    val result = mutableListOf<Map<String, Any>>()
    readableDatabase.query(
      "silence_outcome_history",
      arrayOf("envelope_id", "application_id", "filter_rule_id", "decided_at"),
      "tenant_id=? AND decision=?",
      arrayOf(tenantId, PENDING_SILENCE_DECISION),
      null,
      null,
      "decided_at DESC",
      bounded.toString()
    ).use { cursor ->
      while (cursor.moveToNext()) {
        // A candidate with no rule cannot be resolved against one, and the live path never writes
        // one. Skipped rather than reported, so the pass is not handed a row it cannot finish.
        if (cursor.isNull(2)) continue
        result += mapOf(
          "envelopeId" to cursor.getString(0),
          "applicationId" to cursor.getString(1),
          "filterRuleId" to cursor.getString(2),
          "decidedAt" to cursor.getLong(3)
        )
      }
    }
    return result
  }

  /**
   * One candidate, or nothing.
   *
   * Re-read at the moment of acting rather than trusted from the listing, because the row may have
   * been resolved by another pass, expired, or cleared by a withdrawal in between. Nothing here is a
   * reason to act.
   */
  fun pendingSilenceOutcome(tenantId: String, envelopeId: String): Map<String, Any>? =
    readableDatabase.query(
      "silence_outcome_history",
      arrayOf("application_id", "filter_rule_id"),
      "tenant_id=? AND envelope_id=? AND decision=?",
      arrayOf(tenantId, envelopeId, PENDING_SILENCE_DECISION),
      null,
      null,
      null,
      "1"
    ).use { cursor ->
      if (!cursor.moveToNext() || cursor.isNull(1)) return null
      mapOf("applicationId" to cursor.getString(0), "filterRuleId" to cursor.getString(1))
    }

  /**
   * How much one rule was observed deciding, which is the evidence the enable transition records.
   *
   * `observed` counts every notification from an application the rule names, matched or not, because
   * a window in which a rule matched nothing is as informative as one in which it matched
   * everything. `matched` counts only the decisions the rule produced.
   */
  fun silenceOutcomeCounts(tenantId: String, filterRuleId: String, since: Long): Map<String, Any> {
    val observed = readableDatabase.rawQuery(
      "SELECT COUNT(*) FROM silence_outcome_history WHERE tenant_id=? AND decided_at>=?",
      arrayOf(tenantId, since.toString())
    ).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }
    val matched = readableDatabase.rawQuery(
      "SELECT COUNT(*) FROM silence_outcome_history WHERE tenant_id=? AND decided_at>=? AND filter_rule_id=?",
      arrayOf(tenantId, since.toString(), filterRuleId)
    ).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }
    return mapOf("observed" to observed, "matched" to matched)
  }

  private data class ExistingArchiveRow(
    val sourceKind: String,
    val envelopeNonce: ByteArray?,
    val envelopeCiphertext: ByteArray?,
    val contentNonce: ByteArray?,
    val contentCiphertext: ByteArray?,
    val completeness: String,
    val groupKey: String?,
    val groupSummary: Boolean,
    val repeatKey: String?,
  )

  /**
   * Writes one capture into the permanent archive before anything else touches it.
   *
   * Both the upload envelope and the device record are encrypted under the tenant's Keystore key
   * and stored here with no expiry and no cap. An existing row is never overwritten or shortened; a
   * later call can only fill a missing half (for example a content row for a migrated queue-only
   * capture). A failure throws so the caller keeps the notification and never quiets it.
   */
  fun archiveCapture(
    tenantId: String,
    envelopeId: String,
    sourceKind: String,
    capturedAt: Long,
    envelopeJson: String?,
    contentJson: String?,
    groupKey: String? = null,
    groupSummary: Boolean = false,
  ) {
    require(sourceKind == "notification" || sourceKind == "sms" || sourceKind == "unknown") {
      "capture_source_invalid"
    }
    require(envelopeJson != null || contentJson != null) { "capture_archive_empty" }
    val envelopePlaintext = envelopeJson?.toByteArray(Charsets.UTF_8)
    val contentPlaintext = contentJson?.toByteArray(Charsets.UTF_8)
    val encryptedEnvelope = envelopePlaintext?.let { crypto.encrypt(tenantId, envelopeId, it) }
    val encryptedContent = contentPlaintext?.let { crypto.encrypt(tenantId, envelopeId, it) }
    val totalBytes = (envelopePlaintext?.size ?: 0) + (contentPlaintext?.size ?: 0)
    // Only complete rows group, and a key failure must never block saving a capture.
    val repeatKey =
      if (envelopeJson != null && contentJson != null) {
        runCatching { RepeatKey.compute(envelopeJson, contentJson, sourceKind) }.getOrNull()
      } else {
        null
      }

    writableDatabase.beginTransaction()
    try {
      val existing = writableDatabase.query(
        "capture_archive",
        arrayOf(
          "source_kind", "envelope_nonce", "envelope_ciphertext",
          "content_nonce", "content_ciphertext", "completeness",
          "group_key", "group_summary", "repeat_key"
        ),
        "tenant_id=? AND envelope_id=?",
        arrayOf(tenantId, envelopeId),
        null,
        null,
        null,
        "1"
      ).use { cursor ->
        if (!cursor.moveToFirst()) null
        else ExistingArchiveRow(
          sourceKind = cursor.getString(0),
          envelopeNonce = if (cursor.isNull(1)) null else cursor.getBlob(1),
          envelopeCiphertext = if (cursor.isNull(2)) null else cursor.getBlob(2),
          contentNonce = if (cursor.isNull(3)) null else cursor.getBlob(3),
          contentCiphertext = if (cursor.isNull(4)) null else cursor.getBlob(4),
          completeness = cursor.getString(5),
          groupKey = if (cursor.isNull(6)) null else cursor.getString(6),
          groupSummary = cursor.getInt(7) != 0,
          repeatKey = if (cursor.isNull(8)) null else cursor.getString(8),
        )
      }
      if (existing == null) {
        val values = ContentValues().apply {
          put("tenant_id", tenantId)
          put("envelope_id", envelopeId)
          put("source_kind", sourceKind)
          put("captured_at", capturedAt)
          put("byte_count", totalBytes)
          if (encryptedEnvelope != null) {
            put("envelope_nonce", encryptedEnvelope.nonce)
            put("envelope_ciphertext", encryptedEnvelope.ciphertext)
          }
          if (encryptedContent != null) {
            put("content_nonce", encryptedContent.nonce)
            put("content_ciphertext", encryptedContent.ciphertext)
          }
          put(
            "completeness",
            if (encryptedEnvelope != null && encryptedContent != null) ARCHIVE_COMPLETE
            else ARCHIVE_INCOMPLETE
          )
          if (groupKey != null) put("group_key", groupKey)
          put("group_summary", if (groupSummary) 1 else 0)
          if (repeatKey != null) put("repeat_key", repeatKey)
        }
        writableDatabase.insertWithOnConflict(
          "capture_archive", null, values, SQLiteDatabase.CONFLICT_IGNORE
        )
      } else {
        val hasEnvelope = existing.envelopeNonce != null && existing.envelopeCiphertext != null
        val hasContent = existing.contentNonce != null && existing.contentCiphertext != null
        val fillEnvelope = !hasEnvelope && encryptedEnvelope != null
        val fillContent = !hasContent && encryptedContent != null
        val updateKind = existing.sourceKind == "unknown" && sourceKind != "unknown"
        val updateGroup =
          (groupKey != null && existing.groupKey == null) ||
            (groupSummary && !existing.groupSummary)
        val updateRepeatKey = repeatKey != null && existing.repeatKey == null
        if (fillEnvelope || fillContent || updateKind || updateGroup || updateRepeatKey) {
          val values = ContentValues().apply {
            if (fillEnvelope) {
              put("envelope_nonce", encryptedEnvelope!!.nonce)
              put("envelope_ciphertext", encryptedEnvelope.ciphertext)
            }
            if (fillContent) {
              put("content_nonce", encryptedContent!!.nonce)
              put("content_ciphertext", encryptedContent.ciphertext)
            }
            if (updateKind) put("source_kind", sourceKind)
            if (groupKey != null && existing.groupKey == null) put("group_key", groupKey)
            if (groupSummary) put("group_summary", 1)
            if (updateRepeatKey) put("repeat_key", repeatKey)
            if (totalBytes > 0) put("byte_count", totalBytes)
            if (fillEnvelope || fillContent) {
              val completeness = when {
                (hasEnvelope || fillEnvelope) && (hasContent || fillContent) -> ARCHIVE_COMPLETE
                existing.completeness == ARCHIVE_DERIVED_ONLY && !hasEnvelope && !hasContent ->
                  ARCHIVE_DERIVED_ONLY
                else -> ARCHIVE_INCOMPLETE
              }
              put("completeness", completeness)
            }
          }
          writableDatabase.update(
            "capture_archive", values, "tenant_id=? AND envelope_id=?",
            arrayOf(tenantId, envelopeId)
          )
        }
      }
      writableDatabase.setTransactionSuccessful()
    } finally {
      writableDatabase.endTransaction()
    }
  }

  /**
   * Whether an archived capture can be decrypted and parsed back right now.
   *
   * The archive write is the save only when this is true. A row that cannot be read back is never
   * deleted; it stays for a later retry and prevents a quiet rule from treating existence as proof
   * that a good copy exists.
   */
  fun archivedCopyReadable(tenantId: String, envelopeId: String): Boolean =
    readableDatabase.query(
      "capture_archive",
      arrayOf(
        "envelope_nonce", "envelope_ciphertext", "content_nonce", "content_ciphertext"
      ),
      "tenant_id=? AND envelope_id=?",
      arrayOf(tenantId, envelopeId),
      null,
      null,
      null,
      "1"
    ).use { cursor ->
      if (!cursor.moveToFirst()) return@use false
      if (cursor.isNull(0) || cursor.isNull(1) || cursor.isNull(2) || cursor.isNull(3)) {
        return@use false
      }
      try {
        val envelope = JSONObject(
          crypto.decrypt(
            tenantId, envelopeId, EncryptedCapture(cursor.getBlob(1), cursor.getBlob(0))
          ).toString(Charsets.UTF_8)
        )
        JSONObject(
          crypto.decrypt(
            tenantId, envelopeId, EncryptedCapture(cursor.getBlob(3), cursor.getBlob(2))
          ).toString(Charsets.UTF_8)
        )
        envelope.optString("id", envelopeId) == envelopeId
      } catch (_: Exception) {
        false
      }
    }

  /**
   * Keeps what a capture said in the permanent archive.
   *
   * Kept as the content-only entry point for callers and tests that retain content separately from
   * the queue. It always writes the archive; nothing is expired or trimmed.
   */
  fun retainContent(tenantId: String, envelopeId: String, capturedAt: Long, contentJson: String) {
    archiveCapture(tenantId, envelopeId, "unknown", capturedAt, null, contentJson)
  }

  /**
   * Reads archived content for the given envelopes.
   *
   * An unreadable row stays exactly where it is: a decrypt or parse failure is a state to report
   * later, never a reason to delete the only copy of what was saved. The legacy capture_content
   * table is consulted only when the archive row has no content blob at all.
   */
  fun readContent(tenantId: String, envelopeIds: List<String>): Map<String, String> {
    if (envelopeIds.isEmpty()) return emptyMap()
    val bounded = envelopeIds.distinct()
    val placeholders = bounded.joinToString(",") { "?" }
    val result = mutableMapOf<String, String>()
    readableDatabase.query(
      "capture_archive",
      arrayOf("envelope_id", "content_nonce", "content_ciphertext"),
      "tenant_id=? AND envelope_id IN ($placeholders)",
      (listOf(tenantId) + bounded).toTypedArray(),
      null, null, null
    ).use { cursor ->
      while (cursor.moveToNext()) {
        if (cursor.isNull(1) || cursor.isNull(2)) continue
        val id = cursor.getString(0)
        try {
          result[id] = crypto.decrypt(
            tenantId, id, EncryptedCapture(cursor.getBlob(2), cursor.getBlob(1))
          ).toString(Charsets.UTF_8)
        } catch (_: Exception) {
          // Keep the row; readArchivePage reports it unreadable.
        }
      }
    }
    val missing = bounded.filter { it !in result }
    if (missing.isEmpty()) return result
    val legacyPlaceholders = missing.joinToString(",") { "?" }
    readableDatabase.query(
      "capture_content", arrayOf("envelope_id", "nonce", "ciphertext"),
      "tenant_id=? AND envelope_id IN ($legacyPlaceholders)",
      (listOf(tenantId) + missing).toTypedArray(),
      null, null, null
    ).use { cursor ->
      while (cursor.moveToNext()) {
        val id = cursor.getString(0)
        if (id in result) continue
        try {
          result[id] = crypto.decrypt(
            tenantId, id, EncryptedCapture(cursor.getBlob(2), cursor.getBlob(1))
          ).toString(Charsets.UTF_8)
        } catch (_: Exception) {
          // Keep the legacy row too; never delete on read failure.
        }
      }
    }
    return result
  }

  fun enqueue(
    tenantId: String,
    envelopeId: String,
    sourceKind: String,
    capturedAt: Long,
    envelopeJson: String
  ) {
    require(sourceKind == "notification" || sourceKind == "sms") { "capture_source_invalid" }
    val plaintext = envelopeJson.toByteArray(Charsets.UTF_8)
    require(plaintext.size <= CAPTURE_MAX_BYTES) { "capture_too_large" }
    val encrypted = crypto.encrypt(tenantId, envelopeId, plaintext)
    val now = System.currentTimeMillis()
    val expiresAt = minOf(capturedAt + CAPTURE_MAX_AGE_MS, now + CAPTURE_MAX_AGE_MS)
    writableDatabase.beginTransaction()
    try {
      expire(writableDatabase, now)
      val values = ContentValues().apply {
        put("tenant_id", tenantId); put("envelope_id", envelopeId)
        put("source_kind", sourceKind)
        put("captured_at", capturedAt); put("expires_at", expiresAt)
        put("byte_count", plaintext.size); put("attempts", 0); put("state", "pending")
        put("nonce", encrypted.nonce); put("ciphertext", encrypted.ciphertext)
      }
      // IGNORE makes repeated OS delivery preserve the original stable item and retry history.
      writableDatabase.insertWithOnConflict("capture_queue", null, values, SQLiteDatabase.CONFLICT_IGNORE)
      writableDatabase.setTransactionSuccessful()
    } finally { writableDatabase.endTransaction() }
  }

  /**
   * Whether this device has already recorded that exact capture.
   *
   * A sweep of what Android still has on screen re-offers notifications this device may have
   * captured already, and the queue alone cannot say so: a row is deleted once the server
   * acknowledges it, which makes a delivered capture look new. The retained content row outlives
   * it -- thirty days against the queue's seven -- and is keyed by the same envelope UUID, so it is
   * the durable record of what this device has seen. Both are checked, so a capture still waiting
   * to upload and one already delivered are each recognised.
   *
   * Being wrong here is bounded and safe. Content retention is capped by age and size, so an evicted
   * row makes an old capture look new; the envelope UUID is unchanged, so the pipeline recognises
   * the redelivery rather than storing a second capture.
   */
  fun hasRecord(tenantId: String, envelopeId: String): Boolean =
    readableDatabase.rawQuery(
      """
      SELECT EXISTS(SELECT 1 FROM capture_archive WHERE tenant_id=? AND envelope_id=?)
          OR EXISTS(SELECT 1 FROM capture_content WHERE tenant_id=? AND envelope_id=?)
          OR EXISTS(SELECT 1 FROM capture_queue WHERE tenant_id=? AND envelope_id=?)
      """.trimIndent(),
      arrayOf(tenantId, envelopeId, tenantId, envelopeId, tenantId, envelopeId)
    ).use { cursor -> cursor.moveToFirst() && cursor.getInt(0) == 1 }

  /** Whether this tenant's archive already holds a capture, including derived-only placeholders. */
  fun hasArchived(tenantId: String, envelopeId: String): Boolean =
    readableDatabase.rawQuery(
      "SELECT EXISTS(SELECT 1 FROM capture_archive WHERE tenant_id=? AND envelope_id=?)",
      arrayOf(tenantId, envelopeId)
    ).use { cursor -> cursor.moveToFirst() && cursor.getInt(0) == 1 }

  /** Number of rows in the permanent archive for one tenant, for tests and health checks. */
  fun archiveCount(tenantId: String): Int = readableDatabase.rawQuery(
    "SELECT COUNT(*) FROM capture_archive WHERE tenant_id=?",
    arrayOf(tenantId)
  ).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }

  private fun insertDerivedOnlyArchiveEntry(
    tenantId: String,
    envelopeId: String,
    sourceKind: String,
    capturedAt: Long
  ) {
    val values = ContentValues().apply {
      put("tenant_id", tenantId)
      put("envelope_id", envelopeId)
      put("source_kind", if (sourceKind == "sms") "sms" else "notification")
      put("captured_at", capturedAt)
      put("byte_count", 0)
      put("completeness", ARCHIVE_DERIVED_ONLY)
    }
    writableDatabase.insertWithOnConflict(
      "capture_archive", null, values, SQLiteDatabase.CONFLICT_IGNORE
    )
  }

  /**
   * Records a derived-only local row as an archive placeholder marked original text unavailable.
   *
   * Used when migration finds derived rows whose original capture never had retained text. The
   * placeholder is never overwritten with guessed content and is listed as derived-only.
   */
  fun recordDerivedOnlyArchiveEntry(
    tenantId: String,
    envelopeId: String,
    sourceKind: String,
    capturedAt: Long
  ) {
    insertDerivedOnlyArchiveEntry(tenantId, envelopeId, sourceKind, capturedAt)
  }

  /**
   * Records every derived-only local row that has no archive record yet, across all profiles.
   *
   * INSERT OR IGNORE leaves an existing archive capture untouched, so this is safe to repeat and
   * never turns a real capture into a placeholder. Rows that only exist in the derived store are
   * listed from their placeholder rather than dropped.
   */
  fun recordDerivedOnlyArchiveEntries(entries: List<Map<String, Any>>) {
    if (entries.isEmpty()) return
    writableDatabase.beginTransaction()
    try {
      for (entry in entries) {
        val profileId = (entry["profileId"] as? String)?.trim().orEmpty()
        val id = (entry["id"] as? String)?.trim().orEmpty()
        val capturedAt = (entry["capturedAt"] as? Number)?.toLong() ?: continue
        if (profileId.isEmpty() || id.isEmpty() || capturedAt <= 0L) continue
        val rawKind = (entry["sourceKind"] as? String).orEmpty()
        val sourceKind = if (rawKind == "sms") "sms" else "notification"
        insertDerivedOnlyArchiveEntry(profileId, id, sourceKind, capturedAt)
      }
      writableDatabase.setTransactionSuccessful()
    } finally {
      writableDatabase.endTransaction()
    }
  }

  private data class ArchiveMeta(
    val id: String,
    val profileId: String,
    val sourceKind: String,
    val capturedAt: Long,
    val completeness: String,
    val byteCount: Long,
    val quiet: Boolean,
    val repeatKey: String? = null
  )

  private data class ArchiveBlobs(
    val envelopeNonce: ByteArray?,
    val envelopeCiphertext: ByteArray?,
    val contentNonce: ByteArray?,
    val contentCiphertext: ByteArray?
  )

  private fun readArchiveBlobs(profileId: String, id: String): ArchiveBlobs? =
    readableDatabase.query(
      "capture_archive",
      arrayOf("envelope_nonce", "envelope_ciphertext", "content_nonce", "content_ciphertext"),
      "tenant_id=? AND envelope_id=?",
      arrayOf(profileId, id),
      null, null, null, "1"
    ).use { cursor ->
      if (!cursor.moveToFirst()) return@use null
      ArchiveBlobs(
        if (cursor.isNull(0)) null else cursor.getBlob(0),
        if (cursor.isNull(1)) null else cursor.getBlob(1),
        if (cursor.isNull(2)) null else cursor.getBlob(2),
        if (cursor.isNull(3)) null else cursor.getBlob(3)
      )
    }

  private fun isTooLargeError(error: Throwable): Boolean {
    var current: Throwable? = error
    while (current != null) {
      if (current is SQLiteBlobTooBigException) return true
      val message = current.message?.lowercase().orEmpty()
      if (message.contains("too big") || message.contains("too large")) return true
      current = current.cause
    }
    return false
  }

  private fun archiveMetadataPage(
    beforeCapturedAt: Long?,
    beforeProfileId: String?,
    beforeId: String?,
    limit: Int,
    hideGroupSummaries: Boolean,
    fromCapturedAt: Long? = null,
    toCapturedAt: Long? = null,
    withQuiet: Boolean = true,
    quietOnly: Boolean = false,
    sourceKind: String? = null
  ): Pair<List<ArchiveMeta>, Boolean> {
    val bounded = limit.coerceIn(1, 200)
    val quietColumn = if (withQuiet) "$ARCHIVE_QUIET_SQL AS quiet" else "0 AS quiet"
    val sql = StringBuilder(
      """
      SELECT envelope_id, tenant_id, source_kind, captured_at, completeness, byte_count,
             $quietColumn, repeat_key
        FROM capture_archive
      """.trimIndent()
    )
    val conditions = mutableListOf<String>()
    val args = mutableListOf<String>()
    if (quietOnly) {
      conditions += ARCHIVE_QUIET_SQL
    }
    if (sourceKind != null) {
      conditions += "source_kind = ?"
      args += sourceKind
    }
    if (hideGroupSummaries) {
      conditions += """
        NOT (
          group_summary = 1
          AND group_key IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM capture_archive child
            WHERE child.tenant_id = capture_archive.tenant_id
              AND child.group_key = capture_archive.group_key
              AND child.group_summary = 0
          )
        )
      """.trimIndent()
    }
    if (fromCapturedAt != null) {
      conditions += "captured_at >= ?"
      args += fromCapturedAt.toString()
    }
    if (toCapturedAt != null) {
      conditions += "captured_at < ?"
      args += toCapturedAt.toString()
    }
    if (beforeCapturedAt != null && beforeProfileId != null && beforeId != null) {
      conditions +=
        "(captured_at < ? OR (captured_at = ? AND " +
          "(tenant_id < ? OR (tenant_id = ? AND envelope_id < ?))))"
      args += beforeCapturedAt.toString()
      args += beforeCapturedAt.toString()
      args += beforeProfileId
      args += beforeProfileId
      args += beforeId
    }
    if (conditions.isNotEmpty()) {
      sql.append(" WHERE ").append(conditions.joinToString(" AND "))
    }
    sql.append(" ORDER BY captured_at DESC, tenant_id DESC, envelope_id DESC LIMIT ?")
    args += (bounded + 1).toString()

    val rows = mutableListOf<ArchiveMeta>()
    var hasMore = false
    readableDatabase.rawQuery(sql.toString(), args.toTypedArray()).use { cursor ->
      while (cursor.moveToNext()) {
        if (rows.size >= bounded) {
          hasMore = true
          break
        }
        rows += ArchiveMeta(
          id = cursor.getString(0),
          profileId = cursor.getString(1),
          sourceKind = cursor.getString(2).orEmpty(),
          capturedAt = cursor.getLong(3),
          completeness = cursor.getString(4) ?: ARCHIVE_INCOMPLETE,
          byteCount = cursor.getLong(5),
          quiet = cursor.getInt(6) == 1,
          repeatKey = if (cursor.isNull(7)) null else cursor.getString(7)
        )
      }
    }
    return rows to hasMore
  }

  private fun baseArchiveRow(meta: ArchiveMeta): MutableMap<String, Any> {
    val row: MutableMap<String, Any> = mutableMapOf(
      "id" to meta.id,
      "profileId" to meta.profileId,
      "sourceKind" to meta.sourceKind,
      "capturedAt" to meta.capturedAt
    )
    if (meta.repeatKey != null) row["repeatKey"] = meta.repeatKey
    return row
  }

  private fun archiveReadItem(meta: ArchiveMeta): Map<String, Any> {
    val row = baseArchiveRow(meta)
    row["quiet"] = meta.quiet
    if (meta.completeness == ARCHIVE_DERIVED_ONLY) {
      row["status"] = ARCHIVE_DERIVED_ONLY
      return row
    }
    if (meta.byteCount > ARCHIVE_READ_MAX_BYTES) {
      row["status"] = ARCHIVE_TOO_LARGE
      return row
    }
    val blobs = try {
      readArchiveBlobs(meta.profileId, meta.id)
    } catch (error: Exception) {
      row["status"] = if (isTooLargeError(error)) ARCHIVE_TOO_LARGE else ARCHIVE_UNREADABLE
      return row
    }
    if (blobs == null) {
      row["status"] = ARCHIVE_INCOMPLETE
      return row
    }
    var unreadable = false
    if (blobs.envelopeNonce != null && blobs.envelopeCiphertext != null) {
      try {
        val envelopeJson = crypto.decrypt(
          meta.profileId,
          meta.id,
          EncryptedCapture(blobs.envelopeCiphertext, blobs.envelopeNonce)
        ).toString(Charsets.UTF_8)
        val envelope = JSONObject(envelopeJson)
        val source = envelope.optJSONObject("source")
        source?.optString("applicationId")?.takeIf { it.isNotBlank() }?.let {
          row["applicationId"] = it
        }
        envelope.optString("occurredAt").takeIf { it.isNotBlank() }?.let {
          row["occurredAt"] = it
        }
        val envelopeAttributes = envelope.optJSONObject("attributes")
        (
          RepeatKey.realSender(envelope.optString("sender"))
            ?: RepeatKey.realSender(envelopeAttributes?.optString("sender"))
          )?.let { row["sender"] = it }
        RepeatKey.stripMessageCount(envelope.optString("subject")).takeIf { it.isNotEmpty() }?.let {
          row["subject"] = it
        }
        envelope.optString("body").takeIf { it.isNotBlank() }?.let { row["body"] = it }
      } catch (error: Exception) {
        if (isTooLargeError(error)) {
          row["status"] = ARCHIVE_TOO_LARGE
          return row
        }
        unreadable = true
      }
    }
    if (blobs.contentNonce != null && blobs.contentCiphertext != null) {
      try {
        val contentJson = crypto.decrypt(
          meta.profileId,
          meta.id,
          EncryptedCapture(blobs.contentCiphertext, blobs.contentNonce)
        ).toString(Charsets.UTF_8)
        val content = JSONObject(contentJson)
        RepeatKey.stripMessageCount(content.optString("conversationTitle"))
          .takeIf { it.isNotEmpty() }?.let { row["conversationTitle"] = it }
        if (content.has("sender")) {
          val rawSender = content.optString("sender")
          if (rawSender.isNotBlank()) {
            val sender = RepeatKey.realSender(rawSender)
            if (sender == null) row.remove("sender") else row["sender"] = sender
          }
        }
        if (content.has("subject")) {
          val rawSubject = content.optString("subject")
          if (rawSubject.isNotBlank()) {
            val subject = RepeatKey.stripMessageCount(rawSubject)
            if (subject.isEmpty()) row.remove("subject") else row["subject"] = subject
          }
        }
        val resolvedBody = RepeatKey.bodyText(content, row["body"] as? String ?: "")
        if (resolvedBody.isNotEmpty()) row["body"] = resolvedBody
      } catch (error: Exception) {
        if (isTooLargeError(error)) {
          row["status"] = ARCHIVE_TOO_LARGE
          return row
        }
        unreadable = true
      }
    }
    row["status"] = when {
      unreadable -> ARCHIVE_UNREADABLE
      meta.completeness == ARCHIVE_COMPLETE -> ARCHIVE_COMPLETE
      else -> ARCHIVE_INCOMPLETE
    }
    return row
  }

  private fun archiveMetaById(profileId: String, id: String): ArchiveMeta? =
    readableDatabase.rawQuery(
      """
      SELECT envelope_id, tenant_id, source_kind, captured_at, completeness, byte_count,
             $ARCHIVE_QUIET_SQL AS quiet, repeat_key
        FROM capture_archive
       WHERE tenant_id = ? AND envelope_id = ?
      """.trimIndent(),
      arrayOf(profileId, id)
    ).use { cursor ->
      if (!cursor.moveToFirst()) return@use null
      ArchiveMeta(
        id = cursor.getString(0),
        profileId = cursor.getString(1),
        sourceKind = cursor.getString(2).orEmpty(),
        capturedAt = cursor.getLong(3),
        completeness = cursor.getString(4) ?: ARCHIVE_INCOMPLETE,
        byteCount = cursor.getLong(5),
        quiet = cursor.getInt(6) == 1,
        repeatKey = if (cursor.isNull(7)) null else cursor.getString(7)
      )
    }

  /**
   * Reads one archived message by profile and archive id, with no account and no prepared tenant.
   *
   * An oversized row is reported as too-large without reading its blobs, and an unreadable row is
   * returned with its status rather than deleted. Missing rows answer null.
   */
  fun archiveItem(profileId: String, id: String): Map<String, Any>? {
    val normalizedProfile = profileId.trim()
    val normalizedId = id.trim()
    if (normalizedProfile.isEmpty() || normalizedId.isEmpty()) return null
    val meta = archiveMetaById(normalizedProfile, normalizedId) ?: return null
    return archiveReadItem(meta)
  }

  /**
   * Decrypts only the selected archive rows for a filtered inbox page, in the order asked.
   *
   * The caller narrows the page using local metadata first, then asks for only these rows so a
   * filter never decrypts messages it already knows cannot match. Missing keys are skipped.
   */
  fun archiveItems(entries: List<Map<String, Any>>): List<Map<String, Any>> {
    if (entries.isEmpty()) return emptyList()
    val rows = mutableListOf<Map<String, Any>>()
    for (entry in entries) {
      val profileId = (entry["profileId"] as? String)?.trim().orEmpty()
      val id = (entry["id"] as? String)?.trim().orEmpty()
      if (profileId.isEmpty() || id.isEmpty()) continue
      val meta = archiveMetaById(profileId, id) ?: continue
      rows += archiveReadItem(meta)
    }
    return rows
  }

  /**
   * One page of archive metadata for the inbox, without reading blobs or decrypting anything.
   *
   * Hides group summaries that have a captured child, carries recorded quiet state, and applies
   * date, quiet-only and source-kind conditions in SQL so the caller can narrow using the local
   * store before asking for any decrypted row.
   */
  fun archiveInboxMetadataPage(
    beforeCapturedAt: Long?,
    beforeProfileId: String?,
    beforeId: String?,
    limit: Int,
    fromCapturedAt: Long? = null,
    toCapturedAt: Long? = null,
    quietOnly: Boolean = false,
    sourceKind: String? = null
  ): Map<String, Any> {
    val (metadata, hasMore) = archiveMetadataPage(
      beforeCapturedAt,
      beforeProfileId,
      beforeId,
      limit,
      hideGroupSummaries = true,
      fromCapturedAt = fromCapturedAt,
      toCapturedAt = toCapturedAt,
      withQuiet = true,
      quietOnly = quietOnly,
      sourceKind = sourceKind
    )
    val rows = metadata.map(::inboxMetadataRow)
    return mapOf("items" to rows, "hasMore" to hasMore)
  }

  private fun inboxMetadataRow(meta: ArchiveMeta): MutableMap<String, Any> {
    val row = baseArchiveRow(meta)
    row["quiet"] = meta.quiet
    row["status"] = when {
      meta.completeness == ARCHIVE_DERIVED_ONLY -> ARCHIVE_DERIVED_ONLY
      meta.byteCount > ARCHIVE_READ_MAX_BYTES -> ARCHIVE_TOO_LARGE
      meta.completeness == ARCHIVE_COMPLETE -> ARCHIVE_COMPLETE
      else -> ARCHIVE_INCOMPLETE
    }
    return row
  }

  /**
   * Every archived copy sharing the given repeat keys within a captured-at range, as metadata.
   *
   * Returns only rows inside the window and never decrypts. The caller groups by repeat key and
   * local calendar day and applies its list and filter rules per copy.
   */
  fun archiveInboxGroupMetadata(
    repeatKeys: List<String>,
    fromCapturedAt: Long,
    toCapturedAt: Long
  ): Map<String, Any> {
    val keys = repeatKeys.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
    if (keys.isEmpty() || toCapturedAt <= fromCapturedAt) return mapOf("items" to emptyList<Any>())
    val rows = mutableListOf<Map<String, Any>>()
    for (chunk in keys.chunked(400)) {
      val placeholders = chunk.joinToString(",") { "?" }
      val args = (chunk + listOf(fromCapturedAt.toString(), toCapturedAt.toString())).toTypedArray()
      val sql = """
        SELECT envelope_id, tenant_id, source_kind, captured_at, completeness, byte_count,
               $ARCHIVE_QUIET_SQL AS quiet, repeat_key
          FROM capture_archive
         WHERE repeat_key IN ($placeholders)
           AND captured_at >= ? AND captured_at < ?
           AND NOT (
             group_summary = 1
             AND group_key IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM capture_archive child
                WHERE child.tenant_id = capture_archive.tenant_id
                  AND child.group_key = capture_archive.group_key
                  AND child.group_summary = 0
             )
           )
         ORDER BY captured_at DESC, tenant_id DESC, envelope_id DESC
      """.trimIndent()
      readableDatabase.rawQuery(sql, args).use { cursor ->
        while (cursor.moveToNext()) {
          rows += inboxMetadataRow(
            ArchiveMeta(
              id = cursor.getString(0),
              profileId = cursor.getString(1),
              sourceKind = cursor.getString(2).orEmpty(),
              capturedAt = cursor.getLong(3),
              completeness = cursor.getString(4) ?: ARCHIVE_INCOMPLETE,
              byteCount = cursor.getLong(5),
              quiet = cursor.getInt(6) == 1,
              repeatKey = if (cursor.isNull(7)) null else cursor.getString(7)
            )
          )
        }
      }
    }
    return mapOf("items" to rows)
  }

  /**
   * Backfills repeat_key on legacy complete rows, one keyset page at a time.
   *
   * Only the nullable repeat_key column is written; no blob, content, row or quiet state is touched.
   * A row that fails to decrypt or parse still advances the cursor and stays ungrouped rather than
   * blocking the pass or disappearing.
   */
  fun backfillRepeatKeys(
    beforeCapturedAt: Long?,
    beforeProfileId: String?,
    beforeId: String?,
    limit: Int
  ): Map<String, Any> {
    val bounded = limit.coerceIn(1, 200)
    val conditions = mutableListOf(
      "repeat_key IS NULL",
      "completeness = '$ARCHIVE_COMPLETE'",
      "envelope_ciphertext IS NOT NULL",
      "content_ciphertext IS NOT NULL",
      "byte_count <= ?"
    )
    val args = mutableListOf(ARCHIVE_READ_MAX_BYTES.toString())
    if (beforeCapturedAt != null && beforeProfileId != null && beforeId != null) {
      conditions +=
        "(captured_at < ? OR (captured_at = ? AND " +
          "(tenant_id < ? OR (tenant_id = ? AND envelope_id < ?))))"
      args += beforeCapturedAt.toString()
      args += beforeCapturedAt.toString()
      args += beforeProfileId
      args += beforeProfileId
      args += beforeId
    }
    val fetched = mutableListOf<Triple<Long, String, String>>()
    readableDatabase.rawQuery(
      """
      SELECT captured_at, tenant_id, envelope_id
        FROM capture_archive
       WHERE ${conditions.joinToString(" AND ")}
       ORDER BY captured_at DESC, tenant_id DESC, envelope_id DESC
       LIMIT ?
      """.trimIndent(),
      (args + (bounded + 1).toString()).toTypedArray()
    ).use { cursor ->
      while (cursor.moveToNext()) {
        fetched += Triple(cursor.getLong(0), cursor.getString(1), cursor.getString(2))
      }
    }
    val hasMore = fetched.size > bounded
    val page = fetched.take(bounded)
    var updated = 0
    for ((_, tenantId, envelopeId) in page) {
      try {
        val blobs = readArchiveBlobs(tenantId, envelopeId) ?: continue
        if (
          blobs.envelopeNonce == null || blobs.envelopeCiphertext == null ||
            blobs.contentNonce == null || blobs.contentCiphertext == null
        ) {
          continue
        }
        val envelopeJson = crypto.decrypt(
          tenantId,
          envelopeId,
          EncryptedCapture(blobs.envelopeCiphertext, blobs.envelopeNonce)
        ).toString(Charsets.UTF_8)
        val contentJson = crypto.decrypt(
          tenantId,
          envelopeId,
          EncryptedCapture(blobs.contentCiphertext, blobs.contentNonce)
        ).toString(Charsets.UTF_8)
        val kind = JSONObject(contentJson).optString("sourceKind").ifBlank { "notification" }
        val key = RepeatKey.compute(envelopeJson, contentJson, kind) ?: continue
        writableDatabase.execSQL(
          "UPDATE capture_archive SET repeat_key = ? " +
            "WHERE tenant_id = ? AND envelope_id = ? AND repeat_key IS NULL",
          arrayOf(key, tenantId, envelopeId)
        )
        updated += 1
      } catch (_: Exception) {
        // Leave this row ungrouped and keep scanning; a bad legacy row must not block the rest.
      }
    }
    val last = page.lastOrNull()
    val result = mutableMapOf<String, Any>(
      "processed" to page.size,
      "updated" to updated,
      "hasMore" to hasMore
    )
    if (last != null && hasMore) {
      result["nextBeforeCapturedAt"] = last.first
      result["nextBeforeProfileId"] = last.second
      result["nextBeforeId"] = last.third
    }
    return result
  }

  /**
   * Count of archive rows the inbox can list, across every profile, hiding group summaries.
   *
   * Optional date bounds (inclusive lower, exclusive upper) and source kind narrow the count in
   * SQL so filtered totals do not need to walk the archive.
   */
  fun archiveVisibleCount(
    fromCapturedAt: Long? = null,
    toCapturedAt: Long? = null,
    sourceKind: String? = null
  ): Int {
    val conditions = mutableListOf(
      """
      NOT (
        group_summary = 1
        AND group_key IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM capture_archive child
           WHERE child.tenant_id = capture_archive.tenant_id
             AND child.group_key = capture_archive.group_key
             AND child.group_summary = 0
        )
      )
      """.trimIndent()
    )
    val args = mutableListOf<String>()
    if (fromCapturedAt != null) {
      conditions += "captured_at >= ?"
      args += fromCapturedAt.toString()
    }
    if (toCapturedAt != null) {
      conditions += "captured_at < ?"
      args += toCapturedAt.toString()
    }
    if (sourceKind != null) {
      conditions += "source_kind = ?"
      args += sourceKind
    }
    return readableDatabase.rawQuery(
      "SELECT COUNT(*) FROM capture_archive WHERE ${conditions.joinToString(" AND ")}",
      args.toTypedArray()
    ).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }
  }

  /**
   * Archive rows that are group summaries hidden because a child from the same group was captured.
   * Returned as keys only so whole-archive totals exclude the same rows the inbox listing hides.
   */
  fun archiveHiddenSummaryKeys(): List<Map<String, Any>> {
    val result = mutableListOf<Map<String, Any>>()
    readableDatabase.rawQuery(
      """
      SELECT envelope_id, tenant_id FROM capture_archive
       WHERE group_summary = 1
         AND group_key IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM capture_archive child
            WHERE child.tenant_id = capture_archive.tenant_id
              AND child.group_key = capture_archive.group_key
              AND child.group_summary = 0
         )
      """.trimIndent(),
      emptyArray()
    ).use { cursor ->
      while (cursor.moveToNext()) {
        result += mapOf("id" to cursor.getString(0), "profileId" to cursor.getString(1))
      }
    }
    return result
  }

  /**
   * One page of the permanent archive across every profile that has used this phone, newest first.
   *
   * Keyset pagination by (captured_at, tenant_id, envelope_id) needs no account to be prepared and no
   * offset, so signing out still reads every account's captures and new arrivals cause no drift.
   * Every row is returned, including incomplete, unreadable, derived-only and too-large ones. An
   * oversized row is reported without loading its blobs so it cannot stop its page from loading.
   * Optional date bounds narrow the scan itself, with an inclusive lower and exclusive upper bound.
   * `quietOnly` filters recorded dismissed or snoozed decisions in the query, before any row is
   * decrypted. `quiet` is true only when a recorded quiet decision was dismissed or snoozed, so a row
   * can be both Needs you and Quiet.
   */
  fun archivePage(
    beforeCapturedAt: Long?,
    beforeProfileId: String?,
    beforeId: String?,
    limit: Int,
    fromCapturedAt: Long? = null,
    toCapturedAt: Long? = null,
    quietOnly: Boolean = false
  ): Map<String, Any> {
    val (metadata, hasMore) =
      archiveMetadataPage(
        beforeCapturedAt,
        beforeProfileId,
        beforeId,
        limit,
        true,
        fromCapturedAt,
        toCapturedAt,
        withQuiet = true,
        quietOnly = quietOnly
      )
    val rows = metadata.map(::archiveReadItem)
    return mapOf("items" to rows, "hasMore" to hasMore)
  }

  /**
   * One page of archive metadata for derivation, across every profile and without an account.
   *
   * No blob is read and nothing is decrypted here. The caller checks which rows are already derived
   * at the current versions, then asks only for the remaining envelopes, so an idle sync does no
   * decryption work. Rows with no readable envelope are skipped by `archiveEnvelopes`.
   */
  fun archiveCandidatePage(
    beforeCapturedAt: Long?,
    beforeProfileId: String?,
    beforeId: String?,
    limit: Int
  ): Map<String, Any> {
    val (metadata, hasMore) =
      archiveMetadataPage(
        beforeCapturedAt,
        beforeProfileId,
        beforeId,
        limit,
        hideGroupSummaries = false,
        withQuiet = false
      )
    val rows = metadata.map { meta ->
      val row = baseArchiveRow(meta)
      row["status"] = when {
        meta.completeness == ARCHIVE_DERIVED_ONLY -> ARCHIVE_DERIVED_ONLY
        meta.byteCount > ARCHIVE_READ_MAX_BYTES -> ARCHIVE_TOO_LARGE
        meta.completeness == ARCHIVE_COMPLETE -> ARCHIVE_COMPLETE
        else -> ARCHIVE_INCOMPLETE
      }
      row
    }
    return mapOf("items" to rows, "hasMore" to hasMore)
  }

  private fun archiveEnvelopeReadItem(meta: ArchiveMeta): Map<String, Any> {
    val row = baseArchiveRow(meta)
    when {
      meta.completeness == ARCHIVE_DERIVED_ONLY -> row["status"] = ARCHIVE_DERIVED_ONLY
      meta.byteCount > ARCHIVE_READ_MAX_BYTES -> row["status"] = ARCHIVE_TOO_LARGE
      else -> {
        try {
          val envelopeJson = readableDatabase.query(
            "capture_archive",
            arrayOf("envelope_nonce", "envelope_ciphertext"),
            "tenant_id=? AND envelope_id=?",
            arrayOf(meta.profileId, meta.id),
            null, null, null, "1"
          ).use { cursor ->
            if (!cursor.moveToFirst() || cursor.isNull(0) || cursor.isNull(1)) {
              null
            } else {
              crypto.decrypt(
                meta.profileId,
                meta.id,
                EncryptedCapture(cursor.getBlob(1), cursor.getBlob(0))
              ).toString(Charsets.UTF_8)
            }
          }
          if (envelopeJson == null) {
            row["status"] = ARCHIVE_INCOMPLETE
          } else {
            JSONObject(envelopeJson)
            row["envelopeJson"] = envelopeJson
            row["status"] =
              if (meta.completeness == ARCHIVE_COMPLETE) ARCHIVE_COMPLETE else ARCHIVE_INCOMPLETE
          }
        } catch (error: Exception) {
          row["status"] = if (isTooLargeError(error)) ARCHIVE_TOO_LARGE else ARCHIVE_UNREADABLE
        }
      }
    }
    return row
  }

  /**
   * Decrypted envelopes for the chosen archive rows only, across every profile and without an
   * account. The caller filters out already-derived rows before asking, so this never decrypts the
   * whole archive on an idle sync. One bad row never stops the rest.
   */
  fun archiveEnvelopes(entries: List<Map<String, Any>>): List<Map<String, Any>> {
    if (entries.isEmpty()) return emptyList()
    val rows = mutableListOf<Map<String, Any>>()
    for (entry in entries) {
      val profileId = (entry["profileId"] as? String)?.trim().orEmpty()
      val id = (entry["id"] as? String)?.trim().orEmpty()
      if (profileId.isEmpty() || id.isEmpty()) continue
      val meta = readableDatabase.query(
        "capture_archive",
        arrayOf("source_kind", "captured_at", "completeness", "byte_count"),
        "tenant_id=? AND envelope_id=?",
        arrayOf(profileId, id),
        null, null, null, "1"
      ).use { cursor ->
        if (!cursor.moveToFirst()) return@use null
        ArchiveMeta(
          id = id,
          profileId = profileId,
          sourceKind = cursor.getString(0).orEmpty(),
          capturedAt = cursor.getLong(1),
          completeness = cursor.getString(2) ?: ARCHIVE_INCOMPLETE,
          byteCount = cursor.getLong(3),
          quiet = false
        )
      } ?: continue
      rows += archiveEnvelopeReadItem(meta)
    }
    return rows
  }

  fun ready(tenantId: String, now: Long, includeSms: Boolean): List<Map<String, Any>> {
    expire(writableDatabase, now)
    val selection = if (includeSms) {
      "tenant_id=? AND state='pending' AND expires_at>?"
    } else {
      "tenant_id=? AND state='pending' AND expires_at>? AND source_kind!='sms'"
    }
    return readyRows(tenantId, selection, arrayOf(tenantId, now.toString()))
  }

  fun readyBySource(
    tenantId: String,
    now: Long,
    sourceKind: String
  ): List<Map<String, Any>> {
    require(sourceKind == "notification" || sourceKind == "sms") { "capture_source_invalid" }
    expire(writableDatabase, now)
    return readyRows(
      tenantId,
      "tenant_id=? AND state='pending' AND expires_at>? AND source_kind=?",
      arrayOf(tenantId, now.toString(), sourceKind)
    )
  }

  private fun readyRows(
    tenantId: String,
    selection: String,
    selectionArgs: Array<String>
  ): List<Map<String, Any>> {
    val result = mutableListOf<Map<String, Any>>()
    writableDatabase.query(
      "capture_queue", arrayOf("envelope_id", "attempts", "nonce", "ciphertext"),
      selection, selectionArgs,
      null, null, "captured_at ASC", CAPTURE_QUEUE_PASS_LIMIT.toString()
    ).use { cursor ->
      while (cursor.moveToNext()) {
        val id = cursor.getString(0)
        try {
          val plaintext = crypto.decrypt(
            tenantId, id, EncryptedCapture(cursor.getBlob(3), cursor.getBlob(2))
          )
          result += mapOf(
            "envelopeId" to id,
            "attempts" to cursor.getInt(1),
            "envelopeJson" to plaintext.toString(Charsets.UTF_8)
          )
        } catch (_: Exception) {
          markFailed(tenantId, id)
        }
      }
    }
    return result
  }

  fun acknowledge(tenantId: String, envelopeId: String) {
    writableDatabase.delete("capture_queue", "tenant_id=? AND envelope_id=?", arrayOf(tenantId, envelopeId))
  }

  fun fail(tenantId: String, envelopeId: String, terminal: Boolean) {
    val state = if (terminal) "failed" else "pending"
    writableDatabase.execSQL(
      "UPDATE capture_queue SET attempts=attempts+1, state=? WHERE tenant_id=? AND envelope_id=?",
      arrayOf(state, tenantId, envelopeId)
    )
  }

  private fun markFailed(tenantId: String, envelopeId: String) = fail(tenantId, envelopeId, true)

  private fun expire(db: SQLiteDatabase, now: Long) {
    db.delete("capture_queue", "expires_at<=?", arrayOf(now.toString()))
  }

  fun count(tenantId: String, sourceKind: String, now: Long = System.currentTimeMillis()): Int {
    expire(writableDatabase, now)
    return readableDatabase.rawQuery(
      "SELECT COUNT(*) FROM capture_queue WHERE tenant_id=? AND source_kind=?",
      arrayOf(tenantId, sourceKind)
    ).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }
  }

  fun deleteBySource(tenantId: String, sourceKind: String) {
    writableDatabase.delete(
      "capture_queue",
      "tenant_id=? AND source_kind=?",
      arrayOf(tenantId, sourceKind)
    )
  }

  private val captureTables = listOf(
    "capture_archive",
    "capture_queue",
    "capture_content",
    "silence_outcome",
    "silence_outcome_history"
  )

  /**
   * Explicit destructive wipe across every profile on this phone.
   *
   * Delete all data must remove every profile the archive holds, not only the signed-in one, so it
   * gathers tenant ids from every capture table and any caller-supplied ids before deleting keys.
   * Each Keystore key goes first: a crash between operations leaves ciphertext permanently
   * undecryptable rather than a readable message whose key outlived it. Returns the profiles wiped
   * so the caller can clear their per-profile settings too.
   */
  fun clearAll(extraTenantIds: Set<String> = emptySet()): List<String> {
    // Open the database first so a pending migration copies legacy rows before their keys go.
    writableDatabase
    val tenants = extraTenantIds.toMutableSet()
    for (table in captureTables) {
      readableDatabase.rawQuery("SELECT DISTINCT tenant_id FROM $table", null).use { cursor ->
        while (cursor.moveToNext()) {
          val tenantId = cursor.getString(0)
          if (!tenantId.isNullOrBlank()) tenants.add(tenantId)
        }
      }
    }
    for (tenantId in tenants) crypto.deleteKey(tenantId)
    writableDatabase.beginTransaction()
    try {
      for (table in captureTables) writableDatabase.delete(table, null, null)
      writableDatabase.setTransactionSuccessful()
    } finally {
      writableDatabase.endTransaction()
    }
    return tenants.sorted()
  }

  /**
   * Explicit destructive wipe for one tenant.
   *
   * Only used by an explicit account deletion path and by test setup. Signing out and switching
   * accounts never call this: the archive and local history survive both.
   */
  fun clearTenant(tenantId: String) {
    // Open the database first so a pending migration copies rows before the key is removed.
    writableDatabase
    // Delete key first: a crash between operations leaves ciphertext permanently undecryptable.
    crypto.deleteKey(tenantId)
    writableDatabase.delete("capture_archive", "tenant_id=?", arrayOf(tenantId))
    writableDatabase.delete("capture_queue", "tenant_id=?", arrayOf(tenantId))
    writableDatabase.delete("capture_content", "tenant_id=?", arrayOf(tenantId))
    writableDatabase.delete("silence_outcome", "tenant_id=?", arrayOf(tenantId))
    writableDatabase.delete("silence_outcome_history", "tenant_id=?", arrayOf(tenantId))
  }
}
