package io.github.otto

import android.app.Activity
import android.app.AlertDialog
import android.app.DatePickerDialog
import android.app.Dialog
import android.app.TimePickerDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.view.WindowManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale

/**
 * The pickers a page's form fields open: a <select>'s list, a date or time field's calendar or clock, and a file
 * input's file picker.
 *
 * WebView opens the first two as dialogs on its own context, and a file input through the app (onShowFileChooser).
 * The browser's WebViews live in a service (BrowserService, drawn into the screen through SurfaceControlViewHost),
 * which has no activity window for a dialog to sit on: Android refuses the window ("unknown token null"), and a tap
 * on a dropdown did nothing. So a script in every page and frame catches those taps, stops WebView's own picker, and
 * asks for this one: a dialog drawn over other apps (the permission Otto has for the handle), whose choice goes back
 * to the field as if picked there (its value set, then input and change events). Files go through FilePickActivity,
 * as an activity is what can ask another app for a file.
 */
object Pickers {
    private const val TAG = "Pickers"

    /** Catches taps on dropdowns and date or time fields, in every frame, and asks for a picker through ottoPick. */
    private val SCRIPT = """
(() => {
  if (window.__ottoPick || typeof ottoPick === 'undefined') return;
  window.__ottoPick = true;
  const DATES = { date: 1, time: 1, 'datetime-local': 1, month: 1 };
  let field = null;
  const target = e => {
    const el = e.target && e.target.closest ? e.target.closest('select, input') : null;
    if (!el || el.disabled || el.readOnly && el.tagName === 'INPUT') return null;
    if (el.tagName === 'SELECT') return el.size > 1 && !el.multiple ? null : el; // a list box shows its options itself
    return DATES[el.type] ? el : null;
  };
  const ask = el => {
    field = el;
    if (el.tagName === 'SELECT') {
      const options = [...el.options].map((o, i) => ({ i, label: (o.label || o.text).trim(),
        group: o.parentElement.tagName === 'OPTGROUP' ? o.parentElement.label : '', disabled: o.disabled || o.parentElement.disabled,
        selected: o.selected }));
      ottoPick.postMessage(JSON.stringify({ kind: 'select', multiple: el.multiple, options }));
    } else {
      ottoPick.postMessage(JSON.stringify({ kind: el.type, value: el.value, min: el.min, max: el.max }));
    }
  };
  // A tap is mousedown then click: WebView's own picker would open on one of them, so both are stopped.
  document.addEventListener('mousedown', e => { const el = target(e); if (!el) return; e.preventDefault(); el.focus(); ask(el); }, true);
  document.addEventListener('click', e => { if (target(e)) e.preventDefault(); }, true);
  ottoPick.onmessage = m => {
    const el = field, r = JSON.parse(m.data);
    if (!el || !el.isConnected) return;
    if (el.tagName === 'SELECT') {
      if (el.multiple) [...el.options].forEach((o, i) => { o.selected = r.picked.includes(i); });
      else el.selectedIndex = r.picked[0];
    } else el.value = r.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
})();
""".trimIndent()

    /** Set a new tab's WebView up for the pickers. ctx: the browser's themed context, for the dialogs. */
    fun install(web: WebView, ctx: Context) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            Log.w(TAG, "this WebView can't run the pickers' script: dropdowns won't open")
            return
        }
        WebViewCompat.addWebMessageListener(web, "ottoPick", setOf("*")) { _, message, _, _, reply ->
            try {
                show(ctx, JSONObject(message.data ?: return@addWebMessageListener), reply)
            } catch (e: Exception) {
                Log.w(TAG, "picker: $e")
            }
        }
        WebViewCompat.addDocumentStartJavaScript(web, SCRIPT, setOf("*"))
    }

    private fun show(ctx: Context, ask: JSONObject, reply: JavaScriptReplyProxy) {
        val answer = { o: JSONObject -> reply.postMessage(o.toString()) }
        val d: Dialog = when (val kind = ask.getString("kind")) {
            "select" -> select(ctx, ask, answer)
            "date", "month" -> date(ctx, ask.optString("value"), ask.optString("min"), ask.optString("max"), kind == "month") { v ->
                answer(JSONObject().put("value", v))
            }
            "time" -> time(ctx, ask.optString("value")) { v -> answer(JSONObject().put("value", v)) }
            "datetime-local" -> {
                val v = ask.optString("value")
                date(ctx, v.substringBefore('T'), ask.optString("min").substringBefore('T'), ask.optString("max").substringBefore('T'), false) { day ->
                    if (day.isEmpty()) answer(JSONObject().put("value", ""))
                    else overlay(time(ctx, v.substringAfter('T', "")) { t -> answer(JSONObject().put("value", if (t.isEmpty()) "" else "${day}T$t")) }).show()
                }
            }
            else -> return
        }
        overlay(d).show()
    }

    /** A dialog over every app: the browser has no activity window to put one on. */
    private fun overlay(d: Dialog): Dialog {
        d.window?.setType(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY)
        return d
    }

    private fun select(ctx: Context, ask: JSONObject, answer: (JSONObject) -> Unit): Dialog {
        val all = ask.getJSONArray("options")
        val items = (0 until all.length()).map { all.getJSONObject(it) }.filter { !it.optBoolean("disabled") }
        val labels = items.map { o ->
            val g = o.optString("group")
            val l = o.optString("label").ifEmpty { " " }
            if (g.isEmpty()) l else "$g · $l"
        }.toTypedArray()
        val b = AlertDialog.Builder(ctx)
        if (ask.optBoolean("multiple")) {
            val on = BooleanArray(items.size) { items[it].optBoolean("selected") }
            b.setMultiChoiceItems(labels, on) { _, i, checked -> on[i] = checked }
            b.setPositiveButton(android.R.string.ok) { _, _ ->
                answer(JSONObject().put("picked", JSONArray(items.indices.filter { on[it] }.map { items[it].getInt("i") })))
            }
            b.setNegativeButton(android.R.string.cancel, null)
        } else {
            b.setSingleChoiceItems(labels, items.indexOfFirst { it.optBoolean("selected") }) { d, i ->
                answer(JSONObject().put("picked", JSONArray(listOf(items[i].getInt("i")))))
                d.dismiss()
            }
        }
        return b.create()
    }

    /** A yyyy-mm-dd (or yyyy-mm) field's calendar. Clear empties the field. */
    private fun date(ctx: Context, value: String, min: String, max: String, month: Boolean, done: (String) -> Unit): Dialog {
        val c = parseDay(value) ?: Calendar.getInstance()
        val d = DatePickerDialog(ctx, { _, y, m, day ->
            done(if (month) String.format(Locale.ROOT, "%04d-%02d", y, m + 1) else String.format(Locale.ROOT, "%04d-%02d-%02d", y, m + 1, day))
        }, c.get(Calendar.YEAR), c.get(Calendar.MONTH), c.get(Calendar.DAY_OF_MONTH))
        parseDay(min)?.let { d.datePicker.minDate = it.timeInMillis }
        parseDay(max)?.let { d.datePicker.maxDate = it.timeInMillis }
        d.setButton(Dialog.BUTTON_NEUTRAL, "Clear") { _, _ -> done("") }
        return d
    }

    private fun time(ctx: Context, value: String, done: (String) -> Unit): Dialog {
        val p = value.split(':')
        val now = Calendar.getInstance()
        val h = p.getOrNull(0)?.toIntOrNull() ?: now.get(Calendar.HOUR_OF_DAY)
        val m = p.getOrNull(1)?.toIntOrNull() ?: now.get(Calendar.MINUTE)
        val d = TimePickerDialog(ctx, { _, hh, mm -> done(String.format(Locale.ROOT, "%02d:%02d", hh, mm)) }, h, m,
            android.text.format.DateFormat.is24HourFormat(ctx))
        d.setButton(Dialog.BUTTON_NEUTRAL, "Clear") { _, _ -> done("") }
        return d
    }

    /** yyyy-mm-dd or yyyy-mm (the 1st), or null. */
    private fun parseDay(s: String): Calendar? {
        val p = s.split('-').map { it.toIntOrNull() ?: return null }
        if (p.size < 2) return null
        return Calendar.getInstance().apply { clear(); set(p[0], p[1] - 1, p.getOrNull(2) ?: 1) }
    }

    // ---- Files ----

    private var waiting: ValueCallback<Array<Uri>>? = null

    /** A file input was tapped (WebChromeClient.onShowFileChooser): pick through FilePickActivity. */
    fun files(ctx: Context, callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
        waiting?.onReceiveValue(null) // an earlier one never came back: WebView waits for an answer to each
        waiting = callback
        val pick = params.createIntent()
        if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        ctx.startActivity(Intent(ctx, FilePickActivity::class.java).putExtra("pick", pick).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return true
    }

    internal fun filesPicked(uris: Array<Uri>?) {
        waiting?.onReceiveValue(uris)
        waiting = null
    }
}

/** Asks another app (the files or photos app) for the files a page's file input wants, and hands them to the page. */
class FilePickActivity : Activity() {
    private var answered = false

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (state != null) return // back after being recreated: the pick is still on its way
        @Suppress("DEPRECATION") val pick = intent.getParcelableExtra<Intent>("pick")
        try {
            @Suppress("DEPRECATION") startActivityForResult(pick, 1)
        } catch (e: ActivityNotFoundException) {
            Log.w("Pickers", "no app to pick files: $e")
            finish()
        }
    }

    @Deprecated("startActivityForResult")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION") super.onActivityResult(requestCode, resultCode, data)
        val clip = data?.clipData
        val uris = when {
            resultCode != RESULT_OK -> null
            clip != null && clip.itemCount > 0 -> Array(clip.itemCount) { clip.getItemAt(it).uri }
            else -> WebChromeClient.FileChooserParams.parseResult(resultCode, data)
        }
        answered = true
        Pickers.filesPicked(uris)
        finish()
    }

    override fun onDestroy() {
        if (!answered && isFinishing) Pickers.filesPicked(null)
        super.onDestroy()
    }
}
