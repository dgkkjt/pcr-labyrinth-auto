package com.lmj.labyrinthauto.input

import android.os.Build
import android.os.SystemClock
import com.lmj.labyrinthauto.core.AppState
import com.lmj.labyrinthauto.frida.FridaInjector
import com.lmj.labyrinthauto.frida.RootShell

/**
 * "现在前台是谁" —— 自动点击的**安全闸门**。
 *
 * `PLAN.md §0.2` 就定了这条规矩：**自动化只在游戏在前台时才点**（点错 App、点到系统弹窗都很危险；
 * 2026-10-14 实测确实会遇到：屏幕上是系统设置页时，盲点会点到设置项上）。
 *
 * ★★2026-10-27 换数据源：`dumpsys activity activities` → `dumpsys input`（**紧急**）
 *   下面这段是那次的真实崩溃栈（用户测试机 MuMu / vivo V2241A / Android 15 / x86_64）：
 *
 *     Fatal signal 11 (SIGSEGV), fault addr 0x6c, pid 848 (system_server)
 *     Cause: null pointer dereference
 *     #00 TaskUtils.shouldIgnoreDesktopHomeOcclusion
 *     #01 TaskFragment.getVisibility
 *     #02 Task.toFullString
 *     #03 TaskFragment.dumpInner / #04 Task.dump
 *     #18 RootWindowContainer.dumpActivities
 *     #19 ActivityTaskManagerService.dumpActivitiesLocked
 *     #23 ActivityManagerService.doDump
 *
 *   ⇒ 我们每 500ms 一次的 `dumpsys activity activities` 打在 `AMS.dumpActivitiesLocked` 上，
 *     system_server 在 Android 15 的 desktop-windowing 新代码里空指针崩溃，**整个系统所有 App
 *     一起消失**（现象就是"游戏和脚本都没了"，2026-10-23、2026-10-26 各中一次，
 *     tombstone_00 / tombstone_01 的 Cmdline 都是 `system_server`）。
 *   ⇒ 所以这里**永远不要**再用 `dumpsys activity`，也不要用不带参数的 `dumpsys window`
 *     （同样会遍历任务树，落到 `Task.dump → getVisibility` 同一个崩溃点）。
 *
 * ★现在用的来源：`dumpsys input` 的 `FocusedWindows`
 *   （`InputManagerService.dump`，dump 的是输入分发器状态，**完全不碰窗口/任务树**）。
 *   实测输出（Android 15）：
 *
 *     FocusedWindows:
 *       displayId=0, name='71d0adf com.bilibili.priconne/com.bilibili.priconne.MainActivity'
 *
 *   语义上它比原来的 `topResumedActivity` **更贴近我们要的东西**："下一次 tap 会落到哪个窗口"。
 *   差异（有意接受，且都偏保守）：
 *     · 输入法/系统弹窗抢到焦点 ⇒ 这里读到的不是游戏 ⇒ 不点（老逻辑会照点，本来就有风险）；
 *     · 真的没有焦点窗口（锁屏/转场）⇒ 读不到 ⇒ 不点。
 *   ⚠`grep -A3 -m1` 是必须的：`FocusedWindows:` 后面那行才是窗口名。
 *
 * 读不到 ⇒ `false`（**宁可不点**，绝不 fail-open）。
 * ⚠但"读不到"**不等于"切走了"** —— 调用方要区分（见 `Navigator.goToLabyrinthTop` 的闸门）。
 */
object Foreground {

    /**
     * ★2026-11-10 雷电 9 实测：切屏自动停失效的两个原因
     *  ① 服务自愈在用户切到助手约 2s 后把游戏**重新顶回前台** ⇒ `frontOk()` 再查又是游戏，
     *     "切走过"这件事被洗掉了（日志：前台切换→助手 → 已调起游戏 → 前台切换→游戏）；
     *  ② 撤退链那个 30s 长循环里没有前台检查点，一直在"未知面板点不掉"空转。
     * ⇒ 这里做**锁存**：本次运行只要明确读到一次"前台不是游戏"就记住，直到运行结束；
     *   同时立刻关掉自愈总闸，别再把游戏拉回来。读不到(null) 仍按老口径不算切走。
     *   `armSwitchWatch` 只在"游戏已在前台、启动/导航都完成"之后调用，避免把启动阶段
     *   （前台本来就是助手，脚本还要自己把游戏顶起来）误判成用户切屏。
     */
    @Volatile private var armedGamePkg: String? = null
    @Volatile private var switchedAwayPkg: String? = null

    /** 开闸：从现在起前台必须是游戏（调用点保证此刻游戏已在前台）。 */
    fun armSwitchWatch(gamePkg: String) {
        armedGamePkg = gamePkg
        switchedAwayPkg = null
        // ★2026-12-04：**丢掉前台缓存**。局内"杀游戏重开本轮"会先收闸再开闸，而收闸期间
        //   缓存里很可能还留着"助手/桌面"（正是收闸的原因）⇒ 开闸后第一拍若命中这个旧缓存，
        //   `frontOk()` 会拿它当成"用户切走了"直接中止。开闸之后必须现读一次。
        cachedAt = 0L
    }

    /** 收闸：一次运行结束（正常/中止都调），之后随便切应用都不再记账。 */
    fun disarmSwitchWatch() {
        armedGamePkg = null
        switchedAwayPkg = null
    }

    /** 本次运行是否曾切走；非 null = 切到的那个包名。 */
    fun switchedAway(): String? = switchedAwayPkg

    /**
     * ★2026-11-18：**用"游戏失焦"来锁存切屏**（代替 `su dumpsys` 读前台包名）。
     *
     * 心跳循环原来每 2s 跑一次 `dumpsys input`（30 次/分钟）来喂 [noteFocus]；而 agent 的
     * `UnityEngine.Application.isFocused` 能零 shell 地直接回答"游戏窗口还有没有焦点"。
     * 明知失焦时用这个入口锁存，效果与读到"别的包名"一致（同样关掉自愈、同样中止本次运行）。
     */
    fun noteLostFocus() {
        noteFocus("（游戏失焦）")
    }

    private fun noteFocus(pkg: String?) {
        val game = armedGamePkg ?: return
        if (pkg == null || pkg == game || switchedAwayPkg != null) return
        switchedAwayPkg = pkg
        FridaInjector.autoRecover = false
        AppState.addLog("停手：前台已切到 $pkg → 本次运行中止（不再把游戏拉回前台）")
    }

    /** TTL 缓存：没缓存等于每轮起一个 `su dumpsys`（≈0.1~0.5s）。
     *
     *  ★2026-11-09：500ms → 2000ms。原因：编组页连点间隔约 300ms，500ms 的 TTL 意味着
     *    **每 2 次点击就有 1 次缓存过期**，那一下要多跑一遍 `su dumpsys input`
     *    ⇒ 表现成"每两个点卡一下"的鼓点节奏（去掉固定 delay 后才暴露出来）。
     *    放宽到 2s 后，一个连点批次（5 个约 1.5s）最多只查一次。
     *  ★★2026-11-17（ANR 根因）：**主循环不再每轮 force** —— 那等于每 100ms 一次
     *    `su dumpsys input`（实测每秒 8~9 个 fork），而 `dumpsys` 要 system_server 序列化
     *    整个服务状态，每秒十次会把 system_server 拖到 ANR ⇒ lmkd 以
     *    "device is not responding" 连环杀进程（实测内存 4.2GB 可用、助手 CPU 2.5% 照杀）。
     *    现在真实现查只由 [AutoForegroundService.watchLoop] 每 2s 做一次；
     *    主循环 / [MazeLoop.tap] / [Navigator] 全部走这个 TTL 缓存。
     */
    @Volatile private var cachedPkg: String? = null
    @Volatile private var cachedAt = 0L
    private const val TTL_MS = 2_000L

    /** 一次读不到就刷屏；同一句话最多每 [LOG_EVERY_MS] 说一次（换源后要能看出"哪个界面读不到"）。 */
    @Volatile private var lastMissLogAt = 0L
    private const val LOG_EVERY_MS = 60_000L

    /** 当前前台包名；null = 没读出来（没有焦点窗口 / 焦点窗口名不含组件名 / 命令失败）。
     *
     *  @param force `true` = 忽略 TTL 立刻重查。**主循环每轮、导航闸门**用这个；
     *               高频连点（[MazeLoop.tap]）用默认值走缓存，否则每 2 下就要多花 0.1~0.5s。 */
    suspend fun packageName(force: Boolean = false): String? {
        val now = SystemClock.elapsedRealtime()
        if (!force && now - cachedAt < TTL_MS) {
            noteFocus(cachedPkg)          // 缓存命中也过一遍锁存（零成本，只是几个判断）
            return cachedPkg
        }
        val pkg = readFocusPkg()
        noteFocus(pkg)
        cachedPkg = pkg
        cachedAt = now
        return pkg
    }

    /** 游戏是不是在前台（不确定 ⇒ false） */
    suspend fun isGameForeground(gamePkg: String): Boolean = packageName() == gamePkg

    // ────────────────────────── 内部 ──────────────────────────

    /**
     * 取前台包名。
     *
     * 两条来源，按系统版本分流（2026-10-27 实测补的坑）：
     *
     *  · **Android 13+（SDK ≥ 33）**：`dumpsys input` 的 `FocusedWindows` 段有内容，用它。
     *    实测（Android 15 / MuMu）：
     *      `FocusedWindows:` → `displayId=0, name='71d0adf com.bilibili.priconne/com.bilibili.priconne.MainActivity'`
     *
     *  · **Android 12 及以下（SDK ≤ 32）**：`dumpsys input` 里 `FocusedWindows:` 是**空段**
     *    （实测 Samsung b0q / Android 12 / SDK 32：`focusedWindows:` 后面直接是 `FocusRequests:`，
     *    里面只有一堆 `name='xxx ScreenDecorOverlay'` 这类系统窗口，没有带组件的窗口名）
     *    ⇒ 解析必然失败，表现为日志里的
     *      `前台读不到（dumpsys input：没有 FocusedWindows）→ 本轮不点`
     *    于是"读不到前台"→ 一步都不点（用户 2026-10-27 报的"Android 12 上不动了"）。
     *    这类系统改用 `dumpsys window displays` 里的 `mCurrentFocus`（实测有、且很快）。
     *
     *  ⚠为什么敢在 12 上用 `dumpsys window displays`：那条命令会遍历任务树，Android 15 上会踩
     *    `TaskUtils.shouldIgnoreDesktopHomeOcclusion`（desktop windowing 的 15 新代码）把 system_server
     *    打崩；**Android 12 没有这段代码**，实测安全。所以这里严格按 SDK 分流，绝不在 15 上回退。
     *
     *  · ★2026-11-10 雷电 Android 9（SDK 28）：连 `FocusedWindows:` 段都没有，
     *    `dumpsys window displays` 里也**没有** `mCurrentFocus`（那字段只在 `dumpsys window`
     *    顶层输出里），但 `dumpsys input` 有 `FocusedWindow: name='Window{… pkg/Activity}'`。
     *    ⇒ 在 WMS 回退之前先补这一条（同样来自 InputManagerService、不碰任务树，实测 ~40ms），
     *    否则前台永远读不到 ⇒ 局内刷开局「20s 内没切到游戏前台」直接停手。
     *
     *  ⚠全部读不到时**只返回 null**（不点），绝不回退到 `dumpsys activity`。
     *  ⚠SDK 35+ 只跑 `dumpsys input`，绝不碰 window/任务树（见文件头崩溃栈）。
     */
    private suspend fun readFocusPkg(): String? {
        // 命中过一次就只跑那一条（少起一次 su）；没命中就按优先级依次试
        val candidates: List<String> = chosenCmd?.let { listOf(it) } ?: buildList {
            add(CMD_INPUT)
            if (Build.VERSION.SDK_INT <= 34) {
                add(CMD_INPUT_FOCUSED)
                add(CMD_WINDOW)
            }
        }
        for (cmd in candidates) {
            val out = RootShell.exec(cmd, 8_000L).out
            // dumpsys input 的焦点行是 name='Window{… pkg/Activity}'；
            // dumpsys window displays 那行没有 name=，直接整行找组件名。
            val name = FOCUS_NAME.find(out)?.groupValues?.getOrNull(1)
            val pkg = COMPONENT.find(name ?: out)?.groupValues?.getOrNull(1)
            if (pkg != null) {
                if (chosenCmd != cmd) {
                    chosenCmd = cmd
                    AppState.addLog(
                        "前台判定：本机命中 ${srcLabel(cmd)}（Android ${Build.VERSION.SDK_INT}）",
                    )
                }
                return pkg
            }
        }
        val now = System.currentTimeMillis()
        if (now - lastMissLogAt > LOG_EVERY_MS) {
            lastMissLogAt = now
            AppState.addLog("前台读不到（焦点窗口/组件名都没读到）→ 本轮不点")
        }
        return null
    }

    private fun srcLabel(cmd: String): String = when (cmd) {
        CMD_INPUT -> "dumpsys input 的 FocusedWindows"
        CMD_INPUT_FOCUSED -> "dumpsys input 的 FocusedWindow"
        else -> "dumpsys window displays 的 mCurrentFocus"
    }

    /** 本机命中的焦点命令（试出来一次就记住，之后只跑这一条） */
    @Volatile private var chosenCmd: String? = null

    /** 只取焦点窗口那几行：`FocusedWindows:` 之后 3 行内就有 name（全量 dump 没必要，也省时间）。 */
    private const val CMD_INPUT = "dumpsys input | grep -A3 -m1 FocusedWindows"

    /**
     * ★2026-11-10 雷电 Android 9：`FocusedWindows:` 段不存在、`dumpsys window displays`
     * 里也没有 `mCurrentFocus`，但这一行有组件名。同样来自 InputManagerService，
     * 不碰任务树，比不带参数的 `dumpsys window` 安全也快（实测 ~40ms）。
     */
    private const val CMD_INPUT_FOCUSED = "dumpsys input | grep -m1 'FocusedWindow:'"

    /** 备用源（Android 14 及以下）：`mCurrentFocus=Window{… u0 包名/Activity}`。
     *  ★2026-11-09：有些 ROM/版本用 `mFocusedWindow`，两个都匹配（只取第一行）。 */
    private const val CMD_WINDOW =
        "dumpsys window displays | grep -m1 -E 'mCurrentFocus|mFocusedWindow'"

    /** `displayId=0, name='71d0adf com.bilibili.priconne/com.bilibili.priconne.MainActivity'` */
    private val FOCUS_NAME = Regex("name='([^']*)'")

    /** 匹配 `com.bilibili.priconne/com.bilibili.priconne.MainActivity` 里的包名（必须含至少一个点，
     *  免得把 `71d0adf` 这种窗口哈希当成包名）。 */
    private val COMPONENT = Regex("([A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)+)/[A-Za-z0-9_.$]+")
}
