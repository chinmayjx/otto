package io.github.otto

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG
import android.hardware.biometrics.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import android.hardware.biometrics.BiometricPrompt
import android.os.Bundle
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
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
 * The key that unlocks a Mac's lock screen from the desktop (box/device/src/unlock.ts): a P-256 key in the Android
 * Keystore that signs only right after the owner's fingerprint (or the phone's PIN), each time. The Mac keeps the
 * first public key it's shown and from then on takes only that one; its password never leaves the Mac.
 */
object UnlockKey {
    private const val TAG = "OttoUnlock"
    private const val ALIAS = "otto-unlock"

    private val store: KeyStore get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    /** The public half (SPKI DER, base64), made the first time. */
    @Synchronized
    fun publicKey(): String {
        val cert = store.getCertificate(ALIAS) ?: run { make(); store.getCertificate(ALIAS) }
        return Base64.encodeToString(cert.publicKey.encoded, Base64.NO_WRAP)
    }

    /** A signature ready to be unlocked by the prompt. A key the phone gave up on is made again (the Mac then says so). */
    @Synchronized
    fun signature(): Signature {
        publicKey()
        val s = Signature.getInstance("SHA256withECDSA")
        try {
            s.initSign(store.getKey(ALIAS, null) as PrivateKey)
        } catch (e: KeyPermanentlyInvalidatedException) {
            Log.w(TAG, "the unlock key was invalidated: making a new one")
            store.deleteEntry(ALIAS)
            make()
            s.initSign(store.getKey(ALIAS, null) as PrivateKey)
        }
        return s
    }

    private fun make() {
        fun spec(strongBox: Boolean) = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(true)
            .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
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
    }
}

/**
 * The fingerprint prompt for an unlock, from the desktop page (PageSockets): a see-through activity, since the prompt
 * needs one, that signs `text` with UnlockKey once the owner is recognised, hands the signature back and goes.
 */
class UnlockActivity : Activity() {
    private var answered = false

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (state != null) return // recreated: the prompt is still up
        val signature = try { UnlockKey.signature() } catch (e: Exception) { return done(Result.failure(e)) }
        val prompt = BiometricPrompt.Builder(this)
            .setTitle(intent.getStringExtra("title") ?: "Unlock")
            .setSubtitle("Otto types the Mac's password there; it never leaves the Mac")
            .setAllowedAuthenticators(BIOMETRIC_STRONG or DEVICE_CREDENTIAL)
            .build()
        prompt.authenticate(BiometricPrompt.CryptoObject(signature), CancellationSignal(), mainExecutor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    val r = runCatching {
                        val s = result.cryptoObject!!.signature!!
                        s.update(text.toByteArray())
                        Base64.encodeToString(s.sign(), Base64.NO_WRAP)
                    }
                    done(r)
                }

                override fun onAuthenticationError(code: Int, message: CharSequence) {
                    done(Result.failure(Cancelled(message.toString())))
                }
            })
    }

    private fun done(r: Result<String>) {
        if (!answered) {
            answered = true
            val cb = waiting
            waiting = null
            cb?.invoke(r)
        }
        finish()
        @Suppress("DEPRECATION") overridePendingTransition(0, 0)
    }

    override fun onDestroy() {
        if (!answered && isFinishing) done(Result.failure(Cancelled("cancelled")))
        super.onDestroy()
    }

    class Cancelled(message: String) : Exception(message)

    companion object {
        private var waiting: ((Result<String>) -> Unit)? = null
        private var text = ""

        /** Asks for the owner's fingerprint, then signs `what`; the answer comes on the main thread. */
        fun sign(ctx: Context, title: String, what: String, answer: (Result<String>) -> Unit) {
            waiting?.invoke(Result.failure(Cancelled("another unlock started")))
            waiting = answer
            text = what
            // On top of the second screen, in its task: see-through, so the screen stays up (and the desktop connected)
            // behind the prompt rather than going to the background.
            val intent = Intent(ctx, UnlockActivity::class.java).putExtra("title", title).addFlags(Intent.FLAG_ACTIVITY_NO_ANIMATION)
            val host = ScreenActivity.current?.takeUnless { it.isFinishing || it.isDestroyed }
            if (host != null) host.startActivity(intent) else ctx.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }
}
