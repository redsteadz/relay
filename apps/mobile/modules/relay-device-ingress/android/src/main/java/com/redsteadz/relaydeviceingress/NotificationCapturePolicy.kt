package com.redsteadz.relaydeviceingress

import android.app.Notification

/**
 * Why a notification was or was not captured.
 *
 * A refusal names its reason rather than returning a bare false, because a capture that silently
 * does not happen is the failure this adapter is hardest to diagnose from outside the device.
 */
internal enum class NotificationCaptureDecision {
  CAPTURE,
  OWN_NOTIFICATION,
  PACKAGE_TURNED_OFF,
  ONGOING,
  FOREGROUND_SERVICE,
  MEDIA,
  NAVIGATION,
  PROGRESS
}

/** The notification fields the capture policy reads, kept separate so the policy stays pure. */
internal data class NotificationCaptureFacts(
  val flags: Int,
  val category: String? = null,
  val template: String? = null,
  val progressMax: Int = 0,
  val progressIndeterminate: Boolean = false
)

/**
 * Which notifications Relay captures when every app is on by default (ADR-0027).
 *
 * Kept pure and separate from the listener for two reasons. A notification reaches Relay by two
 * routes -- posted live while the listener is bound, or found on the shade when it connects -- and
 * both must apply exactly one policy; a sweep that decided for itself what to capture would be a
 * second set of rules to keep in step with the first. And the decision is the part worth testing,
 * which it cannot be while it needs a `StatusBarNotification` and a running service.
 *
 * Only apps the person turned off are refused. Ongoing, foreground-service, media control,
 * navigation and progress notifications are skipped because they repost continuously: all-apps-on
 * would otherwise fill the archive with downloads, timers, music players and route updates instead
 * of messages. Group summaries are captured like any other notification. They are archived without
 * being queued for upload, and listing hides a summary only when a child from the same group was
 * captured, so an application that posts only a summary still has its message kept.
 */
internal object NotificationCapturePolicy {
  fun facts(notification: Notification): NotificationCaptureFacts {
    val extras = notification.extras
    return NotificationCaptureFacts(
      flags = notification.flags,
      category = notification.category,
      template = extras?.getCharSequence(Notification.EXTRA_TEMPLATE)?.toString(),
      progressMax = extras?.getInt(Notification.EXTRA_PROGRESS_MAX, 0) ?: 0,
      progressIndeterminate = extras?.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE, false) ?: false
    )
  }

  fun decide(
    postingPackage: String,
    relayPackage: String,
    facts: NotificationCaptureFacts,
    disabledPackages: Set<String>
  ): NotificationCaptureDecision {
    if (postingPackage == relayPackage) return NotificationCaptureDecision.OWN_NOTIFICATION
    if (postingPackage in disabledPackages) return NotificationCaptureDecision.PACKAGE_TURNED_OFF
    if (facts.flags and Notification.FLAG_ONGOING_EVENT != 0) {
      return NotificationCaptureDecision.ONGOING
    }
    if (facts.flags and Notification.FLAG_FOREGROUND_SERVICE != 0) {
      return NotificationCaptureDecision.FOREGROUND_SERVICE
    }
    if (
      facts.category == Notification.CATEGORY_TRANSPORT ||
        facts.template?.contains("MediaStyle") == true
    ) return NotificationCaptureDecision.MEDIA
    if (facts.category == Notification.CATEGORY_NAVIGATION) {
      return NotificationCaptureDecision.NAVIGATION
    }
    if (
      facts.category == Notification.CATEGORY_PROGRESS ||
        facts.progressMax > 0 ||
        facts.progressIndeterminate
    ) return NotificationCaptureDecision.PROGRESS
    return NotificationCaptureDecision.CAPTURE
  }
}
