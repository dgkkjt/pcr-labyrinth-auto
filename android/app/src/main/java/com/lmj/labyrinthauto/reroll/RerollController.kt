package com.lmj.labyrinthauto.reroll

import com.lmj.labyrinthauto.net.labyrinth.LabyrinthApi
import com.lmj.labyrinthauto.net.labyrinth.LabyrinthEnterRequest
import com.lmj.labyrinthauto.net.labyrinth.LabyrinthMapNode
import com.lmj.labyrinthauto.net.labyrinth.LabyrinthOperationResult
import com.lmj.labyrinthauto.net.labyrinth.LabyrinthResume
import com.lmj.labyrinthauto.net.labyrinth.LabyrinthTop
import kotlinx.coroutines.delay

sealed interface RerollResult {
    data class Success(
        val enterId: Long,
        val guildId: Int,
        val difficulty: Int,
        val nodes: List<LabyrinthMapNode>,
        val bossByArea: Map<Int, Int>,
        /** ★每区 Boss 的**实战 questId**（2026-11-14）：三选一「多目标加权」要用模型认的编号。 */
        val bossQuestByArea: Map<Int, Int> = emptyMap(),
        val routePerArea: Map<Int, List<Int>>,
        val actual: Int,
        val theory: Int,
        /** 一句话摘要：经典=`价值=5690/5690`、自定义=`节点顺序=5/5`（空 = 老逻辑按 actual/theory 拼） */
        val summary: String = "",
        /** ★true = **当前已有开局就合格 ⇒ 直接沿用、一次都没重刷**（PC `reused` 同款，2026-10-16 加）。
         *  以前没有这个标记 ⇒ 沿用和重刷打同一句"刷到合格开局"，日志看起来像重刷过（用户指出）。 */
        val reused: Boolean = false,
        /**
         * ★true = 这一局还**停在起点**（block 10101、`statusType` ∈ {NONE, SUMMON_UNIT}），一个节点都没消费；
         *  false = **半路局**（已经走过节点）。
         *
         * ★★这是与"本局合格"**并列的另一个口径**（2026-12-02 用户）：
         *   · 合格与否 → 照旧用**整张图**判（[RerollJudge.judge]），不因为走过半路就改算法；
         *   · 是否半路 → 只看当前 block / 状态。半路局**不撤退也照常继承**，进图后由
         *     [com.lmj.labyrinthauto.logic.MazeLoop] 按当前页面继续（该编队编队、该选事件选事件）。
         */
        val atStart: Boolean = true,
    ) : RerollResult

    data class Failure(val message: String) : RerollResult
}

data class RerollProgress(
    val attempt: Int,
    val total: Int,
    val stage: String,
    val lastFail: String?,
)

/**
 * 刷开局主循环（移植自 PC reroll.py `ensure_opening`）：
 *  1. 读顶部：若已有未撤离开局 → 先看它的**公会 / 难度**是否与配置一致，再 resume 判定
 *     Boss 白名单 + 价值偏差；全过才沿用（不撤退、不重刷），任一项不符就 retire；
 *  2. 循环 enter/retire，直到判定合格或达上限；
 *  3. 循环至判定合格或达上限（无"同因卡死"保护，按用户要求已移除）。
 */
class RerollController(
    private var api: LabyrinthApi,
    private val config: RerollConfig,
    private val onProgress: suspend (RerollProgress) -> Unit,
    /** ★true = 上一局被「撤退重跑」作废 ⇒ **即使当前局合格也不沿用**，直接废掉重 enter
     *  （2026-10-19 修：作废局的路线本身就合格 ⇒ 没有这个标记，下一局会"直接沿用"打不过的废局 → 死循环） */
    private val skipResume: Boolean = false,
    /**
     * ★连续 enter 报错、退避升到 16s 时调用一次：重新登录并用新会话返回新 api（null = 重登失败）。
     * 会话被挤掉（客户端冷启动抢登录 / 异常被踢）时，光退避永远不会恢复，只能换一张新会话。
     */
    private val onRelogin: (suspend () -> LabyrinthApi?)? = null,
) {
    suspend fun run(): RerollResult {
        var top = when (val r = topWithRetry("读取顶部信息")) {
            is LabyrinthOperationResult.Success -> r.value
            is LabyrinthOperationResult.Failure ->
                return RerollResult.Failure("读取黎明界顶部信息失败：${r.message}")
        }
        // ★撤退重跑的下一局：把废局撤掉再走正常流程（此时游戏进程已杀，API 不会被拒）
        if (skipResume && top.enterId != null) {
            onProgress(RerollProgress(0, 0, "撤退重跑：上一局已作废 → 不沿用，直接废掉重刷", null))
            api.retire(top.enterId!!)
            top = when (val r = topWithRetry("废局后重读顶部信息")) {
                is LabyrinthOperationResult.Success -> r.value
                is LabyrinthOperationResult.Failure ->
                    return RerollResult.Failure("读取黎明界顶部信息失败：${r.message}")
            }
        }

        val maxUnlocked = maxUnlockedDifficulty(top)
        var difficulty = config.difficulty
        if (difficulty > maxUnlocked) {
            onProgress(RerollProgress(0, 0, "目标难度 $difficulty 未解锁，改用 $maxUnlocked", null))
            difficulty = maxUnlocked
        }
        val guild = config.guildId

        if (top.enterId != null) {
            val eid = top.enterId!!                     // ★var top 之后 smart cast 失效，先落局部
            onProgress(RerollProgress(0, 0, "读取当前已有开局…", null))
            when (val r = api.resume(eid)) {
                is LabyrinthOperationResult.Success -> {
                    val resume = r.value as LabyrinthResume
                    val j = RerollJudge.judge(resume.map, config)
                    // ★已有开局的「公会 / 难度」也必须与配置一致（2026-10-18 用户："公会和难度。加一下吧"）：
                    //   原来只判 Boss 白名单 + 价值偏差 ⇒ 哪怕开着的是别的公会/别的难度也会直接沿用，
                    //   跑完才发现"不是我要的那家"。读不到（null）时不拦，避免误撤退。
                    val curGuild = top.guildId ?: resume.guildId
                    val curDiff = top.difficulty
                    val guildOk = curGuild == null || curGuild == guild
                    val diffOk = curDiff == null || curDiff == difficulty
                    if (j.ok && guildOk && diffOk) {
                        // ★起点/半路只做**标注**，不影响判定（2026-12-02 用户：这是两个口径）：
                        //   起点 = `block_id` 还是 10101（第一个节点）；走上一步就会变成 10201 之类。
                        //   ★`block_id` 读不到（null）时不拦，按起点处理（老行为）。
                        val atStart = (resume.currentBlockId ?: 10101L) == 10101L
                        return RerollResult.Success(
                            enterId = eid,
                            guildId = curGuild ?: guild,
                            difficulty = curDiff ?: difficulty,
                            nodes = resume.map,
                            bossByArea = j.bossByArea,
bossQuestByArea = j.bossQuestByArea,
                            routePerArea = j.routePerArea,
                            actual = j.actual,
                            theory = j.theory,
                            summary = j.summary,
                            reused = true,                      // ★沿用：没撤退、没重刷
                            atStart = atStart,
                        )
                    }
                    if (!guildOk || !diffOk) {
                        val why = buildList {
                            if (!guildOk) add("公会 $curGuild ≠ $guild")
                            if (!diffOk) add("难度 $curDiff ≠ $difficulty")
                        }.joinToString("、")
                        onProgress(RerollProgress(0, 0, "当前开局$why → 撤退重刷", null))
                    }
                    api.retire(eid)
                }
                is LabyrinthOperationResult.Failure -> Unit
            }
        }

        val nMax = if (config.maxCount <= 0) Int.MAX_VALUE else config.maxCount
        var attempt = 0
        var errStreak = 0

        while (true) {
            attempt++
            if (attempt > nMax) {
                return RerollResult.Failure("重开 $nMax 次仍未刷到合格开局（放宽 max_value_gap / Boss 白名单，或把 max_count 设成 ≤0 = 不限次数）")
            }

            val enter = when (val r = api.enter(LabyrinthEnterRequest(guild, difficulty))) {
                is LabyrinthOperationResult.Success -> r.value
                is LabyrinthOperationResult.Failure -> {
                    errStreak++
                    // ★2026-11-13（用户）：enter 连续报错改成**指数退避**，不再连 5 次就结束整轮 ——
                    //   刷太快时服务端会回「发生了错误。回到标题界面。」，退避几秒通常就能恢复；
                    //   只要有一次 enter 成功就清零（见下面 `errStreak = 0`），从头算。
                    //   总次数上限仍由 maxCount 控制（<=0 = 不限次数，沿用用户定的口径）。
                    //   退避序列：2s、4s、8s、16s、32s、64s、128s、256s…封顶 300s（5 分钟）。
                    val backoffMs = (2_000L shl (errStreak - 1).coerceAtMost(8)).coerceAtMost(300_000L)
                    // ★失败即重登清旧局（不再等 16s）：重登清掉挡路的旧迷宫局，新 enter 才能成功
                    //   （2026-11-15 用户：重登清旧局才是真正管用的，2s 这一步就该重登，不用傻等升到 16s）。
                    //   每次失败先等对应档位（2s 起递增）再重登——给偶发错误一点缓冲，又不拖到 16s+。
                    //   重登后**保留 errStreak**（不复位），真持续失败才升到分钟级冷却，不卡小循环。
                    if (onRelogin != null) {
                        onProgress(
                            RerollProgress(
                                attempt, nMax,
                                "enter 连续 $errStreak 次失败 → 等 ${backoffMs / 1000}s 后重新登录清旧局并重刷",
                                null,
                            ),
                        )
                        delay(backoffMs)
                        val newApi = onRelogin.invoke()
                        if (newApi != null) {
                            api = newApi
                            onProgress(RerollProgress(attempt, nMax, "重新登录成功 → 继续刷开局", null))
                        }
                        continue
                    }
                    onProgress(
                        RerollProgress(
                            attempt,
                            nMax,
                            "enter 失败（连续 $errStreak 次，${r.kind}）：${r.message} → ${backoffMs / 1000}s 后重试",
                            null,
                        ),
                    )
                    delay(backoffMs)
                    continue
                }
            }
            errStreak = 0

            val j = RerollJudge.judge(enter.map, config)
            onProgress(
                RerollProgress(
                    attempt,
                    nMax,
                    if (j.ok) "命中目标路线开局" else "不满足要求",
                    j.fail.joinToString("；"),
                ),
            )

            if (j.ok) {
                return RerollResult.Success(
                    enterId = enter.enterId,
                    guildId = guild,
                    difficulty = difficulty,
                    nodes = enter.map,
                    bossByArea = j.bossByArea,
bossQuestByArea = j.bossQuestByArea,
                    routePerArea = j.routePerArea,
                    actual = j.actual,
                    theory = j.theory,
                    summary = j.summary,
                )
            }

            api.retire(enter.enterId)
            delay(config.sleepBetweenMs)
        }
    }

    private fun maxUnlockedDifficulty(top: LabyrinthTop): Int {
        val cleared = top.clearedDifficulties.mapNotNull { it.difficulty }
        val max = if (cleared.isEmpty()) 1 else (cleared.maxOrNull()!! + 1)
        return max.coerceAtMost(5)
    }

    /**
     * ★cs179（用户 2026-12-06「怎么运行自己停了」）：读取顶部信息的**网络类失败要重试**。
     *
     * 实测现场（05:39:49，第 2/5 局）：`刷开局失败：读取黎明界顶部信息失败：游戏服务器网络请求失败：HTTP 502`
     * ⇒ 本局不进入迷宫 ⇒ 整轮"成功 1/5"直接收工。原代码第一发 `api.top()` **没有任何重试**，
     * 一次瞬时 5xx 就把整轮计划终止（登录那侧早有 [com.lmj.labyrinthauto.reroll.RerollUseCase] 的重试，
     * 唯独这里漏了）。
     *
     * 只重试网络类（5xx/429/连接/超时/IOException）—— 验证码/密码/维护/封禁这类重试也没用，直接返回。
     */
    private suspend fun topWithRetry(label: String): LabyrinthOperationResult<LabyrinthTop> {
        var attempt = 0
        while (true) {
            attempt++
            val r = api.top()
            if (r is LabyrinthOperationResult.Failure && isTransientNet(r.message) && attempt <= TOP_RETRY_MAX) {
                onProgress(
                    RerollProgress(
                        0, 0,
                        "$label 网络波动（第 $attempt 次）：${r.message.take(60)} → ${TOP_RETRY_DELAY_MS / 1000}s 后重试",
                        null,
                    ),
                )
                delay(TOP_RETRY_DELAY_MS)
            } else {
                return r
            }
        }
    }

    /** 瞬时网络类才重试（与 RerollUseCase.isRetryableLoginFailure 同口径） */
    private fun isTransientNet(message: String): Boolean {
        if (message.contains("验证码") || message.contains("密码") ||
            message.contains("维护") || message.contains("封禁") || message.contains("凭据")
        ) return false
        if (Regex("HTTP\\s*(429|5[0-9][0-9])").containsMatchIn(message)) return true
        return message.contains("网络请求失败") || message.contains("网络连接失败") ||
            message.contains("Empty response") || message.contains("IOException") ||
            message.contains("ConnectException") || message.contains("SocketTimeout") ||
            message.contains("连接中断") || message.contains("超时")
    }

    private companion object {
        /** ★cs179：`api.top()` 遇到瞬时网络错误的重试次数与间隔 */
        const val TOP_RETRY_MAX = 3
        const val TOP_RETRY_DELAY_MS = 3_000L
    }
}
