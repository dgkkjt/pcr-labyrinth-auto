package com.lmj.labyrinthauto

import com.lmj.labyrinthauto.logic.TapCheck
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * 直调三档判据（2026-12-04）：`ok=false` 不再一律当"没投"。
 *
 * 背景（刷开局实机）：`投递超时：游戏线程 Xms 内没执行` 不代表没点 —— 它可能还在游戏线程的队列里，
 * 之后会迟到执行。这时退坐标补点/重投就是"同一个按钮打两次"（实测触发服务器 205 回标题）。
 * ⇒ [TapCheck.classify] 必须把这一档单独判成 UNCERTAIN。
 */
class DirectPressOutcomeTest {

    private fun obj(vararg kv: Pair<String, Any?>): JSONObject {
        val o = JSONObject()
        for ((k, v) in kv) o.put(k, v)
        return o
    }

    @Test
    fun `ok 为真即已投`() {
        assertEquals(TapCheck.PressOut.DONE, TapCheck.classify(true, null, null, false))
        // ok=true 时即使带了 err 也算已投（Execute 返回成功）
        assertEquals(TapCheck.PressOut.DONE, TapCheck.classify(true, "EventDelegate.Execute", null, false))
    }

    @Test
    fun `Execute 抛异常但 via 有值 = 已投`() {
        assertEquals(
            TapCheck.PressOut.DONE,
            TapCheck.classify(false, "EventDelegate.Execute", "EventDelegate.Execute 抛异常", false),
        )
    }

    @Test
    fun `投递超时 = 可能已投`() {
        assertEquals(
            TapCheck.PressOut.UNCERTAIN,
            TapCheck.classify(false, null, "投递超时：游戏线程 4000ms 内没执行", false),
        )
    }

    @Test
    fun `没有回包（null 或 err 为空）= 可能已投`() {
        assertEquals(TapCheck.PressOut.UNCERTAIN, TapCheck.outcome(null))
        assertEquals(TapCheck.PressOut.UNCERTAIN, TapCheck.classify(false, null, "", false))
        assertEquals(TapCheck.PressOut.UNCERTAIN, TapCheck.classify(false, null, "  ", false))
    }

    @Test
    fun `确定没投的几种错误`() {
        assertEquals(
            TapCheck.PressOut.NOT_SENT,
            TapCheck.classify(false, null, "没找到匹配节点（root=dialog）", false),
        )
        assertEquals(
            TapCheck.PressOut.NOT_SENT,
            TapCheck.classify(false, null, "节点上没有 CustomUIButton / UIButton 组件（不是标准按钮）", false),
        )
        assertEquals(TapCheck.PressOut.NOT_SENT, TapCheck.classify(false, null, "不在屏内（y=819）", false))
    }

    @Test
    fun `闸门拒投 = 确定没投（可以等它开，但不能算已投）`() {
        assertEquals(
            TapCheck.PressOut.NOT_SENT,
            TapCheck.classify(false, null, "按钮当前不可用（isEnabled=false）", true),
        )
    }

    @Test
    fun `outcome 从 JSON 取三档`() {
        assertEquals(TapCheck.PressOut.DONE, TapCheck.outcome(obj("ok" to true, "via" to "EventDelegate.Execute")))
        assertEquals(
            TapCheck.PressOut.UNCERTAIN,
            TapCheck.outcome(obj("ok" to false, "err" to "投递超时：游戏线程 4000ms 内没执行")),
        )
        assertEquals(
            TapCheck.PressOut.NOT_SENT,
            TapCheck.outcome(obj("ok" to false, "err" to "没找到匹配节点")),
        )
        assertEquals(
            TapCheck.PressOut.NOT_SENT,
            TapCheck.outcome(obj("ok" to false, "blocked" to true, "err" to "按钮当前不可用（isEnabled=false）")),
        )
    }
}
