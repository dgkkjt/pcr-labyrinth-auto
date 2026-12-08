package com.lmj.labyrinthauto.frida

import android.os.SystemClock
import com.lmj.labyrinthauto.core.AppState
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject

/**
 * App 侧的 agent 调用层（`PLAN.md §5` 的 P2："rpc.exports 全量接到 socket + App 侧统一调用封装"）。
 *
 * 设计原则：
 *   1. **不写死函数名表**：`raw(fn, args)` 按名字转发到 agent 的 `rpc.exports[fn]`
 *      —— agent 那边新增一个导出，这里一行都不用改（这就是"全量转发"）。
 *   2. 上面再加**类型化封装**：每个常用导出一个方法，返回 Kotlin 类型，调用方不再自己
 *      `optBoolean("ok")` / `optJSONObject("data")` 那一套（以前 `Navigator` 就是这么写的）。
 *   3. 所有方法**都不抛异常**：没连/超时/agent 报错 → 返回 null（或 -1/false）。
 *      自动化最怕半路抛异常打断整局；要原因就传 `errOut`。
 *
 * 约定：`fn` 名字与 PC 版 `script.exports_sync.<fn>` 完全一致（便于对拍与互相查代码）。
 */
object AgentApi {

    /** 便宜的读（viewId/ready/dialog/…） */
    const val T_FAST = 3_000L

    /** ★`dialog()`（DialogArea 子树遍历）单独的超时（2026-10-17 实机：迷宫结算页/结算后奖励页上
     *  这页 UI 树很大 ⇒ 一次 3.1~3.7s，用 [T_FAST]=3s 会**假超时**（日志刷"agent 调用超时"，
     *  连续 3 次还会被判"疑似掉线"⇒ 触发自愈重启 ✗）。它本质是"慢但会回"，给到 6s。 */
    const val T_DIALOG = 6_000L

    /** 含堆扫描/全树遍历的重读（labStatus/labMap/labChoices/…） */
    const val T_SLOW = 8_000L

    /** 全量 dump（tree/stuckDump） */
    const val T_DUMP = 20_000L

    val connected: Boolean get() = AgentBridge.connected.value

    // ── 最底层：一行 JSON 问答 ────────────────────────────────────────────────

    /** 原始调用：拿 agent 的整包 `{id,ok,data,err}`；null = 没连/超时 */
    suspend fun raw(fn: String, args: List<Any?> = emptyList(), timeoutMs: Long = T_FAST): JSONObject? =
        AgentBridge.call(fn, args, timeoutMs)

    /** 调用并取出 `data`；失败（没连/超时/ok=false）返回 null（JSON null 也当 null） */
    suspend fun any(
        fn: String,
        args: List<Any?> = emptyList(),
        timeoutMs: Long = T_FAST,
        errOut: ((String) -> Unit)? = null,
    ): Any? {
        val r = raw(fn, args, timeoutMs)
        if (r == null) {
            errOut?.invoke("$fn：没连上或超时")
            return null
        }
        if (!r.optBoolean("ok", false)) {
            errOut?.invoke("$fn：${r.optString("err").take(140)}")
            return null
        }
        val v = r.opt("data")
        return if (v == null || v === JSONObject.NULL) null else v
    }

    suspend fun obj(
        fn: String,
        args: List<Any?> = emptyList(),
        timeoutMs: Long = T_SLOW,
        errOut: ((String) -> Unit)? = null,
    ): JSONObject? = any(fn, args, timeoutMs, errOut) as? JSONObject

    suspend fun arr(
        fn: String,
        args: List<Any?> = emptyList(),
        timeoutMs: Long = T_SLOW,
        errOut: ((String) -> Unit)? = null,
    ): JSONArray? = any(fn, args, timeoutMs, errOut) as? JSONArray

    suspend fun int(fn: String, args: List<Any?> = emptyList(), def: Int = -1, timeoutMs: Long = T_FAST): Int {
        val v = any(fn, args, timeoutMs)
        return when (v) {
            is Number -> v.toInt()
            is String -> v.toIntOrNull() ?: def
            else -> def
        }
    }

    suspend fun bool(fn: String, args: List<Any?> = emptyList(), timeoutMs: Long = T_FAST): Boolean? =
        any(fn, args, timeoutMs) as? Boolean

    suspend fun str(fn: String, args: List<Any?> = emptyList(), timeoutMs: Long = T_FAST): String? =
        any(fn, args, timeoutMs) as? String

    // ── 基础 ─────────────────────────────────────────────────────────────────

    /** 当前视图号（游戏 `eViewId`）；-1 = 没读到。名字表见 `Navigator.viewLabel` */
    suspend fun viewId(): Int = int("viewId", def = -1)

    /** il2cpp 是否就绪（agent 的 ready 导出 = `!!g_il2cpp`） */
    suspend fun ready(): Boolean = bool("ready") ?: false

    /** agent 的构建号（确认跑的是哪一版脚本；PC 版 attach 时也打这个） */
    suspend fun jsBuild(): String? = str("jsBuild")

    /** 游戏 UI 相机的像素尺寸 `{w,h}` —— 我们坐标（WorldToScreenPoint）所在坐标系 */
    suspend fun screen(): JSONObject? = obj("screen", timeoutMs = T_FAST)

    /**
     * 游戏主循环心跳 `{frame,time,ts,inBattle,resultEnable,gameState,act,dec,rest,srt,dt,exists,err}`。
     * `frame` 不涨 = 渲染主循环冻住；战斗内 `act`（逻辑帧）不涨 = 战斗逻辑卡住。
     * 每 1s 调一次，agent 侧只做轻量字段读，不扫描内存。
     */
    suspend fun gameTick(): JSONObject? = obj("gameTick", timeoutMs = T_FAST)

    /**
     * ★2026-11-17：**游戏窗口是否获得焦点**（`UnityEngine.Application.isFocused`）——
     * 零 shell / 微秒级，用来替代 `dumpsys input` 那套前台判定（那个每秒十次会把
     * system_server 拖到 ANR，lmkd 就会以 "device is not responding" 杀进程）。
     * 语义精确：切走=false；游戏卡死/加载/演出=true（和帧计数不同，不会混淆）。
     * @return true=在前台 / false=已失焦 / null=读不到（调用方回退到 dumpsys）
     */
    suspend fun gameFocused(): Boolean? {
        // ★超时收紧到 800ms：正常是微秒级（类已缓存）；万一 agent 侧走了慢路，
        //   宁可超时返回 null（回退 dumpsys），也**不能把主循环拖住 2 秒**
        //   （2026-11-17 23:53 实测：慢路 1.9s/次 × 每 0.5s 一次 ⇒ 流程卡死）。
        val o = obj("gameFocused", timeoutMs = 800L) ?: return null
        if (!o.has("focused") || o.isNull("focused")) return null
        return o.optBoolean("focused")
    }

    /** 卡死现场：所有线程调用栈（字符串数组） */
    suspend fun stuckDump(): JSONArray? = arr("stuckDump", timeoutMs = T_DUMP)

    // ── 迷宫内状态（贵；只在迷宫页调，判据见 `Navigator.isLabyrinthView`）──────────

    /** 迷宫内完整快照（含 `pageTop` = 最上层对话框名、battle*、`_ms` 耗时） */
    suspend fun labStatus(errOut: ((String) -> Unit)? = null): JSONObject? =
        obj("labStatus", timeoutMs = T_SLOW, errOut = errOut)

    /**
     * ★★**分派读**（2026-11-08，"需要什么读什么"）：主循环每轮只用来**分派**的那些字段。
     *
     * 含 `area/blockId/enterId/difficulty/panelType/statusType/next/viewId/viewClass/pageTop`
     * + `inBattle/battleView/battleState/battleResultEnable`。
     *
     * ★**不含** `eventId/questId/eventResultId/effectNum/curChoice/remainChoice/choices` ——
     *   那些只有个别 handler 用得到 ⇒ 要时再调 [labExtra]（按需读）。
     */
    suspend fun labStatusLite(timeoutMs: Long = T_SLOW): JSONObject? =
        obj("labStatusLite", emptyList(), timeoutMs)

    /**
     * ★轻量「当前窗口」（2026-11-06 状态机）：只返回 `{top, raw, ms}`，
     * `top` 是**归一化**后的对话框名（去掉 `(Clone)` 之类后缀，空串 = 没有对话框）。
     *
     * 比 [labStatus] 快一个数量级（后者要构快照/读地图字段），可以用 60ms 级轮询。
     */
    suspend fun labTop(timeoutMs: Long = 1_500L): String? {
        val o = obj("labTop", timeoutMs = timeoutMs) ?: return null
        val top = o.optString("top", "")
        return if (top == "null") "" else top
    }

    /** 同上，但要完整对象（含 `raw`/`ms`，调试用） */
    suspend fun labTopRaw(timeoutMs: Long = 1_500L): JSONObject? = obj("labTop", timeoutMs = timeoutMs)

    /**
     * ★轻量「窗口 + 编组页队伍索引」（2026-11-07，Boss 三队状态机）。
     * @return `(窗口名, 队伍索引)`；索引 -1 = 不在编组页 / 读不到
     */
    suspend fun labPartyIdx(timeoutMs: Long = 1_500L): Pair<String, Int> {
        val o = obj("labPartyIdx", timeoutMs = timeoutMs) ?: return "" to -1
        val top = o.optString("top", "").let { if (it == "null") "" else it }
        return top to o.optInt("idx", -1)
    }

    /**
     * ★极简「是否在战斗中」（2026-11-07）：只读 ViewManager → 当前 View 类名，
     * 比 [labStatus] 快一个数量级（后者要构造全量快照）。
     */
    suspend fun labInBattle(timeoutMs: Long = 1_500L): Boolean =
        obj("labView", timeoutMs = timeoutMs)?.optBoolean("inBattle", false) == true

    /**
     * ★轻量「战斗结果原始值」：[gameState] 是 BattleManager 状态机枚举（胜/负不同值，待标定），
     * [resultEnable] 是结算按钮是否可点。比等按钮出现快得多。
     */
    data class BattleRaw(val inBattle: Boolean, val resultEnable: Boolean?, val gameState: Int?)

    /**
     * ★轻量「编队页图标清单」（2026-11-07）：只读 plate 数组长度 + 每格 unitId，
     * 不读坐标/相机投影（那才是 `labParty` 的 893ms）。
     *
     * @param ids **队伍那一排**（`plate+0xC8`，5 格）的 unitId；**0 表示空槽**
     * @param listIds **角色一览当前窗口**（`scrollController+0x70`）的 unitId
     *        ★滚动一览时队伍那一排**不会变**、只有它会变 ⇒ 判断"滚到位了没"必须看它。
     */
    data class PartyIconsRaw(
        val top: String,
        val idx: Int,
        val ids: List<Int>,
        val listIds: List<Int>,
    )

    suspend fun labPartyIcons(timeoutMs: Long = 1_500L): PartyIconsRaw? {
        val o = obj("labPartyIcons", timeoutMs = timeoutMs) ?: return null
        val top = o.optString("top", "").let { if (it == "null") "" else it }
        fun arr(name: String): List<Int> {
            val a = o.optJSONArray(name) ?: return emptyList()
            return (0 until a.length()).map { a.optInt(it, 0) }
        }
        return PartyIconsRaw(
            top = top,
            idx = o.optInt("idx", -1),
            ids = arr("ids"),
            listIds = arr("listIds"),
        )
    }

    /**
     * ★轻量「编队决策包」（2026-11-07）：`(窗口, 队伍索引, 屏上 uid 列表, 一览 uid 列表, 已编 uid 列表)`。
     * 不读坐标、不读名字 —— 决策只需要这三样。
     */
    data class PartyPlanRaw(
        val top: String,
        val idx: Int,
        val ids: List<Int>,
        val listIds: List<Int>,
        val members: List<Int>,
    )

    suspend fun labPartyPlan(timeoutMs: Long = 1_500L): PartyPlanRaw? {
        val o = obj("labPartyPlan", timeoutMs = timeoutMs) ?: return null
        fun arr(name: String): List<Int> {
            val a = o.optJSONArray(name) ?: return emptyList()
            return (0 until a.length()).map { a.optInt(it, 0) }
        }
        return PartyPlanRaw(
            top = o.optString("top", "").let { if (it == "null") "" else it },
            idx = o.optInt("idx", -1),
            ids = arr("ids"),
            listIds = arr("listIds"),
            members = arr("members"),
        )
    }

    /**
     * ★★轻量「编队决策**精简读**」（2026-11-07 用户："只取需要的内容就好了，不用都取吧"）。
     *
     * `labParty` 是整页快照：29 个 icon 每个带 3 个中文 label + 40 个页签候选 + 一堆诊断字段，
     * 每轮编队页都要序列化/传输/解析一大坨，而决策**根本用不到**那些。
     * 这里只取决策要的：队伍名单 / 槽位 id / 一览 id+vis / 可编入 / 一览全量 / 各队成员 / 按钮坐标。
     *
     * ★字段名与 `labParty` 一致 ⇒ Kotlin 侧 `PartyPlan` / `MazeLoop` 不用改。
     */
    suspend fun labPartyLite(timeoutMs: Long = T_SLOW): JSONObject? =
        obj("labPartyLite", timeoutMs = timeoutMs)

    /**
     * ★2026-11-17：只判「编组页实例在不在」——**零坐标投影、零字段读**（agent 侧缓存命中时只做一次
     * 指针校验，微秒级）。给"点前复查"（检测与点击紧邻）用，比 `labPartyLite` 轻一个数量级。
     * @return true=在屏；false=不在；null=读不到（调用方应保守处理）
     */
    suspend fun labPartyPresent(timeoutMs: Long = 1_000L): Boolean? {
        val o = obj("labPartyPresent", timeoutMs = timeoutMs) ?: return null
        return o.optBoolean("ok", false)
    }

    /**
     * ★编组页顶部页签（`tabCand` 候选 + `partyTabs` 队伍1/2/3 坐标）。
     * 以前每轮都从 `labParty` 里带 40 个候选回来 ⇒ 现在只在"Boss 页切队腾空"时单独调。
     */
    suspend fun labPartyTabs(timeoutMs: Long = T_SLOW): JSONObject? =
        obj("labPartyTabs", timeoutMs = timeoutMs)

    /**
     * ★轻量「某个角色在当前编队页图标上的坐标」（2026-11-07）。
     * 只对命中的那一个 icon 做投影（`labParty` 是 21 个全做，所以 893ms）。
     *
     * @param via **先找哪个区域**（与 [com.lmj.labyrinthauto.logic.MazeLoop.findUnitCoord] 同款）：
     *            `"槽位"` → 队伍那一排优先（**撤人**点的是底排那张卡）；
     *            `"一览"`/null → 角色一览优先（**加人**点的是一览里那张）。
     * @return `(x, y)`；null = 不在本屏 / 不在编组页
     */
    suspend fun labPartyIconPos(uid: Int, via: String? = null, timeoutMs: Long = 1_500L): Pair<Int, Int>? {
        val o = obj("labPartyIconPos", listOf(uid, via ?: ""), timeoutMs) ?: return null
        if (!o.optBoolean("found", false)) return null
        return o.optInt("x", 0) to o.optInt("y", 0)
    }

    suspend fun labBattleResult(timeoutMs: Long = 1_500L): BattleRaw? {
        val o = obj("labBattleResult", timeoutMs = timeoutMs) ?: return null
        val hasRe = o.has("resultEnable") && !o.isNull("resultEnable")
        val hasGs = o.has("gameState") && !o.isNull("gameState")
        return BattleRaw(
            inBattle = o.optBoolean("inBattle", false),
            resultEnable = if (hasRe) o.optBoolean("resultEnable", false) else null,
            gameState = if (hasGs) o.optInt("gameState", 0) else null,
        )
    }

    /** 地图上所有节点面板：**是数组** `[{blockId,blockType,panelState,x,y}]`（PC `lab_nodes` 1020 同款） */
    suspend fun labNodes(): JSONArray? = arr("labNodes", timeoutMs = T_SLOW)
    suspend fun labMap(): JSONObject? = obj("labMap", timeoutMs = T_SLOW)

    /**
     * ★2026-12-07（cs182 / 2026-12-08 cs184）：**本局迷宫币（alpha_rupee）**。
     *
     * 权威来源是 `UserData.AlphaRupee`（局内货币，服务器 `labyrinth/shop_buy` 的
     * `after_currency_num` 回写）—— 不在 `LabyrinthTempData`/`LabyrinthStatus` 里，
     * 但任何页面（地图/战斗/商店）都能读、且是定值不会抖。
     * ⚠`UserData.LabyrinthCoin`（eCurrencyId 99015）是**迷宫币商店**的永久货币，不是这个。
     *
     * 兜底：地图页 `PartsLabyrinthMapMenu.coinLabel +0x38` 的文本 —— 它是**滚数字动画**，
     * 商店关门 200ms 内会读到半截（实测 `5` / 真实 7925），所以只在权威值读不到时使用。
     * 返回 `{ok, coin, how("UserData"|"HUD"), ud, alpha, laby, hud, hudRaw, raw, view, err}`；
     * `hud` 只在站地图页时非空，用来交叉校验。
     */
    suspend fun labMapCoin(): JSONObject? = obj("labMapCoin", timeoutMs = T_FAST)

    /** ★2026-12-08（cs184）：只读探针 —— `UserData.AlphaRupee` / `LabyrinthCoin` 两个候选值 */
    suspend fun labLabyrinthCoin(): JSONObject? = obj("labLabyrinthCoin", timeoutMs = T_FAST)

    /**
     * ★2026-12-08（cs185）：**通用弹窗壳的「单键」字段直调**（`DialogCommonBig/Middle/FullSize/Small`）。
     *
     * `DialogCommonAbstract.fundationObject @0x118` → `oneButtonWhite @0x28` / `oneButtonBlue @0x38`
     * （`DialogFundationObject`）—— 零遍历、不要坐标，替代 `dialog()` 的整树遍历（大页 1~6s）。
     *
     * ★★cs191（2026-12-08）：**改成 delegate 驱动** —— agent 不再按「弹窗名 + baseParam 类型」猜该点哪个方法，
     * 而是读**那颗按钮自己的 onClick delegate**（`mTarget` + `mMethodName`）→ 直调它绑的方法。
     * 回包新增 `delegate: {count, items:[{cls,method,target,targetPtr}]}`（**每次都回传**）、
     * `btnPtr` / `delegateErr` / `cbErr`；`how` 会是 `delegate:<方法名>@<目标类>`。
     *
     * @param press false = 只读探测
     * @param settle **仅作日志标记回传**（cs191 起不再决定点哪个方法）：标记"这是迷宫结算奖励页"。
     *   旧的「按 paramCls==ParamDialogMissionRewardAccept 才允许 CenterButtonCallback.Invoke」判定已实测不可靠
     *   （普通事件奖励页也带这个 paramCls ⇒ cs189 连续 Invoke 120 次不关页）⇒ 该路径降级为兜底。
     */
    suspend fun labDlgOneButton(press: Boolean = true, settle: Boolean = false): JSONObject? =
        obj("labDlgOneButton", listOf(press, settle), timeoutMs = T_FAST)

    /**
     * ★cs196b（2026-12-08 用户实测）：**跳过"没初始化的空壳"** —— 打开后 agent 的"最上层对话框"
     * 会忽略 `DialogCommon*` 且 `partsDialog@0x120 == null` 的层。
     *
     * 现象（结算后必踩）：游戏在「宝箱开封结果」真页之上留了一层没 Init 的 `DialogCommonBig`
     * 空壳（`baseParam=null`、`partsDialog=null`、`onClickCenterButton`/`Hide()` 都 NRE，
     * 但它是 active 的、按钮 collider 盖在真「确认」上）⇒ 按"最后一个 active Dialog*"取层会选中它，
     * 直调打空、真实点击也被吃掉。
     *
     * ★只在**结算页之后**打开（前面几页从没出过这个问题），每局开始/结束时关掉。
     */
    suspend fun labDlgSkipHollow(on: Boolean): JSONObject? =
        obj("labDlgSkipHollow", listOf(on), timeoutMs = T_FAST)

    /**
     * ★2026-12-07（cs182）：**本局阿尔法强化节点**（账号信息，服务器 `labyrinth_enhance_node_list`）。
     *
     * 客户端存在 `LabyrinthTempData.ReinforcementNodeList @+0xC8`（旁边 `+0xC0` 是强化点）。
     * 用途：商店折扣（节点 21 → −25%）与战斗金币 +50%（节点 41）都依赖它，
     * 必须在**进商店之前**就能算出来（上限要在 3 层检查点预测 4/5 层商店）。
     * 返回 `{ok, points, nodes:[...], how, err}`。
     */
    suspend fun labEnhanceNodes(): JSONObject? = obj("labEnhanceNodes", timeoutMs = T_FAST)

    /**
     * ★2026-12-07（cs183，issue IL146I「一直卡在宝箱结算画面」）：**宝箱开封结果页的「关闭」直调**。
     *
     * 5 层 Boss 结算后弹出「宝箱开封结果」：顶框是 `DialogCommonFullSize`，但里面那颗「关闭」
     * 既不在 `DialogArea` 的名字白名单里、`findTextIn` 也常读不到 ⇒ 旧逻辑一直不点，
     * 最后 `findTextIn` 占死单通道 ⇒ 判掉线 ⇒ 反复重注入 ⇒ 本局作废。
     *
     * 走 dump 字段零遍历：`PartsDialogLabyrinthTreasureBoxResult.closeButton @0xA8`（CustomUIButton）。
     * → closeButton 是**延迟显示**的（普通/稀有件延迟不同）⇒ 未 active 时返回
     * `found=true, pressed=false`，调用方点屏幕中心等下一轮再试。
     *
     * @param press false = 只读探测（不点）。
     * @return `{ok, found, pressed, active, btnCls, isSkip, executed, ex, err}`。
     */
    suspend fun labTreasureBox(press: Boolean = true): JSONObject? =
        obj("labTreasureBox", listOf(press), timeoutMs = T_FAST)

    /**
     * ★★2026-11-20（用户）：**"真的在地图"判据** —— 地图上至少有一个「可前往」面板
     * （`PartsLabyrinthPanel.panelState(+0x90)==4`，即节点图标"亮"着）。
     *
     * 用途：事件收尾/奖励结算时，收益要在地图页结算，中间有段"空窗期"（pageTop 为空）但事件仍在继续。
     * 只看 `statusType==0 && pageTop==""` 会误判"已回地图" ⇒ 提前点下一个节点。
     *
     * @return `{ok, selectable, current, total}`；`ok=false` 表示读不到（调用方应**不拦**）。
     */
    suspend fun labMoveReady(): JSONObject? = obj("labMoveReady", timeoutMs = T_FAST)

    /**
     * ★★2026-11-20（用户）：**地图动画状态**（`ViewLabyrinthMap` 的协程句柄）。
     *
     * - `unitMove`     ← `+0x100 unitMoveIE`：角色正在走向目标节点
     * - `areaSlide`    ← `+0x108 areaChangeMapSlideIE`：**换区滑场动画中**
     * - `finish`       ← `+0x110 mapModeFinishProcessIE`：收尾处理
     *
     * @return `{ok, unitMove, areaSlide, finish, moveEventNotFired, busy}`；`ok=false` 表示读不到（**不拦**）。
     */
    suspend fun labMapBusy(): JSONObject? = obj("labMapBusy", timeoutMs = T_FAST)
    suspend fun labEvent(): JSONObject? = obj("labEvent", timeoutMs = T_SLOW)

    /**
     * ★★2026-11-20：**事件选项卡直调**（第 i 张卡，0 起）。
     *
     * 按 `PartsSelectionEventInfo+0x80`（selectButton）指针直接触发 onClick，不投坐标 ⇒
     * 不受卡片"从屏下滑入"的动画影响、也不会误点空槽（3 槽只有 2 卡那种）。
     *
     * @return `{ok, i, eventId, x, y, offscreen, err}`；`offscreen=true` = 卡片还在屏外（**这一拍不该点**）。
     */
    suspend fun labEventPress(i: Int, probe: Boolean = false, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("labEventPress", listOf(i, probe), timeoutMs)

    /** ★★2026-11-20：**事件演出「跳过」直调**（`DialogLabyrinthEvent.dramaSkipButton+0x160` 字段直取）。 */
    suspend fun labEventSkip(probe: Boolean = false, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("labEventSkip", listOf(probe), timeoutMs)
    /** 选取页（选角色/印记）。[force]=true 绕过 agent 的 1s 读缓存（滑入动画期间重读用） */
    suspend fun labSelection(force: Boolean = false): JSONObject? =
        obj("labSelection", listOf(force), timeoutMs = T_SLOW)
    /** ★选取页读取的**自证**（cards 为空时用）：返回 `{cards, ticketId, diag:{scanned,picked,probe[],err}}` */
    suspend fun labSelectionDiag(force: Boolean = false): JSONObject? =
        obj("labSelectionDiag", listOf(force), timeoutMs = T_SLOW)

    /** 遗物/道具选择页。[force]=true 绕过 agent 的 2s 读缓存 + 1.2s 失败退避 */
    suspend fun labChoices(force: Boolean = false): JSONObject? =
        obj("labChoices", listOf(force), timeoutMs = T_SLOW)
    suspend fun labShop(): JSONObject? = obj("labShop", timeoutMs = T_SLOW)

    /**
     * ★★2026-11-20（用户，C 方案）：**商店列表滚动条定位**。
     * `DialogLabyrinthShop+0x100 controller` 继承 `CustomUIScrollContentController`，
     * 调 `SetScrollBarValue(v)`；`v=1.0` = 滚到底（4 层 3×3 第 3 行进入屏内，之后直调 `Buy2_x`）。
     */
    suspend fun labShopScrollTo(v: Float, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("labShopScrollTo", listOf(v), timeoutMs)

    /**
     * ★★cs147（2026-12-03，用户）：**公会选择页（263）滚动条定位** ——
     * `ViewLabyrinthGuildSetting+0xD0` 控制器的 `SetScrollBarValue(v)`，v∈[0,1]。
     * 目标公会不在可见区时不再真实 swipe，直接设滚动条值再重读 `labGuildCards` 看是否露出。
     * 失败（不在 263 / 没这个方法）⇒ `ok=false`，调用方回退真实拖动。
     */
    suspend fun labGuildScrollTo(v: Float, timeoutMs: Long = 3_000L): JSONObject? =
        pressTwoPhase("labGuildScrollTo", listOf(v), timeoutMs)

    /**
     * ★★cs148（2026-12-03，用户）：**公会卡「选择」按钮按公会名直调**。
     * 走对象字段（`PartsLabyrinthGuildSettingPlate+0x50` 的 `CustomUIButton`）⇒ 不需要卡片可见、
     * 不需要路径、不需要 `fullyOnScreen`。卡片还没被滚动池创建时返回 `err=guild-not-found`，
     * 上层先设滚动条值再重试。
     */
    suspend fun labGuildPress(name: String, timeoutMs: Long = 3_000L): JSONObject? =
        pressTwoPhase("labGuildPress", listOf(name), timeoutMs)
    suspend fun labResult(): JSONObject? = obj("labResult", timeoutMs = T_SLOW)

    /** ★结算奖励（LabyrinthTempData 内存字段）：`{ok, result:{...}, questFinish[], challenge[], rewardInfo[], normalBox[[]], rareBox[[]]}` */
    suspend fun labRewards(): JSONObject? = obj("labRewards", timeoutMs = T_SLOW)

    /** ★★结算演出加速（cs125，2026-11-22）：把 LabyrinthDefineData 单例的演出时长压到 0.05s
     *  （②屏滚分/三块逐个显示/关闭按钮等待/宝箱落下——客户端视觉参数，游戏重启即恢复）。
     *  `{ok, params:[名称: 原值→新值], err}`；`err`="Instance 未就绪…" ⇒ 稍后重试。 */
    suspend fun labSpeedup(): JSONObject? = obj("labSpeedup", timeoutMs = T_FAST)

    /** ★战斗结算页"对象字段"抓取（2026-10-16）：返回最上层对话框 + 屏内按钮节点的
     *  GameObject 指针 / 候选组件（`类名@实例指针`）/ 字段槽，用于将来"按字段读按钮坐标"（不再扫树）。 */
    suspend fun battleResultDump(): JSONObject? = obj("battleResultDump", timeoutMs = T_SLOW)

    /** ★★战斗结算按钮的**字段读**（2026-10-16）：`{ok, cands:[{x,y,label,src}]}`。
     *  每个候选带**配对标签文字**（判胜负）与坐标（判点哪）；`ok=false` ⇒ 调用方回退树遍历。 */
    suspend fun battleResultMem(): JSONObject? = obj("battleResultMem", timeoutMs = T_SLOW)

    /**
     * ★2026-11-18：结算按钮的**固定层级路径**读数：`{ok,kind:"fail"|"win",x,y,label,ms,err}`。
     *
     * 两条路径都是实测取证后写死的：
     *  · 失败 `DialogQuestFailed` → `Main[0]/contents[0]/Anchor[4]/UIButton_Next[2]`
     *  · 胜利 `DialogQuestResultWin` → `Main[0]/PartsFormer[1]/FormerButtons[4]/TopParts[0]/
     *    BottomParts[1]/ButtonAnimator[0]/Button[0]/NextButton[0]`
     *
     * 比 [battleResultMem] 更省：几次 `GetChild` + 一次坐标换算，不扫字段、不遍历树。
     */
    suspend fun battleResultPath(): JSONObject? = obj("battleResultPath", timeoutMs = T_FAST)

    // ────────────────────────── 直调（feat/direct-trigger 并入，2026-11-19）──────────────────────────
    // "直调" = 不投屏幕坐标，直接压按钮组件的 `onClick` → `EventDelegate.Execute`。
    // 好处：不用等窗口稳定、不受入场动画/遮挡影响、也不会有"点了但没点到"。
    // 两段式骨架见 [pressTwoPhase]（runtime_invoke 必须在游戏线程）。

    /** 编组页加/减角色的**轻读** `{ok, party, slots, pool, ms}`（字段直取、零遍历）。 */
    suspend fun labPartySlots(timeoutMs: Long = T_SLOW): JSONObject? =
        obj("labPartySlots", timeoutMs = timeoutMs)

    /**
     * ★编组页**加/减角色直调**（不点屏幕）。
     *
     * 同一颗 `UnitIcon` 打给不同对象是两种语义：
     *   - `"add"`    → `PartsPartyEditScrollController.onClickUnitIcon(UnitIcon)`
     *   - `"remove"` → `PartsPartyEditPlate.onClickUnitIcon(UnitIcon)`
     *
     * ★`ok=true` 只代表"没抛异常"，**不代表队伍变了** ⇒ 调用方要读队伍复核、差的补一遍。
     * ★改完视图不重排（池子留白）⇒ 要么重开编组页，要么直接 decide。
     *
     * @param opts 可选 `{"gap":<ms>,"checked":<bool>}`
     * @return `{pending:false, done, total, gap, msTotal, log:[{uid, ok, via, ex, err, idx, ms}]}`
     */
    suspend fun labPartyPress(
        kind: String,
        uids: List<Int>,
        opts: JSONObject? = null,
        timeoutMs: Long = 6_000L,
    ): JSONObject? {
        val args = if (opts == null) listOf(kind, uids) else listOf(kind, uids, opts)
        return pressTwoPhase("labPartyPress", args, timeoutMs)
    }

    /**
     * ★★**编组页滚动预热**（2026-11-20，替代"滑动列表找角色"）。
     *
     * 角色一览是虚拟列表：一屏 8 个、滑走就换内容。但格子对象是**累积扩容**的
     * （实测滚到底 List 16→24、滚过的角色不会被踢出）⇒ 进页面先
     * `SetScrollBarValue(0.5)` → `(0.9)` 走一遍，把后面的格子都建出来，
     * 之后 [labPartyPress] 按 unitId 直调任意角色都不必再滑动。
     *
     * @param gap 两步之间的间隔 ms（默认 100）
     * @return `{pending:false, ok, steps, poolN, scrollDataMax, bar, err, ms}`
     */
    suspend fun labPartyScrollPrime(
        gap: Int = 100,
        values: List<Float>? = null,
        readback: Boolean = false,
        timeoutMs: Long = 8_000L,
    ): JSONObject? {
        val o = JSONObject().put("gap", gap)
        if (values != null) {
            val arr = org.json.JSONArray()
            values.forEach { arr.put(it) }
            o.put("values", arr)
        }
        if (readback) o.put("readback", true)
        return pressTwoPhase("labPartyScrollPrime", listOf(o), timeoutMs)
    }

    /** ★滚动到单个位置 v（0~1），用于「反馈式分段加人」：跳一次 → 读池子 → 直调池内缺员。 */
    suspend fun labPartyScrollTo(v: Float, gap: Int = 100, timeoutMs: Long = 8_000L): JSONObject? =
        labPartyScrollPrime(gap = gap, values = listOf(v), timeoutMs = timeoutMs)

    /**
     * ★**按固定路径直调**（agent 侧 `LAB_PATHS` 的 key，稳态 6~12ms）——不投坐标。
     *
     * 表里没有的按钮才回退 [pressNode]。`probe = true` 只校验路径能否命中、不点。
     *
     * key 形如 `"<页名>|<按钮名>"`，例：`QDStart|UIButton_Unit`、`PartyDecide|ButtonDecide`、
     * `SelectRole|Role0`、`QuestFailedNext|UIButton_Next`、`EndConfirm|ThreeButtonCenter`（无报酬）。
     */
    suspend fun labPathPress(key: String, probe: Boolean = false, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("labPathPress", listOf("", emptyList<Int>(), "", probe, false, key), timeoutMs)

    /** ★特别装备三连页直调（key 与 `labExBtn` 完全一致）。 */
    suspend fun labExPress(key: String, preferId: String? = null, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("labExPress", listOf(key, preferId ?: ""), timeoutMs)

    /** ★编组页三颗按钮直调：`decide`（战斗开始，提交）/ `cancel`（丢弃）/ `exequip`（打开特别装备）。 */
    suspend fun labPartyBtn(which: String, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("labPartyBtn", listOf(which), timeoutMs)

    /**
     * ★地图 HUD「撤退」**轻读取直调**（cs146）：`ViewLabyrinthMap` 的
     * `PartsLabyrinthMapInformation.onClickRetireButton()`，零遍历（几 ms）。
     * 失败（不在迷宫地图/组件或方法找不到）⇒ `ok=false`，调用方退回按名字直调。
     */
    suspend fun labMapRetireBtn(timeoutMs: Long = 2_000L): JSONObject? =
        pressTwoPhase("labMapRetireBtn", emptyList(), timeoutMs)

    /** ★结算页按钮直调（失败=重新挑战 / 胜利=下一步 / BOSS·EX 双态）。 */
    suspend fun battleResultPress(timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("battleResultPress", emptyList(), timeoutMs)

    /**
     * ★直调按钮：按名字正则（+可选根）找节点并触发 `onClick`；`probe` = 只探不点。
     *
     * ★2026-12-04：`gate=true` ⇒ 投之前要求这颗按钮**游戏自己认为可点**（`CustomUIButton.isEnabled`），
     *   否则回 `ok=false` + **`blocked=true`** + err「按钮当前不可用（…）」且**绝不触发**。
     *   `blocked` 语义是"还没到能点的时候"，调用方只能等/重试，**不许退坐标点、不许当失败收摊**。
     *   不传（默认）时行为与以前完全一致，只多回 `enabled`/`collider` 两个诊断字段。
     */
    suspend fun pressNode(
        nameRe: String,
        root: String? = null,
        probe: Boolean = false,
        timeoutMs: Long = 4_000L,
        gate: Boolean = false,
    ): JSONObject? =
        pressTwoPhase(
            "pressNodeStart",
            listOf(nameRe, root, JSONObject().put("probe", probe).put("gate", gate)),
            timeoutMs,
        )

    /** 直调链路状态（诊断）：`{hooked, where, frames, jobs, queuedCount, err}` */
    suspend fun pressState(): JSONObject? = obj("pressState", emptyList(), T_FAST)

    /**
     * ★★2026-11-28：**预热直调派发钩子**（`_dispInstall` 幂等，几十 ms）。
     * 实测第一次 `pressNode` 会因为"钩子还没装"直接失败 ⇒ 调用方退化到全树查找 + 坐标点
     * （日志里 `[press] 常驻派发钩子已装` 出现在那次调用**之后**）。导航开始前先调一次即可。
     */
    suspend fun pressEnsure(): JSONObject? = obj("pressEnsure", emptyList(), T_FAST)

    /**
     * ★★2026-11-28：**「出发」按钮直调**（259 页 `challengeButton.Button`）。
     * 那个按钮的 GameObject 叫 `labyrinth_thumb_start`，但上面**没有** UIButton 组件（按钮挂在
     * `ViewLabyrinthTop.challengeButton(+0xE8) → Button(+0x10)` 这个结构体字段里），
     * 所以按名字 `pressNode` 必然失败 ⇒ 单独走这条字段直调。
     */
    suspend fun pressStartBtn(
        probe: Boolean = false,
        timeoutMs: Long = 4_000L,
        gate: Boolean = false,
    ): JSONObject? =
        pressTwoPhase("pressStartBtn", listOf(JSONObject().put("probe", probe).put("gate", gate)), timeoutMs)

    /** ★地图格子**按 BlockId** 直调（`UIButton.onClick` 优先，`onPanelButtonClick` 兜底）。 */
    suspend fun pressPanel(blockId: Int, probe: Boolean = false, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("pressPanelStart", listOf(blockId, JSONObject().put("probe", probe)), timeoutMs)

    /** 只定位不点（诊断）：确认某个 blockId 能否拿到面板。 */
    suspend fun panelLocate(blockId: Int): JSONObject? = obj("panelLocate", listOf(blockId), T_SLOW)

    /**
     * 两段式直调的公共骨架：投递 → 轮询 `pressNodePoll` 取结果。
     * `runtime_invoke` 必须在游戏线程，而 RPC 里同步等主线程会死锁 ⇒ agent 一律先回 `queued`。
     */
    private suspend fun pressTwoPhase(fn: String, args: List<Any?>, timeoutMs: Long): JSONObject? {
        val st = obj(fn, args, T_FAST) ?: return null
        if (!st.optBoolean("queued", false)) return st        // 投递失败（钩子装不上/参数非法）→ 直接回错误对象
        val t0 = SystemClock.elapsedRealtime()
        while (SystemClock.elapsedRealtime() - t0 < timeoutMs) {
            // ★2026-11-20（用户）：轮询 120→60ms —— 直调本身在游戏线程几十 ms 就跑完，
            //   120ms 一等等于每次点击白加 60~120ms（一趟 EX 六击 ≈ 省 360ms）。pressNodePoll 只读内存。
            delay(60)
            val r = obj("pressNodePoll", emptyList(), T_FAST) ?: continue
            if (!r.optBoolean("pending", true)) return r
        }
        return JSONObject().put("ok", false).put("pending", false)
            .put("err", "投递超时：游戏线程 ${timeoutMs}ms 内没执行")
    }

    /** ★★结算按钮"**学一次、之后只校验**"（2026-10-16）：`{ok,hit,name,x,y,label}`。
     *  首次走一次"只限 DialogArea"的遍历学习并记住节点指针；之后只做"读指针 + 校验 + 算坐标"（零遍历）。 */
    suspend fun battleResultBtn(minY: Int): JSONObject? =
        obj("battleResultBtn", listOf(minY), T_SLOW)

    /**
     * ★★"只认页"的**便宜**探测（2026-10-23，两层化的第 1 层）：返回 `"win"` / `"fail"` / `"ex"`，
     * 认不出来返回 null。
     *
     * 为什么单独一个调用：`_resPageKind` 只是在 DialogArea 的子节点上做几次
     * `GetComponentInChildren`（战斗中 DialogArea 基本是空的 ⇒ **个位数毫秒**），而"找结算按钮"
     * 一次要 0.5~2s。以前两者被打包成同一个 `battleResultBtns()`，于是"认页"这件便宜事只能
     * 跟着贵调用一起降频（战斗中 10s 才问一次 ⇒ 结算页出现后最多等 10s 才发现）。
     * 拆开后：认页可以勤问（300ms），找按钮只在认出来之后做（见 MazeLoop `battleTick`）。
     */
    suspend fun resPageKind(): String? {
        val r = obj("resPageKind", timeoutMs = T_FAST) ?: return null
        if (r.opt("ok") != true) return null
        val k = r.opt("kind")
        if (k == null || k === JSONObject.NULL) return null
        val s = k.toString().trim()
        return if (s.isEmpty() || s == "null") null else s
    }

    /** ★通用"读某指针对象的字段槽"（2026-10-16 门票页取证）：`{cls, slots:[...]}` */
    suspend fun objSlots(ptrStr: String, from: Int = 0x10, to: Int = 0x1c0): JSONObject? =
        obj("objSlots", listOf(ptrStr, from, to), T_SLOW)
    suspend fun labOwnRelics(): JSONObject? = obj("labOwnRelics", timeoutMs = T_SLOW)
    suspend fun labUnits(): JSONObject? = obj("labUnits", timeoutMs = T_SLOW)
    suspend fun labChallenging(): Boolean? = bool("labChallenging", timeoutMs = T_FAST)

    /**
     * ★战斗设定读取（只读，2026-10-22）：与 pcrtool `force_settings` 同源三项
     * `{useUbSetMode, resetSkillReserveEveryTime, autoSpeedButtonState}`。
     *
     * 为什么要 start/poll 两段：这三个 getter 是 **IFix 模板**，pcrtool 实测只能在游戏主线程调，
     * RPC 线程直调有断言（崩溃）风险；而 Frida JS 单线程，RPC 里同步等主线程回调会死锁。
     * ⇒ agent 侧 `battleSettingsStart` 投递到 `runOnGameThread`，这里轮询 `battleSettingsPoll` 取结果。
     *
     * @return 结果对象（`pending` 仅出现在内部轮询，最终返回必带 `ok`）；超时/未连接返回带 `err` 的对象或 null。
     */
    suspend fun battleSettings(timeoutMs: Long = 4_000L): JSONObject? {
        val st = obj("battleSettingsStart", emptyList(), T_FAST) ?: return null
        if (!st.optBoolean("queued", false)) return st          // 投递失败 → 直接回错误对象
        val t0 = SystemClock.elapsedRealtime()
        while (SystemClock.elapsedRealtime() - t0 < timeoutMs) {
            delay(120)
            val r = obj("battleSettingsPoll", emptyList(), T_FAST) ?: continue
            if (!r.optBoolean("pending", true)) return r
        }
        return JSONObject().put("ok", false).put("err", "读取超时：游戏线程 ${timeoutMs}ms 内没执行")
    }

    /**
     * ★轻量页面签名 `{view, top}`（viewId + 最上层对话框名，几十 ms）。
     * 用途：给"按钮坐标缓存"做 key —— 同一页 + 同一顶层对话框下按钮位置稳定，
     * 命中就直接点，**省掉 2s 级的全树 find**（2026-10-19 用户："全树扫描要尽力避免"）。
     */
    suspend fun uiSig(): JSONObject? = obj("uiSig", timeoutMs = T_FAST)
    suspend fun labCharaPageQuick(): JSONObject? = obj("labCharaPageQuick", timeoutMs = T_SLOW)

    /**
     * ★★2026-12-05（用户："应该准确识别初始选角色的页面"）：**正识别**开局选角色页。
     *
     * 判据只有一个：**最上层那个对话框**的子树里有没有 `PartsDialogLabyrinthTicketAcquireCharacter`
     * （这页独有的零件）。agent 侧一次 `GetComponentInChildren`，实测热态 5~6ms、首次 ~40ms（含类查找）；只读，不点任何东西。
     *
     * 替代原来"状态=1 且顶框不是 Selection/Failed 就当成这页"的**减法**：减法会把门票结果页、
     * 被报成 1 的失败页、战斗中压着的框一起误认成选角色页。
     *
     * @return `{ok, top, node, ms, err}`；`ok=false` 就是"现在不是这页"（`err=not-chara-page`）。
     */
    suspend fun labCharaPageProbe(): JSONObject? = obj("labCharaPageProbe", timeoutMs = T_FAST)

    /**
     * ★★2026-11-20（用户）：**开局选角色页直调**（不投坐标）。
     * - `kind="pick"` + [uid]：选/取消一张卡（`onClickUnitIconCallback(IUnitIcon)`）
     * - `kind="decide"`：点「去邀请」（`onClickDecideButton()`，先探 `isEnableDecideButton`）
     *
     * @return `{ok, kind, uid, via, ex, picked, err, notInWindow}`；
     *         `notInWindow=true` = 该卡不在当前滑窗内（虚拟列表 8 格，需滚动）。
     */
    suspend fun labCharaPagePress(kind: String, uid: Int = 0, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("labCharaPagePress", listOf(kind, uid, false), timeoutMs)

    /**
     * ★★2026-11-20（用户）：**批量直调**（仿编组页"一次全点"）。
     * 在同一个游戏线程任务里按 uid 依次点完，省掉每个一次的 RPC 往返 + 轮询。
     *
     * @return `{ok, kind, results:[{ok,uid,err,notInWindow}], n, ms}`
     */
    suspend fun labCharaPagePressMany(kind: String, uids: List<Int>, timeoutMs: Long = 4_000L): JSONObject? =
        pressTwoPhase("labCharaPagePress", listOf(kind, uids, false), timeoutMs)

    /** 编队页只读快照；`diag=true` 带现场 dump */
    /**
     * 编队页全量快照。
     * @param noXY **跳过每个 icon 的坐标投影**（2026-11-07）：投影约占 893ms 里的 700ms。
     *             编队决策只需要 `icons[].unitId` / `nowMember` / `buttons`，不需要坐标；
     *             真正要点谁时用 [labPartyIconPos] 单点取（~20ms）。
     */
    suspend fun labParty(diag: Boolean = false, noXY: Boolean = false): JSONObject? =
        obj("labParty", listOf(diag, noXY), T_SLOW)

    /** 让编队页的读取缓存立刻失效（点完一下必须读到最新编队） */
    suspend fun labPartyFlush(): Boolean = bool("labPartyFlush") ?: false

    /** ★**丢缓存重解析**：清掉 agent 侧所有读取缓存（实例/TTL/LTD 指针），返回 `{ok, cleared}`。
     *  页面读不到时的**中间档**——比重启游戏便宜 30~40s，且能判断"是不是缓存问题"。 */
    suspend fun labResetCaches(): JSONObject? = obj("labResetCaches", timeoutMs = T_SLOW)

    /**
     * 特别装备三连页；`full=true` 连按钮坐标一起算。
     *
     * ★`only` = **只投影这一个按钮**（按钮名 / "prio0" / "check" / "rare" /
     *   `"sort:<选项名>"`，如 `sort:物理防御贯穿`）；
     *   null = 老行为（把整棵子树里的按钮全投影一遍，①页实测 380ms）。
     */
    suspend fun labExEquip(full: Boolean = false, only: String? = null, timeoutMs: Long = T_SLOW): JSONObject? =
        obj("labExEquip", listOf(full, only ?: ""), timeoutMs)

    /**
     * ★**极轻**：只读特别装备三连页的**签名**（一个字符串）—— 状态机轮询专用。
     *
     * 不算坐标、不读按钮、不回传整包 JSON（只要 `labels[0]` / `checked` / 选中的那一项），
     * 比 [labExEquip] 轻一个量级。
     * @return 签名；`""` = 当前不在三连页里；`null` = 读不到
     */
    suspend fun labExEquipSig(timeoutMs: Long = T_FAST): String? {
        val o = obj("labExEquipSig", emptyList(), timeoutMs) ?: return null
        val err = o.optString("err")
        if (err.isNotEmpty() && err != "null") return null
        if (o.isNull("sig")) return null
        return o.optString("sig")
    }

    /** 最上层是不是"特别装备三连页"之一 */
    suspend fun labExEquipTop(): JSONObject? = obj("labExEquipTop", timeoutMs = T_FAST)

    /**
     * ★★**按需读按钮**（2026-11-08）：三连页"这一步只点一个按钮" ⇒ 只读**那一个** + 当前签名。
     *
     * @param key 按钮名（`ThreeButtonRight` / `TwoButtonRight` …）或 `"prio0"` / `"check"` / `"rare"`
     * @param preferId ★**优先取这个实例**（GameObject 指针）—— 同一页可能有多个同名按钮，
     *   传上次点的那个 ⇒ 多点时锁死在同一个实例上（取不到时 agent 侧回退"最靠下"的主按钮行）
     * @return `{sig, top, btn:{name,x,y,id}}`；`btn` 为 null = 这页上没有这个按钮
     *
     * ★为什么不用 [labExEquip]：整包读会把**页里其它控件**也过一遍（setting 的 4 行文字 + 复选框、
     *   sort 的 11 个 toggle 文字 —— 每个都是一次游戏线程调用）⇒ 纯浪费；本流程每步只点一个按钮。
     */
    suspend fun labExBtn(key: String, preferId: String? = null, timeoutMs: Long = T_SLOW): JSONObject? =
        obj("labExBtn", listOf(key, preferId ?: ""), timeoutMs)

    /**
     * ★★**按需读：非分派字段**（2026-11-08）—— ids + LTD 候选清单。
     *
     * `{eventId, questId, eventResultId, effectNum, curChoice, remainChoice, choices[]}`。
     * 只有个别 handler 用得到（事件页要 eventId、编组页要 questId…）⇒ 不塞进每轮都跑的分派读。
     */
    suspend fun labExtra(timeoutMs: Long = T_FAST): JSONObject? = obj("labExtra", emptyList(), timeoutMs)

    /**
     * 战斗格子预览页一步到位：`{top, start:{name,x,y}, party, nodes, ms}`。
     * **只走"最上层对话框"子树**（几十个节点），替代原来"2~3 次整树 find"（整树 ≈2s/次）。
     * 一次同时给出：最上层对话框名 / 「挑战」坐标 / 编组页零件在不在（防误点「战斗开始」）。
     */
    suspend fun labQuestDetail(
        startBtnRe: String = "UIButton_Unit",
        knownRoot: String? = null,
        knownPath: List<Int>? = null,
    ): JSONObject? = obj("labQuestDetail", listOf(startBtnRe, knownRoot, knownPath), T_SLOW)

    // ── 通用对话框 / 找节点（按**节点名**定位，分辨率无关）────────────────────────

    /** 当前通用对话框：`{open, buttons:[{name,x,y}], darkFilters, learned}`。
     *  ★`topCls` 可选（2026-10-17）：传当前 `pageTop` ⇒ agent 用"**学到的按钮索引路径**"直接定位
     *  （零遍历，回包里 `learned=true`）；顶框类名/路径任一级不符就自动回退遍历。 */
    suspend fun dialog(topCls: String? = null, knownChains: org.json.JSONArray? = null): JSONObject? =
        when {
            topCls.isNullOrEmpty() -> obj("dialog", timeoutMs = T_DIALOG)
            else -> obj("dialog", listOf(topCls, knownChains), T_DIALOG)
        }

    /**
     * ★★通用弹窗「按钮轻读」（2026-11-09）：按 `DialogCommonAbstract` 的按钮字段**直取** +
     * 名字/active 校验 + 只投影命中的按钮，**零遍历**（与 `labExBtn` 同一范式，几十 ms）。
     * 对比 [dialog]：走 `DialogArea` 子树遍历，设备日志实测冷 0.5~0.6s、大结算页 3~3.9s
     * ⇒ [T_DIALOG] 才给到 6s；这里用 [T_FAST] 就够。
     *
     * [topCls] = 调用方看到的当前顶框名；对不上或一颗按钮都没激活 ⇒ `ok=false`，
     * 调用方应退回 [dialog] 兜底，**绝不硬点**。
     * 返回 `{ok, top, buttons:[{name,x,y,id}], ms, err}`。
     */
    suspend fun labDlgBtn(topCls: String, timeoutMs: Long = T_FAST): JSONObject? =
        obj("labDlgBtn", listOf(topCls), timeoutMs)

    /**
     * ★★「关闭已启动」轻读（2026-11-09 定案）—— `tapAndCheck` 阶段 1 的"这一下生效了"判据。
     *
     * 返回 `{top, raw, path, proc, started, factor, closing, ms, err}`：
     *   · `top` = 当前最上层对话框规范名（与 [labTop] 同源）
     *   · `closing` = 退出动画正在跑（`started=1 && factor<0.95`）或整页已消失
     *   · `proc` = `DialogBase.isProcess`；`started`/`factor` = `outMainTweenAlpha` 的
     *     `UITweener.mStarted` / `mFactor`
     *
     * 实测（2026-11-09，7 段关闭）：退出 tween 在点击后 **+200~300ms** 启动，整页到 +800ms
     * 才消失；按钮层 `mState/IsPressed` 全程不变（游戏关弹窗不走"禁用按钮"）。
     * 所以用它判"点生效了"比等窗口消失早 500~600ms。
     * ⚠基线 `factor` 可能是 1、`proc` 可能是 1（打开过程残留）⇒ 只能认 `started` 由 0 变 1
     * 且 `factor` 从小往上涨，**不能只看 `proc==1`**。
     * 零 hook、只读字段，实测 3~6ms。
     */
    suspend fun labDlgClosing(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labDlgClosing", timeoutMs = timeoutMs)

    /**
     * ★cs128：结算尾段**探针**（2026-11-21，用户"加探针吧，验证一次花的时间比较多"）——
     * 顶框 + 字段槽按钮 + 直调候选方法 + 对象字段 + 壳内按钮节点（只读、不点）。
     *
     * ⚠2026-12-05：**app 侧调用已移除**（5 局实测每局 12 行全空：读到的都是已销毁的壳，
     * 字段一律 `ptr→err`；"3/4 页能不能直调"也已定案）。保留此 RPC 只供手动探测用，主循环不再调。
     */
    suspend fun probeShell(timeoutMs: Long = 8_000L): JSONObject? =
        obj("probeShell", timeoutMs = timeoutMs)

    /**
     * ★★通用确认框「**出现**」轻读（2026-11-10）：顶层对话框指针 + `top` + `TwoButtonLeft/Right`。
     *
     * `ok=true` ⇒ 两颗按钮都在（结构上就是「取消/确认」），`right` 是可直接点的确认坐标；
     * `ptr` 用来区分**同名窗口重开**（名字判据做不到）。零遍历、只读字段，实测 2~4ms。
     * 读不到时 `path` 说明断在哪一步（`no-top-dialog` / `no-DialogCommonAbstract` / `no-cam`）。
     */
    suspend fun labDlgPair(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labDlgPair", timeoutMs = timeoutMs)

    /**
     * ★★弹窗「箱体」轻读（2026-11-10）：**一次**拿全 顶层指针 + `top` + 关闭/出现 tween + 7 个按钮槽位。
     *
     * 给商店动画链用：新框出现（`ptr` 变）→ 点确认 → 框**开始消失**（`closing`）→ 下一个框出现。
     * 一次 ~5~8ms（字段直取 + 只投影 active 的按钮），比分开调 3 个 RPC 更一致。
     * `buttons` 每项 `{name,x,y,id}`（`name` = `OneButtonWhite` / `TwoButtonRight` / …）。
     */
    suspend fun labDlgBox(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labDlgBox", timeoutMs = timeoutMs)

    /**
     * ★★DialogArea **全部直接子节点**（名字 + active），只用于排查。
     *
     * 买印记后「角色加入」框（按钮 `OneButtonWhite`）存在，但 `labDlgBox.top` 一直读到商店页 ⇒
     * 说明它的 GameObject 名字不是 `Dialog` 开头，被 `_topDialogGo` 跳过。这里一次列出全名。
     */
    suspend fun labDlgKids(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labDlgKids", timeoutMs = timeoutMs)

    /**
     * ★★货架**字段轻读**（2026-11-11）：只读 lineup 的 `rewardId/price/isSold/availability`。
     *
     * 不找 PurchaseButton 槽位、不算裁剪/投影、不读金币 —— 实测 3~5ms（`labShop` 全量是 150ms，
     * 其中 113ms 来自槽位 walk）。给「买完在链内确认已售」用。
     */
    suspend fun labShopItems(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labShopItems", timeoutMs = timeoutMs)

    /**
     * ★2026-11-24：按 `LAB_PATHS` 的 key 走**结构路径**读一个文本节点的 `get_text`（只读不点）。
     * 购买确认框弹出来后读 `ShopBuyInfo|ItemName` 等，做"清单要买 vs 框里展示"一致性校验。
     * 返回 `{ok,key,name,text,path,root,err}`；`ok=false` 时不该继续点确认。
     */
    suspend fun labLabelAt(key: String, timeoutMs: Long = T_FAST): JSONObject? =
        obj("labLabelAt", listOf(key), timeoutMs)

    /**
     * ★★259「出发」按钮**字段直取**（2026-11-12）：`ViewLabyrinthTop.challengeButton(+0xE8)` → 屏幕坐标。
     *
     * 零遍历、零学习：当前 View 不是 `ViewLabyrinthTop` 时 `ok=false` + `err=not-top`。
     * 返回 `{ok, x, y, active, cls, ms, err}`。
     */
    suspend fun labStartBtn(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labStartBtn", timeoutMs = timeoutMs)

    /**
     * ★三选一页的**阶段 1 探针**（2026-11-09）：一次读取同时给「顶框名 + 关闭判据 + 诊断」。
     *
     * 三选一（`DialogLabyrinthSelection`）也是 `DialogBase` 子类 ⇒ 退出 tween 与确认框同源，
     * 所以可以用和 [labDlgClosing] 一样的判据（`started==1 && factor<0.95`）。
     * 返回 `{path, top, closing, proc, tw, selNum, listN, remainText, remainActive, cardIdx[], ms, err}`：
     *   · `closing` 就是判据；`tw`/`proc`/`selNum`/`listN`/`remain` 只是**顺带**诊断（进 probe 轨迹日志）
     * 零 hook、只读字段（含一次 `get_text`），实测 8~18ms。
     */
    suspend fun labSelState(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labSelState", timeoutMs = timeoutMs)

    /**
     * ★★2026-12-05（用户"卡片出场提速"）：三选一 / 事件 n 选 1 页**出场动画提速**。
     *
     * 只写两个内存位置、不点任何东西（实测 ~10ms）：
     *   ① 壳 + 每张卡的 `Animator.speed` 设大 —— `in`/`choice` 剪辑瞬间播完；
     *      动画事件照常触发（**不能**用 `Play(name,0,0.99)` 跳帧，会跳过 animation event ⇒ 状态机断）；
     *   ② `LabyrinthDefineData.EventSelectPartsInDelayTime(+0x28)` 写 0 ⇒ 三张卡不再依次出场。
     *
     * 覆盖 `DialogLabyrinthSelection`（遗物/门票/角色三选一）与 `DialogLabyrinthEvent`（事件 n 选 1）。
     * 返回 `{ok, top, shell, cards, speeds[], ie[], execChoice, delay, delayAfter, err, ms}`：
     *   · `speeds` = 每个被改的 Animator 改之前的 speed（`?` = 读不到）
     *   · `ie` = 每张卡 `animationIE` 指针是否非空（1 = 出场动画还在跑，**只做诊断**）
     */
    suspend fun labSelSpeedup(speed: Double = 50.0, timeoutMs: Long = T_FAST): JSONObject? =
        obj("labSelSpeedup", listOf<Any?>(speed), timeoutMs)

    /**
     * ★★2026-12-05（用户"战斗倍速"）：直调 `UnityEngine.Time.set_timeScale`，写后回读校验。
     *
     * **不走 hook**（pcrtool 的 ub_booster 靠 `Interceptor.attach` 每帧重写 `Time.set_timeScale`；
     * 用户不偏好 hook）：我们的用法是**进战斗写一次 + 战斗内 1s 一次被改回就重写**。
     * 安全阀在 JS 侧：入参非有限数或 ≤0 一律按 1.0 处理；写前读到 ≤0/NaN 则**拒绝写**。
     * 返回 `{ok, before, after, ro, spd, quad, gs, err, ms}`，`before`/`after` = 写前/写后的 timeScale。
     * @param scale `null` ⇒ **只读**（不写，`after == before`）——用来查"倍速还在不在"
     * @param detail 非 false ⇒ 顺带读 4.0 的来源：`BattleManager+0x152`（isSpeedMode，2 倍）、
     *   `+0x154`（isBattleSpeedQuadruple，4 倍）、`+0x1DC`（gameState）⇒ `{spd, quad, gs}`
     */
    suspend fun labTimeScale(
        scale: Double? = 1.0,
        detail: Boolean = false,
        timeoutMs: Long = T_FAST,
    ): JSONObject? =
        obj("labTimeScale", listOf<Any?>(scale, if (detail) 1 else 0), timeoutMs)

    /**
     * ★cs166 诊断（只读）：一次读全 `UnityEngine.Time` 的速度相关静态属性。
     * 返回 `{ok, ts, dt, udt, mdt, t, rts, fc, err, ms}` = timeScale / deltaTime /
     * unscaledDeltaTime / maximumDeltaTime / Time.time（游戏时间）/ realtimeSinceStartup（墙钟）/ frameCount。
     *
     * 用途：验证"timeScale 写 60 与写 10 一样快"的原因是否 = `deltaTime` 被 `maximumDeltaTime`
     * （默认 0.3333s）夹住（30fps 下封顶 ~10 倍）。调用方隔一段时间取两次，
     * `(Δt / Δrts)` = 实测有效倍率；`dt ≈ mdt` 成立即表示正在被夹。
     */
    suspend fun labTimeProbe(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labTimeProbe", timeoutMs = timeoutMs)

    /**
     * ★cs167 实验：读写 `BattleManager+0x164 settingBattleMaxSpeed`（int，游戏自带 4）。
     * 思路：如果游戏是"读这个字段来决定把 timeScale 写回多少"，改成 60 就能让**游戏自己**维持 60，
     * 不用我们 1s 抢写。只写在**本场战斗实例**上（BM 随战斗销毁），`v = null` 只读。
     * 返回 `{ok, before, after, counter, cls, err}`；`counter` = `+0x160` 的"速度被外部改写"计数。
     */
    suspend fun labBmSpeed(v: Double?, timeoutMs: Long = T_FAST): JSONObject? =
        obj("labBmSpeed", listOf<Any?>(v), timeoutMs)

    /**
     * ★cs174 战斗倍速**源头**（用户 2026-12-06："用 hook 找到 4.0 的来源在哪里"）：
     * 直写 `BattleTimeScale`（`BattleManager+0x4C0`）的 `baseTimeScale`(+0x18)。
     *
     * 为什么是它：cs173 反汇编证明 4.0 不是字面常量 —— 写点是
     * `movss xmm0,[1.0] → call get_BaseTimeScale() → mulss xmm0,[1.0] → call set_timeScale`，
     * hook 抓到的值分布是 1→3.99 的渐变（`base × 缓动系数`）。把 base 写成 60，游戏每帧自己就写 60，
     * 不必再靠 hook 抢写。返回 `{ok, cls, btsCls, before, after, rate, flag, quad, err}`，`v = null` 只读。
     */
    suspend fun labBaseTs(v: Double?, vRate: Double? = null, vQuad: Double? = null, timeoutMs: Long = T_FAST): JSONObject? =
        obj("labBaseTs", listOf<Any?>(v, vRate, vQuad), timeoutMs)

    /**
     * ★cs168 战斗倍速 **hook**（用户 2026-12-06 指定；照 pcrtool `ub_booster.js` 的写法）：
     * 挂 `UnityEngine.Time.set_timeScale`，`onLeave` 里发现游戏把值改掉就立刻补写目标值
     * （`forcing` 防重入、只在 `BattleManager.gameState==PLAY` 且入参 >0 时动手）。
     *
     * hook 只装一次、不 detach；`on=false` 只翻标志。装不上返回 `ok=false + err`，
     * 调用方继续用 1s 抢写兜底（`labTimeScale`）。
     * 返回 `{ok, on, target, addr, hits, err}`。
     */
    suspend fun labTsHook(on: Boolean, target: Double = 60.0, timeoutMs: Long = T_FAST): JSONObject? =
        obj("labTsHook", listOf<Any?>(if (on) 1 else 0, target), timeoutMs)

    /**
     * ★cs169 诊断（用户 2026-12-06）：hook 的本来目的是**找出 4.0 的来源**。
     * 打开后，游戏每次把 `timeScale` 写成 **4.0** 就抓一次调用栈、按调用点去重打印
     * `libil2cpp.so+0x…`（拿去 `Il2CppDumper/dump.cs` 的 `// RVA: 0x…` 查方法名）。
     * 只抓栈、不改行为；`max` 默认 12 个调用点。
     */
    suspend fun labTsTrace(on: Boolean, max: Int = 12, timeoutMs: Long = T_FAST): JSONObject? =
        obj("labTsTrace", listOf<Any?>(if (on) 1 else 0, max), timeoutMs)

    /** ★cs169：取 trace 结果 + hook 的写入统计（`calls/nullArg/vals/ours`） */
    suspend fun labTsTraceDump(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labTsTraceDump", timeoutMs = timeoutMs)

    /**
     * ★cs171 诊断：**从方法入口线性反汇编到调用点**（RVAs 与 `dump.cs` 对齐）。
     * 返回 `{from,to,ins:[末尾 8 条],floats:[方法内所有 [rip+…] 浮点读取及值],err}`。
     * `floats` 里出现 4 ⇒ 4.0 是 `.rodata` 里的硬编码常量（不可从字段改）。
     */
    suspend fun labTsDis(startRva: Long, callRva: Long, timeoutMs: Long = T_FAST): JSONObject? =
        obj("labTsDis", listOf<Any?>(startRva.toDouble(), callRva.toDouble()), timeoutMs)

    /**
     * ★cs165 诊断（一次性）：dump `BattleManager`（`ViewBattle+0x100`）的全部字段
     * —— 名 / 偏移 / float 值 / int 值（自身类 + 父类，最多 120 条）。
     * 用来找"进战斗时 `timeScale` 为什么是 4.0"的来源（游戏里 1/2/4 倍速可调 ⇒ 有个字段在变）。
     * 返回 `{cls, n, fields:[…], err}`；只读，不写游戏。
     */
    suspend fun labBmFields(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labBmFields", timeoutMs = timeoutMs)


    /**
     * ★公会选择页（263）卡列表**轻读**（2026-11-09 定型）：字段直取，真机实测 **9ms**。
     *
     * 返回 `{ok, view, ltd, wrapCount, cards[], ms, err}`：
     *   · `ltd` = `LabyrinthTempData+0xF0` 的 GuildId/Difficulty/SelectDifficulty/DifficultyMax
     *   · `cards[]` = 每张 `PartsLabyrinthGuildSettingPlate` 的 `name`（guildNameLabel 文本）
     *     和 `x`/`y`（departureButton 投影坐标）；**离屏卡 `x`/`y` 为 -1**
     * 有了 `name` 就能**按名字**选公会，不用再假设"第 N 张 = 第 N 个公会"。
     */
    suspend fun labGuildCards(timeoutMs: Long = T_FAST): JSONObject? =
        obj("labGuildCards", timeoutMs = timeoutMs)

    /** 第一个"屏内+激活+名字匹配"的节点：`{name,x,y}`；找不到 null */
    suspend fun find(nameRe: String): JSONObject? = obj("find", listOf(nameRe), T_SLOW)

    /** 所有匹配节点 `[{name,x,y}]`（DFS 顺序）；`root` 可选（如 `"dialog"` = 只走 DialogArea 子树 ⇒ 快得多） */
    suspend fun findList(nameRe: String, root: String? = null): JSONArray? =
        arr("findList", if (root == null) listOf(nameRe) else listOf(nameRe, root), T_SLOW)

    /**
     * ★2026-11-12：同 `findList`，但每个命中多带**父链**（末 6 层，`path`）。
     *
     * `root == null` ⇒ 从 **UI 树顶端**走（Diagnostic 用，~1.8s）——用来定位
     * 「`view`/`layer`/`dialog`/`top` 四个根都找不到」的按钮（实测 HOME 的 `ButtonQuest` 就是这样）。
     */
    suspend fun findListPath(
        nameRe: String,
        root: String? = null,
        maxDepth: Int = 30,
        timeoutMs: Long = T_SLOW,
    ): JSONArray? = arr("findListPath", listOf(nameRe, root, maxDepth), timeoutMs = timeoutMs)

    /** 同 find，但连节点内标签文字一起返回 `{name,text,x,y}`；`root` 可选（如 `"dialog"` ⇒ 快得多） */
    suspend fun findText(nameRe: String, root: String? = null): JSONObject? =
        obj("findText", if (root == null) listOf(nameRe) else listOf(nameRe, root), T_SLOW)

    /** findText 的列表版；`minY` = 只收屏幕 y ≥ minY 的（找屏幕最底部的按钮）；
     *  ★`root` 可选（2026-10-17 加）：传 `"dialog"` 只走 DialogArea 子树 ⇒ 省掉 2~3s 的全树遍历 ✓ */
    suspend fun findTextList(nameRe: String, max: Int = 40, minY: Int? = null, root: String? = null): JSONArray? =
        arr("findTextList", if (root == null) listOf(nameRe, max, minY) else listOf(nameRe, max, minY, root), T_SLOW)

    /** 只在指定子树里找文字（`rootName="battle"` 快、传 null 整棵树准但慢） */
    suspend fun findTextIn(nameRe: String, rootName: String? = null, max: Int? = null, minY: Int? = null): JSONArray? =
        arr("findTextIn", listOf(nameRe, rootName, max, minY), T_SLOW)

    /** 全量 dump 所有"屏内+激活"节点 `[{name,x,y,d}]`（慢，少用） */
    suspend fun tree(): JSONArray? = arr("tree", timeoutMs = T_DUMP)

    // ── P2 对拍探针 ───────────────────────────────────────────────────────────

    /**
     * 逐项对拍：对一组导出逐个调用，把结果按 `PROBE <fn> <json>` 打进 app 日志。
     * PC 版那边跑 `tools/pc_probe.py` 打**同一格式**（同一个页面、同一时刻），然后逐条比对。
     *
     * 故意**不放** `gameTick`（frame/time 每调必变）和 `tree`（太大）：对拍要的是可比较的稳定字段；
     * `labStatus` 里的 `_ms` 是耗时，比对时忽略（见 tools/probe_diff.py）。
     */
    suspend fun probeAll(out: java.io.File? = null) {
        AppState.addLog("── PROBE 开始（对拍；两边都是 `PROBE <fn> <json>`）──")
        val sb = StringBuilder()
        for ((fn, args) in PROBE_CALLS) {
            val r = raw(fn, args, T_SLOW)
            // 打的是"函数的返回值本身"（= PC 侧 script.exports_sync.<fn>() 的返回），
            // 两边格式一致才好逐条比。调用失败单独标出来，免得和"真的返回 null"混了。
            val line = when {
                r == null -> "{\"__call_failed__\":\"没连上或超时\"}"
                !r.optBoolean("ok", false) ->
                    JSONObject().put("__call_failed__", r.optString("err").take(140)).toString()
                else -> {
                    val v = r.opt("data")
                    when {
                        v == null || v === JSONObject.NULL -> "null"
                        // ★字符串要加引号：直接 toString() 出来是裸文本，不是合法 JSON
                        //（对拍第一轮就踩到了：app 侧 `cs41` vs PC 侧 `"cs41"`）
                        v is String -> JSONObject.quote(v)
                        else -> v.toString()
                    }
                }
            }
            sb.append("PROBE ").append(fn).append(' ').append(line).append('\n')
            AppState.addLog("PROBE $fn ${line.take(200)}")   // 日志会被系统截断，所以另存一份文件
        }
        AppState.addLog("── PROBE 结束 ──")
        if (out != null) {
            runCatching { out.writeText(sb.toString()) }
        }
    }

    private val PROBE_CALLS: List<Pair<String, List<Any?>>> = listOf(
        "ready" to emptyList(),
        "jsBuild" to emptyList(),
        "viewId" to emptyList(),
        "screen" to emptyList(),
        "dialog" to emptyList(),
        "labStatus" to emptyList(),
        "labNodes" to emptyList(),
        "labMap" to emptyList(),
        "labEvent" to emptyList(),
        "labSelection" to emptyList(),
        "labSelectionDiag" to listOf(false),
        "labChoices" to emptyList(),
        "labShop" to emptyList(),
        "labResult" to emptyList(),
        "battleResultDump" to emptyList(),
        "objSlots" to listOf("", 16, 448),
        "battleResultMem" to emptyList(),
        "battleResultBtn" to listOf(0),
        "resPageKind" to emptyList(),
        "labOwnRelics" to emptyList(),
        "labUnits" to emptyList(),
        "labParty" to listOf(false),
        "labResetCaches" to emptyList(),
        "labExEquip" to listOf(false),
        "labExEquipTop" to emptyList(),
        "labExEquipSig" to emptyList(),
        "labQuestDetail" to listOf("UIButton_Unit"),
        "labChallenging" to emptyList(),
        "labCharaPageQuick" to emptyList(),
        "findList" to listOf("Button", "dialog"),
        "findTextList" to listOf("Button", 5),
    )
}

/**
 * ★★2026-12-08（cs193）：**安全取 JSON 字符串字段**。
 *
 * Android 的 `org.json` 有个坑：字段值是 JSON `null` 时，`JSONObject.optString(key)`
 * 返回的是**字符串 `"null"`**（长度 4，非空）——不是空串。
 * 于是 `optString("via").isNotEmpty()` 这种判据**恒为 true**，
 * 会把"没投递成功"误判成"已投递"，让兜底老路永远走不到。
 *
 * ★这个坑在 `MazeLoop.tapDialogConfirm` 的 `delivered` 判据上真实发作过
 * （2026-12-08 实机：delegate 驱动失败 + 老路 `ex=0x76378d2c9580` 抛异常，
 *  却被记成「已投递」；以及 `DialogCommonFullSize` 连续 9 次「本次走 null」）。
 *
 * @param def 字段缺失时的默认值
 * @return 字段值；JSON null / 缺失 / 字面量 "null" 一律返回 [def]（默认空串）
 */
fun JSONObject.strOrEmpty(key: String, def: String = ""): String {
    if (!has(key) || isNull(key)) return def
    val v = optString(key, def)
    return if (v == "null") def else v
}

/** ★cs193：安全取 JSON 字符串字段并判非空（见 [strOrEmpty]） */
fun JSONObject.hasText(key: String): Boolean = strOrEmpty(key).isNotEmpty()
