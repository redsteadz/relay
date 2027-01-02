package com.redsteadz.relaydeviceingress

import android.app.Notification
import android.os.Handler
import android.os.Looper
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import java.security.MessageDigest

/**
 * How long a snoozed notification stays away before Android brings it back.
 *
 * Two hours: long enough that a batch of matching notifications stops interrupting an afternoon,
 * short enough that nothing is effectively lost if the rule was wrong. A snooze is the reversible
 * half of the capability, so its duration is chosen to keep it reversible in practice and not only
 * in principle.
 */
private const val SNOOZE_DURATION_MS = 2L * 60 * 60 * 1000

/** How soon a failed save is tried again, and the longest wait between tries. */
private const val CAPTURE_RETRY_INITIAL_DELAY_MS = 1_000L
private const val CAPTURE_RETRY_MAX_DELAY_MS = 60_000L

/**
 * Identifies one posting across deletes without keeping its key, which can contain a chat id or
 * phone number. The key, a NUL separator, and the post time are hashed; Android gives a real new or
 * edited post a new post time, while an unchanged re-send and an override group key keep both.
 */
internal fun postingMarker(notification: StatusBarNotification): String {
  val digest = MessageDigest.getInstance("SHA-256")
  digest.update(notification.key.toByteArray(Charsets.UTF_8))
  digest.update(0.toByte())
  digest.update(notification.postTime.toString().toByteArray(Charsets.UTF_8))
  return digest.digest().joinToString("") { byte -> "%02x".format(byte) }
}

open class RelayNotificationListenerService : NotificationListenerService() {
  /**
   * The one thing only a bound listener can do, reachable from the app process.
   *
   * Android offers no API for cancelling or snoozing a notification from outside a bound
   * `NotificationListenerService`, and the deferred half of quieting needs exactly that: a model is
   * asked in JavaScript, after the notification was posted, and something then has to act. The
   * alternatives were a second native service or storing Android's notification key, and the key is
   * worse -- a durable handle to someone else's notification, kept for no other purpose. A capture
   * identity Relay already derived is enough, because it can be derived again from the shade.
   *
   * The reference is held only while the system says the listener is bound, and the shade is never
   * read for its own sake: both functions answer about identities this device already recorded.
   */
  internal companion object {
    @Volatile private var bound: RelayNotificationListenerService? = null
    @Volatile private var lastListener: RelayNotificationListenerService? = null

    /**
     * Android's key for a notification Relay captured, if that notification is still on screen.
     *
     * `null` also when no listener is bound, which is the same answer for the caller's purpose:
     * nothing can be acted on. Separate from acting so a verdict can be recorded first -- see
     * `actOnKey`.
     */
    fun postedKey(envelopeId: String): String? = bound?.keyFor(envelopeId)

    /** Snoozes or cancels one notification by the key `postedKey` just returned. */
    fun actOnKey(key: String, action: String): Boolean = bound?.applyAction(key, action) ?: false

    /**
     * The capture identities currently on screen, or `null` when no listener is bound.
     *
     * One sweep answering for every candidate at once. Asking `postedKey` per candidate re-derived
     * every identity in the shade each time, which is the same SHA-256 work multiplied by the
     * number of candidates.
     *
     * `null` and "none posted" are deliberately different. With no listener bound nothing is known,
     * and recording a notification as gone on the strength of a shade that could not be read would
     * close a candidate that may still be sitting there.
     */
    fun postedEnvelopeIds(): Set<String>? = bound?.shadeIdentities()

    /**
     * Retries captures whose archive save failed once space or the database is available again.
     *
     * Called by the app on launch and sync so a bound listener does not wait for Android to rebind
     * before recapturing what is still on screen.
     */
    fun retryPendingCaptures() {
      bound?.retryPendingCapturesInternal()
    }

    /**
     * Remembers what is still on screen when Delete all data clears the archive.
     *
     * Without this, the next listener connect or unchanged live re-send would save every
     * notification the person just deleted. Only hashed posting markers are stored, never text. If
     * the shade cannot be read the delete still succeeds and the missed markers are logged; a
     * pending failed-capture retry is cleared either way so it cannot bring a deleted notification
     * back.
     */
    fun onCaptureDataDeleted() {
      synchronized(NotificationCaptureStateLock) {
        val listener = bound
        listener?.clearFailedCapturesForDelete()
        val previous = lastListener
        if (previous != null && previous !== listener) previous.clearFailedCapturesForDelete()
        if (listener == null) {
          NotificationDebugDiagnostics.failure(
            "delete all could not read active notifications: listener not bound"
          )
          return
        }
        listener.rememberShadeForDelete()
      }
    }
  }

  private val retryHandler by lazy { Handler(Looper.getMainLooper()) }
  private val retryRunnable = Runnable { retryPendingCapturesInternal() }
  private val failedCaptures = LinkedHashMap<String, StatusBarNotification>()
  private var retryDelayMs = CAPTURE_RETRY_INITIAL_DELAY_MS

  override fun onListenerConnected() {
    NotificationDebugDiagnostics.event("listener connected")
    bound = this
    lastListener = this
    captureAlreadyPosted()
  }

  override fun onListenerDisconnected() {
    NotificationDebugDiagnostics.event("listener disconnected")
    bound = null
  }

  override fun onDestroy() {
    // `onListenerDisconnected` is not guaranteed on every teardown, and a reference to a destroyed
    // service would act on a shade it can no longer read.
    retryHandler.removeCallbacks(retryRunnable)
    failedCaptures.clear()
    if (bound === this) bound = null
    if (lastListener === this) lastListener = null
    super.onDestroy()
  }

  override fun onNotificationPosted(notification: StatusBarNotification) {
    bound = this
    lastListener = this
    synchronized(NotificationCaptureStateLock) {
      NotificationDebugDiagnostics.event("notification posted package=${notification.packageName}")
      if (postingWasDeleted(notification)) {
        NotificationDebugDiagnostics.event("skipped posting deleted by delete all")
        return
      }
      val configuration = enabledConfiguration() ?: return
      if (!capturable(notification, configuration)) return
      var saved = false
      try {
        CaptureQueueStore(applicationContext).use { queue ->
          saved = capture(queue, configuration.tenantId, notification)
        }
        if (saved) {
          NotificationDebugDiagnostics.event("capture archived")
          // Tells a running app to sync now instead of waiting for a resume or the fifteen-minute
          // task. No-ops when nothing is listening, which is every time the app is closed.
          CaptureEventBridge.captureEnqueued("notification")
          // And for every time it is closed: run the delivery worker now rather than on the periodic
          // task's delay. Coalesced by WorkManager, so a burst costs one pass.
          ImmediateDelivery.request(applicationContext)
        }
      } catch (error: RuntimeException) {
        saved = false
        NotificationDebugDiagnostics.failure("capture archive write threw an exception", error)
      }
      if (!saved) {
        rememberFailedCapture(notification)
        scheduleRetry()
      }
      // Only after the archive commit and read-back. Clearing a notification Relay failed to save
      // would destroy the only copy of something the reader asked it to keep.
      if (saved) {
        actIfAuthorized(configuration, notification)
        if (failedCaptures.isNotEmpty()) retryPendingCapturesInternal()
      }
    }
  }

  private fun clearFailedCapturesForDelete() {
    failedCaptures.clear()
    resetRetry()
  }

  /**
   * Stores a marker for each notification currently on screen for the connect sweep and live
   * re-send to skip after Delete all data. One unreadable notification is logged and does not lose
   * the others; a failed shade read is logged too, and the delete itself must still finish.
   */
  private fun rememberShadeForDelete() {
    val active = try {
      activeNotifications?.toList()
    } catch (error: RuntimeException) {
      NotificationDebugDiagnostics.failure(
        "delete all could not read active notifications", error
      )
      return
    }
    if (active == null) {
      NotificationDebugDiagnostics.failure("delete all could not read active notifications")
      return
    }
    val markers = active.mapNotNull { notification ->
      try {
        postingMarker(notification)
      } catch (error: RuntimeException) {
        NotificationDebugDiagnostics.failure(
          "delete all could not identify an active notification", error
        )
        null
      }
    }.toSet()
    try {
      NotificationCaptureSettings(applicationContext).writeDeletedPostMarkers(markers)
    } catch (error: RuntimeException) {
      NotificationDebugDiagnostics.failure(
        "delete all could not remember active notifications", error
      )
    }
  }

  private fun postingWasDeleted(notification: StatusBarNotification): Boolean {
    val marker = try {
      postingMarker(notification)
    } catch (error: RuntimeException) {
      NotificationDebugDiagnostics.failure("posted notification marker could not be built", error)
      return false
    }
    val markers = try {
      NotificationCaptureSettings(applicationContext).readDeletedPostMarkers()
    } catch (error: RuntimeException) {
      NotificationDebugDiagnostics.failure("deleted posting markers could not be read", error)
      return false
    }
    return marker in markers
  }

  /**
   * Clears a notification a rule was authorized to clear, and nothing else.
   *
   * **This cannot stop a sound, and nothing a sideloaded app can do will.** Android ranks, posts and
   * alerts a notification before any listener is told it exists, so by the time this runs the phone
   * has already made its noise. The only hook that runs earlier is `NotificationAssistantService`,
   * which is `@SystemApi` -- absent from the public SDK and available to privileged system apps
   * only. So Relay clears a notification after the fact, and the quiet controls say so plainly and
   * point a person at Android's own per-app notification settings for the part Relay cannot do. See
   * [ADR-0017](../../../../../../../../docs/decisions/0017-notification-dismissal-after-posting.md).
   *
   * Snoozing is offered alongside cancelling because it is the reversible one: Android brings a
   * snoozed notification back, so a rule that turns out to be wrong costs a delay rather than a
   * message.
   *
   * Ordering is the part that matters most. The outcome is recorded before the notification is
   * touched, because afterwards this ledger is the only remaining evidence that Relay did it, and a
   * crash between the two must leave a record of an act that did not happen rather than an act with
   * no record.
   */
  private fun actIfAuthorized(
    configuration: NotificationCaptureConfiguration,
    notification: StatusBarNotification
  ) {
    try {
      val settings = NotificationSilenceSettings(applicationContext)
      val snapshot = settings.read(configuration.tenantId)
      if (snapshot.mode == "off") return

      // A call in progress, a navigation session, a download, a media player. Relay keeps a
      // notification's text, not its actions or its session, so the inbox copy of a call cannot
      // answer it and the copy of a route cannot resume it. Everywhere else, clearing a
      // notification costs the row and not the information -- which is what ADR-0021 rests on --
      // and this is the one place that is untrue, so it is the one place still refused. Only
      // FLAG_ONGOING_EVENT is checked here, matching what quiet rules cleared before step 1.
      if (notification.notification.flags and Notification.FLAG_ONGOING_EVENT != 0) return

      val visible = NotificationEnvelopeFactory.view(notification.notification)
      val outcome = NotificationSilencePolicy.decide(
        snapshot,
        notification.packageName,
        "notification",
        visible.subject
      )
      if (outcome.decision == SilenceDecision.IGNORED) return

      val envelopeId = NotificationEnvelopeFactory.envelopeId(notification)
      CaptureQueueStore(applicationContext).use { queue ->
        queue.recordSilenceOutcome(
          configuration.tenantId,
          envelopeId,
          notification.packageName,
          outcome.filterRuleId,
          outcome.decision.wireName(),
          System.currentTimeMillis()
        )
      }
      NotificationDebugDiagnostics.event("quiet decision=${outcome.decision.wireName()}")

      // Only this notification's own key. Never `cancelAllNotifications`, and never a key derived
      // from anything but the notification that was just decided about.
      when (outcome.decision) {
        SilenceDecision.DISMISS -> cancelNotification(notification.key)
        SilenceDecision.SNOOZE -> snoozeNotification(notification.key, SNOOZE_DURATION_MS)
        else -> Unit
      }
    } catch (error: RuntimeException) {
      // A failure leaves the notification where it is, which is the safe direction.
      NotificationDebugDiagnostics.failure("quiet decision threw an exception", error)
    }
  }

  /**
   * Re-derives capture identity across the shade to find one notification again.
   *
   * The same function that built the identity, over the same posting slot and stored text fields, so
   * an unchanged notification yields the identity it was recorded under. An edited or reposted one
   * yields a new identity, which is correct: the reader's rule was judged against what the
   * notification said at the time, and the replacement is a different observation that the live
   * path decides about on its own.
   */
  private fun keyFor(envelopeId: String): String? =
    shade()?.firstOrNull { notification -> identify(notification) == envelopeId }?.key

  /** Every capture identity on screen, derived once. */
  private fun shadeIdentities(): Set<String>? =
    shade()?.map { notification -> identify(notification) }?.toSet()

  private fun identify(notification: StatusBarNotification): String =
    NotificationEnvelopeFactory.envelopeId(notification)

  /** Android refuses this until the binding it announced is fully established. */
  private fun shade(): List<StatusBarNotification>? =
    try {
      activeNotifications?.toList()
    } catch (error: RuntimeException) {
      NotificationDebugDiagnostics.failure("active notifications unavailable", error)
      null
    }

  /**
   * Snoozes or cancels one notification, and refuses anything else.
   *
   * The key is one this service produced from its own shade a moment ago, never a value that crossed
   * the bridge. An unrecognised action does nothing rather than defaulting to either act: the two
   * differ in whether the notification comes back.
   */
  private fun applyAction(key: String, action: String): Boolean {
    return try {
      when (action) {
        NotificationSilencePolicy.ACTION_SNOOZE -> snoozeNotification(key, SNOOZE_DURATION_MS)
        NotificationSilencePolicy.ACTION_DISMISS -> cancelNotification(key)
        else -> return false
      }
      true
    } catch (error: RuntimeException) {
      // The notification stays where it is, which is the safe direction.
      NotificationDebugDiagnostics.failure("deferred quiet threw an exception", error)
      false
    }
  }

  /**
   * Captures what was already on screen when this listener connected.
   *
   * `onNotificationPosted` fires only for a notification posted while the listener is bound, and
   * nothing else reads the shade. A notification that arrived while the listener was unbound -- an
   * app update, a reboot, process death, the system rebinding the service -- was therefore lost
   * permanently while still sitting visible on the device. An unbind should cost a delay, not the
   * capture.
   *
   * Re-offering a capture is safe by construction rather than by luck. The envelope UUID is derived
   * from the posting package, Android's notification key, and a fingerprint of the visible content,
   * so an unchanged notification produces the identity it produced before: the queue keeps the
   * original row and its retry history, and the pipeline recognises a redelivery instead of storing
   * a second capture.
   *
   * The gates are the live path's gates, applied by the same functions. A sweep that decided for
   * itself what to capture would be a second capture policy to keep in step with the first.
   */
  private fun captureAlreadyPosted() {
    synchronized(NotificationCaptureStateLock) {
      // Being called is the system's own statement that access was granted -- it does not bind a
      // listener it has not authorized -- so this path does not re-read the setting. Reading it did
      // not merely duplicate the guarantee, it broke the sweep exactly where it matters most: on a
      // fresh grant the binding arrives before `Settings.Secure` reflects it, so the sweep declined
      // for want of a permission it was holding, and the shade a person had just given Relay access
      // to went uncaptured.
      val configuration = captureConfiguration() ?: return
      // Android refuses this until the binding it has just announced is fully established. A
      // listener that cannot yet read the shade has nothing to sweep, which is a state to record
      // rather than a failure to report: the next connection sweeps.
      val active =
        try {
          activeNotifications
        } catch (error: RuntimeException) {
          NotificationDebugDiagnostics.failure("active notifications unavailable", error)
          return
        } ?: return

      val identified = active.mapNotNull { notification ->
        try {
          Triple(notification, postingMarker(notification), identify(notification))
        } catch (error: RuntimeException) {
          NotificationDebugDiagnostics.failure("posted notification could not be identified", error)
          null
        }
      }
      val captureSettings = NotificationCaptureSettings(applicationContext)
      val rememberedDeletedMarkers = try {
        captureSettings.readDeletedPostMarkers()
      } catch (error: RuntimeException) {
        NotificationDebugDiagnostics.failure("deleted posting markers could not be read", error)
        emptySet()
      }
      // Drop markers whose posting is no longer in the shade; keep the rest for this sweep.
      val deletedMarkers = rememberedDeletedMarkers.intersect(
        identified.map { entry -> entry.second }.toSet()
      )
      try {
        captureSettings.writeDeletedPostMarkers(deletedMarkers)
      } catch (error: RuntimeException) {
        NotificationDebugDiagnostics.failure("deleted posting markers could not be pruned", error)
      }

      var captured = 0
      var failed = false
      try {
        CaptureQueueStore(applicationContext).use { queue ->
          // Oldest first, so a sweep enqueues in the order the notifications arrived rather than in
          // whatever order Android happens to return them.
          for ((notification, marker, envelopeId) in identified.sortedBy { entry ->
            entry.first.postTime
          }) {
            if (marker in deletedMarkers) continue
            if (!capturable(notification, configuration)) continue
            try {
              if (capture(queue, configuration.tenantId, notification, skipRecorded = true)) {
                captured += 1
              }
              failedCaptures.remove(envelopeId)
            } catch (error: RuntimeException) {
              failed = true
              NotificationDebugDiagnostics.failure("capture of posted notification failed", error)
              rememberFailedCapture(notification)
            }
          }
        }
      } catch (error: RuntimeException) {
        failed = true
        NotificationDebugDiagnostics.failure("active notification sweep threw an exception", error)
      }
      if (failed) scheduleRetry() else if (failedCaptures.isEmpty()) resetRetry()
      NotificationDebugDiagnostics.event(
        "swept already-posted notifications found=${active.size} captured=$captured"
      )
    }
  }

  private fun rememberFailedCapture(notification: StatusBarNotification) {
    try {
      failedCaptures[NotificationEnvelopeFactory.envelopeId(notification)] = notification
    } catch (error: RuntimeException) {
      NotificationDebugDiagnostics.failure("failed capture could not be identified", error)
    }
  }

  private fun scheduleRetry() {
    retryHandler.removeCallbacks(retryRunnable)
    retryHandler.postDelayed(retryRunnable, retryDelayMs)
    retryDelayMs = minOf(retryDelayMs * 2, CAPTURE_RETRY_MAX_DELAY_MS)
  }

  private fun resetRetry() {
    retryHandler.removeCallbacks(retryRunnable)
    retryDelayMs = CAPTURE_RETRY_INITIAL_DELAY_MS
  }

  /**
   * Tries the notifications whose save failed again, and clears each as soon as it is archived.
   *
   * Kept separate from `onListenerConnected` so a failure caused by a full disk recovers as soon as
   * saving works again, through the retry timer or the app foregrounding, without waiting for
   * Android to drop and reconnect the listener.
   */
  internal fun retryPendingCapturesInternal() {
    synchronized(NotificationCaptureStateLock) {
      if (failedCaptures.isEmpty()) {
        resetRetry()
        return
      }
      val configuration = captureConfiguration() ?: return
      var captured = 0
      var failed = false
      val savedForQuiet = mutableListOf<StatusBarNotification>()
      try {
        CaptureQueueStore(applicationContext).use { queue ->
          val iterator = failedCaptures.entries.iterator()
          while (iterator.hasNext()) {
            val notification = iterator.next().value
            if (!capturable(notification, configuration)) {
              iterator.remove()
              continue
            }
            try {
              if (capture(queue, configuration.tenantId, notification)) {
                iterator.remove()
                captured += 1
                savedForQuiet += notification
              }
            } catch (error: RuntimeException) {
              failed = true
              NotificationDebugDiagnostics.failure("capture retry failed", error)
            }
          }
        }
      } catch (error: RuntimeException) {
        failed = true
        NotificationDebugDiagnostics.failure("capture retry store failed", error)
      }
      if (captured > 0) {
        NotificationDebugDiagnostics.event("recaptured notifications count=$captured")
        CaptureEventBridge.captureEnqueued("notification")
        ImmediateDelivery.request(applicationContext)
        // The live post could not be quieted because the save failed. Now that the archive is
        // readable, the rule that was authorized for it can finish.
        for (notification in savedForQuiet) actIfAuthorized(configuration, notification)
      }
      if (failed || failedCaptures.isNotEmpty()) scheduleRetry() else resetRetry()
    }
  }

  /**
   * The capture configuration when capture is enabled and the tenant still grants access.
   *
   * Every reason to decline is reported, because a capture that silently does not happen is the
   * failure this service is hardest to diagnose from the outside.
   */
  private fun enabledConfiguration(): NotificationCaptureConfiguration? {
    val accessGranted = NotificationCaptureSettings(applicationContext).listenerAccessGranted()
    NotificationDebugDiagnostics.event("listener access granted=$accessGranted")
    return if (accessGranted) captureConfiguration() else null
  }

  /** What the tenant asked Relay to capture, when capture is on. */
  private fun captureConfiguration(): NotificationCaptureConfiguration? {
    val configuration = NotificationCaptureSettings(applicationContext).read()
    NotificationDebugDiagnostics.event("configuration found=${configuration != null}")
    if (configuration == null) return null
    NotificationDebugDiagnostics.event(
      "capture paused=${configuration.paused} disabledSize=${configuration.disabledPackages.size}"
    )
    return if (configuration.paused) null else configuration
  }

  /**
   * Whether this notification is one the tenant asked Relay to capture.
   *
   * The decision itself is `NotificationCapturePolicy`, shared with every route a notification can
   * take into Relay. What belongs here is only reporting it.
   */
  private fun capturable(
    notification: StatusBarNotification,
    configuration: NotificationCaptureConfiguration
  ): Boolean {
    val decision =
      NotificationCapturePolicy.decide(
        notification.packageName,
        packageName,
        NotificationCapturePolicy.facts(notification.notification),
        configuration.disabledPackages
      )
    when (decision) {
      NotificationCaptureDecision.OWN_NOTIFICATION ->
        NotificationDebugDiagnostics.event("skipped relay's own notification")
      NotificationCaptureDecision.PACKAGE_TURNED_OFF ->
        NotificationDebugDiagnostics.event(
          "package turned off package=${notification.packageName}"
        )
      NotificationCaptureDecision.ONGOING ->
        NotificationDebugDiagnostics.event(
          "skipped ongoing notification package=${notification.packageName}"
        )
      NotificationCaptureDecision.FOREGROUND_SERVICE ->
        NotificationDebugDiagnostics.event(
          "skipped foreground service notification package=${notification.packageName}"
        )
      NotificationCaptureDecision.MEDIA ->
        NotificationDebugDiagnostics.event(
          "skipped media notification package=${notification.packageName}"
        )
      NotificationCaptureDecision.NAVIGATION ->
        NotificationDebugDiagnostics.event(
          "skipped navigation notification package=${notification.packageName}"
        )
      NotificationCaptureDecision.PROGRESS ->
        NotificationDebugDiagnostics.event(
          "skipped progress notification package=${notification.packageName}"
        )
      NotificationCaptureDecision.CAPTURE ->
        NotificationDebugDiagnostics.event("package captured package=${notification.packageName}")
    }
    return decision == NotificationCaptureDecision.CAPTURE
  }

  /**
   * Archives one capture first, then adds it to the legacy upload queue.
   *
   * `skipRecorded` belongs to the sweep alone. A sweep re-reads notifications this device may
   * already have captured, and the archive now answers that question even after upload or queue
   * expiry removed the old rows.
   *
   * The archive write is the save: it must succeed before this returns true, and a failure throws
   * so the caller does not quiet the notification. Queue enqueue comes after and cannot undo the
   * archive if it fails; uploads keep working during step 1 for what fits.
   */
  private fun capture(
    queue: CaptureQueueStore,
    tenantId: String,
    notification: StatusBarNotification,
    skipRecorded: Boolean = false
  ): Boolean {
    val capture = NotificationEnvelopeFactory.create(notification, System.currentTimeMillis())
    if (skipRecorded && queue.hasRecord(tenantId, capture.envelopeId)) return false
    queue.archiveCapture(
      tenantId,
      capture.envelopeId,
      "notification",
      capture.capturedAt,
      capture.json,
      capture.content,
      groupKey = capture.groupKey,
      groupSummary = capture.groupSummary
    )
    // A notification counts as saved only when the archived copy can be read back. Otherwise the
    // caller keeps the notification and retries, and a quiet rule never treats existence as proof.
    if (!queue.archivedCopyReadable(tenantId, capture.envelopeId)) {
      throw IllegalStateException("capture_archive_readback_failed")
    }
    if (capture.groupSummary) {
      // Group summaries are archived like any other capture but not queued for upload; listing
      // hides one when a child from its group was captured.
      NotificationDebugDiagnostics.event("group summary archived without upload")
    } else {
      try {
        queue.enqueue(tenantId, capture.envelopeId, "notification", capture.capturedAt, capture.json)
      } catch (error: RuntimeException) {
        // The archive is already committed. A full or failing upload queue must not turn a saved
        // message into a failed capture or block quieting.
        NotificationDebugDiagnostics.failure(
          "capture queue enqueue failed after archive commit", error
        )
      }
    }
    return true
  }
}
