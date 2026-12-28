package com.redsteadz.relaydeviceingress

/**
 * Marks a test that reproduces a known loss under ADR-0024.
 *
 * While the bug exists the block fails and the test passes. Once the fix lands the block succeeds
 * and the test fails, which is the reminder to delete the wrapper and keep the assertions as an
 * ordinary test. Mirrors `it.fails` in the Vitest suite.
 */
internal fun expectKnownLoss(
  issue: String,
  expectedFailure: Class<out Throwable> = AssertionError::class.java,
  block: () -> Unit
) {
  try {
    block()
  } catch (error: Throwable) {
    if (expectedFailure.isInstance(error)) return
    throw error
  }
  throw AssertionError("Known loss $issue no longer reproduces. Remove expectKnownLoss.")
}
