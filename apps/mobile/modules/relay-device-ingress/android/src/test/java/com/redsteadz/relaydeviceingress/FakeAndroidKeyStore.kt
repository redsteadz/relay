package com.redsteadz.relaydeviceingress

import android.security.keystore.KeyGenParameterSpec
import java.io.InputStream
import java.io.OutputStream
import java.security.Key
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.SecureRandom
import java.security.Security
import java.security.cert.Certificate
import java.security.spec.AlgorithmParameterSpec
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.KeyGenerator
import javax.crypto.KeyGeneratorSpi
import javax.crypto.SecretKey

/**
 * A JVM AndroidKeyStore for tests only.
 *
 * Robolectric provides Android's SQLite and notification classes but not the device keystore. The
 * production code asks for `KeyStore.getInstance("AndroidKeyStore")` and AES keys from that
 * provider, so a small provider backed by standard JCE AES-GCM lets the real encryption and queue
 * code run off-device. Nothing here is linked into the app.
 */
internal object FakeAndroidKeyStoreKeys {
  val keys = ConcurrentHashMap<String, SecretKey>()
}

/** Optional pause and count so concurrency tests can widen the first-key-creation race. */
internal object FakeHmacKeyGate {
  @Volatile var delayMs: Long = 0
  @Volatile var generatedCount: Int = 0
}

internal fun installFakeAndroidKeyStore() {
  FakeAndroidKeyStoreKeys.keys.clear()
  FakeHmacKeyGate.delayMs = 0
  FakeHmacKeyGate.generatedCount = 0
  Security.removeProvider("AndroidKeyStore")
  Security.addProvider(FakeAndroidKeyStoreProvider())
}

internal class FakeAndroidKeyStoreProvider :
  Provider("AndroidKeyStore", 1.0, "Synthetic AndroidKeyStore for Robolectric") {
  init {
    put("KeyStore.AndroidKeyStore", FakeKeyStoreSpi::class.java.name)
    put("KeyGenerator.AES", FakeKeyGeneratorSpi::class.java.name)
    put("KeyGenerator.HmacSHA256", FakeHmacKeyGeneratorSpi::class.java.name)
    put("KeyGenerator.HMAC_SHA256", FakeHmacKeyGeneratorSpi::class.java.name)
  }
}

internal class FakeKeyStoreSpi : KeyStoreSpi() {
  override fun engineGetKey(alias: String?, password: CharArray?): Key? =
    alias?.let { FakeAndroidKeyStoreKeys.keys[it] }

  override fun engineGetCertificateChain(alias: String?): Array<Certificate>? = null

  override fun engineGetCertificate(alias: String?): Certificate? = null

  override fun engineGetCreationDate(alias: String?): Date = Date(0L)

  override fun engineSetKeyEntry(
    alias: String?,
    key: Key?,
    password: CharArray?,
    chain: Array<Certificate>?
  ) {
    if (alias != null && key is SecretKey) FakeAndroidKeyStoreKeys.keys[alias] = key
  }

  override fun engineSetKeyEntry(alias: String?, key: ByteArray?, chain: Array<Certificate>?) {
    throw UnsupportedOperationException()
  }

  override fun engineSetCertificateEntry(alias: String?, cert: Certificate?) {
    throw UnsupportedOperationException()
  }

  override fun engineDeleteEntry(alias: String?) {
    alias?.let { FakeAndroidKeyStoreKeys.keys.remove(it) }
  }

  override fun engineAliases(): Enumeration<String> =
    Collections.enumeration(FakeAndroidKeyStoreKeys.keys.keys)

  override fun engineContainsAlias(alias: String?): Boolean =
    alias != null && FakeAndroidKeyStoreKeys.keys.containsKey(alias)

  override fun engineSize(): Int = FakeAndroidKeyStoreKeys.keys.size

  override fun engineIsKeyEntry(alias: String?): Boolean = engineContainsAlias(alias)

  override fun engineIsCertificateEntry(alias: String?): Boolean = false

  override fun engineGetCertificateAlias(cert: Certificate?): String? = null

  override fun engineStore(stream: OutputStream?, password: CharArray?) {}

  override fun engineLoad(stream: InputStream?, password: CharArray?) {}
}

internal class FakeHmacKeyGeneratorSpi : KeyGeneratorSpi() {
  private var alias: String? = null
  private var keySize: Int = 256

  override fun engineInit(random: SecureRandom?) {}

  override fun engineInit(params: AlgorithmParameterSpec?, random: SecureRandom?) {
    val spec = params as? KeyGenParameterSpec
    alias = spec?.keystoreAlias
    keySize = spec?.keySize ?: 256
  }

  override fun engineInit(keysize: Int, random: SecureRandom?) {
    alias = null
    keySize = keysize
  }

  override fun engineGenerateKey(): SecretKey {
    FakeHmacKeyGate.generatedCount += 1
    val delay = FakeHmacKeyGate.delayMs
    if (delay > 0) Thread.sleep(delay)
    val bytes = ByteArray(keySize / 8)
    SecureRandom().nextBytes(bytes)
    val key = javax.crypto.spec.SecretKeySpec(bytes, "HmacSHA256")
    alias?.let { FakeAndroidKeyStoreKeys.keys[it] = key }
    return key
  }
}

internal class FakeKeyGeneratorSpi : KeyGeneratorSpi() {
  private var alias: String? = null
  private var keySize: Int = 256

  override fun engineInit(random: SecureRandom?) {}

  override fun engineInit(params: AlgorithmParameterSpec?, random: SecureRandom?) {
    val spec = params as? KeyGenParameterSpec
    alias = spec?.keystoreAlias
    keySize = spec?.keySize ?: 256
  }

  override fun engineInit(keysize: Int, random: SecureRandom?) {
    alias = null
    keySize = keysize
  }

  override fun engineGenerateKey(): SecretKey {
    val provider = Security.getProvider("SunJCE")
      ?: throw IllegalStateException("SunJCE provider is unavailable")
    val standard = KeyGenerator.getInstance("AES", provider)
    standard.init(keySize)
    val key = standard.generateKey()
    alias?.let { FakeAndroidKeyStoreKeys.keys[it] = key }
    return key
  }
}
