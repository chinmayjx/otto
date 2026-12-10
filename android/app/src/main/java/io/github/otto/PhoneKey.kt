package io.github.otto

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import android.util.Log
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * This phone's key for the hub (box/relay/src/phone-keys.ts): a P-256 key pair made in the Android Keystore, in
 * StrongBox where the phone has one. Its private half never leaves the Keystore. The tunnel's hello carries the public
 * half; the hub keeps it the first time (with the pairing token) and from then on asks the app to sign a challenge.
 */
object PhoneKey {
    private const val TAG = "OttoPhoneKey"
    private const val ALIAS = "otto-hub"

    private val store: KeyStore get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    /** The public half (SPKI DER, base64), made the first time; null if the Keystore can't make one. */
    @Synchronized
    fun publicKey(): String? = try {
        val cert = store.getCertificate(ALIAS) ?: run { make(); store.getCertificate(ALIAS) }
        Base64.encodeToString(cert.publicKey.encoded, Base64.NO_WRAP)
    } catch (e: Exception) {
        Log.w(TAG, "no key: $e")
        null
    }

    /** What the app signs for its tunnel: "otto-phone <package> <nonce>", SHA256withECDSA, base64. */
    fun sign(text: String): String {
        val key = store.getKey(ALIAS, null) as PrivateKey
        val s = Signature.getInstance("SHA256withECDSA")
        s.initSign(key)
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
            // Some phones say they have StrongBox, then fail to make the key there.
            g.initialize(spec(false))
            g.generateKeyPair()
        }
    }
}
