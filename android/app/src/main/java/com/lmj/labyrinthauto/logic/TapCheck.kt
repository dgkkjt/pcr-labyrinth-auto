package com.lmj.labyrinthauto.logic

import com.lmj.labyrinthauto.core.AppState
import com.lmj.labyrinthauto.frida.AgentApi
import kotlinx.coroutines.delay

/**
 * **点一下 → 探一下"页面变了没"** —— 全项目唯一的点击-确认模型。
 *
 * 原来这个逻辑只是 [MazeLoop] 里的私有 `tapAndCheck`（"选人页专用"），后来 EX 三连页、
 * 结算页、编组页都用上了。2026-11-08 用户要求把**进入迷宫之前**的线性导航
 * （首页 → 冒险 → 黎明界 → 出发，见 [Navigator.goToLabyrinthTop]）也改成这个模型
 * —— 那一段不在主循环里，所以把它抽成独立的顶层实现：
 *   · [MazeLoop.tapAndCheck] 变成它的**薄包装**（调用点零改动）；
 *   · [Navigator] 直接用它。
 *
 * ★为什么不能"点了就固定 sleep 700/900ms"：
 *   固定等待是"赌页面在那么久内会切完"。切完得早 ⇒ 白等；切完得晚 ⇒ 误判"没生效" ⇒ 再点
 *   （而再点那下可能正好点在动画里的另一个目标上）。探针是**更快知道"变没变"**，
 *   变了立刻往下走，没变才继续等 —— 不是"加等待换精准"。
 *
 * @param tapFn 真正点击（返回 false = 这一下没打出去，直接收工）。抽成参数是为了让
 *        [MazeLoop] 与 [Navigator] 各自用它自己的 `tap`（带各自的前台闸门/日志）。
 * @param x @param y 点击坐标（给了 [xyAt] 时只在首次/兜底用）
 * @param what 日志里这一下的名字（`战斗开始` / `ButtonQuest` …）
 * @param from **当前所在位置**；读到不在 [from] 里 ⇒ 判定"这一下生效了"
 * @param settleMs 点完第一次探之前停多久（后面几次用 [probeMs]）
 * @param retries 同一个动作最多点几次（`1` = 不重试，交给调用方）
 * @param expect **阶段 2** 要等的目标；空集 = "离开 [from] 就算完成"，不等后续页面。
 *        ⚠[from]/[expect] 必须与 [readTop] 的**口径一致**（都用窗口名，或都用 viewId 字符串）。
 * @param readTop "当前在哪"的探针；null = 用 [AgentApi.labTop]（最上层对话框名）
 * @param unknownTop 探针**读失败**时的返回值。给了 [readTop] 时它会被当成"**还没离开**"
 *        （否则会把"读不到"误判成"点生效了" ⇒ 状态机直接跳到下一步 ⇒ 点错按钮）
 * @param xyAt 每次点击前**现取坐标**（null 返回值 = 这一刻不该点，**不消耗** [retries]）
 * @param probe 点完连探几次（探到"变了"就停）；0/1 = 只探一次
 * @param reached 阶段 1 的目标判据（可选）。传了它就**只认它**：到目标 = 完成；
 *        "离开了 from 但没到目标" = 这次没生效 ⇒ 重试同一个动作。不传 = 离开 from 就算生效
 * @param skipMax [xyAt] 返回 null 的最多次数（防"永远不该点"的死循环）
 * @param skipDelayMs [xyAt] 返回 null 时的重试间隔
 */
object TapCheck {

    // ══════════════ 点击/直调统计（2026-12-04 用户："抓一下整局中其他直调可以优化的点"）══════════════
    /**
     * 每个动作一行累计（`what` 里的数字归并成 `#`），**只在整轮结束时打一段**（[logSummary]）。
     *
     * 为什么记在这里：所有"点一下 → 探一下"的调用都收口于 [run]，只有这里知道
     *   · "第几次尝试才看到变化"（判据灵不灵）；
     *   · "探测窗口探满了没"（白等了多久）；
     *   · 一发到底投出去没有（[PressOut] 三档在调用点被怎么处理）。
     * 逐次点击不刷日志（用户嫌吵），只留这张表。
     */
    private class Stat {
        var n = 0            // 调用次数
        var firstHit = 0     // 第 1 次尝试就观测到变化
        var multi = 0        // 需要 ≥2 次尝试
        var unreached = 0    // 窗口内一直没观测到变化（含"可能已投"收工）
        var full = 0         // 有尝试把探测窗口探满都没看到变化
        var s2n = 0          // 带阶段 2 的调用
        var s2hit = 0
        var s2to = 0
        var s2ms = 0L        // 阶段 2 命中的累计耗时
        var unc = 0          // 出现过"可能已投"
        var reads = 0        // 探针读失败次数（不算离开）
        var skips = 0        // pressFn 返回 null（这拍不该点）
        var presses = 0      // 真实投递次数
        val ms = ArrayList<Long>(8)   // 每次投递耗时
        var spent = 0L       // 这些调用累计耗时（含等页面）
        /** ★候选信号样本（探针顺带带回来的诊断串，第 1/2/4/8 拍 + 命中那拍）。
         *  这正是 [Probe.diag] 当初存在的理由：判断"有没有比等页面更早的确认信号"。 */
        val diags = ArrayList<String>(4)
    }

    private val stats = HashMap<String, Stat>()

    /** 整轮开跑前清空（与 [clearDedupe] 不同：这个按"整轮"算，不按局）。 */
    fun resetStats() = synchronized(stats) { stats.clear() }

    private fun record(
        what: String,
        attempts: Int,
        left: Boolean,
        fullWin: Boolean,
        s2: Int,
        s2ms: Long,
        uncertain: Boolean,
        reads: Int,
        skips: Int,
        presses: Int,
        ms: List<Long>,
        spent: Long,
        diagSeq: List<String> = emptyList(),
    ) {
        val key = what.replace(Regex("\\d+"), "#").replace(Regex("#+"), "#")
        synchronized(stats) {
            val s = stats.getOrPut(key) { Stat() }
            s.n++
            if (left && attempts <= 1) s.firstHit++ else if (attempts > 1) s.multi++
            if (!left) s.unreached++
            if (fullWin) s.full++
            if (s2 > 0) {
                s.s2n++
                if (s2 == 1) { s.s2hit++; s.s2ms += s2ms } else s.s2to++
            }
            if (uncertain) s.unc++
            s.reads += reads
            s.skips += skips
            s.presses += presses
            s.ms.addAll(ms)
            s.spent += spent
            for (d in diagSeq) {
                if (s.diags.size >= 4) break
                if (s.diags.none { it == d }) s.diags.add(d)
            }
        }
    }

    private fun pct(v: List<Long>): Pair<Long, Long> {
        if (v.isEmpty()) return 0L to 0L
        val s = v.sorted()
        return s[(s.size - 1) * 50 / 100] to s[(s.size - 1) * 90 / 100]
    }

    /**
     * 整轮结束打一段统计：总量一行 + 每个动作一行（按累计耗时降序，最多 40 行）。
     *
     * 读法：`一击` 越低、`重试`/`未观测` 越高 ⇒ 这个动作"点下去有没有生效"判不出来（判据问题）；
     *       `探满` 高 ⇒ 判据晚于动作本身，白等；`投递 P90` 高 ⇒ 我们找按钮慢或游戏线程忙。
     *       `探针` 段是**候选信号序列**（第 1/2/4/8 拍 + 命中那拍）——看哪个字段先动、
     *       心动的那一拍比"页面离开"早多少，就知道能不能拿它当更早的确认信号。
     */
    fun logSummary() {
        val snap = synchronized(stats) { stats.entries.map { it.key to it.value } }
        if (snap.isEmpty()) return
        var n = 0; var first = 0; var multi = 0; var unreached = 0; var full = 0
        var s2n = 0; var s2to = 0; var unc = 0; var reads = 0; var skips = 0; var presses = 0
        val all = ArrayList<Long>()
        for ((_, s) in snap) {
            n += s.n; first += s.firstHit; multi += s.multi; unreached += s.unreached
            full += s.full; s2n += s.s2n; s2to += s.s2to; unc += s.unc
            reads += s.reads; skips += s.skips; presses += s.presses
            all.addAll(s.ms)
        }
        val p = pct(all)
        AppState.addLog(
            "[直调统计] 共 $n 次（真实投递 $presses 发，投递 P50 ${p.first}ms / P90 ${p.second}ms）" +
                "｜一击命中 $first｜需 2+ 次 $multi｜始终未观测 $unreached｜探满窗口 $full" +
                "｜阶段2 超时 $s2to/$s2n｜可能已投 $unc｜探针读失败 $reads｜跳过 $skips",
        )
        for ((k, s) in snap.sortedByDescending { it.second.spent }.take(40)) {
            val q = pct(s.ms)
            val s2avg = if (s.s2hit > 0) s.s2ms / s.s2hit else 0L
            AppState.addLog(
                "[直调统计] $k｜${s.n} 次｜一击 ${s.firstHit}｜重试 ${s.multi}｜未观测 ${s.unreached}" +
                    "｜探满 ${s.full}｜阶段2 ${s.s2hit}/${s.s2n}（均 ${s2avg}ms）超时 ${s.s2to}" +
                    "｜投递 P50 ${q.first}ms P90 ${q.second}ms｜累计 ${s.spent / 1000}s" +
                    // ★候选信号：探针第 1/2/4/8 拍 + 命中那拍的 diag。用来回答
                    //   "有没有比等页面更早的确认信号"——同一行里能看出哪个字段先动。
                    (if (s.diags.isEmpty()) "" else "｜探针 " + s.diags.joinToString(" → ")),
            )
        }
    }

    /**
     * ★★2026-12-04：**直调一发的三种结局**（判据从刷开局那套搬过来，见 `InGameReroll.pressUncertain`）。
     *
     * 迷宫侧原来只有 `ok=true / false` 两档，于是 `ok=false` 一律当"没投" ⇒ 退坐标点一次、或再投一次。
     * 但 `ok=false` 里混着两种完全不同的东西：
     *   · 「没找到匹配节点 / 不在屏内 / 没有按钮组件 / 被同源闸门拒」= **确定没投** ⇒ 退坐标安全；
     *   · 「投递超时：游戏线程 Xms 内没执行 / 无回包（RPC 超时）」= 这一发**可能已经在游戏线程的队列里**，
     *     之后会迟到执行 ⇒ 再补一发就是"同一个按钮打两次"（刷开局实测：重复提交 → 服务器 205 回标题）。
     * ⇒ 三档。`UNCERTAIN` 只允许"继续观察"，**绝不允许补点、也不允许重投**。
     */
    enum class PressOut {
        /** 已投递：`ok=true`，或 `Execute` 抛了异常但 onClick 确实被调到了（`via` 非空）。 */
        DONE,

        /** 确定没投：连 onClick 都没调到（没找到节点 / 不在屏内 / 没有按钮组件 / 闸门拒绝）。 */
        NOT_SENT,

        /** 可能已投：投递超时、RPC 无回包、错误原因未知 ⇒ 只许等/观察。 */
        UNCERTAIN,
    }

    /**
     * 直调返回对象 → 三档结局（**纯函数**，单测见 `DirectPressOutcomeTest`）。
     *
     * @param ok `ok=true` = EventDelegate.Execute 没抛异常
     * @param via 非空 = onClick 真的被调到了（Execute 抛异常时 ok=false 但 via 有值 ⇒ 仍算已投）
     * @param blocked 同源闸门拒投（`isEnabled=false`）⇒ 确定没投
     * @param err agent 给的错误串；空 = 没回包 ⇒ 不能假定没投
     */
    fun classify(ok: Boolean, via: String?, err: String?, blocked: Boolean): PressOut {
        if (ok) return PressOut.DONE
        if (blocked) return PressOut.NOT_SENT
        if (!via.isNullOrBlank()) return PressOut.DONE
        val e = err.orEmpty().trim()
        if (e.isEmpty()) return PressOut.UNCERTAIN                  // 无回包 / 没说原因
        if (e.contains("投递超时") || e.contains("超时") || e.contains("没应答")) {
            return PressOut.UNCERTAIN                                // 可能还在游戏线程队列里
        }
        return PressOut.NOT_SENT
    }

    /** 便捷：把一次直调 RPC 的返回值转成三档；`null`（RPC 超时/异常，连句柄都没拿到）= 可能已投。 */
    fun outcome(pr: org.json.JSONObject?): PressOut =
        if (pr == null) PressOut.UNCERTAIN
        else classify(
            ok = pr.optBoolean("ok"),
            via = pr.optString("via"),
            err = pr.optString("err"),
            blocked = pr.optBoolean("blocked"),
        )


    /** ★跨轮持久去重表（2026-11-24）：`dedupeKey → 上次真正投递的时刻`（elapsedRealtime）。
     *  60s 覆盖"游戏自重试约 20s"且留兜底；换局/自愈重连由 [clearDedupe] 清空。 */
    private const val DEDUPE_HOLD_MS = 60_000L
    private val dedupeAt = HashMap<String, Long>()

    /** 换局 / 自愈重连 / agent 重连时清空（旧请求全部作废，别挡新局的同名请求） */
    fun clearDedupe() {
        synchronized(dedupeAt) { dedupeAt.clear() }
    }

    /**
     * ★探测间隔挡位（2026-11-17 用户）：点完探"页面变没变"的间隔，默认 150ms。
     *  取值范围见 [com.lmj.labyrinthauto.reroll.RerollSettings.TAP_PROBE_STEPS]（150/200/250/300/350）。
     *  · 由 [com.lmj.labyrinthauto.LmjApp] 启动时 + 策略页改动时从设置注入（这里不直接读 Context，
     *    避免逻辑层依赖 Android）；所有**用默认 probeMs 的调用点**自动跟随。
     *  · 屏幕中心慢页 = 本值 ×2（见 Navigator）；各 settleMs 不受影响（那些是逐个坑调出来的）。
     */
    @Volatile
    private var probeMsValue = 150L

    /**
     * ★★2026-11-20（用户）：**直调档**的探测间隔（60ms）。
     *   直调不点穿、不怕"探太快"（那是坐标点击的风险），而 `labExEquipSig` 这类签名读只要 10~20ms，
     *   150ms 一探等于每次"页面变了没"最多晚 150ms 才发现。配合 [run] 里直调档把探针次数放大
     *   （≥10 次），总窗口仍是 600ms+，但检测粒度细一倍多。坐标点击路径不受影响。
     */
    private const val DIRECT_PROBE_MS = 60L

    /**
     * ★2026-11-21：直调**投递前**的等待（0/100/150/200/250ms），与点击节奏五档共用同一组按钮。
     *  · 只作用于真正要调 `pressFn` 的那一拍，探测轮次不等；
     *  · 原五档（probeMs）管"点完探页面变没变"的间隔，本值管"点下去之前先等多久"，互不影响；
     *  · 默认 0 = 立刻投递（当前行为）。由 LmjApp 启动 + 设置页改档时注入。
     */
    @Volatile
    private var directLeadMsValue = 0L

    fun setProbeMs(ms: Long) {
        probeMsValue = ms.coerceIn(150L, 350L)
    }

    fun currentProbeMs(): Long = probeMsValue

    fun setDirectLeadMs(ms: Long) {
        directLeadMsValue = ms.coerceIn(0L, 250L)
    }

    fun currentDirectLeadMs(): Long = directLeadMsValue

    /**
     * 一次 probe 的结果。
     *
     * ★`top` 和 `left` **必须来自同一次内存快照**：先读 labTop、再另读一次关闭态，
     *   两次之间状态可能已经变化（top 说"还在"、closing 说"已关"）⇒ 判据不自洽。
     *   调用方通过 [run] 的 `probeState` 一次返回，阶段 1 就只做一次 RPC。
     *
     * @param top 当前窗口规范名（仅用于日志）
     * @param left 这一下是否已生效（已离开 from / 关闭已启动）
     * @param diag **顺便**带回的诊断串（如退出 tween 的 `started/factor`），只进 probe 轨迹日志；
     *        它和 `top`/`left` 来自同一次读取，不额外发 RPC、也不拖慢 probe 节奏。
     */
    data class Probe(val top: String, val left: Boolean, val diag: String = "")

    suspend fun run(
        tapFn: suspend (Int, Int, String) -> Boolean,
        x: Int,
        y: Int,
        what: String,
        from: Set<String>,
        /** 点完**第一次**探测前等多久。0（默认）= 自动取 [probeMs]（2026-11-17 用户：效率优先，
         *  连点由 [probe] 次数兜住——探到离开就停，不会形成点击洪水）。 */
        settleMs: Long = 0L,
        retries: Int = 1,
        expect: Set<String> = emptySet(),
        expectTimeoutMs: Long = 6_000L,
        readTop: (suspend () -> String)? = null,
        unknownTop: String = "",
        xyAt: (suspend () -> Pair<Int, Int>?)? = null,
        probe: Int = 0,
        probeMs: Long = currentProbeMs(),
        reached: (suspend (String) -> Boolean)? = null,
        /**
         * ★阶段2**自定义到达判据**（2026-11-20，Boss 两轮选人）：每拍用当前 top 调一次，
         * 返回 true 就算"到达下一阶段"，不必等 `t in expect` 或超时。
         * 典型用法：top 还是同一个 Selection、但卡片签名已变 ⇒ Boss 第一轮完成，立即进入第二轮。
         */
        arrived: (suspend (String) -> Boolean)? = null,
        /** ★给了它就**只调它一次**（同一次快照同时给 top + 判据），不再读 readTop / reached。 */
        probeState: (suspend () -> Probe)? = null,
        skipMax: Int = 6,
        /** 跳拍 / xyAt 取不到时的间隔。默认 = [probeMs]（2026-11-17 用户：跟挡位联动，不再写死 60）。 */
        skipDelayMs: Long = probeMs,
        /** ★首点前先「只读不点」几拍（新页入场动画期间按钮坐标还在动，第一下必空）；每拍 [skipDelayMs]。
         *  2026-11-17 用户：默认 1 拍（= 1×probeMs）先试试，抑制"第一下点空"。 */
        skipFirstHits: Int = 1,
        /**
         * ★★**直调执行器**（2026-11-19）：给了它就**代替** [tapFn]（[x] / [y] / [xyAt] 全部忽略）。
         *
         * 复用本模型而不是另写一套：重试、探针节奏、到达目标页的判据全都一样，
         * 直调只是**换一个触发方式** —— 不投屏幕坐标 ⇒ 不受前台/遮挡/叠层影响，也省掉 `input tap` 的 ~110ms。
         *
         * ★★2026-12-04（用户）：返回值从 `Boolean?` 改成 [PressOut]`?` —— 多出"**可能已投**"这一档：
         *   · [PressOut.DONE]     已投递 ⇒ 照常只探不投；
         *   · [PressOut.NOT_SENT] 确定没投 ⇒ `false` 收工（调用方退坐标是安全的）；
         *   · [PressOut.UNCERTAIN] 可能已投 ⇒ **同样只探不投**；窗口结束还没离开时按"已投"收工
         *     （返回 true），**绝不退回坐标补点** —— 补点就是同一个按钮打两次。
         *   · `null` = 这一刻不该点（页面在切 / 按钮没定位到）⇒ 跳过并重试，**不消耗** [retries]
         */
        pressFn: (suspend () -> PressOut?)? = null,
        /**
         * ★★**直调最多真正投递几次**（默认 1，**不可放开**）。
         *
         * 2026-11-19 三选一卡片动画慢（约 1s），按 retries 连投 8 次 ⇒ 游戏真收到 8 次「选中」、
         * 错误码 205 回标题。★2026-11-20 实测复现：放开到 4 + 加速档（30ms 首探）后，
         * `战后选人` 一次连投 4 轮 ⇒ 205（日志 `第 8 次点击，直调 4 轮`）。
         *
         * ⚠**点穿/点错**（坐标点击的风险）和**重复执行同一 onClick**（直调的风险）是两回事：
         *   直调确实不点穿，但同一按钮投多次 = 游戏执行多次 ⇒ 选人/购买等有副作用的页必须只投一次。
         *   ⇒ 保持 1：只投一次、之后只探测（把 [retries] 当纯探测窗口用）。日志仍打出 `直调N轮` 供观察。
         */
        pressMax: Int = 1,
        /**
         * ★★**跨轮持久去重 key**（2026-11-24）：给了它，同一 key 在 [DEDUPE_HOLD_MS] 内**只投一次**，
         * 外层跨轮重入连 `pressFn()` 都不调（直接 false）—— 补上 `pressMax` 只在单次 run() 内有效的洞。
         * 用途：通信类直调（战斗开始/选人/遗物）第一次已提交、期望页迟到时，外层重入会重复提交 ⇒ 205。
         * ⚠key 必须带"请求身份"（如 `selectRelic@<卡签名>`）；胜利结算两屏下一步用不同 key 区分。
         */
        dedupeKey: String? = null,
        /** ★直调是否走加速档（默认 true）。结算页（pressFn 内部直调失败会退坐标）传 false 保留
         *   慢节奏——否则 settle 30ms + probe 密会重现 2026-11-13 的「1.4s 连点 7 下 → lmkd 杀进程」。
         *   纯直调页（选人/编组/EX/商店/门票）无需管。 */
        directFast: Boolean = true,
        verbose: Boolean = true,
    ): Boolean {
        // ★成功时立刻清 key（2026-11-24 编组页空等 60s 反馈）：请求已确认生效 ⇒ 不再挡后续
        //   同 key 的正常操作（下一局/特别装备后重进编组页都会复用 `battleStart@party`）。
        //   只有 run 返回 false（没确认成功）时 key 才留着挡外层重入 —— 那才是去重要防的场景。
        fun confirmed(): Boolean {
            if (dedupeKey != null) synchronized(dedupeAt) { dedupeAt.remove(dedupeKey) }
            return true
        }
        if (dedupeKey != null) {
            val now = android.os.SystemClock.elapsedRealtime()
            val last = synchronized(dedupeAt) { dedupeAt[dedupeKey] ?: 0L }
            if (now - last < DEDUPE_HOLD_MS) {
                if (verbose) AppState.addLog("⤷ [去重] $what（$dedupeKey）${(now - last) / 1000}s 内已投过 → 本轮不再提交")
                return false
            }
        }
        // ══ 2026-11-20 直调加速档（用户：直调无点穿风险，坐标时代的等待对它是纯浪费）══
        //   · skipFirstHits（首点前只读一拍等坐标落位）、effSettle（首探前等页面稳定）、
        //     probeMs×2（EX 防"点穿到动画中按钮"）——这些都是坐标点击的护栏，直调一概不需要。
        //   · 阶段2 expect/arrived（等游戏切页）、pressMax（防重复 onClick）保留。
        val isDirect = pressFn != null
        val fast = isDirect && directFast
        val effProbeMs = if (fast) DIRECT_PROBE_MS else probeMs   // 直调档细探 60ms（忽略调用点的 ×2）
        val effSkipFirstHits = if (fast) 0 else skipFirstHits
        val effSkipDelayMs = if (fast) 30L else skipDelayMs   // 直调跳拍留 30ms 窗口（0 会让 6 次跳拍几毫秒跑完）
        // ── 阶段 1：反复点，直到**离开 from**（证明这一下生效了）──
        // ★settleMs 未显式给（0）⇒ 取 probeMs（直调压到 30ms 让首探尽快返回）。
        val effSettle = if (settleMs > 0L) settleMs else if (fast) 30L else probeMs
        var attempt = 0
        var skip = 0                        // "这一刻不该点"的次数（不消耗 retries，但要有上限防死循环）
        var firstSkip = 0                   // 首点前已经跳过的拍数
        var directFired = 0                 // ★直调已经真正投递过几次（受 [pressMax] 限制）
        var uncertain = false               // ★有一发"可能已投"（投递超时/无回包）⇒ 时不再补点
        var left = false
        var nowTop = ""
        // ── 统计口径（只在整轮结束时由 [logSummary] 打一段，现场不打）──
        val tRun = android.os.SystemClock.elapsedRealtime()
        val pressList = ArrayList<Long>(4)
        var pressNull = 0                   // pressFn 返回 null 的拍数（"这一刻不该点"）
        var readFail = 0                    // 探针读失败次数（不能当"离开"）
        var probeFull = false               // 有尝试把探测窗口探满都没看到变化
        var lastDiag = ""                   // 最后一次探针带回的诊断串（进超时日志，别再让它变死数据）
        val diagSeq = ArrayList<String>(4)  // ★候选信号样本（见 [Stat.diags]）
        var s2 = 0                          // 0=没有阶段2 / 1=到达 / 2=超时
        var s2ms = 0L
        // ★直调档细探（60ms）⇒ 探针次数放大到 ≥10，保证总窗口仍 ≥600ms（原来 4×150）。
        //   窗口不缩是**必须**的：窗口太短会判"没生效"⇒ 外层重进 ⇒ pressMax 额度重置 ⇒ 重复 onClick。
        val maxProbe = if (fast) maxOf(probe.coerceAtLeast(1), 10) else probe.coerceAtLeast(1)
        // 所有出口都从这里过：记一笔账，再原样返回
        fun finish(result: Boolean): Boolean {
            record(
                what = what, attempts = attempt, left = left, fullWin = probeFull,
                s2 = s2, s2ms = s2ms, uncertain = uncertain,
                reads = readFail, skips = pressNull, presses = directFired,
                ms = pressList, spent = android.os.SystemClock.elapsedRealtime() - tRun,
                diagSeq = diagSeq,
            )
            return result
        }
        while (attempt < retries.coerceAtLeast(1)) {
            // ★2026-11-12（用户）：新页刚出现时按钮还在入场动画（RectTransform 未落位）⇒
            //   首次点击前先**只读不点**跳几拍，下一拍 `xyAt` 会重新取落位后的坐标再点。
            //   不做长固定延迟；跳拍不消耗 retries，但计入 skip 上限防死循环。
            if (attempt == 0 && firstSkip < effSkipFirstHits) {
                firstSkip++
                skip++
                if (skip > skipMax) return finish(false)
                delay(effSkipDelayMs)
                continue
            }
            // 坐标：给了 xyAt 就**每次点击前现取**（切页动画期间坐标在动 ⇒ 旧坐标会点空）。
            var px = x
            var py = y
            if (pressFn != null) {
                if (directFired >= pressMax.coerceAtLeast(1)) {
                    // ★★已经直调过了 ⇒ **只探测、绝不再投**（直调多点会真的重复执行游戏逻辑）
                    attempt++
                } else {
                    // ★★2026-11-21：直调**投递前**等待（与点击节奏共用按钮的另一组五档 0/100/150/200/250ms）。
                    //   只在这一拍真要点时等，探测轮次（上面 directFired>=pressMax）不等；
                    //   在 pressFn 真正读按钮/Execute 之前 ⇒ 给慢设备/入场动画一段稳定时间。
                    if (directLeadMsValue > 0L) delay(directLeadMsValue)
                    // ★直调：null = 这一刻不该点（页面在切 / 按钮没定位到）⇒ 跳过并重试，不消耗 retries
                    val tPress = android.os.SystemClock.elapsedRealtime()
                    val fired = runCatching { pressFn() }.getOrNull()
                    val pressMs = android.os.SystemClock.elapsedRealtime() - tPress
                    // ★2026-12-04：直调耗时诊断（≥300ms 才打）——分清"我们找得慢"和"游戏没就绪"
                    if (pressMs >= 300L) {
                        AppState.addLog("[diag] 直调 $what：${pressMs}ms（结果 ${fired ?: "跳过"}）")
                    }
                    pressList.add(pressMs)
                    if (fired == null) {
                        pressNull++
                        skip++
                        if (skip > skipMax) return finish(false)
                        delay(effSkipDelayMs)
                        continue
                    }
                    attempt++
                    // ★确定没投（连 onClick 都没调到）⇒ 交调用方，退坐标是安全的
                    if (fired == PressOut.NOT_SENT) return finish(false)
                    // ★可能已投 ⇒ 只探不投；窗口结束仍没离开则按"已投"收工，绝不补点
                    if (fired == PressOut.UNCERTAIN) uncertain = true
                    directFired++
                    // ★★只有 pressFn 真正投递成功（fired=true）才记去重时刻 ——
                    //   上面 fired==null（页面在切/按钮没定位）的跳拍绝不能占住 key，
                    //   否则外层重入会被 60s 去重挡死，本来没投出去却永远不让投。
                    if (dedupeKey != null) {
                        synchronized(dedupeAt) { dedupeAt[dedupeKey] = android.os.SystemClock.elapsedRealtime() }
                    }
                }
            } else {
                if (xyAt != null) {
                    val p = runCatching { xyAt() }.getOrNull()
                    if (p == null) {
                        skip++
                        if (skip > skipMax) return finish(false)
                        delay(skipDelayMs)
                        continue
                    }
                    px = p.first
                    py = p.second
                }
                attempt++
                if (!tapFn(px, py, what)) return finish(false)
            }
            // ★2026-11-19（日志精简）：删掉「⏱ probe … 轨迹」输出（每次探测一行、纯诊断噪音）；
            //   命中与否由下面的 `⤷ …` 一行体现。
            // ── 点完**探**一下"页面变没变" ──
            var probed = 0
            while (probed < maxProbe) {
                delay(if (probed == 0) effSettle else effProbeMs)
                probed++
                val hit: Boolean
                if (probeState != null) {
                    // ★一次快照：top / 判据 / 诊断同源；读失败 ⇒ top 空、left=false（不算离开）
                    val ps = runCatching { probeState() }.getOrNull()
                    nowTop = ps?.top ?: ""
                    if (ps == null) {
                        readFail++
                    } else {
                        if (ps.diag.isNotEmpty()) lastDiag = ps.diag
                        // ★候选信号采样：第 1/2/4/8 拍 + 命中那拍（不再逐拍刷日志）
                        val sample = ps.left || probed == 1 || probed == 2 || probed == 4 || probed == 8
                        if (sample && ps.diag.isNotEmpty() && diagSeq.size < 4 &&
                            diagSeq.lastOrNull() != ps.diag
                        ) {
                            diagSeq.add(if (ps.diag.length > 96) ps.diag.take(96) else ps.diag)
                        }
                    }
                    hit = ps?.left == true
                } else {
                    nowTop = if (readTop != null) {
                        runCatching { readTop() }.getOrDefault(unknownTop)
                    } else {
                        runCatching { AgentApi.labTop() }.getOrNull() ?: ""
                    }
                    // 探针读失败 ⇒ **不算"离开"**
                    if (readTop != null && nowTop == unknownTop) {
                        readFail++
                        continue
                    }
                    // 判据优先用 reached（"到达目标页了没"）；没传就退回老行为（离开 from 就算生效）
                    hit = if (reached != null) reached(nowTop) else (nowTop !in from)
                }
                if (hit) {
                    left = true
                    if (verbose) {
                        val fireTag = if (isDirect) "，直调 $directFired 轮" else ""
                        AppState.addLog(
                            "⤷ [${from.joinToString("/")}] --$what--> [$nowTop] " +
                                "（第 $attempt 次点击${fireTag}，探 $probed 次已离开）",
                        )
                    }
                    break
                }
                // ★"**进战斗了**"也要算"离开"：进战斗时编组页那个对话框可能还留在场景里
                //   ⇒ 只看窗口名永远判不出"点生效了" ⇒ 一直重试（实测连点 6 下全是白点）。
                if ("@battle" in from && runCatching { AgentApi.labInBattle() }.getOrDefault(false)) {
                    left = true
                    if (verbose) {
                        val fireTag = if (isDirect) "，直调 $directFired 轮" else ""
                        AppState.addLog(
                            "⤷ [${from.joinToString("/")}] --$what--> [已进入战斗] " +
                                "（第 $attempt 次点击${fireTag}，探 $probed 次）",
                        )
                    }
                    break
                }
            }
            if (!left) probeFull = true     // 这一拍的窗口被探满了，仍没看到变化
            if (left) break
        }
        if (!left) {
            // ★2026-12-04：这一发"可能已投"但没观察到页面变化 ⇒ **按已投收工**（返回 true）。
            //   返回 false 会让调用方退坐标补点/重投 —— 而这一发可能已经在游戏线程排队执行，
            //   补点就是同一个按钮打两次（刷开局实测会触发服务器 205）。
            //   收工后由外层**按实际页面**继续（迷宫所有分支都是状态驱动的，下一拍自会重读）。
            //   ⚠这里**不能**走 [confirmed]：那个函数会删掉 [dedupeKey]，外层重进时就会再投一次。
            if (uncertain) {
                AppState.addLog(
                    "⚠ [${from.joinToString("/")}] --$what--> 直调结果不确定（投递超时/无回包）" +
                        "→ 按已投收工，不补点（下一拍按实际页面继续）" +
                        (if (lastDiag.isNotEmpty()) "｜最后探针 $lastDiag" else ""),
                )
                return finish(true)
            }
            return finish(false)
        }
        if (expect.isEmpty()) return finish(confirmed())

        // ── 阶段 2：**停手**，只等目标页面出现 ──
        //   "离开前一个页面就结束点击，但要等到后一个页面出现，才算状态机完成"（2026-11-07 用户）
        val t0 = android.os.SystemClock.elapsedRealtime()
        while (android.os.SystemClock.elapsedRealtime() - t0 < expectTimeoutMs) {
            // ① 目标页（便宜、准）。★2026-11-09：调用方给了 `readTop` 就用它 ——
            //   刷开局那套用的是 **viewId**（`259/263/264`），和窗口名是两套口径；
            //   没给就还是原来的窗口名。
            // ★★2026-12-04：**读失败绝不能算"到达"**。原来这里是 `?: ""`，RPC 超时也得到空串，
            //   而 `expect={""}`（"回地图/没对话框了"）正好就是空串 ⇒ 读失败被当成成功。
            //   与阶段 1 的 `unknownTop` 同一口径：读不到 = 继续等，不推进状态机。
            val raw = if (readTop != null) {
                runCatching { readTop() }.getOrNull()
            } else {
                runCatching { AgentApi.labTop() }.getOrNull()
            }
            if (raw == null || (readTop != null && raw == unknownTop)) {
                readFail++
                delay(100)
                continue
            }
            val t = raw
            // ★自定义到达判据优先（如"卡片签名变了"）：top 没变也能立即算到达（Boss 两轮选人）。
            if (arrived != null && runCatching { arrived(t) }.getOrDefault(false)) {
                s2 = 1; s2ms = android.os.SystemClock.elapsedRealtime() - t0
                if (verbose) {
                    AppState.addLog(
                        "⤷ 阶段2 [${from.joinToString("/")}] --$what--> 自定义到达（卡片刷新，top=$t）" +
                            "用时 $s2ms ms",
                    )
                }
                return finish(confirmed())
            }
            if (t in expect) {
                s2 = 1; s2ms = android.os.SystemClock.elapsedRealtime() - t0
                if (verbose) {
                    AppState.addLog(
                        "⤷ 阶段2 [${from.joinToString("/")}] --$what--> 到达 [$t] " +
                            "用时 $s2ms ms",
                    )
                }
                return finish(confirmed())
            }
            // ② 特殊目标 `@battle`：进战斗后**没有对话框**（labTop 是空串），只能用 inBattle 判
            if ("@battle" in expect && runCatching { AgentApi.labInBattle() }.getOrDefault(false)) {
                s2 = 1; s2ms = android.os.SystemClock.elapsedRealtime() - t0
                if (verbose) {
                    AppState.addLog(
                        "⤷ 阶段2 [${from.joinToString("/")}] --$what--> 已进入战斗 " +
                            "用时 $s2ms ms",
                    )
                }
                return finish(confirmed())
            }
            delay(100)
        }
        s2 = 2
        AppState.addLog(
            "⤷ 阶段2 [${from.joinToString("/")}] --$what--> 等 $expectTimeoutMs ms 仍未到达（期望 $expect" +
                (if (lastDiag.isNotEmpty()) "｜最后探针 $lastDiag" else "") + "）",
        )
        return finish(false)
    }
}
