package com.lmj.labyrinthauto

import com.lmj.labyrinthauto.logic.ScoreCeiling
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 分数上限（含金币/商店）的纯函数回归。
 * 数据形状照 `AgentApi.labMap()`：`{curBlockId, panels:[{area,blockId,blockType,next[]}]}`。
 *
 * 金币口径（用户 2026-12-07）：普通战 85s×10=850、EX 850+300=1150、3 层 Boss 850+2300=3150、
 * 5 层 Boss 0；商店按最便宜价（遗物 1800 / 随机印记 1200）× 折扣，刷新费 300/600。
 */
class ScoreCeilingTest {

    private fun node(id: Int, area: Int, type: Int, vararg next: Int): JSONObject =
        JSONObject()
            .put("blockId", id)
            .put("area", area)
            .put("blockType", type)
            .put("next", JSONArray(next.toList()))

    private fun map(cur: Int, vararg nodes: JSONObject): JSONObject =
        JSONObject()
            .put("curBlockId", cur)
            .put("panels", JSONArray(nodes.toList()))

    /** 起点（商店，已结算）后接门票 + 遗物 → 门票 3 + 遗物 2 = 5 S */
    @Test
    fun `takes best branch and counts ticket plus relic`() {
        val mp = map(
            101,
            node(101, 1, 7, 102, 103),   // 当前在商店
            node(102, 1, 4, 104),        // 门票
            node(103, 1, 2, 104),        // 普通战（加金币，但后面没商店）
            node(104, 1, 6),             // 遗物
        )
        val res = ScoreCeiling.compute(mp, units = 10, relics = 4)!!
        assertEquals(18, res.current)          // 10 + 2*4
        assertEquals(23.0, res.max, 1e-9)      // 18 + 3 + 2
        assertEquals(23.0, res.guaranteed, 1e-9)
        assertEquals(1, res.tickets)
        assertEquals(1, res.relics)
        assertEquals(2, res.steps)
        assertTrue(res.pathText().contains("门票×1"))
    }

    /** 起点自己的奖励不算（已经拿到手了） */
    @Test
    fun `start node gain is excluded`() {
        val mp = map(
            201,
            node(201, 2, 6, 202),   // 当前站在遗物节点上
            node(202, 2, 6),        // 后面还有一个遗物
        )
        val res = ScoreCeiling.compute(mp, units = 0, relics = 0)!!
        assertEquals(0, res.current)
        assertEquals(2.0, res.max, 1e-9)
        assertEquals(1, res.relics)
    }

    /** 事件按区取最好：4 区单个事件上限 6 S（钓鱼链三星） */
    @Test
    fun `event uses area best for max`() {
        val mp = map(
            401,
            node(401, 4, 7, 402),
            node(402, 4, 5),
        )
        val res = ScoreCeiling.compute(mp, units = 10, relics = 0)!!
        assertEquals(16.0, res.max, 1e-9)          // 10 + 6
        assertEquals(1, res.events)
    }

    /** next 指向地图里没有的节点（后续区域未加载）要标记出来 */
    @Test
    fun `missing next marks unknown tail`() {
        val mp = map(
            501,
            node(501, 3, 8, 999),
        )
        val res = ScoreCeiling.compute(mp, units = 10, relics = 0)!!
        assertTrue(res.unknownTail)
        assertEquals(10.0, res.max, 1e-9)
    }

    /** 当前节点不在图里 → 不猜，返回 null */
    @Test
    fun `returns null when current node is unknown`() {
        val mp = map(777, node(101, 1, 4))
        assertNull(ScoreCeiling.compute(mp, units = 0, relics = 0))
    }

    /** 商店：2340 金币 / 无折扣 → 只买得起 1 个遗物（1800），刷不起（剩 540） */
    @Test
    fun `shop buys what money allows and refuses pointless refresh`() {
        val mp = map(
            601,
            node(601, 5, 7, 602),
            node(602, 5, 7, 603),   // 5 层商店：3 遗物 + 2 印记，可刷 2 次
            node(603, 5, 8),
        )
        val res = ScoreCeiling.compute(mp, units = 30, relics = 10, money = 2340, discPct = 100)!!
        assertEquals(50, res.current)
        assertEquals(50.0, res.guaranteed, 1e-9)   // 商店不算保底
        assertEquals(52.0, res.max, 1e-9)          // +1 遗物
        assertEquals(1, res.shops)
        assertEquals(540, res.moneyLeft)
    }

    /**
     * 4 区商店（2026-12-08 用户口径）：**固定买 2 角色 = +2 S**。
     * 即使钱很多也不按"1 货架 ×（3 遗物 + 3 印记）"算（那会虚高），且只花 2 个印记的钱。
     */
    @Test
    fun `area 4 shop buys exactly two roles`() {
        val mp = map(
            801,
            node(801, 4, 1, 802),
            node(802, 4, 7, 803),
            node(803, 4, 8),
        )
        val res = ScoreCeiling.compute(mp, units = 20, relics = 0, money = 100_000, discPct = 100)!!
        assertEquals(22.0, res.max, 1e-9)
        assertEquals(100_000 - 2 * 1200, res.moneyLeft)
    }

    /** 同样 2340 金币，65% 折扣能买 2 个遗物 → 上限更高 */
    @Test
    fun `discount increases shop ceiling`() {
        val mp = map(
            601,
            node(601, 5, 7, 602),
            node(602, 5, 7, 603),
            node(603, 5, 8),
        )
        val res = ScoreCeiling.compute(mp, units = 30, relics = 10, money = 2340, discPct = 65)!!
        assertEquals(54.0, res.max, 1e-9)          // 2 个遗物 × 2 S
    }

    /** 战斗金币会带进后面的商店：普通 850 + EX 1150 = 2000 → 够买 1 个遗物 */
    @Test
    fun `battle gold feeds the next shop`() {
        val mp = map(
            701,
            node(701, 3, 7, 702),
            node(702, 3, 2, 703),   // 普通战 +850
            node(703, 3, 3, 704),   // EX 战 +1150
            node(704, 5, 7, 705),   // 5 层商店
            node(705, 5, 8),
        )
        val res = ScoreCeiling.compute(mp, units = 10, relics = 0, money = 0, discPct = 100)!!
        assertEquals(12.0, res.max, 1e-9)          // 10 + 1 遗物
        assertEquals(200, res.moneyLeft)
    }

    /** 3 层 Boss 按 1 队通关 +2300 计；5 层 Boss 没有金币 */
    @Test
    fun `third floor boss gives gold but fifth does not`() {
        val mp = map(
            801,
            node(801, 3, 7, 802),
            node(802, 3, 8, 803),   // 3 层 Boss：850+2300=3150
            node(803, 5, 7, 804),   // 5 层商店
            node(804, 5, 8),        // 5 层 Boss：0
        )
        val res = ScoreCeiling.compute(mp, units = 0, relics = 0, money = 0, discPct = 100)!!
        // 3150 → 1 遗物(1800) + 1 印记(1200)，剩 150，刷不起
        assertEquals(3.0, res.max, 1e-9)
        assertEquals(150, res.moneyLeft)
    }

    /** 基础分换算与 5 层口径一致 */
    @Test
    fun `base score matches fifth floor formula`() {
        assertEquals(15200 + 100 * 50, ScoreCeiling.baseOf(50.0))
    }
}
