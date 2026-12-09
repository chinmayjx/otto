package io.github.otto.ui

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import io.github.otto.BrowserService
import kotlin.math.roundToInt

/**
 * The second screen's section menu as a sheet: the sections that are the phone's and the hub's as pills on top, then
 * a grid: what a machine can have across (Chats, Terminal, Files, Desktop, Status), the user's machines down. A phone
 * is tall: the machines get the rows, and the five sections fit across without scrolling. The finger's place lights
 * up its cell, and the cell's row and column, so it's clear where letting go will land. Pills and cells are the
 * clickable views the screen's press-drag-lift finds (Screen.menuItemAt); a tap works as well.
 *
 * A finger moves through it one way only, whether it came from the title (press-drag-lift) or touched the open
 * sheet: what's under it lights up, and lifting it there picks it. Swiping doesn't scroll. More machines than fit
 * (MAX_ROWS) scroll under the pinned section names: hold a finger near the bottom or the top and they scroll that way,
 * or tap there for one row; past those lines (off the sheet too), it keeps scrolling until the finger lifts. Near an
 * edge that can scroll, nothing is picked. It opens scrolled where it was left, with the machine in use in view.
 */
class DeviceSheet(
    private val ctx: Context,
    private val pills: List<Entry>,
    /** What a machine can have, across: Chats, Terminal, Files, Desktop, Status. */
    private val sections: List<Entry>,
    private val devices: List<DeviceItem>,
    /** What a machine has: its chats; the rest only on the relay's own machine, for now. */
    private val has: (DeviceItem, Int) -> Boolean,
    /** Where the screen is: a pill's or a row's id, and the machine for a row. */
    private val current: Pair<Int, String?>,
    /** A line under the machines: the hub not answering. */
    private val note: String?,
    private val pick: (Int, DeviceItem?) -> Unit,
) {
    class Entry(val id: Int, val icon: Int, val name: String)

    private val cells = HashMap<View, Pair<Int, Int>>() // cell → (section index, machine index)
    private val sectionHeads = ArrayList<View>()
    private val machineHeads = ArrayList<View>()
    private val machineRows = ArrayList<View>()
    private val pillViews = ArrayList<View>()
    private lateinit var scroll: ScrollView
    private lateinit var grid: View
    /** Above the finger, while it's on a cell: the machine and the section ("lenovo · Terminal"), or why not. */
    private lateinit var tip: TextView
    private lateinit var frame: FrameLayout
    private var hot: View? = null
    private var edgeDir = 0
    private val edgeTick = object : Runnable {
        override fun run() {
            if (edgeDir == 0) return
            scroll.scrollBy(0, edgeDir * dp(7))
            edgeScrolled = true
            lastX?.let { x -> lastY?.let { y -> focus(itemAt(x, y)); tipAt(x, y) } }
            scroll.postOnAnimation(this)
        }
    }
    /** The scroll, kept: the sheet opens where it was left. */
    private val prefs = ctx.getSharedPreferences("device-sheet", Context.MODE_PRIVATE)
    private var edgeScrolled = false
    private var lastX: Float? = null
    private var lastY: Float? = null

    val view: View = build()

    private fun build(): View {
        val root = object : LinearLayout(ctx) {
            // A finger on the open sheet does what one dragged from the title does (dragAt): the sheet takes all of
            // it, so nothing scrolls by swiping and nothing is clicked but what the finger lifts over.
            private var downAt = 0L

            override fun dispatchTouchEvent(e: MotionEvent): Boolean {
                when (e.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        downAt = e.eventTime
                        edgeScrolled = false
                        focus(itemAt(e.rawX, e.rawY))
                        dragAt(e.rawX, e.rawY)
                    }
                    MotionEvent.ACTION_MOVE -> {
                        focus(itemAt(e.rawX, e.rawY))
                        dragAt(e.rawX, e.rawY)
                    }
                    MotionEvent.ACTION_UP -> {
                        val item = itemAt(e.rawX, e.rawY)
                        val dir = edgeAt(e.rawX, e.rawY)
                        val tap = e.eventTime - downAt < EDGE_HOLD_MS && !edgeScrolled
                        release()
                        if (item != null) item.performClick()
                        else if (dir != 0 && tap) scroll.smoothScrollBy(0, dir * dp(CELL_DP)) // a tap on an edge: a row
                    }
                    MotionEvent.ACTION_CANCEL -> release()
                }
                return true
            }
        }
        root.orientation = LinearLayout.VERTICAL
        root.setPadding(dp(10), dp(10), dp(10), dp(10))

        // The pills: the phone's and the hub's sections.
        val pillRow = LinearLayout(ctx)
        for ((i, p) in pills.withIndex()) {
            val v = LinearLayout(ctx)
            v.orientation = LinearLayout.VERTICAL
            v.gravity = Gravity.CENTER
            v.setPadding(0, dp(9), 0, dp(7))
            v.addView(icon(p.icon, BrowserService.TEXT), LinearLayout.LayoutParams(dp(19), dp(19)))
            v.addView(text(p.name, 11.5f, BrowserService.MUTED).apply { gravity = Gravity.CENTER; setPadding(dp(2), dp(4), dp(2), 0) },
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            v.isClickable = true
            v.contentDescription = p.name
            v.setOnClickListener { pick(p.id, null) }
            v.tag = p.id
            pillViews.add(v)
            paintPill(v, false)
            pillRow.addView(v, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { if (i > 0) marginStart = dp(6) })
        }
        root.addView(pillRow)
        // A line across the whole menu: the pills are the phone's and the hub's, the sheet below is the machines'.
        root.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, maxOf(1, dp(1))).apply {
                topMargin = dp(12); marginStart = -dp(10); marginEnd = -dp(10)
            })

        // The grid: the sections across the top, pinned; under them a row per machine, its name first.
        val sheet = LinearLayout(ctx)
        sheet.orientation = LinearLayout.VERTICAL
        sheet.background = round(CARD, dp(12))
        sheet.clipToOutline = true
        grid = sheet
        // The sections as icons only (five names don't fit across); the tip above the finger names them.
        val head = LinearLayout(ctx)
        head.addView(View(ctx), LinearLayout.LayoutParams(dp(NAMES_DP), dp(HEAD_DP)))
        for (r in sections) {
            val h = FrameLayout(ctx)
            h.addView(icon(r.icon, BrowserService.TEXT), FrameLayout.LayoutParams(dp(19), dp(19), Gravity.CENTER))
            h.contentDescription = r.name
            sectionHeads.add(h)
            head.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) }, LinearLayout.LayoutParams(1, ViewGroup.LayoutParams.MATCH_PARENT))
            head.addView(h, LinearLayout.LayoutParams(0, dp(HEAD_DP), 1f))
        }
        sheet.addView(head)

        scroll = ScrollView(ctx)
        scroll.isVerticalScrollBarEnabled = false
        scroll.overScrollMode = View.OVER_SCROLL_NEVER
        val list = LinearLayout(ctx)
        list.orientation = LinearLayout.VERTICAL
        for ((j, d) in devices.withIndex()) {
            list.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1))
            val row = LinearLayout(ctx)
            val name = LinearLayout(ctx)
            name.orientation = LinearLayout.VERTICAL
            name.gravity = Gravity.CENTER_VERTICAL
            name.setPadding(dp(10), 0, dp(4), 0)
            name.addView(text(d.name, 12.5f, BrowserService.TEXT).apply { typeface = Typeface.DEFAULT_BOLD })
            val state = LinearLayout(ctx)
            state.gravity = Gravity.CENTER_VERTICAL
            state.addView(View(ctx).apply { background = dot(d.online) }, LinearLayout.LayoutParams(dp(6), dp(6)))
            state.addView(text(if (d.online) d.arch.ifEmpty { "online" } else "offline", 10f, BrowserService.MUTED).apply { setPadding(dp(4), 0, 0, 0) })
            name.addView(state, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(2) })
            if (!d.online) name.alpha = 0.45f
            machineHeads.add(name)
            row.addView(name, LinearLayout.LayoutParams(dp(NAMES_DP), ViewGroup.LayoutParams.MATCH_PARENT))
            for ((i, r) in sections.withIndex()) {
                row.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) }, LinearLayout.LayoutParams(1, ViewGroup.LayoutParams.MATCH_PARENT))
                val c = FrameLayout(ctx)
                val on = has(d, r.id) // whether it opens now: online, or the panel's machine's Status while it's off
                if (on) c.addView(icon(r.icon, BrowserService.TEXT), FrameLayout.LayoutParams(dp(17), dp(17), Gravity.CENTER))
                else c.addView(View(ctx).apply { setBackgroundColor(BrowserService.MUTED); alpha = 0.35f }, FrameLayout.LayoutParams(dp(10), max1(), Gravity.CENTER))
                if (!on && !d.online) c.alpha = 0.45f
                c.isClickable = true
                c.contentDescription = "${r.name} on ${d.name}"
                c.setOnClickListener { pick(r.id, d) }
                cells[c] = i to j
                paintCell(c, false, false)
                row.addView(c, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
            }
            machineRows.add(row)
            list.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(CELL_DP) - 1))
        }
        scroll.addView(list)
        // As tall as its machines, up to MAX_ROWS of them: past that it scrolls (edges, as above).
        sheet.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
            if (devices.size > MAX_ROWS) dp(CELL_DP) * MAX_ROWS else ViewGroup.LayoutParams.WRAP_CONTENT))
        root.addView(sheet, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(12) })
        if (note != null) {
            root.addView(text(note, 12f, BrowserService.MUTED).apply { setPadding(dp(4), dp(10), dp(4), 0); isSingleLine = false })
        } else if (devices.isEmpty()) {
            root.addView(text("No machines yet. On one: otto setup --hub <hub>", 12f, BrowserService.MUTED).apply { setPadding(dp(4), dp(10), dp(4), 0) })
        }


        // Where it was left; and the machine in use in view.
        scroll.post {
            scroll.scrollTo(0, prefs.getInt("y", 0))
            val j = devices.indexOfFirst { it.name == current.second }
            if (j >= 0) {
                val row = machineRows[j]
                val bottom = row.bottom - scroll.height
                if (scroll.scrollY > row.top) scroll.scrollTo(0, row.top) else if (scroll.scrollY < bottom) scroll.scrollTo(0, bottom)
            }
        }
        scroll.setOnScrollChangeListener { _, _, y, _, _ -> prefs.edit().putInt("y", y).apply() }
        markCurrent()
        // The tip floats over the sheet, above the finger (moved there in tipAt).
        frame = FrameLayout(ctx)
        frame.addView(root)
        tip = text("", 13f, BrowserService.ON_ACCENT).apply {
            typeface = Typeface.DEFAULT_BOLD
            background = round(BrowserService.ACCENT, dp(9))
            setPadding(dp(11), dp(6), dp(11), dp(6))
            elevation = dp(6).toFloat()
            visibility = View.GONE
        }
        frame.addView(tip, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        return frame
    }

    /** The pill or cell under a point on the screen. */
    fun itemAt(x: Float, y: Float): View? {
        pillViews.firstOrNull { inside(it, x, y) }?.let { return it }
        if (!inside(scroll, x, y) || edgeAt(x, y) != 0) return null
        return cells.keys.firstOrNull { inside(it, x, y) }
    }

    private val loc = IntArray(2)
    private fun inside(v: View, x: Float, y: Float): Boolean {
        if (!v.isShown) return false
        v.getLocationOnScreen(loc)
        return x >= loc[0] && y >= loc[1] && x < loc[0] + v.width && y < loc[1] + v.height
    }

    /** Which way the machines scroll for a finger here: near the bottom (1) or the top (-1), if they can. */
    fun edgeAt(x: Float, y: Float): Int {
        val loc = IntArray(2)
        grid.getLocationOnScreen(loc)
        val gridTop = loc[1]
        scroll.getLocationOnScreen(loc)
        // Only y counts, from the grid's top down: past the line near the bottom (below the sheet too), or above the
        // one near the top (the section names included), it scrolls, wherever x is (the gesture stays this window's
        // while the finger is down). The pills above don't. Lifting stops it.
        if (y < gridTop) return 0
        return when {
            y > loc[1] + scroll.height - dp(EDGE_DP) && scroll.canScrollVertically(1) -> 1
            y < loc[1] + dp(EDGE_DP) && scroll.canScrollVertically(-1) -> -1
            else -> 0
        }
    }

    /** The finger's place while it's down (from the title, or on the sheet): held near an edge, it scrolls. */
    fun dragAt(x: Float, y: Float) {
        lastX = x
        lastY = y
        tipAt(x, y)
        val dir = edgeAt(x, y)
        if (dir != edgeDir) {
            edgeDir = dir
            scroll.removeCallbacks(edgeTick)
            // After a moment: a tap on the edge scrolls a row instead (and a finger passing by, nothing).
            if (dir != 0) scroll.postDelayed(edgeTick, EDGE_HOLD_MS)
        }
    }

    /** The tip above the finger at x, y (on the screen), for the lit cell; gone over anything else. */
    private fun tipAt(x: Float, y: Float) {
        val at = hot?.let { cells[it] }
        if (at == null) { tip.visibility = View.GONE; return }
        val (i, j) = at
        val d = devices[j]
        val r = sections[i]
        tip.text = when {
            has(d, r.id) -> "${d.name} · ${r.name}"
            !d.online -> "${d.name} is offline"
            else -> "${d.name} has no ${r.name}"
        }
        tip.visibility = View.VISIBLE
        tip.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        val loc = IntArray(2)
        frame.getLocationOnScreen(loc)
        val w = tip.measuredWidth
        // Above the finger, clear of it (a thumb covers ~50 dp above its touch point), and inside the sheet.
        tip.translationX = (x - loc[0] - w / 2f).coerceIn(0f, maxOf(0f, (frame.width - w).toFloat()))
        tip.translationY = maxOf(0f, y - loc[1] - dp(TIP_ABOVE_DP) - tip.measuredHeight)
    }

    /** The drag ended (or the sheet went). */
    fun release() {
        edgeDir = 0
        tip.visibility = View.GONE
        scroll.removeCallbacks(edgeTick)
        focus(null)
    }

    /** Lights up the item (a cell: its row and column too). */
    fun focus(item: View?) {
        if (item === hot) return
        hot = item
        for ((c, _) in cells) paintCell(c, false, false)
        for (p in pillViews) paintPill(p, false)
        sectionHeads.forEach { it.background = null }
        machineHeads.forEach { it.background = null }
        markCurrent()
        if (item == null) return
        item.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
        val at = cells[item]
        if (at == null) {
            paintPill(item, true)
            return
        }
        val (i, j) = at
        for ((c, ij) in cells) if (c !== item && (ij.first == i || ij.second == j)) paintCell(c, false, true)
        paintCell(item, true, false)
        sectionHeads[i].setBackgroundColor(ACCENT_BG)
        machineHeads[j].setBackgroundColor(ACCENT_BG)
    }

    private fun markCurrent() {
        val (id, dev) = current
        if (dev == null) pillViews.firstOrNull { it.tag == id }?.let { if (it !== hot) it.foreground = ring(dp(11)) }
        else cells.entries.firstOrNull { (_, ij) -> sections[ij.first].id == id && devices[ij.second].name == dev }?.key?.let { if (it !== hot) it.foreground = ring(0) }
    }

    private fun paintPill(v: View, lit: Boolean) {
        v.background = round(if (lit) BrowserService.ACCENT else CARD, dp(11))
        v.foreground = null
        tintAll(v, if (lit) BrowserService.ON_ACCENT else null)
    }

    private fun paintCell(v: View, lit: Boolean, band: Boolean) {
        v.setBackgroundColor(if (lit) BrowserService.ACCENT else if (band) BAND else Color.TRANSPARENT)
        v.foreground = null
        tintAll(v, if (lit) BrowserService.ON_ACCENT else null)
    }

    /** Icons and words on a lit item in the accent's ink; back to their own colours otherwise. */
    private fun tintAll(v: View, ink: Int?) {
        if (v is ImageView) v.setColorFilter(ink ?: BrowserService.TEXT)
        if (v is TextView) v.setTextColor(ink ?: BrowserService.MUTED)
        if (v is ViewGroup) for (k in 0 until v.childCount) tintAll(v.getChildAt(k), ink)
    }

    private fun text(s: String, sp: Float, color: Int) = TextView(ctx).apply {
        text = s
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
        setTextColor(color)
        isSingleLine = true
        ellipsize = TextUtils.TruncateAt.END
    }

    private fun icon(res: Int, color: Int) = ImageView(ctx).apply {
        setImageResource(res)
        setColorFilter(color)
    }

    private fun round(color: Int, r: Int) = GradientDrawable().apply { setColor(color); cornerRadius = r.toFloat() }
    private fun ring(r: Int) = GradientDrawable().apply { setStroke(dp(3) / 2, BrowserService.ACCENT); cornerRadius = r.toFloat() }
    private fun dot(on: Boolean) = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        if (on) setColor(GREEN) else setStroke(maxOf(1, dp(1)), BrowserService.MUTED)
    }
    private fun max1() = maxOf(1, dp(3) / 2)
    private fun dp(v: Int) = (v * ctx.resources.displayMetrics.density).roundToInt()

    companion object {
        private const val NAMES_DP = 104
        private const val HEAD_DP = 46
        private const val CELL_DP = 46
        private const val MAX_ROWS = 9
        private const val TIP_ABOVE_DP = 56
        private const val EDGE_DP = 32
        private const val EDGE_HOLD_MS = 250L
        private val CARD = Color.parseColor("#19191d")
        private val ACCENT_BG = Color.parseColor("#2a2540")
        private val BAND = Color.argb(26, 171, 156, 242)
        private val GREEN = Color.parseColor("#5fd38d")
    }
}
