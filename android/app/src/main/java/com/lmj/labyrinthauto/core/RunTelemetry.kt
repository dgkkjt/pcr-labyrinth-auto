package com.lmj.labyrinthauto.core

import android.content.Context
import android.os.Build
import android.os.SystemClock
import com.lmj.labyrinthauto.BuildConfig
import com.lmj.labyrinthauto.reroll.RerollSettings
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * ★PC 端监控用的**结构化快照**（2026-12-07）。
 *
 * 目的：给 PC 一个稳定的观测面（`docs/design.md` 在 `labyrinth_monitor/`），而不是让它解析日志文本。
 * 这个对象**只管记录**，不做任何判断、不发任何命令 —— 关掉 PC 连接后它仍然只是几个 volatile 字段，
 * 对跑批没有任何影响（红线：Android 端必须能独立运行）。
 *
 * 字段分三类：
 *  1. 直接读 [AppState]（页面、服务状态）—— 不复制；
 *  2. 循环里显式喂进来的（[onGameTick]、[onMazeCounts]）—— 每轮本来就要读这些值，顺手记一份；
 *  3. 日志环 [onLog] —— 带单调 seq，PC 增量拉取，不需要每次拉全文。
 *
 * ★所有可能过期的字段都带时间戳：PC 显示"角色 27 / 遗物 15（2 分钟前）"才有意义。
 */
object RunTelemetry {

    /** 日志环容量：够 PC 断线几分钟后补齐，也不占内存 */
    private const val LOG_RING = 500

    private val startedElapsed = SystemClock.elapsedRealtime()

    // ───────────── 日志环（seq 单调） ─────────────

    data class LogEntry(val seq: Long, val ts: Long, val line: String)

    data class LogPage(val latest: Long, val entries: List<LogEntry>, val gap: Boolean)

    private val logLock = Any()
    private val logRing = ArrayDeque<LogEntry>()

    @Volatile
    private var logSeq = 0L

    /**
     * 快照自己的序号：每次 [snapshot] +1。
     * ★不能拿 logSeq 当快照序号 —— 安静但健康的局日志不涨，PC 会误判"卡死"。
     */
    private var snapSeq = 0L

    fun logSeqNow(): Long = logSeq

    /** [AppState.addLog] 每行都会调一次（单线程写 + 极轻量） */
    fun onLog(stamped: String) {
        synchronized(logLock) {
            logSeq += 1
            logRing.addLast(LogEntry(logSeq, System.currentTimeMillis(), stamped))
            while (logRing.size > LOG_RING) logRing.removeFirst()
        }
    }

    /** 增量取日志：`since` = 调用方已有的最大 seq；返回 `since` 之后的部分 */
    fun logSince(since: Long, limit: Int = 200): LogPage {
        synchronized(logLock) {
            val first = logRing.firstOrNull()?.seq ?: 0L
            val gap = since + 1 < first
            val out = ArrayList<LogEntry>(minOf(limit, logRing.size))
            for (e in logRing) {
                if (e.seq <= since) continue
                out.add(e)
                if (out.size >= limit) break
            }
            return LogPage(logSeq, out, gap)
        }
    }

    // ───────────── 循环喂进来的观测点 ─────────────

    /** 最后一次成功拿到 gameTick */
    @Volatile
    var lastTickAt: Long = 0L
        private set

    /** 最后一次"业务在推进"（帧涨 / act 变 / 页面变 / 迷宫计数更新） */
    @Volatile
    var lastProgressAt: Long = 0L
        private set

    /** 最近一次 gameTick 的原始读数（null = 还没读到） */
    @Volatile
    var tick: JSONObject? = null
        private set

    private var frameLast = -1L
    private var actLast = -1L
    private var actAt = 0L
    private var pageLast: String? = null

    /** 3 层商店后的 S 计数（只在那个检查点更新一次，所以必须带时间） */
    @Volatile
    var units: Int = -1
        private set
    @Volatile
    var relics: Int = -1
        private set
    @Volatile
    var scoreProxy: Int = -1
        private set
    @Volatile
    var scoreLine: Int = -1
        private set
    @Volatile
    var mazeAt: Long = 0L
        private set

    fun onMazeCounts(units: Int, relics: Int, score: Int, line: Int) {
        this.units = units
        this.relics = relics
        this.scoreProxy = score
        this.scoreLine = line
        this.mazeAt = System.currentTimeMillis()
        lastProgressAt = this.mazeAt
    }

    /** 分数上限（[com.lmj.labyrinthauto.logic.ScoreCeiling]）—— 只记录，不参与任何判定 */
    @Volatile
    private var ceiling: JSONObject? = null

    fun onCeiling(
        current: Int,
        guaranteed: Double,
        max: Double,
        target: Double?,
        money: Int,
        discPct: Int,
    ) {
        ceiling = JSONObject()
            .put("current", current)
            .put("guaranteed", oneDecimal(guaranteed))
            .put("max", oneDecimal(max))
            .put("target", target ?: JSONObject.NULL)
            .put("money", money)
            .put("discPct", discPct)
            .put("at", System.currentTimeMillis())
    }

    private fun oneDecimal(v: Double): Double = Math.round(v * 10.0) / 10.0

    /** [com.lmj.labyrinthauto.logic.MazeLoop.pollGameFrame] 里拿到 tick 后调用 */
    fun onGameTick(t: JSONObject?) {
        if (t == null) return
        val now = System.currentTimeMillis()
        tick = t
        lastTickAt = now
        val frame = t.optLong("frame", -1L)
        val act = t.optLong("act", -1L)
        if (frame >= 0 && frame != frameLast) {
            frameLast = frame
            lastProgressAt = now
        }
        if (act >= 0 && act != actLast) {
            actLast = act
            actAt = now
            lastProgressAt = now
        }
    }

    /** 页面名变化也算推进（地图点击、进商店、结算切换都会变） */
    fun onPage(name: String?) {
        if (name == pageLast) return
        pageLast = name
        if (!name.isNullOrBlank()) lastProgressAt = System.currentTimeMillis()
    }

    // ───────────── 快照 ─────────────

    private fun bootId(): String = runCatching {
        File("/proc/sys/kernel/random/boot_id").readText().trim()
    }.getOrDefault("")

    private fun intOrNull(o: JSONObject?, key: String): Int? {
        if (o == null || !o.has(key) || o.isNull(key)) return null
        return o.optInt(key)
    }

    private fun longOrNull(o: JSONObject?, key: String): Long? {
        if (o == null || !o.has(key) || o.isNull(key)) return null
        return o.optLong(key)
    }

    private fun boolOrNull(o: JSONObject?, key: String): Boolean? {
        if (o == null || !o.has(key) || o.isNull(key)) return null
        return o.optBoolean(key)
    }

    /**
     * 组装快照。任何一段读失败都只丢那一段，绝不让整个响应 500
     * （PC 侧要的是"多数时候有数据"，不是"要么完整要么没有"）。
     */
    fun snapshot(ctx: Context): JSONObject {
        val now = System.currentTimeMillis()
        val snap = synchronized(this) { ++snapSeq }
        val out = JSONObject()
        out.put("protocol", 1)
        out.put("seq", snap)
        out.put("ts", now)

        runCatching {
            out.put(
                "app",
                JSONObject()
                    .put("versionName", BuildConfig.VERSION_NAME)
                    .put("versionCode", BuildConfig.VERSION_CODE)
                    .put("buildType", if (BuildConfig.DEBUG) "debug" else "release")
                    .put("pid", android.os.Process.myPid()),
            )
        }
        runCatching {
            out.put(
                "device",
                JSONObject()
                    .put("model", Build.MODEL ?: "")
                    .put("android", Build.VERSION.SDK_INT)
                    .put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "")
                    .put("bootId", bootId()),
            )
        }
        runCatching {
            out.put(
                "service",
                JSONObject()
                    .put("running", AppState.running.value)
                    .put("rootOk", AppState.rootOk.value ?: JSONObject.NULL)
                    .put("fridaStatus", AppState.fridaStatus.value ?: JSONObject.NULL)
                    .put("component", AppState.component.value ?: JSONObject.NULL)
                    .put("model", AppState.model.value ?: JSONObject.NULL)
                    .put("overlayGranted", AppState.overlayGranted.value ?: JSONObject.NULL),
            )
        }
        runCatching {
            out.put(
                "ui",
                JSONObject()
                    .put("pageName", AppState.pageName.value ?: JSONObject.NULL)
                    .put("viewLabel", AppState.viewLabel.value ?: JSONObject.NULL),
            )
        }
        runCatching {
            val j = JSONObject()
            val s = RunJournal.load(ctx)
            if (s != null) {
                j.put("idx", s.idx)
                j.put("total", s.total)
                j.put("done", s.done)
                j.put("startedAt", s.startedAt)
            }
            j.put("progressText", AppState.mazeProgress.value ?: JSONObject.NULL)
            out.put("run", j)
        }
        runCatching {
            val m = JSONObject()
            if (units >= 0 && relics >= 0) {
                m.put("units", units)
                m.put("relics", relics)
                m.put("scoreProxy", scoreProxy)
                m.put("scoreLine", scoreLine)
                m.put("at", mazeAt)
            }
            ceiling?.let { m.put("ceiling", it) }
            out.put("maze", m)
        }
        runCatching {
            val t = tick
            val b = JSONObject()
            val inBattle = boolOrNull(t, "inBattle")
            b.put("inBattle", inBattle ?: JSONObject.NULL)
            b.put("resultEnable", boolOrNull(t, "resultEnable") ?: JSONObject.NULL)
            b.put("act", longOrNull(t, "act") ?: JSONObject.NULL)
            b.put("dec", longOrNull(t, "dec") ?: JSONObject.NULL)
            b.put("rest", longOrNull(t, "rest") ?: JSONObject.NULL)
            b.put("gameState", intOrNull(t, "gameState") ?: JSONObject.NULL)
            b.put("frame", longOrNull(t, "frame") ?: JSONObject.NULL)
            if (lastTickAt > 0) b.put("tickAt", lastTickAt)
            // 只有"在战斗 + 未结算 + act 读得到"时停滞时长才有意义
            val stuck = if (inBattle == true && boolOrNull(t, "resultEnable") != true && actAt > 0) {
                now - actAt
            } else 0L
            b.put("stuckMs", stuck)
            out.put("battle", b)
        }
        runCatching {
            out.put(
                "health",
                JSONObject()
                    .put("lastTickAt", if (lastTickAt > 0) lastTickAt else JSONObject.NULL)
                    .put("lastProgressAt", if (lastProgressAt > 0) lastProgressAt else JSONObject.NULL)
                    .put("logSeq", logSeq)
                    .put("uptimeMs", SystemClock.elapsedRealtime() - startedElapsed),
            )
        }
        return out
    }

    /** `/config` 的白名单视图：**绝不包含账号/密码/token**（见 design.md §7） */
    fun configSnapshot(ctx: Context): JSONObject {
        val cfg = RerollSettings.loadConfig(ctx)
        val out = JSONObject()
        out.put("protocol", 1)
        val v = JSONObject()
            .put("difficulty", cfg.difficulty)
            .put("guildId", cfg.guildId)
            .put("judgeMode", cfg.judgeMode)
            .put("eventValue", cfg.eventValue)
            .put("maxValueGap", cfg.maxValueGap)
            .put("bossArea3", JSONArray(cfg.bossArea3.sorted()))
            .put("bossArea5", JSONArray(cfg.bossArea5.sorted()))
            .put("rerollMode", RerollSettings.loadRerollMode(ctx))
            .put("scoreChaseOn", RerollSettings.loadScoreChaseOn(ctx))
            .put("scoreChaseArea3SOn", RerollSettings.loadScoreChaseArea3SOn(ctx))
            .put("scoreChaseArea3SMin", RerollSettings.loadScoreChaseArea3SMin(ctx))
            .put("scoreChaseCeilingOn", RerollSettings.loadScoreChaseCeilingOn(ctx))
        out.put("config", v)
        // revision：内容指纹，PC 写入时带回来做乐观并发控制
        out.put("revision", Integer.toHexString(v.toString().hashCode()))
        return out
    }
}
