package com.redsteadz.relaydeviceingress

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.ContactsContract
import android.provider.Settings
import android.view.WindowManager
import expo.modules.kotlin.activityresult.AppContextActivityResultLauncher
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale
import org.json.JSONException
import org.json.JSONObject

private fun JSONObject.stringValue(name: String): String? = opt(name) as? String

private fun notificationCapturePreview(row: Map<String, Any>): Map<String, Any>? {
  val envelopeJson = row["envelopeJson"] as? String ?: return null
  val envelopeId = row["envelopeId"] as? String ?: return null
  val attempts = row["attempts"] as? Int ?: return null

  return try {
    val envelope = JSONObject(envelopeJson)
    val source = envelope.optJSONObject("source") ?: return null
    if (source.stringValue("kind") != "notification") return null
    val capturedAt = envelope.stringValue("capturedAt") ?: return null
    val preview = mutableMapOf<String, Any>(
      "attempts" to attempts,
      "capturedAt" to capturedAt,
      "envelopeId" to envelopeId,
    )

    envelope.stringValue("sender")?.let { preview["sender"] = it }
    envelope.stringValue("subject")?.let { preview["subject"] = it }
    envelope.stringValue("body")?.let { preview["body"] = it }
    source.stringValue("applicationId")?.let { preview["applicationId"] = it }
    preview
  } catch (_: JSONException) {
    null
  }
}

private fun smsCapturePreview(row: Map<String, Any>): Map<String, Any>? {
  val envelopeJson = row["envelopeJson"] as? String ?: return null
  val envelopeId = row["envelopeId"] as? String ?: return null
  val attempts = row["attempts"] as? Int ?: return null

  return try {
    val envelope = JSONObject(envelopeJson)
    val source = envelope.optJSONObject("source") ?: return null
    if (source.stringValue("kind") != "sms") return null
    val capturedAt = envelope.stringValue("capturedAt") ?: return null
    val preview = mutableMapOf<String, Any>(
      "attempts" to attempts,
      "capturedAt" to capturedAt,
      "envelopeId" to envelopeId,
    )

    envelope.stringValue("sender")?.let { preview["sender"] = it }
    envelope.stringValue("body")?.let { preview["body"] = it }
    preview
  } catch (_: JSONException) {
    null
  }
}

private fun requirePreparedCaptureTenant(tenantId: String, generation: Double) {
  check(
    NotificationCaptureStateLock.preparedTenantId == tenantId &&
      NotificationCaptureStateLock.latestPreparationGeneration == generation.toLong()
  ) { "capture_tenant_not_prepared" }
}

/**
 * Clears every profile's archive and local choices for Delete all data.
 *
 * Caller holds [NotificationCaptureStateLock]. Remembers what is still in the shade before clearing
 * so the next connect sweep does not save back what the person just deleted.
 */
internal fun clearAllCaptureData(
  queue: CaptureQueueStore,
  context: android.content.Context
): List<String> {
  val captureSettings = NotificationCaptureSettings(context)
  val smsSettings = SmsCaptureSettings(context)
  val silenceSettings = NotificationSilenceSettings(context)
  val extraTenants = mutableSetOf<String>()
  NotificationCaptureStateLock.preparedTenantId?.let(extraTenants::add)
  captureSettings.read()?.tenantId?.let(extraTenants::add)
  smsSettings.read()?.tenantId?.let(extraTenants::add)
  silenceSettings.tenantId()?.let(extraTenants::add)
  val cleared = queue.clearAll(extraTenants)
  RelayNotificationListenerService.onCaptureDataDeleted()
  captureSettings.clearAll()
  smsSettings.clearAll()
  silenceSettings.clearAll()
  NotificationCaptureStateLock.preparedTenantId = null
  return cleared
}

class RelayDeviceIngressModule : Module() {
  private lateinit var phoneNumberPicker: AppContextActivityResultLauncher<String, String?>

  private fun setCapturePreviewSecure(enabled: Boolean) {
    val activity = appContext.currentActivity
    require(activity != null || !enabled) { "activity_unavailable" }
    val window = activity?.window ?: return
    if (enabled) {
      window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    } else {
      window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }
  }

  override fun definition() = ModuleDefinition {
    Name("RelayDeviceIngress")

    /**
     * Fired the moment a capture lands in the queue.
     *
     * Capture was always immediate -- `onNotificationPosted` enqueues as Android posts, and the
     * SMS sync job enqueues texts it reads -- but delivery waited for a sync pass, so a capture sat
     * in the queue until the app was opened or the fifteen-minute background task ran. With the
     * app in front of a reader that wait was pure latency: the runtime was right there.
     *
     * Only useful while JavaScript is alive, which is exactly when it matters. With the app closed
     * the listener still captures and the background task still delivers; nothing depends on this
     * arriving.
     */
    Events(CAPTURE_ENQUEUED_EVENT)

    OnStartObserving { CaptureEventBridge.listening = true }
    OnStopObserving { CaptureEventBridge.listening = false }

    OnCreate {
      CaptureEventBridge.emit = { sourceKind ->
        sendEvent(CAPTURE_ENQUEUED_EVENT, mapOf("sourceKind" to sourceKind))
      }
    }
    OnDestroy {
      CaptureEventBridge.emit = null
      CaptureEventBridge.listening = false
    }

    val queue by lazy {
      CaptureQueueStore(requireNotNull(appContext.reactContext).applicationContext)
    }

    RegisterActivityContracts {
      phoneNumberPicker = registerForActivityResult(PickPhoneNumberContract())
    }

    AsyncFunction("getCapabilities") {
      val context = requireNotNull(appContext.reactContext)
      val captureSettings = NotificationCaptureSettings(context.applicationContext)
      val listenerEnabled = captureSettings.listenerAccessGranted()
      val capture = captureSettings.read()
      val smsSettings = SmsCaptureSettings(context.applicationContext)
      val smsAvailable = SmsPermissions.areDeclared(context)
      val smsGranted = smsAvailable && SmsPermissions.areGranted(context)
      if (!smsGranted) smsSettings.pauseForPermissionLoss()
      val smsCapture = smsSettings.read()
      val smsQueuedCount = smsCapture?.let { queue.count(it.tenantId, "sms") } ?: 0
      val silenceSettings = NotificationSilenceSettings(context.applicationContext)
      val silence = capture?.let { silenceSettings.read(it.tenantId) } ?: SilenceSnapshot.OFF

      mapOf(
        "notificationListener" to listenerEnabled,
        "notificationCapturePaused" to (capture?.paused ?: false),
        "notificationDisabledPackages" to (capture?.disabledPackages?.sorted() ?: emptyList<String>()),
        "notificationSilenceMode" to silence.mode,
        "notificationSilenceKillSwitch" to silence.killSwitchEngaged,
        "notificationSilenceRevision" to silenceSettings.revision().toDouble(),
        "notificationSilenceRuleCount" to silence.rules.size,
        "smsAvailable" to smsAvailable,
        "smsPermissionGranted" to smsGranted,
        "smsCapturePaused" to (smsCapture?.paused ?: true),
        "smsAllowedSenders" to (smsCapture?.allowedSenders?.sorted() ?: emptyList<String>()),
        "smsQueuedCount" to smsQueuedCount,
        "platform" to "android"
      )
    }

    AsyncFunction("getSelectableNotificationApps") {
      val context = requireNotNull(appContext.reactContext).applicationContext
      val packageManager = context.packageManager
      val launcherIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
      val appsByPackage = mutableMapOf<String, String>()

      packageManager.queryIntentActivities(launcherIntent, 0).forEach { resolvedActivity ->
        val applicationInfo = resolvedActivity.activityInfo?.applicationInfo ?: return@forEach
        val packageName = applicationInfo.packageName
        if (packageName == context.packageName || appsByPackage.containsKey(packageName)) {
          return@forEach
        }
        val label = packageManager.getApplicationLabel(applicationInfo).toString().trim()
        appsByPackage[packageName] = label.ifBlank { packageName }
      }

      appsByPackage.map { (packageName, label) ->
        mapOf("label" to label, "packageName" to packageName)
      }.sortedWith(
        compareBy<Map<String, String>>(
          { it.getValue("label").lowercase(Locale.ROOT) },
          { it.getValue("packageName").lowercase(Locale.ROOT) },
          { it.getValue("packageName") }
        )
      )
    }

    AsyncFunction("openNotificationAccessSettings") {
      val activity = requireNotNull(appContext.currentActivity)
      activity.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
    }

    /**
     * Reads Android's real battery-optimization exemption state for Relay (ADR-0029).
     *
     * Called on screen mount and again when the app resumes from the prompt. Advisory only: no
     * capture, registration or rule-save path checks this.
     */
    AsyncFunction("isIgnoringBatteryOptimizations") {
      val context = requireNotNull(appContext.reactContext).applicationContext
      BackgroundRun.isIgnoringBatteryOptimizations(context)
    }

    /**
     * Opens Android's own prompt to let Relay run without battery limits, or the battery-optimization
     * list when the direct prompt cannot open. Declining or backing out leaves capture and rule
     * saving untouched; the screen re-reads the real state when it resumes.
     */
    AsyncFunction("openBatteryOptimizationPrompt") {
      val activity = requireNotNull(appContext.currentActivity)
      require(BackgroundRun.openPrompt(activity)) { "battery_optimization_prompt_unavailable" }
    }

    /**
     * Opens Android's own notification settings for one application.
     *
     * This is the only thing on the device that can stop that application ringing, and Relay is not
     * it: a listener is told about a notification after the system has already alerted, and the
     * pre-posting hook (`NotificationAssistantService`) is `@SystemApi`, absent from the public SDK.
     * So where Relay cannot act, it hands the person the exact switch that can -- the app's own
     * channels, in Android's UI, changed by them.
     *
     * `ACTION_APP_NOTIFICATION_SETTINGS` has existed since API 26, below which this is a no-op
     * rather than a crash.
     */
    AsyncFunction("openApplicationNotificationSettings") { packageName: String ->
      require(packageName.isNotBlank()) { "package_required" }
      val activity = requireNotNull(appContext.currentActivity)
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return@AsyncFunction
      val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
        .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
      require(
        activity.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null
      ) { "notification_settings_unavailable" }
      activity.startActivity(intent)
    }

    /**
     * Caches the authorization the database granted.
     *
     * The snapshot is validated against `notificationSilenceSnapshotSchema` before it gets here and
     * re-validated by `NotificationSilencePolicy.parse` when it is read, because the services that
     * read it run with the app dead and have no other way to refuse a snapshot that does not mean
     * what it says.
     */
    AsyncFunction("configureNotificationSilence") {
      tenantId: String, snapshotJson: String, revision: Double, generation: Double ->
      require(revision.isFinite() && revision >= 0) { "silence_revision_invalid" }
      val context = requireNotNull(appContext.reactContext).applicationContext
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        NotificationSilenceSettings(context).write(tenantId, snapshotJson, revision.toLong())
      }
    }

    /**
     * The stop.
     *
     * Deliberately one boolean and one preference write. Engaging it must not wait on recompiling
     * rules, on the network, or on anything that can fail, so it does not touch the snapshot: reads
     * combine the two by `or`, and neither source can release a stop the other engaged.
     */
    AsyncFunction("setNotificationSilenceKillSwitch") {
      tenantId: String, engaged: Boolean, generation: Double ->
      val context = requireNotNull(appContext.reactContext).applicationContext
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        NotificationSilenceSettings(context).setKillSwitch(engaged)
      }
    }

    /** What the device decided, newest first, for the dry-run review. Content-free by construction. */
    AsyncFunction("getNotificationSilenceOutcomes") {
      tenantId: String, limit: Int, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.silenceOutcomes(tenantId, limit)
      }
    }

    /**
     * The notifications waiting on a model **and still on screen**, for the pass that can ask one.
     *
     * The posted check is what makes the pass keep up. An unscoped rule makes every captured
     * notification a candidate, so candidates arrive as fast as notifications do; asking a model
     * about one that has already been read or swiped spends a request on an outcome that can only
     * be `no-longer-posted`. Those are closed here, without asking anything, which drains the
     * backlog at the speed of a shade sweep rather than the speed of a model.
     *
     * A shade that cannot be read is not an empty shade. With no listener bound nothing is known,
     * so nothing is closed and nothing is offered -- recording a notification as gone on the
     * strength of a shade this could not read would close a candidate still sitting in it.
     *
     * Nothing is returned while quieting is off or stopped: an answer obtained under a stop would
     * be an answer Relay was not authorized to seek.
     */
    AsyncFunction("getPendingNotificationSilences") {
      tenantId: String, limit: Int, generation: Double ->
      val context = requireNotNull(appContext.reactContext).applicationContext
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        val snapshot = NotificationSilenceSettings(context).read(tenantId)
        if (snapshot.mode == "off" || snapshot.killSwitchEngaged) {
          emptyList()
        } else {
          val posted = RelayNotificationListenerService.postedEnvelopeIds()
          if (posted == null) {
            emptyList()
          } else {
            val candidates = queue.pendingSilenceOutcomes(tenantId, SILENCE_OUTCOME_MAX_PENDING)
            val now = System.currentTimeMillis()
            val stillPosted = mutableListOf<Map<String, Any>>()
            for (candidate in candidates) {
              val envelopeId = candidate["envelopeId"] as String
              if (posted.contains(envelopeId)) {
                stillPosted += candidate
                continue
              }
              queue.recordSilenceOutcome(
                tenantId,
                envelopeId,
                candidate["applicationId"] as String,
                candidate["filterRuleId"] as String,
                SilenceDecision.NO_LONGER_POSTED.wireName(),
                now
              )
            }
            stillPosted.take(limit.coerceAtLeast(1))
          }
        }
      }
    }

    /**
     * Finishes one deferred decision, with the model's answer as an input and nothing more.
     *
     * JavaScript supplies `matched` and this decides what it permits. Everything that authorizes an
     * act -- whether the rule still exists, whether the application is still in scope, the stop, the
     * rule's own observation window -- is re-read here from the current snapshot, and whether the
     * application is still on the capture list from the capture settings, so a reader who withdrew
     * the capability while a model was thinking is obeyed. That is ADR-0003's ordering kept
     * intact across a boundary the deferral introduced: a model narrows what was already authorized
     * and can never widen it, and it never names the notification or the action.
     *
     * The returned verdict is what was recorded, so a caller can report it without deciding it.
     */
    AsyncFunction("resolveNotificationSilence") {
      tenantId: String, envelopeId: String, matched: Boolean, generation: Double ->
      val context = requireNotNull(appContext.reactContext).applicationContext
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        val pending = queue.pendingSilenceOutcome(tenantId, envelopeId)
        if (pending == null) {
          // Resolved by another pass, expired, or cleared by a withdrawal. Not an error, and not a
          // reason to act.
          null
        } else {
          val applicationId = pending["applicationId"] as String
          val filterRuleId = pending["filterRuleId"] as String
          val snapshot = NotificationSilenceSettings(context).read(tenantId)
          val stillCaptured =
            NotificationCaptureSettings(context).read()
              ?.captures(tenantId, applicationId, context.packageName) == true
          val outcome =
            NotificationSilencePolicy.resolve(
              snapshot,
              applicationId,
              filterRuleId,
              matched,
              stillCaptured
            )
          val acting =
            outcome.decision == SilenceDecision.SNOOZE || outcome.decision == SilenceDecision.DISMISS
          // Quieting waits for the save: a deferred act is authorized only while the capture is in
          // the permanent archive. The archive was committed before the pending outcome was
          // recorded, so a missing row means this is not something Relay saved and may act on.
          val archived = !acting || queue.archivedCopyReadable(tenantId, envelopeId)
          // The key is looked up before the verdict is written, because a notification that is gone
          // gets a different verdict. Recorded before acting either way, so a crash in between
          // leaves a record of an act that did not happen rather than an act with no record.
          val key =
            if (acting && archived) RelayNotificationListenerService.postedKey(envelopeId) else null
          val decision =
            if (acting && key == null) SilenceDecision.NO_LONGER_POSTED else outcome.decision
          queue.recordSilenceOutcome(
            tenantId,
            envelopeId,
            applicationId,
            filterRuleId,
            decision.wireName(),
            System.currentTimeMillis()
          )
          if (key != null) {
            val action =
              if (decision == SilenceDecision.SNOOZE) {
                NotificationSilencePolicy.ACTION_SNOOZE
              } else {
                NotificationSilencePolicy.ACTION_DISMISS
              }
            RelayNotificationListenerService.actOnKey(key, action)
          }
          decision.wireName()
        }
      }
    }

    /** The observation counts the enable transition records as evidence. */
    AsyncFunction("getNotificationSilenceCounts") {
      tenantId: String, filterRuleId: String, since: Double, generation: Double ->
      require(since.isFinite() && since >= 0) { "silence_window_invalid" }
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.silenceOutcomeCounts(tenantId, filterRuleId, since.toLong())
      }
    }

    AsyncFunction("configureNotificationCapture") {
      tenantId: String, disabledPackages: List<String>, paused: Boolean, generation: Double ->
      val context = requireNotNull(appContext.reactContext).applicationContext
      val normalized = disabledPackages.map { it.trim() }.filter { it.isNotBlank() }.toSet()
      require(context.packageName !in normalized) { "relay_package_not_disabled" }
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        NotificationCaptureSettings(context).write(tenantId, normalized, paused)
      }
    }

    AsyncFunction("prepareNotificationCaptureState") {
      tenantId: String?, cleanupTenantId: String?, generation: Double ->
      require(tenantId == null || tenantId.isNotBlank()) { "tenant_required" }
      require(cleanupTenantId == null || cleanupTenantId.isNotBlank()) { "cleanup_tenant_required" }
      require(generation.isFinite() && generation >= 0) { "generation_invalid" }
      val context = requireNotNull(appContext.reactContext).applicationContext
      synchronized(NotificationCaptureStateLock) {
        val preparationGeneration = generation.toLong()
        if (preparationGeneration < NotificationCaptureStateLock.latestPreparationGeneration) {
          return@synchronized
        }
        NotificationCaptureStateLock.latestPreparationGeneration = preparationGeneration
        // Opening the store runs the one-time archive copy before capture preparation is ready.
        // A full disk is reported with its own code so the app can say to free up space; every old
        // row stays untouched for a retry.
        try {
          queue.ensureMigrated()
        } catch (error: RuntimeException) {
          if (DeviceStorage.isFullError(error)) {
            throw CodedException("ERR_STORAGE_FULL", "Phone storage is full", error)
          }
          throw error
        }
        // Capture starts once notification access is granted, without a separate settings write
        // (ADR-0027), so the prepared profile is persisted for the listener that runs with the app
        // dead. Signing out or switching accounts never deletes or hides captures.
        if (tenantId != null) {
          NotificationCaptureSettings(context).rememberTenant(tenantId)
        }
        NotificationCaptureStateLock.preparedTenantId = tenantId
      }
      RelayNotificationListenerService.retryPendingCaptures()
    }

    AsyncFunction("configureSmsCapture") {
      tenantId: String, allowedSenders: List<String>, paused: Boolean, generation: Double ->
      val context = requireNotNull(appContext.reactContext).applicationContext
      require(SmsPermissions.areDeclared(context)) { "sms_not_available" }
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        SmsCaptureSettings(context).write(tenantId, allowedSenders.toSet(), paused)
      }
    }

    AsyncFunction("syncSmsInbox") { tenantId: String, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        SmsInboxSynchronizer.sync(
          requireNotNull(appContext.reactContext).applicationContext,
          tenantId
        )
      }
    }

    AsyncFunction("deleteQueuedSms") { tenantId: String, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.deleteBySource(tenantId, "sms")
      }
    }

    AsyncFunction("enqueueCapture") {
      tenantId: String, envelopeId: String, sourceKind: String, capturedAt: Double,
        envelopeJson: String, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.archiveCapture(
          tenantId,
          envelopeId,
          sourceKind,
          capturedAt.toLong(),
          envelopeJson,
          null
        )
        queue.enqueue(tenantId, envelopeId, sourceKind, capturedAt.toLong(), envelopeJson)
      }
    }

    AsyncFunction("getReadyCaptures") { tenantId: String, now: Double, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        RelayNotificationListenerService.retryPendingCaptures()
        val context = requireNotNull(appContext.reactContext).applicationContext
        queue.ready(tenantId, now.toLong(), SmsPermissions.areDeclared(context))
      }
    }

    /**
     * Reads what the device kept of its own captures.
     *
     * The tenant is prepared and the rows are decrypted with that tenant's Keystore key, so this
     * returns content only to the runtime that captured it. Nothing here reaches the network: the
     * server holds derived facts, and this holds what those facts were derived from.
     */
    AsyncFunction("getRetainedCaptureContent") {
      tenantId: String, envelopeIds: List<String>, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.readContent(tenantId, envelopeIds)
      }
    }

    /**
     * One page of the permanent archive across every profile that has used this phone.
     *
     * No prepared tenant and no account are required, so signing out still reads everything saved.
     * The keyset cursor is (capturedAt, profileId, id); every row is returned, including incomplete,
     * unreadable, derived-only and too-large ones. Date bounds narrow the scan itself. Decryption
     * runs under each profile's Keystore key and deliberately outside `NotificationCaptureStateLock`
     * so a page read never stalls the notification listener; nothing leaves the device.
     */
    AsyncFunction("getArchivePage") {
      beforeCapturedAt: Double?, beforeProfileId: String?, beforeId: String?, limit: Int,
        fromCapturedAt: Double?, toCapturedAt: Double?, quietOnly: Boolean? ->
      queue.archivePage(
        beforeCapturedAt?.toLong(),
        beforeProfileId,
        beforeId,
        limit,
        fromCapturedAt?.toLong(),
        toCapturedAt?.toLong(),
        quietOnly == true
      )
    }

    /**
     * One page of archive metadata across every profile, without reading blobs or decrypting.
     *
     * Runs outside `NotificationCaptureStateLock`; derivation checks derived state against these
     * rows and only decrypts the ones that need work, so an idle sync touches no ciphertext.
     */
    AsyncFunction("getArchiveMetadataPage") {
      beforeCapturedAt: Double?, beforeProfileId: String?, beforeId: String?, limit: Int ->
      queue.archiveCandidatePage(
        beforeCapturedAt?.toLong(),
        beforeProfileId,
        beforeId,
        limit
      )
    }

    /** Decrypts envelopes for chosen archive rows outside the capture lock; nothing leaves the device. */
    AsyncFunction("getArchiveEnvelopes") { entries: List<Map<String, Any>> ->
      queue.archiveEnvelopes(entries)
    }

    /** Adds archive placeholders for derived-only rows without touching existing captures. */
    AsyncFunction("recordDerivedOnlyArchiveEntries") { entries: List<Map<String, Any>> ->
      queue.recordDerivedOnlyArchiveEntries(entries)
    }

    /**
     * Reads one archived message by profile and archive id without an account or prepared tenant.
     *
     * Runs outside `NotificationCaptureStateLock` because it decrypts under the row's own profile
     * key; a missing row answers null and oversized rows are reported without loading their blobs.
     */
    AsyncFunction("getArchiveItem") { profileId: String, id: String ->
      queue.archiveItem(profileId, id)
    }

    /** Decrypts only the chosen archive rows for a filtered inbox page, outside the capture lock. */
    AsyncFunction("getArchiveItems") { entries: List<Map<String, Any>> ->
      queue.archiveItems(entries)
    }

    /**
     * One page of inbox metadata across every profile, with no blobs read and nothing decrypted.
     *
     * The caller narrows with the local derived store before asking for rows through
     * `getArchiveItems`, and date, quiet and source-kind conditions are applied in SQL here.
     */
    AsyncFunction("getArchiveInboxMetadataPage") {
      beforeCapturedAt: Double?, beforeProfileId: String?, beforeId: String?, limit: Int,
        fromCapturedAt: Double?, toCapturedAt: Double?, quietOnly: Boolean?, sourceKind: String? ->
      queue.archiveInboxMetadataPage(
        beforeCapturedAt?.toLong(),
        beforeProfileId,
        beforeId,
        limit,
        fromCapturedAt?.toLong(),
        toCapturedAt?.toLong(),
        quietOnly == true,
        sourceKind
      )
    }

    /**
     * Metadata for every archived copy sharing repeat keys in a captured-at window.
     *
     * Runs outside `NotificationCaptureStateLock`; no blob is read or decrypted. The caller splits
     * by local calendar day and applies list and filter rules per copy.
     */
    AsyncFunction("getArchiveInboxGroupMetadata") {
      repeatKeys: List<String>, fromCapturedAt: Double, toCapturedAt: Double ->
      queue.archiveInboxGroupMetadata(repeatKeys, fromCapturedAt.toLong(), toCapturedAt.toLong())
    }

    /**
     * Fills repeat_key on legacy complete rows in keyset batches without touching any other column.
     *
     * Runs outside `NotificationCaptureStateLock`; a row that cannot be decrypted or parsed is
     * skipped and the cursor advances so a bad legacy row never blocks the pass.
     */
    AsyncFunction("backfillRepeatKeys") {
      beforeCapturedAt: Double?, beforeProfileId: String?, beforeId: String?, limit: Int ->
      queue.backfillRepeatKeys(
        beforeCapturedAt?.toLong(),
        beforeProfileId,
        beforeId,
        limit
      )
    }

    /** Count of listable archive rows across every profile, for exact unfiled totals. */
    AsyncFunction("getArchiveVisibleCount") {
      fromCapturedAt: Double?, toCapturedAt: Double?, sourceKind: String? ->
      queue.archiveVisibleCount(fromCapturedAt?.toLong(), toCapturedAt?.toLong(), sourceKind)
    }

    /** Keys of group summaries hidden by a captured child, so totals exclude the same rows. */
    AsyncFunction("getArchiveHiddenSummaryKeys") {
      queue.archiveHiddenSummaryKeys()
    }

    /** Free disk space and the low-space warning threshold, for the inbox warning. */
    AsyncFunction("getStorageStatus") {
      val context = requireNotNull(appContext.reactContext).applicationContext
      DeviceStorage.status(context)
    }

    /** Real launcher icons by package name; small PNG data URIs kept only in app memory. */
    AsyncFunction("getApplicationIcons") { packageNames: List<String> ->
      val context = requireNotNull(appContext.reactContext).applicationContext
      ApplicationIcons.iconDataUris(context, packageNames)
    }

    /** The phone's default SMS application package, for the Texts icon. */
    AsyncFunction("getDefaultSmsPackageName") {
      val context = requireNotNull(appContext.reactContext).applicationContext
      ApplicationIcons.defaultSmsPackage(context)
    }

    /**
     * Whether the app that sent a message could be opened, without opening it.
     *
     * Lets the message screen hide the Open app button for uninstalled apps and packages with no
     * launch screen instead of offering an action that fails.
     */
    AsyncFunction("resolveSourceApp") { sourceKind: String, applicationId: String? ->
      val context = requireNotNull(appContext.reactContext).applicationContext
      SourceAppLauncher.availability(context, sourceKind, applicationId)
    }

    /** Opens the source app; missing apps and launch failures come back as a clear result. */
    AsyncFunction("openSourceApp") { sourceKind: String, applicationId: String? ->
      val activity = appContext.currentActivity
      val context = activity ?: requireNotNull(appContext.reactContext).applicationContext
      SourceAppLauncher.open(context, sourceKind, applicationId)
    }

    AsyncFunction("getNotificationCapturePreviews") {
      tenantId: String, now: Double, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.readyBySource(tenantId, now.toLong(), "notification")
          .mapNotNull(::notificationCapturePreview)
      }
    }

    AsyncFunction("pickSmsSender") Coroutine { ->
      val selectedUri = phoneNumberPicker.launch("sms-sender") ?: return@Coroutine null
      val context = requireNotNull(appContext.reactContext).applicationContext
      context.contentResolver.query(
        Uri.parse(selectedUri),
        arrayOf(
          ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY,
          ContactsContract.CommonDataKinds.Phone.NUMBER,
          ContactsContract.CommonDataKinds.Phone.NORMALIZED_NUMBER
        ),
        null,
        null,
        null
      )?.use { cursor ->
        if (!cursor.moveToFirst()) return@Coroutine null
        val numberColumn = cursor.getColumnIndexOrThrow(
          ContactsContract.CommonDataKinds.Phone.NUMBER
        )
        val labelColumn = cursor.getColumnIndex(
          ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY
        )
        val normalizedNumberColumn = cursor.getColumnIndex(
          ContactsContract.CommonDataKinds.Phone.NORMALIZED_NUMBER
        )
        val normalizedNumber = if (normalizedNumberColumn >= 0) {
          cursor.getString(normalizedNumberColumn).orEmpty()
        } else {
          ""
        }
        val selectedNumber = normalizedNumber.ifBlank {
          cursor.getString(numberColumn).orEmpty()
        }
        val sender = SmsSender.normalize(selectedNumber, SmsCountryIso.resolve(context))
        if (sender.isBlank()) null else mapOf(
          "label" to if (labelColumn >= 0) cursor.getString(labelColumn).orEmpty().ifBlank { sender }
            else sender,
          "sender" to sender
        )
      }
    }

    AsyncFunction("getSmsCapturePreviews") {
      tenantId: String, now: Double, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.readyBySource(tenantId, now.toLong(), "sms").mapNotNull(::smsCapturePreview)
      }
    }

    AsyncFunction("setCapturePreviewSecure") { enabled: Boolean ->
      setCapturePreviewSecure(enabled)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("acknowledgeCapture") {
      tenantId: String, envelopeId: String, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.acknowledge(tenantId, envelopeId)
      }
    }

    AsyncFunction("failCapture") {
      tenantId: String, envelopeId: String, terminal: Boolean, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.fail(tenantId, envelopeId, terminal)
      }
    }

    AsyncFunction("clearAllCaptureData") {
      val context = requireNotNull(appContext.reactContext).applicationContext
      synchronized(NotificationCaptureStateLock) {
        clearAllCaptureData(queue, context)
      }
    }

    AsyncFunction("clearCaptureQueue") { tenantId: String, generation: Double ->
      synchronized(NotificationCaptureStateLock) {
        requirePreparedCaptureTenant(tenantId, generation)
        queue.clearTenant(tenantId)
        val context = requireNotNull(appContext.reactContext).applicationContext
        NotificationCaptureSettings(context).clear(tenantId)
        SmsCaptureSettings(context).clear(tenantId)
        NotificationSilenceSettings(context).clear(tenantId)
        if (NotificationCaptureStateLock.preparedTenantId == tenantId) {
          NotificationCaptureStateLock.preparedTenantId = null
        }
      }
    }

    OnDestroy {
      appContext.currentActivity?.runOnUiThread {
        setCapturePreviewSecure(false)
      }
    }
  }
}
