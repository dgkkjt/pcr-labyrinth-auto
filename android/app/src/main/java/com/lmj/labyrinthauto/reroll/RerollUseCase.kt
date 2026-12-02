package com.lmj.labyrinthauto.reroll

import android.content.Context
import com.lmj.labyrinthauto.core.Accounts
import com.lmj.labyrinthauto.core.AppState
import com.lmj.labyrinthauto.core.CenterTapGate
import com.lmj.labyrinthauto.logic.party.PartyPlan
import com.lmj.labyrinthauto.net.bilibili.BilibiliGameSession
import com.lmj.labyrinthauto.net.labyrinth.BilibiliLabyrinthApi
import com.lmj.labyrinthauto.net.labyrinth.LabyrinthOperationResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay

/**
 * 把「登录 → 刷开局 → 存结果」串成一个对 UI 友好的编排层：
 *  - 状态全部写进 [AppState]（rerollBusy / rerollStatus / rerollCaptcha / rerollResultSummary），
 *    HomeScreen 直接 collect 这些 StateFlow 显示进度与验证码；
 *  - 成功后把结果写进 [RerollState]，供 [com.lmj.labyrinthauto.logic.MazeLoop] 开局时消费。
 *  - [reroll] 是给「一键黎明界」用的阻塞版：验证码出现时会挂起，直到用户在验证码弹窗里解完。
 */
object RerollUseCase {
    /** ★2026-11-22：刷开局登录的**网络类失败**重试次数/间隔（网关瞬时非 2xx 或抖动）。 */
    private const val LOGIN_RETRY_MAX = 3
    private const val LOGIN_RETRY_DELAY_MS = 1_500L

    private var client: LabyrinthLoginClient? = null
    private var session: BilibiliGameSession? = null
    /** 验证码等待中的挂起点（[submitCaptcha] 解出后唤醒，[reroll] 才能继续） */
    private var captchaDeferred: CompletableDeferred<Boolean>? = null

    /** ★撤退重跑后置位：下一局刷开局**不沿用**当前局（哪怕合格——作废局的路线本来就合格），
     *  直接废掉重 enter。由服务的撤退重跑分支置位、[runReroll] 消费后清零。 */
    @Volatile
    var forceRerollNext = false

    /**
     * 仅刷开局（不跑迷宫）。
     * 凭证只来自账号表里的**选中账号**（B 服账密 / 渠道服 uid+access_key），
     * [LabyrinthLoginClient] 不做任何令牌回退。
     */
    suspend fun login(context: Context) {
        reroll(context)
    }

    /**
     * 刷开局（登录 → enter/retire 循环直到合格）。返回 true = 已拿到合格开局（[RerollState.result] 已就位）。
     * 若登录触发验证码，会**挂起**直到用户在验证码弹窗里解完（[submitCaptcha] 唤醒），再继续刷；
     * 这样「一键黎明界」里能直接 `val ok = reroll(ctx)` 等待结果。
     */
    suspend fun reroll(context: Context): Boolean {
        // ★刷初始前先关"屏幕中心加速"（2026-10-22 用户）：新开局的选人页绝不能继承上一局的开关。
        CenterTapGate.reset("刷初始前")
        val acct = Accounts.selected(context)
        if (acct == null) {
            AppState.addLog("刷开局：没有账号 —— 先在账号卡里添加（B 服填账密 / 渠道服抓 uid+access_key）")
            AppState.setRerollStatus("没有账号")
            AppState.setRerollBusy(false)
            return false
        }
        // 顺手让选中账号的凭证镜像进 RerollSettings（旧链路/一键黎明界仍按那两个值读）
        Accounts.select(context, acct.id)
        AppState.setRerollBusy(true)
        AppState.setRerollStatus(if (acct.isChannel) "正在登录渠道服…" else "正在登录 B 站…")
        client = LabyrinthLoginClient(context, acct)
        // ★2026-11-22：登录网络类失败重试（网关瞬时非 2xx/429 抖动），见 [loginWithRetry]
        val (r, attempts) = loginWithRetry("刷开局")
        return when (r) {
            is LoginOutcome.Session -> {
                session = r.session
                AppState.setRerollStatus("登录成功，开始刷开局")
                runReroll(context)
            }
            is LoginOutcome.CaptchaNeeded -> {
                AppState.setRerollCaptcha(r.challenge)
                AppState.addLog("出现验证码，请在弹窗里完成验证后继续")
                val d = CompletableDeferred<Boolean>()
                captchaDeferred = d
                val ok = d.await()
                captchaDeferred = null
                ok
            }
            is LoginOutcome.Failure -> {
                AppState.addLog("刷开局登录失败${if (attempts > 1) "（重试 $attempts 次后）" else ""}：${r.message}")
                AppState.setRerollStatus("登录失败：${r.message}")
                AppState.setRerollBusy(false)
                false
            }
        }
    }

    /**
     * ★2026-11-22：登录的**网络类失败**重试（网关瞬时非 2xx/429 抖动）——
     *  实测第 3 局开头刷开局登录回"网络请求失败"800ms 即返，直接把整轮停在第 2 局。
     *  [reroll]（开头拿 session）与 [reloginForReroll]（enter 失败后重登）共用。
     *  ⚠只对网络类失败重试；账号/凭证/验证码/维护这类重试也没用，照旧直接失败。
     *  @return 最终 outcome + 实际尝试次数（供调用方写日志）。
     */
    private suspend fun loginWithRetry(label: String): Pair<LoginOutcome, Int> {
        var attempt = 0
        while (true) {
            attempt++
            val r = client!!.login()
            if (r is LoginOutcome.Failure && isRetryableLoginFailure(r.message) &&
                attempt <= LOGIN_RETRY_MAX
            ) {
                AppState.addLog(
                    "${label}登录失败（第 $attempt 次）：${r.message} → ${LOGIN_RETRY_DELAY_MS / 1000}s 后重试",
                )
                AppState.setRerollStatus("${label}登录网络波动，${LOGIN_RETRY_DELAY_MS / 1000}s 后重试（$attempt/$LOGIN_RETRY_MAX）")
                delay(LOGIN_RETRY_DELAY_MS)
            } else {
                return r to attempt
            }
        }
    }

    /**
     * 网络类失败才重试；账号/凭证/验证码/维护/被拒这类重试也没用。
     *
     * ★2026-11-29（实测：整轮被一次瞬时 504 结束）：原来只认「网络请求失败 / Empty response /
     *   超时 / timeout」，而实际文案是 **`网络连接失败：IOException: HTTP 504`** —— 是"连接失败"
     *   不是"请求失败"，且没有"超时"字样 ⇒ 判成不可重试，第 1 次就结束整轮。
     *   ⇒ 补齐连接类 + IOException + HTTP 5xx/429；仍然排除验证码/密码/维护这类"重试没用"的。
     */
    private fun isRetryableLoginFailure(message: String): Boolean {
        val notRetryable = message.contains("验证码") || message.contains("密码") ||
            message.contains("维护") || message.contains("封禁") || message.contains("凭据")
        if (notRetryable) return false
        if (Regex("HTTP\\s*(429|5\\d\\d)").containsMatchIn(message)) return true
        return message.contains("网络请求失败") ||
            message.contains("网络连接失败") ||
            message.contains("Empty response") ||
            message.contains("IOException") ||
            message.contains("ConnectException") ||
            message.contains("SocketTimeout") ||
            message.contains("连接中断") ||
            message.contains("超时") ||
            message.contains("timeout", ignoreCase = true)
    }

    /**
     * ★**仅重新登录**（不刷开局），返回 true = [session] 已刷新。
     *
     * 为什么撤退前要它（2026-10-19 用户纠正了"客户端在线导致 API 被拒"的错误推断）：
     * 游戏客户端**不维持登录态**——别处登录就无条件挤下线；而每局开始我们"reroll 登录 →
     * 杀进程重启游戏"后，**客户端冷启动用本地存档 token 自动登录，把 API 会话挤掉**。
     * 所以后面触发撤退时 [retire] 拿着的是**已失效的会话**（服务器回"连接中断。回到标题界面。"）。
     * 撤退前用保存的凭据重新登录一次（顺带把客户端挤掉——局已作废，无所谓）即可。
     */
    suspend fun ensureLogin(context: Context): Boolean {
        val acct = Accounts.selected(context)
        if (acct == null || !acct.ready) {
            AppState.addLog("撤退：没有可用的账号凭证，无法重新登录 → 交给下一局刷开局兜底撤退")
            return false
        }
        AppState.setRerollStatus(if (acct.isChannel) "重新登录渠道服…" else "重新登录 B 站…")
        client = LabyrinthLoginClient(context, acct)
        return when (val r = client!!.login()) {
            is LoginOutcome.Session -> {
                session = r.session
                AppState.setRerollStatus("重新登录成功")
                true
            }
            is LoginOutcome.Failure -> {
                AppState.addLog("撤退：重新登录失败（${r.message}）→ 交给下一局刷开局兜底撤退")
                false
            }
            is LoginOutcome.CaptchaNeeded -> {
                // 自动流程没人解验证码；不挂起干等，交下一局兜底
                AppState.addLog("撤退：重新登录触发验证码 → 交给下一局刷开局兜底撤退")
                false
            }
        }
    }

    /**
     * ★刷开局连续 enter 报错、退避到 16s 时重登一次（2026-11-13 用户要求）。
     *
     * 与 [ensureLogin] 的区别：那条是撤退专用（失败就交给下一局兜底），这条要拿回**可用的新 api**
     * 继续刷开局；日志也按刷开局场景写，避免串成"撤退："误导排查。
     */
    private suspend fun reloginForReroll(context: Context): BilibiliLabyrinthApi? {
        val acct = Accounts.selected(context)
        if (acct == null || !acct.ready) {
            AppState.addLog("刷开局重试：没有可用的账号凭证，无法重新登录")
            return null
        }
        AppState.setRerollStatus(if (acct.isChannel) "刷开局重试：重新登录渠道服…" else "刷开局重试：重新登录 B 站…")
        client = LabyrinthLoginClient(context, acct)
        // ★2026-11-22：重登也走网络重试（与 [reroll] 共用）——enter 失败触发重登时若碰上
        //   网关瞬时抖动，不再直接放弃；重登成功后照旧 top()+retire() 清挂起旧局。
        val (r, attempts) = loginWithRetry("刷开局重试：")
        val api = when (r) {
            is LoginOutcome.Session -> {
                session = r.session
                AppState.addLog("刷开局重试：重新登录成功 → 继续刷开局")
                BilibiliLabyrinthApi(r.session)
            }
            is LoginOutcome.Failure -> {
                AppState.addLog("刷开局重试：重新登录失败${if (attempts > 1) "（重试 $attempts 次后）" else ""}（${r.message}）")
                return null
            }
            is LoginOutcome.CaptchaNeeded -> {
                // 自动流程没人解验证码；不挂起干等，按退避继续（下一次 enter 可能已经恢复）
                AppState.addLog("刷开局重试：重新登录触发验证码（自动流程无人解）→ 继续退避重试")
                return null
            }
        }
        // ★重登后清理服务端可能挂起的旧迷宫会话：上一次登录 enter 成功、但刚好在频率限制
        //   边界没 retire 掉的局。一个账号同时只能有一个进行中的迷宫局，旧局不清掉，
        //   新 enter 会被「已有未结束的局」挡成 REJECTED「发生错误。回到标题界面。」；
        //   这也正是「停止-重启」30s 内能恢复的原因——完整 reroll 会重新 top()+retire 旧局。
        runCatching {
            when (val t = api.top()) {
                is LabyrinthOperationResult.Success -> {
                    val eid = t.value.enterId
                    if (eid != null) {
                        when (val ret = api.retire(eid)) {
                            is LabyrinthOperationResult.Success ->
                                AppState.addLog("刷开局重试：清理挂起的旧局 enterId=$eid")
                            is LabyrinthOperationResult.Failure ->
                                AppState.addLog("刷开局重试：清理旧局失败（${ret.message}）→ 下一轮重登再试")
                        }
                    }
                }
                is LabyrinthOperationResult.Failure ->
                    AppState.addLog("刷开局重试：读顶部失败（${t.message}）→ 跳过旧局清理")
            }
        }.onFailure { AppState.addLog("刷开局重试：旧局清理异常（${it.message}）") }
        return api
    }

    /**
     * ★按策略「撤退重跑」：把当前局从服务端撤掉（`labyrinth/retire`，不算完成）。
     * 会话失效/撤退失败都返回 false —— 下一局的刷开局（[reroll]）本身会再兜底撤退一次，不会卡住。
     */
    suspend fun retire(): Boolean {
        val s = session
        if (s == null) {
            AppState.addLog("撤退：登录会话已失效 → 交给下一局刷开局兜底撤退")
            return false
        }
        val api = BilibiliLabyrinthApi(s)
        val top = when (val r = api.top()) {
            is LabyrinthOperationResult.Success -> r.value
            is LabyrinthOperationResult.Failure -> {
                AppState.addLog("撤退：读不到当前局（${r.message}）→ 交给下一局刷开局兜底撤退")
                return false
            }
        }
        val eid = top.enterId
        if (eid == null) {
            AppState.addLog("撤退：服务端已无进行中的局（可能已结算）")
            return true
        }
        return when (val r = api.retire(eid)) {
            is LabyrinthOperationResult.Success -> {
                AppState.addLog("撤退成功：enterId=$eid（本局作废，不计入完成）")
                true
            }
            is LabyrinthOperationResult.Failure -> {
                AppState.addLog("撤退失败：${r.message} → 交给下一局刷开局兜底撤退")
                false
            }
        }
    }

    suspend fun submitCaptcha(context: Context, validate: String) {
        AppState.setRerollCaptcha(null)
        AppState.setRerollStatus("验证中…")
        when (val r = client?.completeCaptcha(validate)) {
            is LoginOutcome.Session -> {
                session = r.session
                val ok = runReroll(context)
                captchaDeferred?.complete(ok)
            }
            is LoginOutcome.CaptchaNeeded -> {
                AppState.setRerollCaptcha(r.challenge)
                captchaDeferred?.complete(false)
            }
            is LoginOutcome.Failure -> {
                AppState.addLog("刷开局验证失败：${r.message}")
                AppState.setRerollStatus("验证失败：${r.message}")
                AppState.setRerollBusy(false)
                captchaDeferred?.complete(false)
            }
            null -> {
                AppState.setRerollStatus("登录会话已失效，请重新登录")
                AppState.setRerollBusy(false)
                captchaDeferred?.complete(false)
            }
        }
    }

    private suspend fun runReroll(context: Context): Boolean {
        val session = session ?: run {
            AppState.setRerollBusy(false)
            return false
        }
        val config = RerollSettings.loadConfig(context)
        PartyPlan.loadTables(context)
        val api = BilibiliLabyrinthApi(session)
        // ★撤退重跑置位 ⇒ 下一局不沿用废局（见 RerollController.skipResume 的说明），用完即清
        val skipResume = forceRerollNext
        forceRerollNext = false
        var lastAttempt = 0
        val controller = RerollController(
            api, config, skipResume = skipResume,
            onProgress = { p ->
                AppState.setRerollStatus(
                    "第 ${p.attempt} 次：${p.stage}" + (if (p.lastFail.isNullOrBlank()) "" else "（${p.lastFail}）"),
                )
                // ★每次刷（一次 enter/判定）且未命中时打一行简短日志，避免过程静默被误判为卡死
                if (p.attempt > 0 && p.stage != "命中目标路线开局") {
                    AppState.addLog(
                        "刷开局·第 ${p.attempt} 次：" + p.stage +
                            (if (p.lastFail.isNullOrBlank()) "" else "（${p.lastFail.take(60)}）"),
                    )
                }
                lastAttempt = p.attempt
            },
            // ★退避到 16s 时由 controller 回调：重登一次并换新会话继续刷
            onRelogin = { reloginForReroll(context) },
        )
        AppState.setRerollStatus("开始刷开局…")
        return when (val r = controller.run()) {
            is RerollResult.Success -> {
                RerollState.result = r
                // ★区分"沿用"和"重刷"（2026-10-16 用户指出：沿用也打"刷到合格开局"⇒ 日志看起来
                //   像重刷过、让人误判"重开了一局"）。PC `reroll.reused` 同款语义。
                val head = if (r.reused) "当前开局已合格 → 直接沿用（未重刷）" else "刷到合格开局（重开过）"
                val summary =
                    "$head：enter_id=${r.enterId} 难度=${r.difficulty} " +
                        "3区Boss=${r.bossByArea[3]} 5区Boss=${r.bossByArea[5]} " +
                        r.summary.ifBlank { "价值=${r.actual}/${r.theory}" }
                AppState.setRerollResultSummary(summary)
                AppState.setRerollStatus("完成：$summary")
                AppState.addLog(
                    (if (r.reused) "当前开局已符合目标路线，直接沿用（未重刷）" +
                        // ★起点/半路只做标注：判定始终按整图，半路局也照常沿用（2026-12-02 用户）
                        (if (r.atStart) "｜起点局" else "｜半路局（从当前节点继续）")
                    else "命中目标路线开局，总尝试次数：$lastAttempt") +
                        " ｜ " + r.summary.ifBlank { "价值=${r.actual}/${r.theory}" },
                )
                AppState.setRerollBusy(false)
                true
            }
            is RerollResult.Failure -> {
                AppState.addLog("刷开局失败：${r.message}")
                AppState.setRerollStatus("失败：${r.message}")
                AppState.setRerollBusy(false)
                false
            }
        }
    }

    fun reset() {
        client = null
        session = null
        RerollState.clear()
        AppState.setRerollBusy(false)
        AppState.setRerollCaptcha(null)
        AppState.setRerollStatus(null)
        AppState.setRerollResultSummary(null)
    }
}
