package com.lmj.labyrinthauto.logic

import org.json.JSONArray
import org.json.JSONObject

/**
 * ★凹分模式·条件 2 的**逻辑模式**（最小闭环，2026-11-18 用户拍板）。
 *
 * 与 [EventRetreatRule]（断言模式）的区别：断言是"遇到事件/结果就撤"，一条条件一件事；
 * 逻辑模式把句子统一成 **「如果 条件A（且/或 条件B）则 动作」**，并且
 * ★**只在节点结束时统一触发、按顺序触发，其他时机一律不工作**（用户明确）。
 *
 * 一条规则：
 * ```
 * 条件A [且/或 条件B]  →  动作
 * ```
 *  · 条件原子：① 遇到 [事件族]（且结果是 [结果]）；② 标记/层数 [</>/=/<=/>=] 整数。
 *  · 标记：**8 个固定标记**（[TOKEN_COUNT]，显示名见 [TOKEN_NAMES]）+ 当前层数。
 *  · 动作：**撤退** / **停止运行** / **修改标记**（加 / 减 / 设为，钳制 [TOKEN_MIN]..[TOKEN_MAX]）。
 *    ★「停止运行」= 不再操作、直接结束整轮运行（不撤退重跑、不开下一局），与撤退并列。
 *
 * ★求值语义（用户确认）：
 *  1. 按顺序跑；修改标记后**后面的规则立刻看到新值**；
 *  2. 命中「撤退」或「停止运行」⇒ 立刻停，**后面的规则不再跑**（本局要走人 / 整轮收工）；
 *  3. token 每局重置为 0；每个节点只 fire 一次（去重用调用方的 nodeKey）。
 *
 * ★"事件"条件读的是**本节点收集到的 [EventFact]**：演出页只读 fact（见 MazeLoop.observeEventResult /
 *   settleEventDiff），不在那时判规则；到回地图那一刻才一次性 fire。
 * ★例外（2026-12-02 用户硬性规则）：魔物竞技场（1105/1109/1113/1117）这类"选卡 → 打一场"的事件，
 *   判定点是**战斗开始前的预览页**，不是事件结束后 —— 选完卡时的结果事实直接带进那次 fire
 *   （见 MazeLoop.logicExPreviewCheck / evPreviewFact），判完即清，事件结束不再补判。
 */
object LogicRule {

    const val MAX_RULES = 30
    const val TOKEN_COUNT = 8

    /**
     * 标记取值范围：**每局初始 0，上限 999**（存档是 [IntArray]，不是定长字符串）。
     * ★原来上限是 99：那时 UI 已允许输入 4 位数阈值，导致 `朋友 > 105` 这类规则永远不成立
     *   （标记被钳在 99）。2026-12-04 用户决定放到 999 —— 有人习惯 ±1，也有人按事件细分累计，
     *   99 太容易撞顶。防呆靠 [applyTok] 的钳制，不靠语言层。
     */
    const val TOKEN_MIN = 0
    const val TOKEN_MAX = 999

    /**
     * EX 敌人档位表（读 stages.json 的 `EX_*` 档；一个下拉项 = 一个档 = 一组敌人 unitId）。
     * 只读一次缓存，UI 下拉与规则文本共用。多敌人档（野性角鹿等）命中其中任意一个都算。
     */
    object ExEnemyCatalog {
        data class Group(val key: String, val name: String, val ids: List<Int>, val quests: List<Int>)

        @Volatile
        private var cached: List<Group>? = null
        @Volatile
        private var questToEnemy: Map<Int, Int> = emptyMap()   // questId → 该档第一个敌人 unitId

        fun load(read: (String) -> String): List<Group> = cached ?: synchronized(this) {
            cached ?: run {
                val out = mutableListOf<Group>()
                val q2e = HashMap<Int, Int>()
                try {
                    val d = org.json.JSONObject(read("stages.json"))
                    val it = d.keys()
                    while (it.hasNext()) {
                        val key = it.next()
                        if (!key.startsWith("EX_")) continue
                        val v = d.optJSONObject(key) ?: continue
                        val ids = mutableListOf<Int>()
                        val enemies = v.optJSONArray("enemies") ?: org.json.JSONArray()
                        for (i in 0 until enemies.length()) {
                            val uid = enemies.optJSONObject(i)?.optInt("unitId") ?: 0
                            if (uid != 0) ids += uid
                        }
                        if (ids.isEmpty()) continue
                        val qs = mutableListOf<Int>()
                        val quests = v.optJSONArray("quests") ?: org.json.JSONArray()
                        for (i in 0 until quests.length()) {
                            val q = quests.opt(i)?.toString()?.toIntOrNull() ?: continue
                            qs += q
                            q2e.putIfAbsent(q, ids[0])
                        }
                        val rawName = v.optString("name").ifEmpty { key }
                        out += Group(key, rawName.replace(Regex("^EX · "), "").replace(Regex("（.*?）$"), ""), ids, qs)
                    }
                } catch (_: Exception) { /* 读不到就空表：不影响其它规则 */ }
                out.toList().also { cached = it; questToEnemy = q2e }
            }
        }

        /** 预览页 questId → 当前 EX 敌人 unitId（0 = 不是 EX 格 / 没读到） */
        fun enemyOfQuest(questId: Int): Int = questToEnemy[questId] ?: 0

        /** 规则文本反查名字（没 load 过就退成 id） */
        fun labelOf(ids: List<Int>): String =
            cached?.firstOrNull { it.ids == ids }?.name ?: "EX敌人${ids.firstOrNull() ?: 0}"
    }

    /**
     * 8 个标记的显示名（2026-11-30 用户提供）。★只改显示：存档字段 `t0..t7`、下标和求值都不变。
     */
    private val TOKEN_NAMES = listOf("朋友", "硬币", "切噜", "美貌", "电池", "香水", "火鸟", "证据")

    fun tokenName(i: Int): String = TOKEN_NAMES.getOrElse(i) { "T${i + 1}" }

    /** 比较符 */
    enum class Op(val key: String, val cn: String) {
        LT("<", "<"), GT(">", ">"), EQ("=", "="), LE("<=", "≤"), GE(">=", "≥"),
        ;

        fun test(a: Int, b: Int): Boolean = when (this) {
            LT -> a < b
            GT -> a > b
            EQ -> a == b
            LE -> a <= b
            GE -> a >= b
        }

        companion object {
            fun of(key: String?): Op = entries.firstOrNull { it.key == key } ?: EQ
        }
    }

    /** 两个条件怎么连 */
    enum class Combine(val key: String, val cn: String) {
        AND("and", "且"), OR("or", "或"),
        ;

        companion object {
            fun of(key: String?): Combine = entries.firstOrNull { it.key == key } ?: AND
        }
    }

    /** 标记或层数：8 个标记之一 / 当前层数 */
    sealed class Variable {
        data class Tok(val i: Int) : Variable()
        data object Area : Variable()
    }

    /** 条件原子 */
    sealed class Atom {
        /**
         * 遇到 [eventIds] 里的事件（同名事件合并后可能多个）。
         * [resultId] = 0 ⇒ 无视结果（遇到就成立）；>0 ⇒ 本节点结算命中该结果才算。
         */
        data class EventAtom(val eventIds: List<Int>, val resultId: Int = 0) : Atom()

        /** [v] [op] [n] */
        data class CompareAtom(val v: Variable, val op: Op = Op.EQ, val n: Int = 0) : Atom()

        /**
         * 遇到 EX 敌人（一个下拉项 = 一个 EX 档 = [exIds] 一组敌人 unitId，命中任意一个即成立）。
         * ★只在**预览页**时点判定（[Ctx.exEnemy] > 0），节点结束时 exEnemy=0 ⇒ 恒不成立。
         */
        data class ExEnemyAtom(val exIds: List<Int>) : Atom()
    }

    /**
     * token 改动方式。
     * ★2026-11-21 用户："+= / -= 是编程语言，换成自然一点" ⇒ 显示文案改「加/减/设为」。
     * `key`（add/sub/set）是存档与协议字段，**保持不变**，老规则照常读。
     */
    enum class TokOp(val key: String, val cn: String) {
        ADD("add", "加"), SUB("sub", "减"), SET("set", "设为"),
        ;

        companion object {
            fun of(key: String?): TokOp = entries.firstOrNull { it.key == key } ?: ADD
        }
    }

    /** 动作 */
    sealed class Act {
        data object Retreat : Act()

        /** ★凹分条件 2（2026-11-30 用户）：满足条件后不再操作，直接结束整轮运行（区别于撤退重跑）。 */
        data object RunEnd : Act()

        data class TokAct(val i: Int, val op: TokOp = TokOp.ADD, val n: Int = 1) : Act() {
            fun desc(): String = "${LogicRule.tokenName(i)} ${op.cn} $n"
        }
    }

    /** 一条规则：[条件A]（[combine] [条件B]）→ [act]；[b] 为 null 时只看条件A */
    data class Rule(
        val a: Atom,
        val combine: Combine = Combine.AND,
        val b: Atom? = null,
        val act: Act = Act.Retreat,
    )

    /** 本节点一次事件结算的事实（由 MazeLoop 采集） */
    data class EventFact(
        val eid: Int,
        val rid: Int,
        val slot: Int,
        /** 事件前后角色数增量；"获得角色<N"型结果要用，读不到传 null */
        val unitGain: Int? = null,
    )

    /**
     * 一次 fire 的上下文。
     * [exEnemy] = 预览页读到的当前 EX 敌人 unitId（0 = 非预览页 / 不是 EX 格）。
     */
    data class Ctx(val area: Int, val events: List<EventFact>, val exEnemy: Int = 0)

    /** fire 的结果：命中第几条规则 + 动作 + 给日志的一句话 */
    data class Fired(val index: Int, val act: Act, val log: String)

    /** 规则引擎：token 状态 + 按顺序求值 */
    class Engine(var rules: List<Rule> = emptyList()) {
        val tokens = IntArray(LogicRule.TOKEN_COUNT)

        /** 每局重置：token 全 0 */
        fun reset() {
            tokens.fill(LogicRule.TOKEN_MIN)
        }

        /**
         * 节点结束时统一触发一次：每条规则都判定，修改标记后继续跑（后续规则看到新值）；
         * ★「撤退」与「停止运行」都停，后面的规则不再跑。返回所有命中的规则（按规则顺序）。
         */
        fun fire(ctx: Ctx): List<Fired> {
            val out = mutableListOf<Fired>()
            for (i in rules.indices) {
                val r = rules[i]
                val okA = eval(r.a, ctx)
                val ok = if (r.b == null) okA else {
                    val okB = eval(r.b, ctx)
                    if (r.combine == Combine.AND) okA && okB else okA || okB
                }
                if (!ok) continue
                when (val act = r.act) {
                    is Act.Retreat -> {
                        out += Fired(i, act, "规则 ${i + 1} 命中 → 撤退")
                        break   // ★撤退 ⇒ 停，后面不再跑
                    }
                    is Act.RunEnd -> {
                        out += Fired(i, act, "规则 ${i + 1} 命中 → 停止运行")
                        break   // ★停止运行 ⇒ 停，后面不再跑
                    }
                    is Act.TokAct -> {
                        applyTok(act)
                        out += Fired(i, act, "规则 ${i + 1} 命中 → ${act.desc()}（${tokensState()}）")
                    }
                }
            }
            return out
        }

        private fun applyTok(act: Act.TokAct) {
            val i = act.i.coerceIn(0, LogicRule.TOKEN_COUNT - 1)
            val v = when (act.op) {
                TokOp.ADD -> tokens[i] + act.n
                TokOp.SUB -> tokens[i] - act.n
                TokOp.SET -> act.n
            }
            tokens[i] = v.coerceIn(LogicRule.TOKEN_MIN, LogicRule.TOKEN_MAX)
        }

        fun token(i: Int): Int = tokens[i.coerceIn(0, LogicRule.TOKEN_COUNT - 1)]

        fun tokensState(): String =
            (0 until LogicRule.TOKEN_COUNT).joinToString(" ") { "${LogicRule.tokenName(it)}=${tokens[it]}" }

        private fun eval(atom: Atom, ctx: Ctx): Boolean = when (atom) {
            is Atom.EventAtom -> evalEvent(atom, ctx.events)
            is Atom.CompareAtom -> {
                val v = when (atom.v) {
                    is Variable.Tok -> token(atom.v.i)
                    Variable.Area -> ctx.area
                }
                atom.op.test(v, atom.n)
            }
            is Atom.ExEnemyAtom -> ctx.exEnemy > 0 && ctx.exEnemy in atom.exIds
        }

        /** 本节点任一事件满足 (事件 id + 可选结果) 即成立 */
        private fun evalEvent(atom: Atom.EventAtom, events: List<EventFact>): Boolean {
            if (atom.eventIds.isEmpty()) return false
            return events.any { f ->
                if (f.eid !in atom.eventIds) false
                else if (atom.resultId <= 0) true
                else atom.resultId in outcomesOf(f)
            }
        }

        companion object {
            /**
             * 一条 fact 命中的结果 id（与 [EventRetreatRule.Tracker] 同口径，但 here 是**节点结束时**
             * 拿最终 rid 判，不需要老虎机的逐步状态：终局 rid 本身就是 Outcome.id）。
             */
            fun outcomesOf(f: EventFact): Set<Int> {
                val rid = f.rid
                if (EventFamily.isUnitRid(rid)) {
                    return if (f.unitGain == null) setOf(rid) else EventFamily.unitOutcomesBelow(f.unitGain)
                }
                return EventFamily.canonical(rid)?.let { setOf(it) } ?: setOf(rid)
            }
        }
    }

    // ────────────────────────── 显示文字（UI/日志共用）──────────────────────────

    fun variableName(v: Variable): String = when (v) {
        is Variable.Tok -> tokenName(v.i)
        Variable.Area -> "当前层数"
    }

    fun atomText(a: Atom): String = when (a) {
        is Atom.EventAtom -> {
            val fam = EventFamily.all.firstOrNull { f -> f.eventIds.containsAll(a.eventIds) }?.name
                ?: (a.eventIds.firstOrNull()?.let { "事件$it" } ?: "（事件）")
            if (a.resultId > 0) "遇到【$fam】且结果是【${EventFamily.outcome(a.resultId)?.name ?: a.resultId}】"
            else "遇到【$fam】"
        }
        is Atom.CompareAtom -> "${variableName(a.v)} ${a.op.cn} ${a.n}"
        is Atom.ExEnemyAtom -> "遇到【${ExEnemyCatalog.labelOf(a.exIds)}】"
    }

    fun actText(a: Act): String = when (a) {
        is Act.Retreat -> "撤退"
        is Act.RunEnd -> "停止运行"
        is Act.TokAct -> a.desc()
    }

    /** 整条规则一行，给规则列表预览 */
    fun ruleText(r: Rule): String = buildString {
        append("如果 ").append(atomText(r.a))
        if (r.b != null) append(" ").append(r.combine.cn).append(" ").append(atomText(r.b))
        append(" → ").append(actText(r.act))
    }

    // ────────────────────────── 编解码（SharedPreferences 一段 JSON）──────────────────────────

    /**
     * 形如 `[{"a":{…},"l":"and","b":{…},"x":{…}},…]`。字段名压到最短。
     *  · 原子 `t`：`e`=事件（"e" 事件id数组 / "r" 结果id）；`c`=比较（"v" 变量 / "o" 比较符 / "n" 值）
     *  · 变量 "v"：`t0`..`t7` = token 下标，`a` = 层数
     *  · 动作 "x"：`{"t":"ret"}` 撤退 / `{"t":"end"}` 停止运行 / `{"t":"tk","i":0,"p":"add","n":1}` 修改标记
     */
    fun encode(rules: List<Rule>): String {
        val arr = JSONArray()
        for (r in rules.take(MAX_RULES)) {
            val o = JSONObject().put("a", encodeAtom(r.a)).put("l", r.combine.key).put("x", encodeAct(r.act))
            r.b?.let { o.put("b", encodeAtom(it)) }
            arr.put(o)
        }
        return arr.toString()
    }

    fun decode(raw: String?): List<Rule> {
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            val out = mutableListOf<Rule>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val a = decodeAtom(o.optJSONObject("a")) ?: continue
                val b = decodeAtom(o.optJSONObject("b"))
                val act = decodeAct(o.optJSONObject("x")) ?: continue
                out += Rule(a, Combine.of(o.optString("l", "and")), b, act)
            }
            out.take(MAX_RULES)
        } catch (_: Exception) {
            // 脏数据 ⇒ 当"没有规则"：宁可不判，也别因为一段坏 JSON 每局都撤
            emptyList()
        }
    }

    private fun encodeAtom(a: Atom): JSONObject = when (a) {
        is Atom.EventAtom -> {
            val es = JSONArray()
            a.eventIds.forEach { es.put(it) }
            JSONObject().put("t", "e").put("e", es).put("r", a.resultId)
        }
        is Atom.CompareAtom -> JSONObject()
            .put("t", "c")
            .put("v", when (val v = a.v) {
                is Variable.Tok -> "t${v.i}"
                Variable.Area -> "a"
            })
            .put("o", a.op.key)
            .put("n", a.n)
        is Atom.ExEnemyAtom -> {
            val es = JSONArray()
            a.exIds.forEach { es.put(it) }
            JSONObject().put("t", "x").put("e", es)
        }
    }

    private fun decodeAtom(o: JSONObject?): Atom? {
        if (o == null) return null
        return when (o.optString("t")) {
            "e" -> {
                val es = o.optJSONArray("e")
                val ids = mutableListOf<Int>()
                if (es != null) for (k in 0 until es.length()) (es.opt(k) as? Number)?.toInt()?.let { ids += it }
                if (ids.isEmpty()) null else Atom.EventAtom(ids, o.optInt("r", 0))
            }
            "c" -> {
                val v = when (val s = o.optString("v")) {
                    "a" -> Variable.Area
                    else -> {
                        val i = s.removePrefix("t").toIntOrNull() ?: return null
                        if (i !in 0 until LogicRule.TOKEN_COUNT) return null
                        Variable.Tok(i)
                    }
                }
                Atom.CompareAtom(v, Op.of(o.optString("o")), o.optInt("n", 0))
            }
            "x" -> {
                val es = o.optJSONArray("e")
                val ids = mutableListOf<Int>()
                if (es != null) for (k in 0 until es.length()) (es.opt(k) as? Number)?.toInt()?.let { ids += it }
                if (ids.isEmpty()) null else Atom.ExEnemyAtom(ids)
            }
            else -> null
        }
    }

    private fun encodeAct(a: Act): JSONObject = when (a) {
        is Act.Retreat -> JSONObject().put("t", "ret")
        is Act.RunEnd -> JSONObject().put("t", "end")
        is Act.TokAct -> JSONObject().put("t", "tk").put("i", a.i).put("p", a.op.key).put("n", a.n)
    }

    private fun decodeAct(o: JSONObject?): Act? {
        if (o == null) return null
        return when (o.optString("t")) {
            "ret" -> Act.Retreat
            "end" -> Act.RunEnd
            "tk" -> {
                val i = o.optInt("i", -1)
                if (i !in 0 until LogicRule.TOKEN_COUNT) null
                else Act.TokAct(i, TokOp.of(o.optString("p")), o.optInt("n", 1))
            }
            else -> null
        }
    }
}
