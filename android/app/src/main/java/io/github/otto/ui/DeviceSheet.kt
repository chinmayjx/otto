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
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import io.github.otto.BrowserService
import kotlin.math.roundToInt

/**
 * The second screen's section menu as a sheet: the sections that are the phone's and the hub's as pills on top, then
 * the user's machines across and what each one has down (Chats, Terminal, Files, Desktop, Status). The finger's place
 * lights up its cell, and the cell's row and column, so it's clear where letting go will land. Pills and cells are
 * the clickable views the screen's press-drag-lift finds (Screen.menuItemAt); a tap works as well.
 *
 * A finger moves through it one way only, whether it came from the title (press-drag-lift) or touched the open
 * sheet: what's under it lights up, and lifting it there picks it. Swiping doesn't scroll. More machines than fit
 * scroll sideways under the pinned section names: hold a finger near the right or left edge and they scroll that way,
 * or tap there for one column; past those lines anywhere (off the sheet too), it keeps scrolling until the finger
 * lifts. Near an edge that can scroll, nothing is picked. It opens scrolled where it was left,
 * with the machine in use in view.
 */
class DeviceSheet(
    private val ctx: Context,
    private val pills: List<Entry>,
    private val rows: List<Entry>,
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

    private val cells = HashMap<View, Pair<Int, Int>>() // cell → (row index, column index)
    private val rowHeads = ArrayList<View>()
    private val colHeads = ArrayList<View>()
    private val columns = ArrayList<LinearLayout>()
    private val pillViews = ArrayList<View>()
    private lateinit var scroll: HorizontalScrollView
    private var hot: View? = null
    private var edgeDir = 0
    private val edgeTick = object : Runnable {
        override fun run() {
            if (edgeDir == 0) return
            scroll.scrollBy(edgeDir * dp(7), 0)
            edgeScrolled = true
            lastX?.let { x -> lastY?.let { y -> focus(itemAt(x, y)) } }
            scroll.postOnAnimation(this)
        }
    }
    /** The sideways scroll, kept: the sheet opens where it was left. */
    private val prefs = ctx.getSharedPreferences("device-sheet", Context.MODE_PRIVATE)
    private var edgeScrolled = false
    private var colW = 0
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
                        else if (dir != 0 && tap) scroll.smoothScrollBy(dir * colW, 0) // a tap on an edge: a column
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

        // The sheet: the names pinned on the left, the machines' columns scrolling beside them.
        val sheet = LinearLayout(ctx)
        sheet.background = round(CARD, dp(12))
        sheet.clipToOutline = true
        val names = LinearLayout(ctx)
        names.orientation = LinearLayout.VERTICAL
        names.addView(View(ctx), LinearLayout.LayoutParams(dp(NAMES_DP), dp(HEAD_DP)))
        for (r in rows) {
            val h = LinearLayout(ctx)
            h.gravity = Gravity.CENTER_VERTICAL
            h.setPadding(dp(10), 0, dp(4), 0)
            h.addView(icon(r.icon, BrowserService.TEXT), LinearLayout.LayoutParams(dp(17), dp(17)))
            h.addView(text(r.name, 12.5f, BrowserService.MUTED).apply { setPadding(dp(8), 0, 0, 0) })
            rowHeads.add(h)
            names.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) }, LinearLayout.LayoutParams(dp(NAMES_DP), 1))
            names.addView(h, LinearLayout.LayoutParams(dp(NAMES_DP), dp(CELL_DP) - 1))
        }
        sheet.addView(names)
        sheet.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) }, LinearLayout.LayoutParams(1, ViewGroup.LayoutParams.MATCH_PARENT))

        scroll = HorizontalScrollView(ctx)
        scroll.isHorizontalScrollBarEnabled = false
        scroll.overScrollMode = View.OVER_SCROLL_NEVER
        scroll.isFillViewport = true
        val cols = LinearLayout(ctx)
        val width = ctx.resources.displayMetrics.widthPixels - dp(16 + 20 + NAMES_DP) - 1
        colW = maxOf(dp(COL_MIN_DP), if (devices.isEmpty()) 0 else width / devices.size)
        for ((j, d) in devices.withIndex()) {
            val col = LinearLayout(ctx)
            col.orientation = LinearLayout.VERTICAL
            val head = LinearLayout(ctx)
            head.orientation = LinearLayout.VERTICAL
            head.gravity = Gravity.CENTER
            head.addView(text(d.name, 12.5f, BrowserService.TEXT).apply { typeface = Typeface.DEFAULT_BOLD; gravity = Gravity.CENTER; setPadding(dp(4), 0, dp(4), 0) },
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            val state = LinearLayout(ctx)
            state.gravity = Gravity.CENTER_VERTICAL
            state.addView(View(ctx).apply { background = dot(d.online) }, LinearLayout.LayoutParams(dp(6), dp(6)))
            state.addView(text(if (d.online) d.arch.ifEmpty { "online" } else "offline", 10f, BrowserService.MUTED).apply { setPadding(dp(4), 0, 0, 0) })
            head.addView(state, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(2) })
            if (!d.online) head.alpha = 0.45f
            colHeads.add(head)
            col.addView(head, LinearLayout.LayoutParams(colW, dp(HEAD_DP)))
            for ((i, r) in rows.withIndex()) {
                col.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) }, LinearLayout.LayoutParams(colW, 1))
                val c = FrameLayout(ctx)
                val on = d.online && has(d, r.id)
                if (on) c.addView(icon(r.icon, BrowserService.TEXT), FrameLayout.LayoutParams(dp(17), dp(17), Gravity.CENTER))
                else c.addView(View(ctx).apply { setBackgroundColor(BrowserService.MUTED); alpha = 0.35f }, FrameLayout.LayoutParams(dp(10), max1(), Gravity.CENTER))
                if (!d.online) c.alpha = 0.45f
                c.isClickable = true
                c.contentDescription = "${r.name} on ${d.name}"
                c.setOnClickListener { pick(r.id, d) }
                cells[c] = i to j
                paintCell(c, false, false)
                col.addView(c, LinearLayout.LayoutParams(colW, dp(CELL_DP) - 1))
            }
            columns.add(col)
            if (j > 0) cols.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) }, LinearLayout.LayoutParams(1, ViewGroup.LayoutParams.MATCH_PARENT))
            cols.addView(col)
        }
        scroll.addView(cols)
        sheet.addView(scroll, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        root.addView(sheet, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(12) })
        if (note != null) {
            root.addView(text(note, 12f, BrowserService.MUTED).apply { setPadding(dp(4), dp(10), dp(4), 0); isSingleLine = false })
        } else if (devices.isEmpty()) {
            root.addView(text("No machines yet. On one: otto setup --hub <hub>", 12f, BrowserService.MUTED).apply { setPadding(dp(4), dp(10), dp(4), 0) })
        }


        // Where it was left; and the machine in use in view.
        scroll.post {
            scroll.scrollTo(prefs.getInt("x", 0), 0)
            val j = devices.indexOfFirst { it.name == current.second }
            if (j >= 0) {
                val col = columns[j]
                val left = col.left
                val right = col.right - scroll.width
                if (scroll.scrollX > left) scroll.scrollTo(left, 0) else if (scroll.scrollX < right) scroll.scrollTo(right, 0)
            }
        }
        scroll.setOnScrollChangeListener { _, x, _, _, _ -> prefs.edit().putInt("x", x).apply() }
        markCurrent()
        return root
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

    /** Which way the machines scroll for a finger here: near the right edge (1) or the left (-1), if they can. */
    fun edgeAt(x: Float, y: Float): Int {
        val loc = IntArray(2)
        scroll.getLocationOnScreen(loc)
        // Only x counts, anywhere below the pills: past the line near the right, or the one near the left (the names
        // column included), it scrolls, above or below the sheet or off it altogether (the gesture stays this
        // window's while the finger is down). Lifting stops it.
        if (y < loc[1]) return 0
        return when {
            x > loc[0] + scroll.width - dp(EDGE_DP) && scroll.canScrollHorizontally(1) -> 1
            x < loc[0] + dp(EDGE_DP) && scroll.canScrollHorizontally(-1) -> -1
            else -> 0
        }
    }

    /** The finger's place while it's down (from the title, or on the sheet): held near an edge, it scrolls. */
    fun dragAt(x: Float, y: Float) {
        lastX = x
        lastY = y
        val dir = edgeAt(x, y)
        if (dir != edgeDir) {
            edgeDir = dir
            scroll.removeCallbacks(edgeTick)
            // After a moment: a tap on the edge scrolls a column instead (and a finger passing by, nothing).
            if (dir != 0) scroll.postDelayed(edgeTick, EDGE_HOLD_MS)
        }
    }

    /** The drag ended (or the sheet went). */
    fun release() {
        edgeDir = 0
        scroll.removeCallbacks(edgeTick)
        focus(null)
    }

    /** Lights up the item (a cell: its row and column too). */
    fun focus(item: View?) {
        if (item === hot) return
        hot = item
        for ((c, _) in cells) paintCell(c, false, false)
        for (p in pillViews) paintPill(p, false)
        rowHeads.forEach { it.background = null }
        colHeads.forEach { it.background = null }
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
        rowHeads[i].setBackgroundColor(ACCENT_BG)
        colHeads[j].setBackgroundColor(ACCENT_BG)
    }

    private fun markCurrent() {
        val (id, dev) = current
        if (dev == null) pillViews.firstOrNull { it.tag == id }?.let { if (it !== hot) it.foreground = ring(dp(11)) }
        else cells.entries.firstOrNull { (_, ij) -> rows[ij.first].id == id && devices[ij.second].name == dev }?.key?.let { if (it !== hot) it.foreground = ring(0) }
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
        private const val NAMES_DP = 92
        private const val HEAD_DP = 46
        private const val CELL_DP = 46
        private const val COL_MIN_DP = 78
        private const val EDGE_DP = 32
        private const val EDGE_HOLD_MS = 250L
        private val CARD = Color.parseColor("#19191d")
        private val ACCENT_BG = Color.parseColor("#2a2540")
        private val BAND = Color.argb(26, 171, 156, 242)
        private val GREEN = Color.parseColor("#5fd38d")
    }
}
