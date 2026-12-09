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
 * the user's machines, each its name over a row of tiles like the pills, one per section a machine can have (Chats,
 * Terminal, Files, Desktop, Status), each section in the same column on every machine. Every tile names itself, so
 * nothing needs decoding; the one the screen is on is tinted. The finger's place fills its tile in the accent, and a tip
 * above the finger names it (the finger covers the tile's own name). Pills and tiles are the clickable views the
 * screen's press-drag-lift finds (Screen.menuItemAt); a tap works as well.
 *
 * A finger moves through it one way only, whether it came from the title (press-drag-lift) or touched the open
 * sheet: what's under it lights up, and lifting it there picks it. Swiping doesn't scroll. More machines than fit
 * (MAX_MACHINES) scroll: hold a finger near the bottom or the top and they scroll that way, or tap there for one
 * machine; past those lines (off the sheet too), it keeps scrolling until the finger lifts. Near an edge that can
 * scroll, nothing is picked. It opens scrolled where it was left, with the machine in use in view.
 */
class DeviceSheet(
    private val ctx: Context,
    private val pills: List<Entry>,
    /** What a machine can have, in its tiles' order: Chats, Terminal, Files, Desktop, Status. */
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

    private val cells = HashMap<View, Pair<Int, Int>>() // a machine's tile → (section index, machine index)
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
                        else if (dir != 0 && tap) scroll.smoothScrollBy(0, dir * dp(MACHINE_DP)) // a tap on an edge: a machine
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
            val v = tile(p, 19, 11.5f)
            v.isClickable = true
            v.contentDescription = p.name
            v.setOnClickListener { pick(p.id, null) }
            v.tag = p.id
            pillViews.add(v)
            paintTile(v, false)
            pillRow.addView(v, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { if (i > 0) marginStart = dp(6) })
        }
        root.addView(pillRow)
        // A line across the whole menu: the pills are the phone's and the hub's, the sheet below is the machines'.
        root.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, maxOf(1, dp(1))).apply {
                topMargin = dp(12); marginStart = -dp(10); marginEnd = -dp(10)
            })

        // The machines: each one its name, then a row of tiles like the pills above, one per section in the same column
        // on every machine (a section it hasn't is a gap); the rule between machines is the one under the pills.
        scroll = ScrollView(ctx)
        scroll.isVerticalScrollBarEnabled = false
        scroll.overScrollMode = View.OVER_SCROLL_NEVER
        grid = scroll
        val list = LinearLayout(ctx)
        list.orientation = LinearLayout.VERTICAL
        for ((j, d) in devices.withIndex()) {
            val block = LinearLayout(ctx)
            block.orientation = LinearLayout.VERTICAL
            block.setPadding(dp(10), 0, dp(10), dp(12))
            if (j > 0) list.addView(View(ctx).apply { setBackgroundColor(BrowserService.LINE) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, maxOf(1, dp(1))))
            val opens = sections.map { has(d, it.id) }
            // Its name, quiet: the tiles carry the weight. Online says nothing; offline says so, and since when.
            val head = LinearLayout(ctx)
            head.gravity = Gravity.CENTER_VERTICAL
            head.setPadding(dp(2), dp(12), dp(2), if (opens.any { it }) dp(7) else 0)
            head.addView(text(d.name, 12f, BrowserService.MUTED).apply { typeface = MEDIUM; letterSpacing = 0.02f },
                LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            if (!d.online) head.addView(text(listOfNotNull("offline", d.lastSeen?.let { ago(it) }).joinToString(" · "), 11f, BrowserService.MUTED))
            block.addView(head)
            if (opens.any { it }) {
                val row = LinearLayout(ctx)
                for ((i, r) in sections.withIndex()) {
                    val t = tile(r)
                    if (opens[i]) {
                        t.isClickable = true
                        t.contentDescription = "${r.name} on ${d.name}"
                        t.setOnClickListener { pick(r.id, d) }
                        cells[t] = i to j
                        paintTile(t, false)
                    } else {
                        for (k in 0 until t.childCount) t.getChildAt(k).alpha = 0.25f
                    }
                    row.addView(t, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { if (i > 0) marginStart = dp(6) })
                }
                block.addView(row)
            }
            machineRows.add(block)
            list.addView(block)
        }
        scroll.addView(list)
        // As tall as its machines, up to MAX_MACHINES of them: past that it scrolls (edges, as above). Full width, so the
        // rules between machines meet the sheet's edges as the one under the pills does.
        root.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
            if (devices.size > MAX_MACHINES) dp(MACHINE_DP) * MAX_MACHINES else ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            marginStart = -dp(10); marginEnd = -dp(10)
        })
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
        // one near the top, it scrolls, wherever x is (the gesture stays this window's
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
        tip.text = "${d.name} · ${r.name}" // the finger covers the tile's own name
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
        for (c in cells.keys) paintTile(c, false)
        for (p in pillViews) paintTile(p, false)
        markCurrent()
        if (item == null) return
        item.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
        paintTile(item, true)
    }

    /** Where the screen is: its pill or tile tinted, its icon in the accent and its name light (not while lit). */
    private fun markCurrent() {
        val (id, dev) = current
        val v = if (dev == null) pillViews.firstOrNull { it.tag == id }
            else cells.entries.firstOrNull { (_, ij) -> sections[ij.first].id == id && devices[ij.second].name == dev }?.key
        if (v == null || v === hot) return
        v.background = round(ACCENT_BG, dp(11))
        tint(v, BrowserService.ACCENT, ON_ACCENT_BG)
    }

    /** A pill or a tile: lit (the finger's) in the accent, otherwise plain. */
    private fun paintTile(v: View, lit: Boolean) {
        v.background = round(if (lit) BrowserService.ACCENT else CARD, dp(11))
        if (lit) tint(v, BrowserService.ON_ACCENT, BrowserService.ON_ACCENT) else tint(v, BrowserService.TEXT, BrowserService.MUTED)
    }

    /** A tile's icon and name in these colours. */
    private fun tint(v: View, iconColor: Int, textColor: Int) {
        if (v is ImageView) v.setColorFilter(iconColor)
        if (v is TextView) v.setTextColor(textColor)
        if (v is ViewGroup) for (k in 0 until v.childCount) tint(v.getChildAt(k), iconColor, textColor)
    }

    /** A tile: the icon over its name, as the pills are. */
    private fun tile(e: Entry, iconDp: Int = 18, sp: Float = 11f) = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        setPadding(0, dp(9), 0, dp(7))
        addView(icon(e.icon, BrowserService.TEXT), LinearLayout.LayoutParams(dp(iconDp), dp(iconDp)))
        addView(text(e.name, sp, BrowserService.MUTED).apply { gravity = Gravity.CENTER; setPadding(dp(2), dp(4), dp(2), 0) },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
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
    private fun dp(v: Int) = (v * ctx.resources.displayMetrics.density).roundToInt()

    companion object {
        /** About a machine's height (its name and tiles, and the rule): how far a tap on an edge scrolls. */
        private const val MACHINE_DP = 88
        private const val MAX_MACHINES = 6
        private const val TIP_ABOVE_DP = 56
        private const val EDGE_DP = 32
        private const val EDGE_HOLD_MS = 250L
        private val CARD = Color.parseColor("#242428") // a step up from the sheet (FIELD, #17171a), so a tile reads as one
        private val ACCENT_BG = Color.parseColor("#2a2540")
        private val ON_ACCENT_BG = Color.parseColor("#e4deff")
        private val MEDIUM = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    }
}
