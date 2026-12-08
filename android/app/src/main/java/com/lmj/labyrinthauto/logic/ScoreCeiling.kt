package com.lmj.labyrinthauto.logic

import com.lmj.labyrinthauto.core.AppState
import com.lmj.labyrinthauto.core.RunTelemetry
import com.lmj.labyrinthauto.frida.AgentApi
import com.lmj.labyrinthauto.reroll.RerollSettings
import kotlinx.coroutines.delay
import org.json.JSONObject

/**
 * ★**分数上限**（2026-12-07 第二版：接入金币与商店）。
 *
 * 口径与 3 层 S 判定一致：**S = 角色数 + 2×遗物数**；基础分 = 15200 + 100×S。
 * 商店分值同 [com.lmj.labyrinthauto.logic.shop.ShopPlan.SHOP_VALUE]：遗物 200、印记（=角色）100。
 *
 * 两个数：
 *  - `guaranteed`：**确定**能拿到的（门票 +3 角色、遗物 +1），不算事件、不算商店、不算金币；
 *  - `max`：**理论上限**——事件取该区最好结果、战斗金币按 85s（用户口径：实际到不了）+
 *    3 层 Boss 按 1 队通关、商店把金币买干净（含折扣与刷新费）。
 *
 * 金币模型（用户 2026-12-07 给的口径）：
 *  - 普通战 = 剩余秒×10；EX 战 = 剩余秒×10 + 300；3 层 Boss = 剩余秒×10 + 2300（1 队）/
 *    1400（2 队）/ 0（3 队）；5 层 Boss 没有金币。
 *  - 时间上限按 **85s** 算（理论上限，不追求可达）。
 *  - 阿尔法强化「战斗收益 +50%」：节点 **41** 在 `ReinforcementNodeList` 里就乘 1.5
 *    （见 [logCheckpoint] 的读取；读不到按 1.0 并在日志标注）。
 *  - 当前金币来自**账号货币** `UserData.LabyrinthCoin`（agent `labMapCoin` 的 `how=UserData`，
 *    eCurrencyId 99015，服务器 `after_currency_num` 回写）—— 不依赖页面、也不会读到滚数字的半截值；
 *    读不到才退回地图 HUD 的 coinLabel（要求两次一致）或商店缓存。
 *
 * 商店模型：
 *  - 2/3 层：3 遗物 + 3 随机印记/货架，可刷 2 次；**4 层：固定买 2 角色（2 个随机印记），不刷新**；
 *    5 层：3 遗物 + 2 印记/货架，可刷 2 次。
 *  - 价格按**最便宜**的算（上限）：1★ 遗物 1800、随机印记 1200，再乘折扣；刷新费 300 / 600（不打折）。
 *  - 「一定金钱最多能买多少分」用贪心：同分价钱遗物更划算（200/1800 > 100/1200）⇒ 先买遗物再买印记；
 *    买完当前货架、且刷完还有钱买得起一件时，才付刷新费（否则白花）。
 *  - 折扣 = 100 − 25（强化节点 **21**）− 10（持有遗物 **40003** 咲恋救济院誓约），
 *    两者加法叠加（用户口径）；读不到强化节点时退回商店实测折扣（[com.lmj.labyrinthauto.logic.shop.ShopPlan.discPercentExact]）。
 *
 * ★参与撤退判定：由 `MazeLoop.ceilingGate` 在「事件/商店结算后回到地图」与 40101 调用，
 *   `max < 阈值 S` 才撤退；本文件只算与记日志，决定在调用方。
 */
object ScoreCeiling {

    // 节点类型（同 Route.LAB_BLOCK_TYPE）
    private const val T_NONE = 1
    private const val T_NORMAL = 2
    private const val T_HARD = 3
    private const val T_TICKET = 4
    private const val T_EVENT = 5
    private const val T_RELIC = 6
    private const val T_SHOP = 7
    private const val T_BOSS = 8

    /**
     * 门票节点：**三选一属性**（不是三选一角色）——选了属性之后，在该属性里随机给 3 个角色
     * ⇒ 一张门票 = **+3 角色 = +3 S**（2026-12-08 用户口径）。
     */
    private const val TICKET_UNITS = 3.0

    /** 遗物节点：+1 遗物 = 2 S */
    private const val RELIC_S = 2.0

    /** 战斗金币：剩余秒按 85 算（用户口径：上限，实际到不了 90） */
    private const val BATTLE_REMAIN_SEC = 85

    /** 商店基础价（取最便宜档 = 上限） */
    private const val RELIC_BASE_PRICE = 1800
    private const val MARK_BASE_PRICE = 1200
    private val REFRESH_FEE = intArrayOf(300, 600)

    /** 事件按「该区最好结果」算：(S, 金币)。金币取该区事件能给的最大值（老虎机链 14000） */
    private val EVENT_ROOTS: Map<Int, List<Int>> = mapOf(
        1 to listOf(1101, 1102, 1103, 1104, 1105),
        2 to listOf(1101, 1102, 1103, 1104, 1107, 1108, 1109),
        3 to listOf(1107, 1108, 1110, 1111, 1112, 1113),
        4 to listOf(1110, 1111, 1112, 1314, 1315, 1316, 1117),
        5 to listOf(1314, 1315, 1316, 1117),
    )

    /**
     * 事件最好结果（S, 金币），依据 `event_result.json` 文案：
     * 1101~1104 印记×2+200；1105 斗技场+300；1107 金币2000/印记1/遗物1 → (2,2000)；
     * 1108 遗物1/印记2/金币1000 → (2,1000)；1109 +450；1110 猜拳 3000；
     * 1111 遗物1/金币2000 → (2,2000)；1112 纯+印记2~4 + 2000 → (5,2000)；
     * 1113 +600；1117 +750；1314 钓鱼链最多 3 遗物 → (6,0)；
     * 1315 印记×2 → (2,0)；1316 老虎机链最多 2000+4000+8000 → (0,14000)。
     */
    private val EVENT_BEST: Map<Int, Pair<Double, Int>> = mapOf(
        1101 to (2.0 to 200), 1102 to (2.0 to 200), 1103 to (2.0 to 200), 1104 to (2.0 to 200),
        1105 to (0.0 to 300),
        1107 to (2.0 to 2000), 1108 to (2.0 to 1000), 1109 to (0.0 to 450),
        1110 to (0.0 to 3000), 1111 to (2.0 to 2000), 1112 to (5.0 to 2000), 1113 to (0.0 to 600),
        1117 to (0.0 to 750), 1314 to (6.0 to 0), 1315 to (2.0 to 0), 1316 to (0.0 to 14000),
    )

    /**
     * 每区事件按**最好**算（S 取各区最大 S，金币取各区最大金币——两者可能不是同一个事件，
     * 对上界来说是合法的放宽）。
     */
    private val AREA_EVENT: Map<Int, Pair<Double, Int>> = EVENT_ROOTS.mapValues { (_, roots) ->
        val g = roots.map { EVENT_BEST[it] ?: (0.0 to 0) }
        g.maxOf { it.first } to g.maxOf { it.second }
    }

    data class Result(
        /** 当前 S（角色 + 2×遗物） */
        val current: Int,
        /** 确定收益下的上限（门票 + 遗物节点；不含事件/商店/金币） */
        val guaranteed: Double,
        /** 理论上限（事件最好 + 战斗金币 85s + 商店买满 + 实测折扣） */
        val max: Double,
        /** 理论最优路线上的节点构成 */
        val steps: Int,
        val tickets: Int,
        val relics: Int,
        val events: Int,
        val shops: Int,
        /** 检查点时的金币（读不到 = -1） */
        val moneyIn: Int,
        /** 理论上限那条路线走完时的剩余金币 */
        val moneyLeft: Int,
        /** 实际使用的折扣百分比（100 = 无折扣） */
        val discPct: Int,
        /** 起点后面还有 next 指向不存在的节点（后续区域地图没读到） */
        val unknownTail: Boolean,
        /** 路径枚举超预算，结果可能偏低 */
        val truncated: Boolean,
    ) {
        fun pathText(): String {
            val parts = mutableListOf<String>()
            if (tickets > 0) parts.add("门票×$tickets")
            if (relics > 0) parts.add("遗物×$relics")
            if (events > 0) parts.add("事件×$events")
            if (shops > 0) parts.add("商店×$shops")
            if (parts.isEmpty()) parts.add("无收益节点")
            return parts.joinToString(" ") + "，共 $steps 步"
        }
    }

    /** S → 基础分（与 5 层凹分判定同一个量纲） */
    fun baseOf(s: Double): Int = (RerollSettings.LAB_FIXED_BASE_SCORE + 100.0 * s).toInt()

    /**
     * 纯计算（不碰设备，可单测）。
     * @param money 检查点时的金币；-1/未知传 0（会让商店收益偏低，日志会标出来）
     * @param discPct 实测折扣百分比（100 = 无折扣）
     */
    fun compute(
        mp: JSONObject,
        units: Int,
        relics: Int,
        money: Int = 0,
        discPct: Int = 100,
        battleGoldBonus: Double = 1.0,
    ): Result? {
        val arr = mp.optJSONArray("panels") ?: return null
        val byId = HashMap<Int, JSONObject>()
        for (i in 0 until arr.length()) {
            val n = arr.optJSONObject(i) ?: continue
            val id = n.optInt("blockId", -1)
            if (id > 0) byId[id] = n
        }
        val start = mp.optInt("curBlockId", -1)
        if (start <= 0 || byId[start] == null) return null

        // ① 前向可达集合（跨区边也走；next 指向未知节点 ⇒ 记 unknownTail）
        var unknownTail = false
        val reach = HashSet<Int>()
        val queue = ArrayDeque<Int>()
        reach.add(start)
        queue.addLast(start)
        while (queue.isNotEmpty()) {
            val id = queue.removeFirst()
            for (nx in nextOf(byId.getValue(id))) {
                if (byId.containsKey(nx)) {
                    if (reach.add(nx)) queue.addLast(nx)
                } else {
                    unknownTail = true
                }
            }
        }

        val current = units + 2 * relics

        // ② 保底：只算确定的门票/遗物（与金币无关，用回溯 DP 就够）
        val deterministic = HashMap<Int, Double>()
        val visiting = HashSet<Int>()
        fun bestDeterministic(id: Int): Double {
            deterministic[id]?.let { return it }
            if (!visiting.add(id)) return 0.0     // 异常回边（正常地图是 DAG）
            val node = byId.getValue(id)
            var best = -1.0
            for (nx in nextOf(node)) {
                if (!byId.containsKey(nx)) continue
                val v = bestDeterministic(nx)
                if (v > best) best = v
            }
            visiting.remove(id)
            val v = deterministicGain(node.optInt("blockType", T_NONE)) + if (best < 0) 0.0 else best
            deterministic[id] = v
            return v
        }
        var guaranteedTail = 0.0
        for (nx in nextOf(byId.getValue(start))) {
            if (!byId.containsKey(nx)) continue
            guaranteedTail = maxOf(guaranteedTail, bestDeterministic(nx))
        }

        // ③ 理论上限：沿路径把金币也算进去（战斗加钱、商店花钱换分）
        //    路径枚举（DAG 无环，步数 ≤ 26），超预算就停并标记 truncated。
        val maxExpand = 60_000
        var expanded = 0
        var truncated = false
        var bestS = current.toDouble()
        var bestLeft = money
        var bestCounts = IntArray(9)
        var bestSteps = 0
        val counts = IntArray(9)
        var steps = 0
        var moneyLeft = money

        fun dfs(id: Int, moneyNow: Int, score: Double) {
            if (++expanded > maxExpand) {
                truncated = true
                return
            }
            if (steps > 64) return                // 异常回边保护（正常地图 26 步内）
            val node = byId.getValue(id)
            val type = node.optInt("blockType", T_NONE)
            val area = node.optInt("area", 0)
            var m = moneyNow
            var s = score
            when (type) {
                T_SHOP -> {
                    val (gain, spent) = shopBestS(m, area, discPct)
                    s += gain
                    m -= spent
                }
                T_TICKET -> s += TICKET_UNITS
                T_RELIC -> s += RELIC_S
                T_EVENT -> {
                    val g = AREA_EVENT[area] ?: (0.0 to 0)
                    s += g.first
                    m += g.second
                }
                else -> m += battleGold(type, area, battleGoldBonus)
            }
            counts[type] = counts[type] + 1
            steps++
            val children = nextOf(node).filter { byId.containsKey(it) }
            if (children.isEmpty()) {
                if (s > bestS + 1e-9) {
                    bestS = s
                    bestLeft = m
                    bestCounts = counts.copyOf()
                    bestSteps = steps
                }
            } else {
                for (c in children) dfs(c, m, s)
            }
            steps--
            counts[type] = counts[type] - 1
        }
        for (nx in nextOf(byId.getValue(start))) {
            if (!byId.containsKey(nx)) continue
            dfs(nx, money, current.toDouble())
        }

        return Result(
            current = current,
            guaranteed = current + guaranteedTail,
            max = bestS,
            steps = bestSteps,
            tickets = bestCounts[T_TICKET],
            relics = bestCounts[T_RELIC],
            events = bestCounts[T_EVENT],
            shops = bestCounts[T_SHOP],
            moneyIn = money,
            moneyLeft = bestLeft,
            discPct = discPct,
            unknownTail = unknownTail,
            truncated = truncated,
        )
    }

    /**
     * 一家店最多能买到多少 S（贪心，见类注释）。
     * @return (买到 S, 花掉的金币)
     */
    fun shopBestS(moneyIn: Int, area: Int, discPct: Int): Pair<Double, Int> {
        // ★2026-12-08（用户口径）：**4 区商店固定按「买 2 角色」算**。
        //   4 区那家店不刷货架（实测 `本店刷新上限0次`），货架上值得买的就是 2 个「随机印记」
        //   ＝2 个角色（+2 S）；以前按"1 货架 × (3 遗物 + 3 印记)"算会虚高。
        if (area == 4) {
            val markPrice = priceOf(MARK_BASE_PRICE, discPct)
            val spend = minOf(2 * markPrice, moneyIn.coerceAtLeast(0))
            return 2.0 to spend
        }
        val shelves = if (area == 4) 1 else 3          // 刷新上限：2/3/5 层 2 次 = 3 个货架；4 层不刷
        val marksPerShelf = if (area == 5) 2 else 3
        val relicPrice = priceOf(RELIC_BASE_PRICE, discPct)
        val markPrice = priceOf(MARK_BASE_PRICE, discPct)
        val cheapest = minOf(relicPrice, markPrice)
        var money = moneyIn
        var spent = 0
        var gain = 0.0
        for (idx in 0 until shelves) {
            var bought = 0
            while (bought < 3 && money - relicPrice >= 0) {
                money -= relicPrice; spent += relicPrice; gain += RELIC_S; bought++
            }
            bought = 0
            while (bought < marksPerShelf && money - markPrice >= 0) {
                money -= markPrice; spent += markPrice; gain += 1.0; bought++
            }
            if (idx < shelves - 1) {
                val fee = REFRESH_FEE[minOf(idx, REFRESH_FEE.size - 1)]
                // 只有"刷完还买得起一件"才刷，否则白花刷新费
                if (money - fee >= cheapest) {
                    money -= fee; spent += fee
                } else {
                    break
                }
            }
        }
        return gain to spent
    }

    private fun priceOf(base: Int, discPct: Int): Int =
        (base.toLong() * discPct.coerceIn(60, 100) / 100).toInt().coerceAtLeast(1)

    /** 战斗给的金币（85s 口径）。EX = +300，3 层 Boss 按 1 队 +2300，5 层 Boss 无。 */
    private fun battleGold(type: Int, area: Int, bonus: Double): Int {
        val base = when (type) {
            T_NORMAL -> BATTLE_REMAIN_SEC * 10
            T_HARD -> BATTLE_REMAIN_SEC * 10 + 300
            T_BOSS -> if (area <= 3) BATTLE_REMAIN_SEC * 10 + 2300 else 0
            else -> 0
        }
        return (base * bonus).toInt()
    }

    private fun deterministicGain(type: Int): Double = when (type) {
        T_TICKET -> TICKET_UNITS
        T_RELIC -> RELIC_S
        else -> 0.0
    }

    private fun nextOf(n: JSONObject): List<Int> {
        val a = n.optJSONArray("next") ?: return emptyList()
        val out = ArrayList<Int>(a.length())
        for (i in 0 until a.length()) {
            val v = a.optInt(i, 0)
            if (v > 0) out.add(v)
        }
        return out
    }

    /** 一次金币读数：`money` + 来源 + 同一次抓到的 HUD 值（仅地图页有，用来自校验） */
    private data class CoinRead(val money: Int, val src: String, val hud: Int?)

    /**
     * 读迷宫币，返回 `(金额, 来源)`；`null` = 读不到（调用方退回商店缓存）。
     *
     * 两档来源（agent cs184 起）：
     *  ① `how=UserData`：`UserData.AlphaRupee`（局内货币 alpha_rupee，服务器 `after_currency_num`
     *     回写）—— **权威、任何页面可读、不会抖**，直接采信；
     *  ② `how=HUD`：地图页 `coinLabel` 的文本，它是**滚数字动画**（商店关门 200ms 内实测读到
     *     5 / 真实 7925）⇒ 必须"两次读数一致"才采信，一直在动就放弃（否则上限被低估会误撤退）。
     */
    private suspend fun readStableMapCoin(tag: String): CoinRead? {
        suspend fun once(): CoinRead? = runCatching {
            val o = AgentApi.labMapCoin()?.takeIf { it.optBoolean("ok") } ?: return@runCatching null
            val v = o.optInt("coin", -1)
            if (v < 0) return@runCatching null
            val hudV = if (o.opt("hud") == null || o.opt("hud") === JSONObject.NULL) null
            else o.optInt("hud", -1).takeIf { it >= 0 }
            CoinRead(v, o.optString("how").ifEmpty { "HUD" }, hudV)
        }.getOrNull()
        var prev = once() ?: return null
        if (prev.src == "UserData") return prev
        repeat(2) {
            delay(250)
            val cur = once() ?: return prev
            if (cur.money == prev.money) return cur
            prev = cur
        }
        AppState.addLog("[$tag] 上限：金币读数一直在跳（最后 ${prev.money}）→ 本次按商店缓存算，避免低估上限")
        return null
    }

    /** 检查点上报：读地图 + 金币 + 强化节点 → 算 → 写日志 + 快照。
     * 本函数只算/只记，`max < 阈值` 时撤不撤由 `MazeLoop.ceilingGate` 决定。
     *
     * 数据来源（2026-12-07 用户指出"上限必须在没进商店前就能算"）：
     *  - 金币：优先 `labMapCoin` 的 `UserData.LabyrinthCoin`（账号货币权威值），读不到才用
     *    地图 HUD 的 coinLabel（会滚数字，需两次一致）；都读不到才用 [moneyFallback]。
     *  - 折扣：优先 `labEnhanceNodes` → 节点 21 = −25%，再叠加持有遗物 40003（−10%），
     *    **与是否进过商店无关**；强化读不到才用 [discFallback]（商店货架反推值）；
     *  - 战斗 +50%：节点 41。
     *
     * @param targetS 目标 S（3 层用 S 阈值；5 层由基础分阈值换算），null = 只报绝对值
     */
    suspend fun logCheckpoint(
        tag: String,
        units: Int,
        relics: Int,
        targetS: Double?,
        moneyFallback: Int,
        discFallback: Int,
    ): Result? {
        val mp = runCatching { AgentApi.labMap() }.getOrNull()
        if (mp == null) {
            AppState.addLog("[$tag] 上限：读不到地图 → 本次不算")
            return null
        }

        // ① 金币：账号货币 `UserData.LabyrinthCoin`（权威）> 地图 HUD（会滚数字，需两次一致）> 商店缓存
        //   ★2026-12-08 实测坑（run_..._ABORT_RETREAT_SCORE 00:36:15）：商店刚关就查 HUD，
        //   `coinLabel` 还在**滚数字**（读到 5，实际 7925）⇒ 后面商店没钱可买 ⇒ 上限被低估 ⇒
        //   该继续跑的局被误撤退。现在权威值直接读货币字段，HUD 只在它读不到时兜底。
        val coin = readStableMapCoin(tag)
        val money = coin?.money ?: moneyFallback
        val moneySrc = when {
            coin == null -> if (moneyFallback >= 0) "商店缓存" else "未知"
            coin.src == "UserData" -> "账号迷宫币"
            else -> "地图HUD"
        }

        // ② 阿尔法强化节点（决定性折扣 + 战斗收益）；读不到就用商店实测折扣兜底
        val enhR = runCatching { AgentApi.labEnhanceNodes() }.getOrNull()
        val enhOk = enhR?.optBoolean("ok") == true
        val nodes = HashSet<Int>()
        enhR?.optJSONArray("nodes")?.let { arr -> for (i in 0 until arr.length()) nodes.add(arr.optInt(i)) }
        val own40003 = hasShopDiscountRelic()
        val discComputed = 100 - (if (21 in nodes) 25 else 0) - (if (own40003) 10 else 0)
        val discPct = if (enhOk) discComputed.coerceIn(60, 100) else discFallback
        val bonus = if (enhOk && 41 in nodes) 1.5 else 1.0
        val discSrc = if (enhOk) "强化${nodes}" + (if (own40003) "+遗物40003" else "") else "商店实测"

        val m0 = money.coerceAtLeast(0)
        val r = compute(mp, units, relics, m0, discPct, bonus)
        if (r == null) {
            AppState.addLog("[$tag] 上限：地图里没有当前节点（curBlockId=${mp.optInt("curBlockId", -1)}）→ 本次不算")
            return null
        }
        val targetTxt = targetS?.let { "（阈值 S ${fmt(it)}）" }.orEmpty()
        val gapTxt = targetS?.let {
            when {
                r.max < it -> " → ⚠ 理论上限也到不了"
                else -> " → 理论上限够"
            }
        }.orEmpty()
        // 自校验：账号值 vs 地图 HUD 同一时刻的读数（HUD 只在站地图页时有；不一致就写出来）
        val hudWarn = coin?.hud?.takeIf { coin.src == "UserData" && it != money }
            ?.let { "，⚠ HUD 读到 $it" }.orEmpty()
        val moneyTxt = if (money < 0) "金币未知" else "金币 $money（$moneySrc$hudWarn）"
        AppState.addLog(
            "[上限] $tag：当前 S ${r.current} → 保底 ${fmt(r.guaranteed)} / " +
                "理论 ${fmt(r.max)}$targetTxt$gapTxt" +
                "；剩余 ${r.pathText()}" +
                "（$moneyTxt，折扣 ${discPct}%[$discSrc]，战斗按 ${BATTLE_REMAIN_SEC}s/1队" +
                (if (bonus > 1.0) "+50%" else "") + "）" +
                (if (r.truncated) "；⚠ 路径枚举超预算，上限可能偏低" else "") +
                (if (r.unknownTail) "；⚠ 后续区域地图未读全" else ""),
        )
        runCatching {
            RunTelemetry.onCeiling(
                current = r.current,
                guaranteed = r.guaranteed,
                max = r.max,
                target = targetS,
                money = money,
                discPct = discPct,
            )
        }
        return r
    }

    /** 是否持有某个遗物（`labOwnRelics` 的 `{relics:[{relicId}]}`；同 [com.lmj.labyrinthauto.logic.relic.RelicPick] 口径） */
    private suspend fun hasRelicNow(relicId: Int): Boolean {
        val own = runCatching { AgentApi.labOwnRelics() }.getOrNull() ?: return false
        val arr = own.optJSONArray("relics") ?: return false
        for (i in 0 until arr.length()) {
            val rid = arr.optJSONObject(i)?.opt("relicId") ?: continue
            if (rid.toString().trim().toIntOrNull() == relicId) return true
        }
        return false
    }

    /** 40003（咲恋救济院誓约，商店 −10%）本局只查一次：遗物只增不减，每局 [resetCache] 清一次 */
    @Volatile
    private var shopDiscountRelic: Boolean? = null

    fun resetCache() {
        shopDiscountRelic = null
    }

    private suspend fun hasShopDiscountRelic(): Boolean {
        shopDiscountRelic?.let { return it }
        val v = hasRelicNow(40003)
        shopDiscountRelic = v
        return v
    }

    private fun fmt(v: Double): String {
        val rounded = Math.round(v * 10.0) / 10.0
        return if (rounded == Math.floor(rounded)) rounded.toInt().toString() else rounded.toString()
    }
}
