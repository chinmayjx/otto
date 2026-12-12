package io.github.otto

import android.app.Activity
import android.graphics.Typeface
import android.util.TypedValue
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import com.google.android.material.R as M
import com.google.android.material.button.MaterialButton
import com.google.android.material.color.MaterialColors
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.android.material.slider.Slider
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * The assistant's voice settings (Settings › Voice settings), so the user calibrates it for where they are: a noisy
 * street, a quiet room, the loudspeaker. The box owns the list (GET /voice/settings, box/bots voice settings.ts): each
 * setting comes with its label, help, kind (choice, slider, switch), range or options, value, and when it shows. This
 * draws whatever comes, so the app holds no voice constants. Each change goes to the box at once (POST
 * /voice/settings): it applies from the next call, and to a realtime call that's on, so it can be tried mid-call.
 */
class VoiceSettings private constructor(private val a: Activity) {
    private val list = LinearLayout(a).apply { orientation = LinearLayout.VERTICAL }
    private var settings = JSONArray()

    companion object {
        fun show(a: Activity) {
            Thread {
                try {
                    val s = fetch()
                    a.runOnUiThread { VoiceSettings(a).open(s) }
                } catch (e: Exception) {
                    a.runOnUiThread { Toast.makeText(a, "Couldn't get the voice settings: ${e.message}", Toast.LENGTH_LONG).show() }
                }
            }.start()
        }

        private fun fetch(): JSONArray {
            val r = Clips.client().newBuilder().readTimeout(10, TimeUnit.SECONDS).build()
                .newCall(Request.Builder().url("${Clips.BASE}/voice/settings").build()).execute()
            val text = r.use { it.body?.string() ?: "" }
            if (!r.isSuccessful) throw IOException(text.trim().removePrefix("voice: ").ifEmpty { "the box said ${r.code}" })
            return JSONObject(text).getJSONArray("settings")
        }
    }

    private fun open(s: JSONArray) {
        settings = s
        draw()
        val scroll = ScrollView(a).apply { addView(list); setPadding(dp(24), dp(8), dp(24), dp(8)) }
        MaterialAlertDialogBuilder(a)
            .setTitle("Voice settings")
            .setView(scroll)
            .setPositiveButton("Done", null)
            .show()
    }

    private fun values(): Map<String, Any> =
        (0 until settings.length()).map { settings.getJSONObject(it) }.associate { it.getString("key") to it.get("value") }

    /** Whether a setting shows, by its "when": every named setting has one of the listed values. */
    private fun shown(s: JSONObject, now: Map<String, Any>): Boolean {
        val w = s.optJSONObject("when") ?: return true
        return w.keys().asSequence().all { k -> val ok = w.getJSONArray(k); (0 until ok.length()).any { ok.get(it) == now[k] } }
    }

    private fun draw() {
        list.removeAllViews()
        val now = values()
        for (i in 0 until settings.length()) {
            val s = settings.getJSONObject(i)
            if (!shown(s, now)) continue
            list.addView(bold(label(s.getString("label"), 15, color(M.attr.colorOnSurface))), wide().apply { topMargin = dp(14) })
            when (s.getString("kind")) {
                "choice" -> choice(s)
                "slider" -> slider(s)
                "switch" -> switch(s)
            }
            list.addView(label(s.optString("help"), 12, color(M.attr.colorOnSurfaceVariant)), wide().apply { topMargin = dp(2) })
        }
    }

    private fun choice(s: JSONObject) {
        val opts = s.getJSONArray("options")
        val labels = (0 until opts.length()).map { opts.getJSONObject(it).getString("label") }
        val vals = (0 until opts.length()).map { opts.getJSONObject(it).getString("value") }
        val at = vals.indexOf(s.optString("value"))
        val b = MaterialButton(a, null, M.attr.materialButtonOutlinedStyle).apply {
            text = labels.getOrElse(at) { s.optString("value") }
            isAllCaps = false
            setOnClickListener {
                MaterialAlertDialogBuilder(a).setTitle(s.getString("label"))
                    .setSingleChoiceItems(labels.toTypedArray(), at) { d, i -> d.dismiss(); if (i != at) change(s.getString("key"), vals[i]) }
                    .setNegativeButton("Cancel", null).show()
            }
        }
        list.addView(b, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }

    private fun slider(s: JSONObject) {
        val unit = s.optString("unit").let { if (it.isEmpty()) "" else " $it" }
        val step = s.getDouble("step").toFloat()
        val fmt = { v: Float -> if (step >= 1f) "${v.toInt()}$unit" else "%.2f".format(v) + unit }
        val value = label(fmt(s.getDouble("value").toFloat()), 13, color(M.attr.colorPrimary))
        val sl = Slider(a).apply {
            valueFrom = s.getDouble("min").toFloat()
            valueTo = s.getDouble("max").toFloat()
            stepSize = step
            this.value = s.getDouble("value").toFloat().coerceIn(valueFrom, valueTo).let { v -> valueFrom + Math.round((v - valueFrom) / step) * step }
            setLabelFormatter { fmt(it) }
            addOnChangeListener { _, v, _ -> value.text = fmt(v) }
            addOnSliderTouchListener(object : Slider.OnSliderTouchListener {
                override fun onStartTrackingTouch(slider: Slider) {}
                override fun onStopTrackingTouch(slider: Slider) {
                    val v = slider.value
                    change(s.getString("key"), if (step >= 1f) v.toInt() else Math.round(v * 100) / 100.0)
                }
            })
        }
        list.addView(value, wide())
        list.addView(sl, wide())
    }

    private fun switch(s: JSONObject) {
        val sw = MaterialSwitch(a).apply {
            isChecked = s.optBoolean("value")
            text = if (isChecked) "On" else "Off"
            setOnCheckedChangeListener { v, on -> v.text = if (on) "On" else "Off"; change(s.getString("key"), on) }
        }
        list.addView(sw, wide())
    }

    /** Sends one change; what comes back is the new list, drawn again (so settings that depend on it show or hide). */
    private fun change(key: String, value: Any) {
        Thread {
            val err = try {
                val text = VoiceLink.post("/voice/settings", JSONObject().put(key, value), timeout = 10)
                settings = JSONObject(text).getJSONArray("settings")
                null
            } catch (e: Exception) { e.message ?: "can't reach the box" }
            a.runOnUiThread {
                draw()
                if (err != null) Toast.makeText(a, "Couldn't change it: $err", Toast.LENGTH_LONG).show()
            }
        }.start()
    }

    private fun label(s: String, sp: Int, tint: Int) = TextView(a).apply {
        text = s
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp.toFloat())
        setTextColor(tint)
        setLineSpacing(dp(2).toFloat(), 1f)
    }

    private fun bold(t: TextView) = t.apply { setTypeface(typeface, Typeface.BOLD) }
    private fun wide() = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    private fun color(attr: Int) = MaterialColors.getColor(a, attr, "Otto")
    private fun dp(v: Int) = (v * a.resources.displayMetrics.density).toInt()
}
