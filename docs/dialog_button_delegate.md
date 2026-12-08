# 迷宫弹窗按钮的 delegate 绑定记录

> 目的：记录迷宫内各类弹窗**那颗按钮实际绑了哪个方法**，避免再靠 `baseParam` 类型 / 弹窗名字猜，
> 也避免以后每遇到一种新绑定就加一个开关（`settle=` 这类）。
>
> **最后更新：2026-12-08**（cs191：改成 delegate 驱动 + App 侧自动把绑定记进 run 日志）

## 〇、结论速览

| 页面 | 顶框 | 白键 delegate | baseParam 类型 | 判定 |
|---|---|---|---|---|
| 事件流程（提示） | `DialogCommonMiddle(Clone)` | `onClickCenterButton` / target=`DialogCommonMiddle` | — | ✅ 已实测 |
| 战斗后三选一·确认窗 | `DialogCommonMiddle(Clone)` | `onClickCenterButton` / target=`DialogCommonMiddle` | `ParamDialogLabyrinthGetUnitResult` | ✅ 已实测（只读） |
| 事件奖励 | `DialogCommonBig(Clone)` | `onClickCenterButton` / target=`DialogCommonBig` | `ParamDialogMissionRewardAccept` | ✅ 已实测（只读） |
| 迷宫结算奖励（第 3/4 屏） | `DialogCommonBig(Clone)` | **待测** | `ParamDialogMissionRewardAccept` | ⏳ 未测 |

★**最重要的一条**：普通事件奖励页也带 `ParamDialogMissionRewardAccept`，但它的按钮 delegate 是
`onClickCenterButton`，**不是** `CenterButtonCallback`。⇒ **`baseParam` 类型不能用来判定按钮绑定目标，
按钮自己的 delegate 才是事实来源。**

★**第二条**：`DialogCommonMiddle` / `DialogCommonBig` 这两类单键壳的白键 delegate 都是
`onClickCenterButton`（target 就是壳自己）。也就是说 `onClickCenterButton` 是**这一族壳的默认绑定**，
和 baseParam 无关。⇒ 结算屏若是另一类壳（不同 target / 不同 method），才说明存在"特例绑定"。

★**第三条（cs191 落地）**：既然 delegate 已经是可靠的事实来源，**就直接按 delegate 驱动**，
不再"按弹窗名 + baseParam 类型猜"。见 §五。

## 一、怎么读 delegate（只读，不点）

游戏线程派发器 `pressNodeStart` 的 `probe:true` 模式就是只读读 delegate：

```bash
# 只读：读按钮的 onClick 列表（cls / method / target）
python tools/frida_cli.py pressNodeStart '["^OneButtonWhite$","dialog",{"probe":true}]' --timeout 30
python tools/frida_cli.py pressNodePoll  '[]' --timeout 30
```

返回里的 `onClick.items[]` 就是每条 `EventDelegate` 的 `{cls, method, target}`。

实际触发（走游戏线程 `EventDelegate.Execute`）：

```bash
python tools/frida_cli.py pressNodeStart '["^OneButtonWhite$","dialog",{}]' --timeout 30
python tools/frida_cli.py pressNodePoll  '[]' --timeout 30
python tools/frida_cli.py uiSig '[]' --timeout 20      # 看页面有没有推进
```

长连接前置（**别反复 attach/detach**，会送走游戏进程）：

```bash
adb forward tcp:12345 tcp:1234
python tools/frida_daemon.py --pid <game pid> --remote 127.0.0.1:12345   # 常驻，只 attach 一次
python tools/frida_cli.py --reload                                       # 改了 agent_base.js 后同 session 热重载
```

## 二、事件流程页实测（2026-12-08）

环境：模拟器 `emulator-5554`，游戏 `com.bilibili.priconne.yofun.mumu`，pid `11111`；
agent `JS_BUILD=cs190`；探测结束已停 daemon（`12777` 关闭）。

### 2.1 `DialogCommonMiddle(Clone)`（事件流程提示）

只读 probe：

```json
{
  "count": 1,
  "items": [
    { "cls": "EventDelegate", "method": "onClickCenterButton", "target": "DialogCommonMiddle" }
  ]
}
```

实际触发：`via=EventDelegate.Execute`、`ex=0x0`，页面从 `DialogCommonMiddle` 推进到 `DialogCommonBig`。

### 2.2 `DialogCommonBig(Clone)`（事件奖励页）

只读 probe：

```json
{
  "count": 1,
  "items": [
    { "cls": "EventDelegate", "method": "onClickCenterButton", "target": "DialogCommonBig" }
  ]
}
```

同一时刻 `labDlgOneButton(false)`：

```json
{
  "found": true, "which": "white", "top": "DialogCommonBig(Clone)",
  "paramCls": "ParamDialogMissionRewardAccept",
  "callback": "0x76377608abd0",
  "settle": false,
  "how": "onClickCenterButton"
}
```

⇒ `baseParam` 是 `ParamDialogMissionRewardAccept`、`callback` 也在，但**按钮 delegate 依然指向
`onClickCenterButton`**。

⚠️ 这一次的实际触发没独立验证：执行 `pressNodeStart` 时页面已被并行运行的助手关掉，结果是
`没找到匹配节点`、`uiSig.top=null`。绑定关系由只读 probe 确认，实际触发效果未单独复现。

## 三、战斗后三选一·确认窗实测（2026-12-08，次版）

顶框 `DialogCommonMiddle(Clone)`（active），白键 `which=white`、`x=639,y=580`。

只读 probe：

```json
{
  "count": 1,
  "items": [
    { "cls": "EventDelegate", "method": "onClickCenterButton", "target": "DialogCommonMiddle" }
  ]
}
```

同一时刻 `labDlgOneButton` 读到的 baseParam：

```json
{
  "found": true, "which": "white", "top": "DialogCommonMiddle(Clone)",
  "paramCls": "ParamDialogLabyrinthGetUnitResult",
  "callback": "0x7637b3730ea0",
  "settle": false,
  "how": "onClickCenterButton"
}
```

⇒ 该页 baseParam 是 `ParamDialogLabyrinthGetUnitResult`（**与事件奖励页的
`ParamDialogMissionRewardAccept` 不同**），但 delegate 依然是 `onClickCenterButton`。
**又是一个"baseParam 有 callback、按钮却没绑那个 callback"的样本**，再次坐实 paramCls 无区分力。

### 3.1 指针版只读 RPC：`labBtnDelegateOf`

`pressNodeStart` 是"按名字找"，叠层时同名按钮有多颗会抓错层。新增按**指针**读的诊断 RPC
（`agent_base.js` → `labBtnDelegateOfNow` + RPC `labBtnDelegateOf`），实现复用已有的
`_onClickOf`（运行时字段偏移）+ `_delegateDump`：

```bash
# 先拿当下指针
python tools/frida_cli.py labDlgLayers '[]' --timeout 20
# 再按指针读 delegate（纯读，不点）
python tools/frida_cli.py labBtnDelegateOf '["0x7637b0ca2000"]' --timeout 20
```

实测返回（**layer 已经 inactive 之后仍能读到**，指针存活期内都可用）：

```json
{
  "ok": true, "btn": "0x7637b0ca2000", "cls": "CustomUIButton",
  "onClickOff": 200, "count": 1,
  "items": [ { "cls": "EventDelegate", "method": "onClickCenterButton", "target": "DialogCommonMiddle" } ],
  "err": null
}
```

`onClickOff=200`（0xC8）与 `dump.cs` 里 `UIButton.onClick@0xC8` 对得上 ⇒ `_fieldOff` 运行时解析正确。

### 3.2 ⚠️ 踩坑：给 CLI 传字符串 `"false"` 会变成"按下"

`frida_cli.py labDlgOneButton '["false"]'` 传的是**字符串** `"false"`，JS 侧判定是 `press !== false`
⇒ 字符串不等于布尔 `false` ⇒ **判为真，真实点了一次**（确认窗被关闭、`uiSig.top=null`）。

⇒ 只想读不点，必须传**布尔** `false`：

```bash
python tools/frida_cli.py labDlgOneButton '[false]' --timeout 20
```

## 四、踩过的坑

1. **`dump.cs` 的 `EventDelegate` 字段偏移在 IFix 包装对象上不可靠。**
   硬读 `mTarget@0x10` / `mMethodName@0x18` 得到的是 `targetCls=err`、`methodName=?`，
   `klassNameOf` 直接抛错；`mRawDelegate=0`、`mCached=0`，`mMethod` 也不是标准 `MethodInfo` 布局。
   ⇒ 要用运行时类字段偏移（`_fieldOff(k, "mMethodName" / "mTarget")`，即现有 `_delegateDump`）才读得准。
2. **非游戏线程直接 `EventDelegate.Execute` 撞反射桩**（`Error: breakpoint triggered`）。
   ⇒ 必须走 `pressNodeStart` / `labPressNode` 的游戏线程派发（`UICamera.Update` 钩子）。
3. **指针会变**：页面切换后旧的按钮指针失效，探测前先 `labDlgLayers` 取当下指针。
   （但只要对象没被回收，指针仍能读出 delegate——§3.1 就是 layer 已 inactive 后读到的。）
4. **给 `frida_cli.py` 传字符串 `"false"` ≠ 布尔 false**：会误触发真实点击（§3.2）。

## 五、cs191 落地：delegate 驱动 + 自动记账

### 5.1 agent 侧（`agent_base.js` → `labDlgOneButtonNow`）

**事实来源只有一个**：那颗按钮自己的 `onClick` delegate（`mTarget` + `mMethodName`）。

执行顺序（读到就按它绑的方法直调，一次都不用猜）：

1. **delegate 驱动**（`_pressByDelegate`）：读 delegate 第一条 → `_invEx(targetPtr, method)` 直调。
   - 用 `_invEx`（`il2cpp_class_get_method_from_name` 拿真方法）而不是 `EventDelegate.Execute`
     —— 后者在 il2cpp 下是**字符串反射**挂的，会撞反射桩 `int3`（实测 `Error: breakpoint triggered`）。
   - delegate 自带的 `mTarget` 就是**游戏自己绑这个按钮的那个实例** ⇒ 叠层时不会取错层
     （cs188 踩过：结算后 4 个壳叠着，按类名搜出来的 `dlg` 可能是别层的实例）。
2. 兜底①：`baseParam` 上的 `CenterButtonCallback.Invoke`（**不再判 paramCls 类型**，只要求指针非空）。
3. 兜底②：对话框自己的 `onClickCenterButton`。
4. 兜底③：component press（老路 `onClick`）。

回包新增：`delegate`（`{count, items:[{cls,method,target,targetPtr}]}`，**每次都回传**）、
`btnPtr`、`delegateErr`、`cbErr`；`how` 会是 `delegate:<方法名>@<目标类>`。

### 5.2 App 侧（`MazeLoop.kt`）

- **`noteDlgDelegate`**：把「顶框 / 单键 / delegate 方法@目标类 / 本次走的路」**自动记进 run 日志**。
  同一个（顶框+方法+目标）只记一次（`dlgDelegateSaid`），每局开始重置。
  ⇒ **以后遇到新弹窗不用再人工探测绑定关系**，日志里直接就有答案。
- 结算屏的「投递计数保险」从「只对 `CenterButtonCallback.Invoke` 生效」改成**对所有投递方式生效**，
  且 `sig` 里带上 `btnPtr`（按钮实例指针）：换了按钮实例 = 换了一屏 ⇒ 计数重置。
- `AgentApi.labDlgOneButton(press, settle)` 的 `settle` **只剩日志标记作用**，不再决定点哪个方法。

### 5.3 实机验证（2026-12-08，模拟器 `emulator-5554`）

cs191 已装机（0.7.37 debug/release 覆盖装成功），实跑日志自动记下了绑定：

```
12:50:40.632  … 弹窗绑定（顶框=DialogCommonMiddle(Clone)）：单键「white」→ onClickCenterButton@DialogCommonMiddle［EventDelegate］，本次走 delegate:onClickCenterButton@DialogCommonMiddle
12:50:50.110  … 弹窗绑定（顶框=DialogCommonBig(Clone)）：单键「white」→ onClickCenterButton@DialogCommonBig［EventDelegate］，本次走 delegate:onClickCenterButton@DialogCommonBig
```

⇒ **delegate 驱动在实机生效**（`how=delegate:...`，页面正常推进）。

### 5.4 实机发现的两个问题（已修，cs192）

第一局实跑（`run_20261208_125149`，ABORT_RETREAT_SCORE 凹分撤退）里，delegate 记录暴露了：

**问题 ①：老路失败被误判成"已投递"**

```
12:52:49.057  … 弹窗绑定（顶框=DialogCommonMiddle(Clone)）：单键「white」→ onClickCenterButton@DialogCommonMiddle［EventDelegate］，本次走 onClick(老路)
12:52:49.058  对话框（顶框=DialogCommonMiddle(Clone)）：「white」直接调用（onClick(老路)，ex=0x76378d2c9580）
```

delegate 驱动**失败**了，兜底老路也抛了托管异常（`ex` 非空），
但 App 侧仍判成「已投递」直接 `return true` ⇒ 不走老路兜底。

根因：agent 老路分支 `out.via = pr.via` 是**无条件**写的，而 `_btnCompPressNow` 里
`out.via = "EventDelegate.Execute"` 设在调用**之前** ⇒ 抛异常时 via 仍非空；
App 侧判据是 `delivered = pressed || via.isNotEmpty()` ⇒ 误判成功。

修法（agent 端）：老路失败时**不写** `out.via`（`if (pr.ok) out.via = pr.via;`）。

**问题 ②：delegate 失败的原因完全丢失**

回包里只有 `delegateErr`，且 App 侧原来只打 `err` ⇒ 只看得到"走老路"，
看不到 delegate 为什么失败。

修法：agent 回包新增 `delegateEx`（delegate 直调抛的异常指针）；
App 侧把 `delegateErr` / `delegateEx` / `cbErr` / `err` 合成一条 `why`，
非结算屏打「单键直调没走通（…why…）→ 走老路」，结算屏由 `settleWait` 块复用同一份 `why`。

### 5.5 ★★cs193：`org.json` 的 null 陷阱 —— 「已投递」判据一直是死代码

连跑多局后（`session_20261208_140004`，45 条 delegate 记录）出现两类异常：

```
14:01:27.804  … 弹窗绑定（顶框=DialogCommonFullSize(Clone)）：单键「white」→ onClickCenterButton@DialogCommonFullSize［EventDelegate］，本次走 null
14:01:27.804  对话框（顶框=DialogCommonFullSize(Clone)）：「white」直接调用（null，ex=null）
```

「本次走 null」= agent 端 `how` 从未被赋值 ⇒ 走的是早退分支
（`active===false`「按钮还没显示」/ `no-top` / `no-oneButton` …），
**根本没投递**。但 App 侧却记成了「已投递」。

**根因**：Android 的 `org.json` 在字段值是 JSON `null` 时，
`JSONObject.optString(key)` 返回的是**字符串 `"null"`**（长度 4，**非空**），不是空串。
于是 App 侧的判据

```kotlin
val delivered = ob.optBoolean("pressed") || ob.optString("via").isNotEmpty()
```

里 `via.isNotEmpty()` **恒为 true** ⇒ 「没投递成功」永远被误判成「已投递」
⇒ 「单键直调没走通 → 走老路」这条分支**一直是死代码**。

★这个坑项目里早有记录（`MazeLoop.kt` 里写着「optString 把 JSON null 变成字符串 "null"」），
但新写的判据没防。⇒ **凡是拿 `optString` 的结果当判据（isNotEmpty/isEmpty/==），
都必须先排除 JSON null。**

**修法**

1. `AgentApi.kt` 新增两个顶层扩展（统一处理 JSON null）：
   ```kotlin
   fun JSONObject.strOrEmpty(key: String, def: String = ""): String  // null/缺失/"null" → def
   fun JSONObject.hasText(key: String): Boolean                    // null/缺失/"null" → false
   ```
2. `MazeLoop.tapDialogConfirm` 的判据改成 `ob.optBoolean("pressed") || ob.hasText("via")`，
   同分支所有 `optString("how"/"which"/"err"/"btnPtr")` 换成 `strOrEmpty`。
3. agent 端所有早退分支补 `how`（`未投递(无顶层弹窗)` / `未投递(按钮没显示)` …），
   让日志能一眼看出**为什么没投递**。
4. 同类判据一并排查修正（5 处）：
   - `MazeLoop.kt:3278` 事件卡筛选（`comment`/`result`）
   - `MazeLoop.kt:9964` 选卡预清日志（`err` 为 null 时恒非空 ⇒ **这条日志从来没打过**）
   - `MazeLoop.kt:12497` 宝箱结算日志展示
   - `MazeLoop.kt:12552` 宽名单找按钮（`name` 为 null 时会把无名节点算进来）
   - `InGameReroll.kt:936` 关闭判据（`top` 为 null 时少一个真值来源）

### 5.6 ★★cs194：**重复投递**闸门 —— 投之前先确认上一次生效没有

`session_20261208_140004` 里 4 次 `onClick(老路)`（14:03:31 / 14:19:37 / 14:33:34 / 14:38:31）
**不是** delegate 失效，而是**重复投递**：全部紧跟在「事件战：关闭 DialogCommonMiddle」
专用 handler 已经投递之后，同一个顶框 350ms 后又被通用单键路径投了一次。

```
14:03:31.173  ⤷ [DialogCommonMiddle] --事件战：关闭 DialogCommonMiddle--> [DialogCommonMiddle]（第 1 次点击，直调 1 轮，探 1 次已离开）
14:03:31.371  现场 → 节点10501 [EVENT] 状态=NONE view=ViewLabyrinthMap 顶框=DialogCommonMiddle(Clone)
14:03:31.522  … 弹窗绑定（顶框=DialogCommonMiddle(Clone)）：单键「white」→ onClickCenterButton@DialogCommonMiddle［EventDelegate］，本次走 onClick(老路)
14:03:31.522  对话框（顶框=DialogCommonMiddle(Clone)）：「white」直接调用（onClick(老路)，ex=0x76386fafcbb0）
14:03:32.470  现场 → 顶框=DialogCommonBig(Clone)
```

第二次投的是**正在退场的壳**：delegate 目标已失效（走老路），老路 component press 还抛了
托管异常（`ex=0x76386fafcbb0`）。1s 后正常推进到 `DialogCommonBig` ⇒ 没有卡死，但这次投递
既多余又带异常。

**用户口径（2026-12-08）**：「重复投递是有问题的，如果是一两秒内，应该稍微延迟点再检测一次，
确认 delegate 找到的途径投递失败了，才需要重投。」

**落地（MazeLoop.kt，cs194）**

| 变量 | 作用 |
| --- | --- |
| `dlgOneLastShell` / `dlgOneLastBtn` / `dlgOneLastAt` | 上次投递的壳、按钮指针、时刻 |
| `dlgOneDeliverKey` / `dlgOneDeliverN` | 同一颗按钮的连续投递次数（key = `顶框|按钮指针`，换屏即重置） |
| `DLG_ONE_REDELIVER_GAP_MS = 1500` | 疑似重复投递的判定窗口 |
| `DLG_ONE_RECHECK_DELAY_MS = 800` | 疑似重复时先延迟多久再复检 |
| `DLG_ONE_DELIVER_MAX = 3` | 同一颗按钮连投上限，超过就交老路 |

`dlgOneDeliverGate(shell)`（**投递之前**跑，`AgentApi.labDlgOneButton(press=false)` 只读探针、不投递）：

1. 距上次投同一个壳 ≥ 1.5s ⇒ 直接投（正常路径零开销）。
2. 只读探针拿当前那颗按钮的指针：
   - 和上次**不是同一颗** ⇒ 换屏了 ⇒ 不是重复投递 ⇒ 直接投；
   - 是同一颗（或上次不知道是哪颗，专用 handler 走路径直调拿不到指针）⇒ **延迟 800ms 再探一次**：
     - 按钮已换 / 已收 / 读不到 ⇒ 上次生效了 ⇒ **不投**（这一轮返回 `WAIT`）；
     - 按钮还在 ⇒ 上次确实没生效 ⇒ 允许重投（连投 3 次仍没生效 ⇒ `FALLBACK`，跳过直调交老路）。

**投递记账**（`noteDlgOneDelivery(shell, btnPtr)`）：通用单键路径（`tapDialogConfirm`，
拿到真实 `btnPtr`）与四个专用 handler（`pathPressOrReady`：门票链 / 收到角色 / 遗物 / 事件战
收尾，`btnPtr` 传空）都记一笔 ⇒ 闸门才能知道"这颗按钮刚被谁点过"。
每局开始清零（`run()`）。

⚠ **结算屏**（`labResultSeen` + `DialogCommonBig`）第 3/4 屏是**同名不同实例**：
闸门靠 `btnPtr` 区分「换屏了」（直接投）与「同一颗」（延迟复检），
所以不会把结算链卡住；代价是结算屏连投时每投一次多 800ms 复检。

## 六、下一步

1. 在**真正的迷宫结算奖励屏**（第 3/4 屏）读一次白键 delegate。
   —— **不用再手工探测了**：cs191 之后 App 会自动把绑定记进 run 日志，
   跑一局看 `… 弹窗绑定（顶框=…）` 那几行就行。
2. 拿到样本后判：
   - 读成 `onClickCenterButton / DialogCommonBig` ⇒ 结算屏也是默认绑定，
     `CenterButtonCallback` 只是内部副作用，兜底①可以彻底删掉；
   - 读成别的 `method/target` ⇒ delegate 驱动已经自动处理了它，**不需要**再补特例分支。
3. 结算屏样本还没到手之前，兜底①（`CenterButtonCallback.Invoke`）保留着当保险。
4. **cs194 验证**：跑一局，看 run 日志里
   - 「… 复检发现按钮已换/已收 ⇒ 不重复投递」出现（= 那 4 次重复投递被拦住了）；
   - 「… 复检发现按钮还在（没生效）→ 允许重投」只在真失败时出现；
   - 「onClick(老路)」带托管异常（`ex=0x…`）的行不再出现。
