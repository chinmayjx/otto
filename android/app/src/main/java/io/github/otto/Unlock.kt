package io.github.otto

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * The key that unlocks a Mac's lock screen from the desktop (box/device/src/unlock.ts): a P-256 key in the Android
 * Keystore, which never leaves this phone. The Mac keeps the first public key it's shown and from then on takes only
 * that one; its password never leaves the Mac. The key signs without asking for a fingerprint: the phone being
 * unlocked, in its owner's hand, is the proof, and the Unlock button is the asking.
 */
object UnlockKey {
    // "otto-unlock" was the key that signed only after a fingerprint (to stable 93); a key's rules can't be changed,
    // so this is another, and the Mac is shown it afresh (its kept key deleted there once).
    private const val ALIAS = "otto-unlock-2"
    private const val OLD = "otto-unlock"

    private val store: KeyStore get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    /** The public half (SPKI DER, base64), made the first time. */
    @Synchronized
    fun publicKey(): String {
        val cert = store.getCertificate(ALIAS) ?: run { make(); store.getCertificate(ALIAS) }
        return Base64.encodeToString(cert.publicKey.encoded, Base64.NO_WRAP)
    }

    /** `text` signed (SHA256withECDSA, base64). */
    @Synchronized
    fun sign(text: String): String {
        publicKey()
        val s = Signature.getInstance("SHA256withECDSA")
        s.initSign(store.getKey(ALIAS, null) as PrivateKey)
        s.update(text.toByteArray())
        return Base64.encodeToString(s.sign(), Base64.NO_WRAP)
    }

    private fun make() {
        fun spec(strongBox: Boolean) = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setIsStrongBoxBacked(strongBox)
            .build()
        val g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
        try {
            g.initialize(spec(true))
            g.generateKeyPair()
        } catch (e: StrongBoxUnavailableException) {
            g.initialize(spec(false))
            g.generateKeyPair()
        } catch (e: java.security.ProviderException) {
            g.initialize(spec(false))
            g.generateKeyPair()
        }
        runCatching { store.deleteEntry(OLD) }
    }
}
