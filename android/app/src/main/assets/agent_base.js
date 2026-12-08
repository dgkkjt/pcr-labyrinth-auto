// perception_probe.js v7 —— 黎明界「只读」探针（内存读取，替代视觉）
//
// 设计目标（读层）：
//   1) 拿到 DungeonTempData 实例（单例，泛型 Singleton<DungeonTempData>）。
//   2) 按 dump.cs 偏移稳定 dump 全部字段（含字典/列表计数，IDs 列表）。
//   3) （黎明界语境下）"已有角色" = DungeonTempData.UnitsDic / DispatchUnitList /
//      UsedUnitList / DungeonClearedAreaIdList，全部在本实例内，无需另找 Manager。
//
// 实例获取（按优先级，全部安全、不主动改内存）：
//   A) 静态字段 API：il2cpp_class_get_static_field_data(parent Singleton<>) + Instance 字段偏移
//   B) 运行调用：il2cpp_runtime_invoke(get_Instance)
//   C) 钩 Init()/.ctor（按 dump RVA 直接挂），游戏(重)进黎明界时抓 this —— 最稳，零侵入
//   D) 手动：frida REPL 里输入 callInit()（会触发游戏 Init，可能重置本局，谨慎用）
//
// 运行（用改名 server + TCP，避免游戏反 frida；详看对话）：
//   adb shell pidof com.bilibili.priconne
//   frida -H 127.0.0.1:1234 -p <PID> -l d:\Users\zhouyi\Documents\LMJ\perception_probe.js
// 进入黎明界后字段会变化并自动打印；也可 REPL 输入 dump() / callInit()。
//
// ===== 黎明界「已有角色 / 本节点获取」数据模型（本次调试结论，2026-10-01）=====
// 实例载体：LabyrinthTempData（单例；本局实时状态；REPL 用 perceive(addr) 一键快照）
//   +0x28  OwnUnitInfoSet           : HashSet<LabyrinthUnitType>  —— 本局已持有角色
//          元素 LabyrinthUnitType.UnitId @+0x10 为 int【明文，即模板id，如 110301】
//          → unitIds() 读出全部（当前 11 个），是「已有角色」的可靠来源
//   +0x180 UnitAcquisitionDataList  : List<LabyrinthUnitAcquisitionData> —— 本节点三选一获取
//          元素 → UnitParam @+0x10 → UniqueData @+0x10 / MasterData @+0x30
//          · 名字 = MasterData._UnitName @+0x28，类型 ObscuredString，须调 ToString() 解密
//          · id   = UniqueData.<Id> @+0x10 或 MasterData._UnitId，类型 ObscuredInt：
//                  调 get_Id()/get_UnitId() 返回【装箱 ObscuredInt】，对其 +0x10/+0x14
//                  两个 int 异或得明文（127101 等，落进 unitIds() 的 11 个之中）
//          · 坑：裸读字段会得到加密低 32 位（如 444444），那是密文不是 id，切勿直接 readS32
//   +0xd0  CurrentPanel             : LabyrinthPanelData —— 当前所在节点
//          +0x10 mapInfo        : LabyrinthMapInfo
//          +0x18 NextBlockIdList : List<?> —— 可前往的下一节点（元素类型待探明）
//
// 反作弊坑：本游戏大量字段用 CodeStage Obscured* 加密（ObscuredString / ObscuredInt），
//   不能按「裸指针+偏移」直接读，必须走 getter（ToString / get_X）或对其内联两 int 异或解密。

const TARGET_CLASS = "DungeonTempData";

// 字段名 + 偏移（来自 Il2CppDumper dump.cs，x86_64 / ARM64 统一对象内偏移）
// t: i=int32, l=int64, b=bool(u8), p=pointer（sub: list / dict / obj）
const FIELDS = [
  { k: "CurrentQuestId",  off: 0x10,  t: "i" },
  { k: "CurrentMode",     off: 0x14,  t: "i" },
  { k: "BattleStartMode", off: 0x18,  t: "i" },
  { k: "IsPlayNextMode",  off: 0x1C,  t: "b" },
  { k: "CurrentCourseId", off: 0x20,  t: "i" },
  { k: "IsCompleted",     off: 0x24,  t: "b" },
  { k: "EnterAreaId",     off: 0x28,  t: "i" },
  { k: "DispatchUnitId",  off: 0x2C,  t: "i" },
  { k: "DispatchBattleRarity", off: 0x30, t: "i" },
  { k: "DispatchOwnerId", off: 0x38,  t: "l" },
  { k: "VersusViewerId",  off: 0x40,  t: "l" },
  { k: "ChallengeCountInfoDic", off: 0x48, t: "p", sub: "dict" },
  { k: "UnitsDic",        off: 0x50,  t: "p", sub: "dict" },   // 可派遣单位
  { k: "UsedUnitList",    off: 0x58,  t: "p", sub: "list" },   // List<int>
  { k: "UnitHpPreviousBattle", off: 0x60, t: "p", sub: "dict" },
  { k: "QuestDic",        off: 0x68,  t: "p", sub: "dict" },   // 地图节点
  { k: "DungeonBattle",   off: 0x70,  t: "p", sub: "obj" },
  { k: "RewardInfoList",  off: 0x78,  t: "p", sub: "list" },
  { k: "EnterSecretDungeonSkipResultList", off: 0x80, t: "p", sub: "list" },
  { k: "DispatchUnitList", off: 0x88, t: "p", sub: "list" },   // 已派遣单位
  { k: "DungeonEnemyUnitList", off: 0x90, t: "p", sub: "list" },
  { k: "DungeonClearedAreaIdList", off: 0x98, t: "p", sub: "list" }, // List<int>
  { k: "UserDungeonBattleMissionData", off: 0xA0, t: "p", sub: "dict" },
  { k: "SpecialBattleStartParamData", off: 0xA8, t: "p", sub: "obj" },
  { k: "DungeonEnterResetTime", off: 0xB0, t: "l" },
  { k: "FinishQuestId",   off: 0xB8,  t: "i" },
  { k: "FirstAreaClearFlag", off: 0xBC, t: "i" },
  { k: "SeasonPackRate",  off: 0xC0,  t: "i" },
  { k: "BossStartHp",     off: 0xC8,  t: "p", sub: "dict" },
  { k: "SpecialBattleHpInfo", off: 0xD0, t: "p", sub: "list" },
  { k: "SpecialBattleGaugeDic", off: 0xD8, t: "p", sub: "dict" },
  { k: "SpecialBattleDamageInfo", off: 0xE0, t: "p", sub: "list" },
  { k: "IsSkipGoing",     off: 0xE8,  t: "b" },
  { k: "UserMissionInfoList", off: 0xF0, t: "p", sub: "list" },
  { k: "BossHpInfos",     off: 0xF8,  t: "p", sub: "list" },
  { k: "Difficulty",     off: 0x100, t: "i" },
  { k: "TotalFloor",     off: 0x104, t: "i" },
  { k: "TotalFloorBeforeSkip", off: 0x108, t: "i" },
  { k: "ClearNum",       off: 0x10C, t: "i" },
  { k: "ShouldPlaySecretDungeonFirstStory", off: 0x110, t: "b" },
  { k: "SortCacheParam", off: 0x118, t: "p", sub: "obj" },
  { k: "CurrentPattern", off: 0x120, t: "i" },
];

// ★禁止在这里写死 dump RVA（2026-10-30）：RVA 只对"某一次 dump 出来的某个 so"成立 ——
//   换游戏版本、换架构（x86_64 ↔ arm64）立刻失效，而且失效时是**静默挂空**，极难查。
//   取方法地址一律用 luMethodPtrByName(klass, 名字)：它从运行时 MethodInfo 拿 methodPointer，
//   与架构和游戏版本都无关（相对偏移 / jmp 跳板两种坑见下文 848、2835 处的注释）。
//   （原来这里有两行 RVA_INIT / RVA_CTOR 常量，全仓已无引用，属于历史残留，已删除。）

let g_inst = null;
let g_il2cpp = null;
let g_klass = null;
let g_logged = 0;
const g_new = {};   // 钩 .ctor 抓到的活实例: g_new[类名]
const g_args = {};  // 钩方法时最近一次参数: g_args["类.方法"] = args
let g_lab = null;   // 最近一次见到的 LabyrinthTempData 实例

function initIl2Cpp() {
  const m = Process.findModuleByName("libil2cpp.so");
  if (!m) return false;
  const base = m.base;
  const e = (n) => m.findExportByName(n);
  const has = (n) => !!(e(n));
  const need = [
    "il2cpp_domain_get", "il2cpp_domain_get_assemblies", "il2cpp_assembly_get_image",
    "il2cpp_image_get_name", "il2cpp_class_from_name",
    "il2cpp_image_get_class_count", "il2cpp_image_get_class",
    "il2cpp_class_get_name", "il2cpp_class_get_parent",
    "il2cpp_class_get_fields", "il2cpp_class_get_methods",
    "il2cpp_field_get_name", "il2cpp_field_get_offset", "il2cpp_method_get_name",
    "il2cpp_object_get_class", "il2cpp_method_is_generic",
    "il2cpp_thread_attach",
  ];
  const miss = need.filter((n) => !has(n));
  if (miss.length) {
    if (!initIl2Cpp._w) { console.log("[probe] 缺少必要 il2cpp 导出: " + miss.join(", ")); initIl2Cpp._w = true; }
    return false;
  }
  g_il2cpp = {
    base,
    domain_get:          new NativeFunction(e("il2cpp_domain_get"), "pointer", []),
    get_assemblies:      new NativeFunction(e("il2cpp_domain_get_assemblies"), "pointer", ["pointer", "pointer"]),
    assembly_get_image:  new NativeFunction(e("il2cpp_assembly_get_image"), "pointer", ["pointer"]),
    image_get_name:      new NativeFunction(e("il2cpp_image_get_name"), "pointer", ["pointer"]),
    class_from_name:     new NativeFunction(e("il2cpp_class_from_name"), "pointer", ["pointer", "pointer", "pointer"]),
    image_class_count:   new NativeFunction(e("il2cpp_image_get_class_count"), "int", ["pointer"]),
    image_get_class:     new NativeFunction(e("il2cpp_image_get_class"), "pointer", ["pointer", "int"]),
    class_get_name:      new NativeFunction(e("il2cpp_class_get_name"), "pointer", ["pointer"]),
    class_get_parent:    new NativeFunction(e("il2cpp_class_get_parent"), "pointer", ["pointer"]),
    class_get_fields:    new NativeFunction(e("il2cpp_class_get_fields"), "pointer", ["pointer", "pointer"]),
    class_get_methods:   new NativeFunction(e("il2cpp_class_get_methods"), "pointer", ["pointer", "pointer"]),
    field_get_name:      new NativeFunction(e("il2cpp_field_get_name"), "pointer", ["pointer"]),
    field_get_offset:    new NativeFunction(e("il2cpp_field_get_offset"), "ulong", ["pointer"]),
    method_get_name:     new NativeFunction(e("il2cpp_method_get_name"), "pointer", ["pointer"]),
    object_get_class:    new NativeFunction(e("il2cpp_object_get_class"), "pointer", ["pointer"]),
    method_is_generic:   new NativeFunction(e("il2cpp_method_is_generic"), "bool", ["pointer"]),
    thread_attach:       new NativeFunction(e("il2cpp_thread_attach"), "pointer", ["pointer"]),
    // 可选导出（存在才能走 A / B 路径）
    get_static_field_data: has("il2cpp_class_get_static_field_data")
      ? new NativeFunction(e("il2cpp_class_get_static_field_data"), "pointer", ["pointer"]) : null,
    runtime_invoke: has("il2cpp_runtime_invoke")
      ? new NativeFunction(e("il2cpp_runtime_invoke"), "pointer", ["pointer", "pointer", "pointer", "pointer"]) : null,
    method_get_function_pointer: has("il2cpp_method_get_function_pointer")
      ? new NativeFunction(e("il2cpp_method_get_function_pointer"), "pointer", ["pointer"]) : null,
    method_get_class:   has("il2cpp_method_get_class")
      ? new NativeFunction(e("il2cpp_method_get_class"), "pointer", ["pointer"]) : null,
    // 以下为可选导出（用于构造合法回调委托，缺失则退回 null 回调提交）
    object_new:         has("il2cpp_object_new")
      ? new NativeFunction(e("il2cpp_object_new"), "pointer", ["pointer"]) : null,
    method_get_parameter_type: has("il2cpp_method_get_parameter_type")
      ? new NativeFunction(e("il2cpp_method_get_parameter_type"), "pointer", ["pointer", "uint32"]) : null,
    class_from_type:    has("il2cpp_class_from_type")
      ? new NativeFunction(e("il2cpp_class_from_type"), "pointer", ["pointer"]) : null,
    // 以下用于从 <>9__1 字段类型取 Action<...> 委托类（优先于反射/按名查找）
    field_get_type:     has("il2cpp_field_get_type")
      ? new NativeFunction(e("il2cpp_field_get_type"), "pointer", ["pointer"]) : null,
    type_get_class:     has("il2cpp_type_get_class")
      ? new NativeFunction(e("il2cpp_type_get_class"), "pointer", ["pointer"]) : null,
  };
  // ★2026-11-11（用户）：**domain 可用才算就绪** —— `libil2cpp.so` 已映射 ≠ 运行时初始化完成。
  //   以前只看模块+导出就返回 true，上层会在 domain 还没建好时调用 il2cpp API（可能把游戏搞崩）。
  //   这里先调一次 `il2cpp_domain_get()`，为 null 就当作"还没好"，让 250ms 的定时器继续重试。
  try {
    const d0 = g_il2cpp.domain_get();
    if (d0.isNull()) { g_il2cpp = null; return false; }
  } catch (e) { g_il2cpp = null; return false; }
  globalThis.g_il2cpp = g_il2cpp;   // 暴露给 REPL，方便粘贴代码里直接引用
  const avail = [];
  if (g_il2cpp.get_static_field_data) avail.push("static_field_data");
  if (g_il2cpp.runtime_invoke) avail.push("runtime_invoke");
  console.log("[probe] il2cpp 就绪；可选路径: " + (avail.length ? avail.join(", ") : "无（仅用钩子/手动）"));
  return true;
}

function getImageByName(target) {
  const domain = g_il2cpp.domain_get();
  const cnt = Memory.alloc(8);
  const asms = g_il2cpp.get_assemblies(domain, cnt);
  const nAsm = cnt.readU64().toNumber();
  for (let i = 0; i < nAsm; i++) {
    const asm = asms.add(i * Process.pointerSize).readPointer();
    const image = g_il2cpp.assembly_get_image(asm);
    if (image.isNull()) continue;
    const iname = g_il2cpp.image_get_name(image);
    if (!iname.isNull() && iname.readUtf8String() === target) return image;
  }
  return null;
}

// ★类指针在进程内是稳定的 → findClass 做**记忆化**（2026-10-12 性能修复）：
//   快路只查 Assembly-CSharp.dll，像 RectTransformUtility / UnityEngine.Time 这类每次都会掉到
//   "全程序集 × 逐类 class_get_name"的慢路（几万次调用），而它们是**每轮**都在查的
//   （Time 之前被单独特判缓存，见 g_timeKlass）→ 统一在这里缓存，所有 RPC 都受益。
var g_classCache = null;
function findClass(name) {
  if (!g_classCache) g_classCache = Object.create(null);
  const _c = g_classCache[name];
  if (_c && !_c.isNull()) return _c;
  const _k = _findClassRaw(name);
  if (_k && !_k.isNull()) g_classCache[name] = _k;
  return _k;
}
function _findClassRaw(name) {
  const img = getImageByName("Assembly-CSharp.dll");
  if (!img.isNull()) {
    for (const ns of ["", "Elements"]) {
      const klass = g_il2cpp.class_from_name(img, Memory.allocUtf8String(ns), Memory.allocUtf8String(name));
      if (!klass.isNull()) return klass;
    }
  }
  const domain = g_il2cpp.domain_get();
  const cnt = Memory.alloc(8);
  const asms = g_il2cpp.get_assemblies(domain, cnt);
  const nAsm = cnt.readU64().toNumber();
  for (let i = 0; i < nAsm; i++) {
    const asm = asms.add(i * Process.pointerSize).readPointer();
    const image = g_il2cpp.assembly_get_image(asm);
    if (image.isNull()) continue;
    const nCls = g_il2cpp.image_class_count(image);
    for (let j = 0; j < nCls; j++) {
      const klass = g_il2cpp.image_get_class(image, j);
      if (klass.isNull()) continue;
      const nm = g_il2cpp.class_get_name(klass);
      if (!nm.isNull() && nm.readUtf8String() === name) return klass;
    }
  }
  return null;
}

// 按 命名空间+类名 精确查找（findClass 只比简单名，会误命中别的程序集同名类）
function findClassNS(name, ns) {
  const domain = g_il2cpp.domain_get();
  const cnt = Memory.alloc(8);
  const asms = g_il2cpp.get_assemblies(domain, cnt);
  const nAsm = cnt.readU64().toNumber();
  for (let i = 0; i < nAsm; i++) {
    const asm = asms.add(i * Process.pointerSize).readPointer();
    const image = g_il2cpp.assembly_get_image(asm);
    if (image.isNull()) continue;
    const nCls = g_il2cpp.image_class_count(image);
    for (let j = 0; j < nCls; j++) {
      const klass = g_il2cpp.image_get_class(image, j);
      if (klass.isNull()) continue;
      const nm = g_il2cpp.class_get_name(klass);
      if (nm.isNull()) continue;
      let nsn = "";
      try { const np = g_il2cpp.class_get_namespace(klass); if (!np.isNull()) nsn = np.readUtf8String(); } catch (e) {}
      if (nm.readUtf8String() === name && nsn === ns) return klass;
    }
  }
  return null;
}

function readName(k) {  try { const p = g_il2cpp.class_get_name(k); return p.isNull() ? "" : p.readUtf8String(); } catch (e) { return ""; }
}

function objIsClass(obj, klass) {
  try {
    const k = g_il2cpp.object_get_class(obj);
    return !k.isNull() && (k.equals(klass) || isSubclassOf(k, klass));
  } catch (e) { return false; }
}

function isSubclassOf(k, base) {
  let cur = k;
  for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
    if (cur.equals(base)) return true;
    cur = g_il2cpp.class_get_parent(cur);
  }
  return false;
}

function klassNameOf(obj) {
  try {
    if (!obj || obj.isNull()) return "null";
    const k = g_il2cpp.object_get_class(obj);
    if (k.isNull()) return "no-class";
    const p = g_il2cpp.class_get_name(k);
    return p.isNull() ? "?" : p.readUtf8String();
  } catch (e) { return "err"; }
}

// ---- 读取辅助 ----
function rdScalar(off, t) {
  try {
    if (t === "i") return g_inst.add(off).readS32();
    if (t === "l") return g_inst.add(off).readS64();
    if (t === "b") return g_inst.add(off).readU8() !== 0;
  } catch (e) { return "?"; }
  return "?";
}

// 调游戏自带的 get_Count() 取 List / Dictionary 真实计数（比硬读偏移稳）
function invokeGetCount(obj) {
  try {
    const k = g_il2cpp.object_get_class(obj);
    let kk = k, mi = null;
    for (let d = 0; d < 8 && kk && !kk.isNull() && !mi; d++) {
      const iter = Memory.alloc(Process.pointerSize);
      iter.writePointer(ptr(0));
      while (true) {
        const m = g_il2cpp.class_get_methods(kk, iter);
        if (m.isNull()) break;
        const mn = g_il2cpp.method_get_name(m);
        if (!mn.isNull() && mn.readUtf8String() === "get_Count") { mi = m; break; }
      }
      if (!mi) kk = g_il2cpp.class_get_parent(kk);
    }
    if (!mi) return -1;
    if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
    const exc = Memory.alloc(8); exc.writePointer(ptr(0));
    // runtime_invoke 接收的是 MethodInfo* 本身（不是首字段 methodPointer，虚拟/泛型方法该字段为 0）；
    // 值类型返回值会被装箱，真实数值在对象头(16B)之后。
    const ret = g_il2cpp.runtime_invoke(mi, obj, ptr(0), exc);
    if (ret.isNull()) return -1;
    return ret.add(0x10).readS32();
  } catch (e) { return -1; }
}

function listCount(p) {
  const c = invokeGetCount(p);
  if (c >= 0) return c;
  try { return p.add(0x18).readS32(); } catch (e) { return -1; } // List._size 兜底
}

// List<int> 读出前 maxItems 个整数（用于 UsedUnitList / DungeonClearedAreaIdList）
// ★注意下面 for 里的 +0x20：托管数组 = +0x10 对象头 / +0x18 length / **+0x20 数据**
//   （2026-10-11 实测踩过：写成 +0x18 会整体错位一格 —— acquireIdList 读成 [4,0,110301]，4 其实是容量）
function readIntList(p, maxItems) {
  try {
    const size = listCount(p);
    if (size <= 0) return "[]";
    const items = p.add(0x10).readPointer();
    if (items.isNull()) return "[]";
    const n = Math.min(size, maxItems);
    const arr = [];
    for (let i = 0; i < n; i++) arr.push(items.add(0x20 + i * 4).readS32());   // ★+0x20：数组数据起点
    return "[" + arr.join(",") + (size > maxItems ? "…(" + size + ")" : "") + "]";
  } catch (e) { return "?"; }
}

function rdPointer(off, sub) {
  try {
    const p = g_inst.add(off).readPointer();
    if (p.isNull()) return "null";
    if (sub === "list") {
      const n = listCount(p);
      // 若是 List<int> 顺手展开（UsedUnitList / DungeonClearedAreaIdList）
      if (off === 0x58 || off === 0x98) return "List n=" + n + " " + readIntList(p, 12);
      return "List n=" + n;
    }
    if (sub === "dict") {
      let n = invokeGetCount(p);
      if (n < 0) { try { n = p.add(0x20).readS32(); } catch (e) { n = -1; } } // Dictionary.count 兜底
      return "Dict n=" + (n >= 0 ? n : "?");
    }
    return "obj@" + p;
  } catch (e) { return "?"; }
}

function buildDumpString() {
  if (!g_inst) return "";
  return FIELDS.map((f) =>
    f.t === "p" ? `${f.k}=${rdPointer(f.off, f.sub)}` : `${f.k}=${rdScalar(f.off, f.t)}`
  ).join("  ");
}
function dumpState() {
  if (!g_inst) { console.log("[probe] 等待 DungeonTempData 实例…（实例尚未捕获）"); return; }
  console.log("[probe] " + buildDumpString());
}

// ---- 实例获取 ----
// A) 静态字段路径
function tryStaticInstance(klass) {
  if (!g_il2cpp.get_static_field_data) return null;
  let k = klass;
  for (let d = 0; d < 8 && k && !k.isNull(); d++) {
    const nm = readName(k);
    if (nm && nm.indexOf("Singleton") >= 0) {
      let data;
      try { data = g_il2cpp.get_static_field_data(k); } catch (e) { data = null; }
      if (data && !data.isNull()) {
        const iter = Memory.alloc(Process.pointerSize);
        iter.writePointer(ptr(0));
        while (true) {
          const f = g_il2cpp.class_get_fields(k, iter);
          if (f.isNull()) break;
          const fn = g_il2cpp.field_get_name(f);
          if (!fn.isNull() && /instance/i.test(fn.readUtf8String())) {
            const off = g_il2cpp.field_get_offset(f).toNumber();
            try {
              const inst = data.add(off).readPointer();
              if (!inst.isNull() && objIsClass(inst, klass)) {
                return inst;
              }
            } catch (e) {}
          }
        }
      }
    }
    k = g_il2cpp.class_get_parent(k);
  }
  return null;
}

// B) runtime_invoke(get_Instance)
function tryInvokeInstance(klass) {
  if (!g_il2cpp.runtime_invoke) return null;
  // 找 get_Instance（在 Singleton<> 基类上）
  let k = klass, mi = null;
  for (let d = 0; d < 8 && k && !k.isNull() && !mi; d++) {
    const iter = Memory.alloc(Process.pointerSize);
    iter.writePointer(ptr(0));
    while (true) {
      const m = g_il2cpp.class_get_methods(k, iter);
      if (m.isNull()) break;
      const mn = g_il2cpp.method_get_name(m);
      if (!mn.isNull() && mn.readUtf8String() === "get_Instance") { mi = m; break; }
    }
    if (!mi) k = g_il2cpp.class_get_parent(k);
  }
  if (!mi) return null;
  try {
    if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
    const exc = Memory.alloc(8); exc.writePointer(ptr(0));
    const ret = g_il2cpp.runtime_invoke(mi, ptr(0), ptr(0), exc);
    if (!ret.isNull() && objIsClass(ret, klass)) {
      console.log("[probe] runtime_invoke(get_Instance) 命中实例 " + ret);
      return ret;
    }
  } catch (e) { console.log("[probe] runtime_invoke 失败: " + e); }
  return null;
}

// C) 钩 Init() / .ctor 抓 this
// 按方法名在 klass（含父类）中查找并取当前真实地址（ASLR 安全，绝不硬编码）
function luMethodPtrByName(klass, name) {
  if (!klass || klass.isNull()) return null;
  let c = klass, d = 0;
  while (c && !c.isNull() && d < 8) {
    const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while (true) {
      const m = g_il2cpp.class_get_methods(c, iter);
      if (m.isNull()) break;
      const mn = g_il2cpp.method_get_name(m);
      if (!mn.isNull() && mn.readUtf8String() === name) {
        const fp = methodPtr(m);
        if (fp && !fp.isNull()) return fp;
      }
    }
    c = g_il2cpp.class_get_parent(c); d++;
  }
  return null;
}

function hookCapture(klass) {
  // Init() 静态方法：onLeave 取返回值（按名字解析，避免硬编码 RVA 踩坏错误函数）
  try {
    const initPtr = luMethodPtrByName(klass, "Init");
    if (!initPtr) { console.log("[probe] 未找到 Init() 方法，跳过（依赖 hookLab 堆扫描兜底）"); }
    else {
      Interceptor.attach(initPtr, {
        onLeave(ret) {
          try {
            if (!g_inst && ret && !ret.isNull() && objIsClass(ret, klass)) {
              g_inst = ret;
              console.log("[probe] 通过 Init() 返回值捕获实例 " + ret);
              dumpState();
            }
          } catch (e) {}
        },
      });
      console.log("[probe] 已 hook Init() @ " + initPtr);
    }
  } catch (e) { console.log("[probe] hook Init() 失败: " + e); }

  // .ctor：a[0] 即 this
  try {
    const ctorPtr = luMethodPtrByName(klass, ".ctor");
    if (!ctorPtr) { console.log("[probe] 未找到 .ctor 方法，跳过（依赖 hookLab 堆扫描兜底）"); }
    else {
      Interceptor.attach(ctorPtr, {
        onEnter(a) {
          try {
            const self = safeArg(a, 0);
            if (!g_inst && self && !self.isNull() && objIsClass(self, klass)) {
              g_inst = self;
              console.log("[probe] 通过 .ctor(this) 捕获实例 " + self);
              dumpState();
            }
          } catch (e) {}
        },
      });
      console.log("[probe] 已 hook .ctor @ " + ctorPtr);
    }
  } catch (e) { console.log("[probe] hook .ctor 失败: " + e); }
}

// D) 手动 callInit（REPL 输入 callInit()）
function callInit() {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  try {
    if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
    const k = g_klass || findClass("LabyrinthTempData");
    if (!k || k.isNull()) { console.log("[probe] callInit() 未找到类"); return; }
    const fp = luMethodPtrByName(k, "Init");
    if (!fp) { console.log("[probe] callInit() 未找到 Init 方法"); return; }
    const fn = new NativeFunction(fp, "pointer", []);
    const ret = fn();
    if (!ret.isNull() && objIsClass(ret, k)) {
      g_inst = ret;
      console.log("[probe] callInit() 已捕获实例 " + ret);
      dumpState();
    } else {
      console.log("[probe] callInit() 返回非实例: " + ret);
    }
  } catch (e) { console.log("[probe] callInit() 异常: " + e); }
}
// 通用对象探查：打印某对象（指针 / 地址字符串 / NativePointer）的类名与全部字段（含父类）
// 列出某类的全部字段（名+偏移），用于定位真实字段偏移与判断类型（不依赖实例）
function lsClassFields(name){
  const k=findClass(name);
  if(!k||k.isNull()){ console.log("[ls] 未找到类: "+name); return; }
  console.log("══ [class fields] "+name+" @"+k);
  let cur=k;
  for(let d=0; d<14 && cur && !cur.isNull(); d++){
    const iter=Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while(true){
      const f=g_il2cpp.class_get_fields(cur,iter); if(f.isNull())break;
      const fn=g_il2cpp.field_get_name(f); if(fn.isNull())continue;
      const off=g_il2cpp.field_get_offset(f).toNumber();
      console.log("  +0x"+off.toString(16).padStart(3,"0")+" "+fn.readUtf8String());
    }
    cur=g_il2cpp.class_get_parent(cur);
  }
}
globalThis.lsClassFields = lsClassFields;
// 一次性打印地图相关三个类的字段布局
function lsMap(){ lsClassFields("LabyrinthTempData"); lsClassFields("LabyrinthSectorData"); lsClassFields("LabyrinthPanelData"); lsClassFields("LabyrinthMapInfo"); }
globalThis.lsMap = lsMap;

function inspect(target) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  let p;
  if (target && typeof target === "object" && typeof target.readPointer === "function") p = target;
  else { try { p = ptr(target); } catch (e) { console.log("[probe] inspect: 无法解析 " + target); return; } }
  if (!p || p.isNull()) { console.log("[probe] inspect: null"); return; }
  console.log("[probe] inspect " + p + "  class=" + klassNameOf(p));
  let cur = g_il2cpp.object_get_class(p);
  for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
    const iter = Memory.alloc(Process.pointerSize);
    iter.writePointer(ptr(0));
    while (true) {
      const f = g_il2cpp.class_get_fields(cur, iter);
      if (f.isNull()) break;
      const fn = g_il2cpp.field_get_name(f);
      const off = g_il2cpp.field_get_offset(f).toNumber();
      let ps = "?", i32 = "?";
      try { ps = p.add(off).readPointer().toString(); } catch (e) {}
      try { i32 = p.add(off).readS32().toString(); } catch (e) {}
      console.log("  +0x" + off.toString(16).padStart(3, "0") + " " +
        (fn.isNull() ? "?" : fn.readUtf8String()) + " : ptr=" + ps + " i32=" + i32);
    }
    cur = g_il2cpp.class_get_parent(cur);
  }
}

// 探查 DungeonTempData.DungeonBattle（0x70 字段）当前内容
function dumpBattle() {
  if (!g_inst) { console.log("[probe] 无实例"); return; }
  const p = g_inst.add(0x70).readPointer();
  if (p.isNull()) { console.log("[probe] DungeonBattle=null"); return; }
  inspect(p);
}

// 按名字模式搜索全部类（正则/子串，大小写不敏感），用于发现“已有角色/地图”所在类
function findClasses(pat) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  let re = null;
  try { re = new RegExp(pat, "i"); } catch (e) { re = null; }
  const key = String(pat).toLowerCase();
  const out = [];
  const domain = g_il2cpp.domain_get();
  const cnt = Memory.alloc(8);
  const asms = g_il2cpp.get_assemblies(domain, cnt);
  const nAsm = cnt.readU64().toNumber();
  for (let i = 0; i < nAsm; i++) {
    const asm = asms.add(i * Process.pointerSize).readPointer();
    const image = g_il2cpp.assembly_get_image(asm);
    if (image.isNull()) continue;
    const nCls = g_il2cpp.image_class_count(image);
    for (let j = 0; j < nCls; j++) {
      const klass = g_il2cpp.image_get_class(image, j);
      if (klass.isNull()) continue;
      const nm = g_il2cpp.class_get_name(klass);
      if (nm.isNull()) continue;
      const s = nm.readUtf8String();
      if ((re && re.test(s)) || (!re && s.toLowerCase().indexOf(key) >= 0)) out.push(s);
    }
  }
  console.log("[probe] 匹配类 " + out.length + " 个（显示前 300）:");
  out.slice(0, 300).forEach((n) => console.log("  " + n));
}

// 通用：从类（含整条父类链）的静态 Instance 字段取单例实例
// 不限定父类名必须含 "Singleton"：Instance 字段可能在任意基类或本类上
function getSingletonInstance(klass) {
  let k = klass;
  for (let d = 0; d < 12 && k && !k.isNull(); d++) {
    if (g_il2cpp.get_static_field_data) {
      let data;
      try { data = g_il2cpp.get_static_field_data(k); } catch (e) { data = null; }
      if (data && !data.isNull()) {
        const iter = Memory.alloc(Process.pointerSize);
        iter.writePointer(ptr(0));
        while (true) {
          const f = g_il2cpp.class_get_fields(k, iter);
          if (f.isNull()) break;
          const fn = g_il2cpp.field_get_name(f);
          if (!fn.isNull() && /instance/i.test(fn.readUtf8String())) {
            const off = g_il2cpp.field_get_offset(f).toNumber();
            try {
              const inst = data.add(off).readPointer();
              if (!inst.isNull() && objIsClass(inst, klass)) return inst;
            } catch (e) {}
          }
        }
      }
    }
    k = g_il2cpp.class_get_parent(k);
  }
  return null;
}

// 按名找类 → 取单例实例 → 展开字段
function findInstance(name) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const klass = findClass(name);
  if (!klass || klass.isNull()) { console.log("[probe] 未找到类 " + name); return; }
  const inst = getSingletonInstance(klass);
  if (!inst || inst.isNull()) { console.log("[probe] " + name + " 无静态实例（可能非单例）"); return; }
  console.log("[probe] " + name + " 实例 " + inst);
  inspect(inst);
}

// 只列类的字段名+偏移（含父类），不取实例，适合快速侦察结构
function fieldsOf(name) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const klass = findClass(name);
  if (!klass || klass.isNull()) { console.log("[probe] 未找到类 " + name); return; }
  console.log("[probe] " + name + " 字段（含父类）:");
  let cur = klass;
  for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
    const iter = Memory.alloc(Process.pointerSize);
    iter.writePointer(ptr(0));
    while (true) {
      const f = g_il2cpp.class_get_fields(cur, iter);
      if (f.isNull()) break;
      const fn = g_il2cpp.field_get_name(f);
      const off = g_il2cpp.field_get_offset(f).toNumber();
      console.log("  +0x" + off.toString(16).padStart(3, "0") + " " + (fn.isNull() ? "?" : fn.readUtf8String()));
    }
    cur = g_il2cpp.class_get_parent(cur);
  }
}

// 列出类的方法名（含父类），用于找访问器/单例入口（如 GetXxx / Instance）
function methodsOf(name) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const klass = findClass(name);
  if (!klass || klass.isNull()) { console.log("[probe] 未找到类 " + name); return; }
  console.log("[probe] " + name + " 方法（含父类）:");
  let cur = klass;
  for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
    const iter = Memory.alloc(Process.pointerSize);
    iter.writePointer(ptr(0));
    while (true) {
      const m = g_il2cpp.class_get_methods(cur, iter);
      if (m.isNull()) break;
      const mn = g_il2cpp.method_get_name(m);
      let s = (mn.isNull() ? "?" : mn.readUtf8String());
      try { if (g_il2cpp.method_is_generic(m)) s += " <generic>"; } catch (e) {}
      console.log("  " + s);
    }
    cur = g_il2cpp.class_get_parent(cur);
  }
}

// ---- 通用方法调用 + 集合枚举 ----
function dumpFields(obj) {
  if (!g_il2cpp) { console.log("[dump] il2cpp 未就绪"); return; }
  const o = ptr(obj);
  if (!ptrOk(o)) { console.log("[dump] 无效指针 " + o); return; }
  console.log("[dump] " + o + " (" + klassNameOf(o) + "):");
  let c = g_il2cpp.object_get_class(o), d = 0;
  while (c && !c.isNull() && d < 10) {
    const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while (true) {
      const f = g_il2cpp.class_get_fields(c, iter);
      if (f.isNull()) break;
      const fn = g_il2cpp.field_get_name(f);
      if (fn.isNull()) continue;
      const off = g_il2cpp.field_get_offset(f).toNumber();
      let v = "?";
      try {
        const p = o.add(off);
        try { const r = p.readPointer(); v = "ptr=" + r + "(" + klassNameOf(r) + ")"; }
        catch (e) { try { v = "i32=" + p.readS32(); } catch (e2) { try { v = "i64=" + p.readS64(); } catch (e3) {} } }
      } catch (e) {}
      console.log("  [" + off.toString(16) + "] " + fn.readUtf8String() + " = " + v);
    }
    c = g_il2cpp.class_get_parent(c); d++;
  }
}
globalThis.dumpFields = dumpFields;
function declaringClassName(m) {
  if (!g_il2cpp.method_get_class) return "";
  try { return g_il2cpp.class_get_name(g_il2cpp.method_get_class(m)).readUtf8String() || ""; } catch (e) { return ""; }
}
function isGeneratedMethod(m, s) {
  // 编译器生成的方法（lambda 等）：方法名含 <> / b__，或声明类含 < / DisplayClass / c__
  if (s.indexOf('<') >= 0 || s.indexOf('>') >= 0 || s.indexOf('b__') >= 0) return true;
  const dc = declaringClassName(m);
  if (dc && (dc.indexOf('<') >= 0 || dc.indexOf('DisplayClass') >= 0 || dc.indexOf('c__') >= 0)) return true;
  return false;
}
function findMethodLike(klass, sub) {
  let cur = klass, exact = null, best = null, bestName = "";
  for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
    const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while (true) {
      const m = g_il2cpp.class_get_methods(cur, iter);
      if (m.isNull()) break;
      const mn = g_il2cpp.method_get_name(m);
      if (mn.isNull()) continue;
      const s = mn.readUtf8String();
      if (isGeneratedMethod(m, s)) continue;             // 跳过 lambda / 编译器生成方法
      if (s === sub) { exact = m; break; }              // 精确名优先
      if (s.indexOf(sub) >= 0 && !best) { best = m; bestName = s; }
    }
    if (exact) break;
    cur = g_il2cpp.class_get_parent(cur);
  }
  if (exact) return { m: exact, name: sub };
  return best ? { m: best, name: bestName } : null;
}
// 诊断：列出某类的全部方法（可按名字过滤），并显示声明类，确认 findMethodLike 是否选错
function listMethods(klassPtr, filter) {
  console.log("[listMethods] " + klassNameOf(ptr(klassPtr)) + (filter ? ("  过滤='" + filter + "'") : ""));
  const k = ptr(klassPtr);
  let cur = k;
  for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
    const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while (true) {
      const m = g_il2cpp.class_get_methods(cur, iter);
      if (m.isNull()) break;
      const mn = g_il2cpp.method_get_name(m);
      if (mn.isNull()) continue;
      const s = mn.readUtf8String();
      let dcName = "?";
      try { dcName = g_il2cpp.class_get_name(g_il2cpp.method_get_class(m)).readUtf8String(); } catch (e) {}
      if (!filter || s.indexOf(filter) >= 0) {
        console.log("  " + (isGeneratedMethod(m, s) ? "[gen] " : "      ") + s + "   <- decl:" + dcName);
      }
    }
    cur = g_il2cpp.class_get_parent(cur);
  }
}
globalThis.listMethods = listMethods;
// 不过滤"声明类含 <"的查找（用于取泛型基类单例的 get_Instance 等；findMethodLike 会误跳过这类方法）
function findMethodAny(klass, sub) {
  let cur = klass;
  for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
    const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while (true) {
      const m = g_il2cpp.class_get_methods(cur, iter);
      if (m.isNull()) break;
      const mn = g_il2cpp.method_get_name(m);
      if (mn.isNull()) continue;
      const s = mn.readUtf8String();
      if (s === sub) return m;
    }
    cur = g_il2cpp.class_get_parent(cur);
  }
  return null;
}
// 取 ApiManager 单例实例：ManagerSingleton<ApiManager>.get_Instance()（静态方法，无参）
function getApiMgr() {
  const k = findClass("ApiManager");
  if (!k || k.isNull()) { console.log("[getApiMgr] 未找到 ApiManager 类"); return null; }
  const m = findMethodAny(k, "get_Instance") || findMethodAny(k, "GetInstance");
  if (!m) { console.log("[getApiMgr] 未找到 get_Instance / GetInstance"); return null; }
  if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  const params = Memory.alloc(8); params.writePointer(ptr(0)); // 静态方法无参数
  const r = g_il2cpp.runtime_invoke(m, ptr(0), params, ex);
  if (!ex.readPointer().isNull()) { console.log("[getApiMgr] get_Instance 异常: " + ex.readPointer()); return null; }
  if (!r || r.isNull()) { console.log("[getApiMgr] get_Instance 返回 null"); return null; }
  try {
    const rk = g_il2cpp.object_get_class(r);
    const rn = g_il2cpp.class_get_name(rk).readUtf8String();
    if (rn !== "ApiManager") { console.log("[getApiMgr] 返回对象类型异常: " + rn + " (非 ApiManager)"); return null; }
  } catch (e) {}
  return r;
}
globalThis.getApiMgr = getApiMgr;
function callMethod(obj, name, argPtr) {
  if (!g_il2cpp || !g_il2cpp.runtime_invoke) return null;
  const k = g_il2cpp.object_get_class(obj);
  const r = findMethodLike(k, name);
  if (!r) return null;
  if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  return g_il2cpp.runtime_invoke(r.m, obj, argPtr ? argPtr : ptr(0), ex);
}
// 通用枚举：List / Dictionary / HashSet 等 IEnumerable 统一展开（类型无关，走枚举器）
function dumpEnum(pt) {
  if (!g_il2cpp || !g_il2cpp.runtime_invoke) { console.log("[probe] 需要 runtime_invoke"); return; }
  const obj = ptr(pt);
  let n = invokeGetCount(obj);
  if (n < 0) n = 512;
  const en = callMethod(obj, "GetEnumerator");
  if (!en || en.isNull()) { console.log("[probe] 无 GetEnumerator（可能不是集合）"); return; }
  console.log("[probe] 枚举 n≈" + n + "（类 " + klassNameOf(obj) + "）");
  for (let i = 0; i < n; i++) {
    callMethod(en, "MoveNext");
    const cur = callMethod(en, "get_Current");
    if (!cur || cur.isNull()) { console.log("  [" + i + "] null"); continue; }
    const cn = klassNameOf(cur);
    let extra = "";
    if (cn && cn.indexOf("KeyValuePair") >= 0) {
      const kk = g_il2cpp.object_get_class(cur);
      let keyOff = -1, valOff = -1, c2 = kk;
      for (let d = 0; d < 4 && c2 && !c2.isNull(); d++) {
        const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
        while (true) {
          const f = g_il2cpp.class_get_fields(c2, iter);
          if (f.isNull()) break;
          const fn = g_il2cpp.field_get_name(f); if (fn.isNull()) continue;
          const nm = fn.readUtf8String(); const off = g_il2cpp.field_get_offset(f).toNumber();
          if (nm === "key") keyOff = off; else if (nm === "value") valOff = off;
        }
        c2 = g_il2cpp.class_get_parent(c2);
      }
      if (keyOff >= 0) { try { const kv = cur.add(keyOff); extra += " key=int=" + kv.readS32() + " ptr=" + kv.readPointer() + "(" + klassNameOf(kv.readPointer()) + ")"; } catch (e) {} }
      if (valOff >= 0) { try { const vv = cur.add(valOff); extra += " val=int=" + vv.readS32() + " ptr=" + vv.readPointer() + "(" + klassNameOf(vv.readPointer()) + ")"; } catch (e) {} }
    }
    console.log("  [" + i + "] " + cur + " (" + cn + ")" + extra);
  }
}

// 取方法原生地址：本构建未导出 il2cpp_method_get_function_pointer，
// 直接读 MethodInfo 结构体首字段 methodPointer（现代 il2cpp 通用布局）。
// 若该值不在 libil2cpp.so 内，则视为相对偏移（某些构建 Il2CppMethodPointer 为相对指针）。
function methodPtr(m) {
  try {
    const raw = m.readPointer();
    const mod = Process.findModuleByName("libil2cpp.so");
    if (mod && raw.compare(mod.base) >= 0 && raw.compare(mod.base.add(mod.size)) < 0) return raw;
    if (mod) {
      const rel = raw.toInt32();
      const abs = mod.base.add(rel);
      if (abs.compare(mod.base) >= 0 && abs.compare(mod.base.add(mod.size)) < 0) return abs;
    }
    return raw;
  } catch (e) { return ptr(0); }
}

// 钩住某类的 .ctor，对象被 new 出来时抓 this 存进 g_new[类名]（无需它是单例）
function hookNew(name) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const klass = findClass(name);
  if (!klass || klass.isNull()) { console.log("[probe] 未找到类 " + name); return; }
  const iter = Memory.alloc(Process.pointerSize);
  let ctor = null;
  iter.writePointer(ptr(0));
  while (true) {
    const m = g_il2cpp.class_get_methods(klass, iter);
    if (m.isNull()) break;
    const mn = g_il2cpp.method_get_name(m);
    if (!mn.isNull() && mn.readUtf8String() === ".ctor") { ctor = m; break; }
  }
  if (!ctor) { console.log("[probe] " + name + " 无 .ctor"); return; }
  const fp = methodPtr(ctor);
  if (fp.isNull()) { console.log("[probe] " + name + " .ctor 指针为空"); return; }
  Interceptor.attach(fp, {
    onEnter(args) {
      const self = safeArg(args, 0);
      g_new[name] = self;
      console.log("[probe] 新建 " + name + " @ " + self);
    }
  });
  console.log("[probe] 已 hook " + name + " .ctor @ " + fp);
}

// 钩住任意方法：实例方法 args[0]=this，静态方法 args[0] 起为参数；存最近一次参数
function hookMethod(className, methodName) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const klass = findClass(className);
  if (!klass || klass.isNull()) { console.log("[probe] 未找到类 " + className); return; }
  const iter = Memory.alloc(Process.pointerSize);
  let m = null;
  iter.writePointer(ptr(0));
  while (true) {
    const mm = g_il2cpp.class_get_methods(klass, iter);
    if (mm.isNull()) break;
    const mn = g_il2cpp.method_get_name(mm);
    if (!mn.isNull() && mn.readUtf8String() === methodName) { m = mm; break; }
  }
  if (!m) { console.log("[probe] " + className + "." + methodName + " 未找到"); return; }
  const fp = methodPtr(m);
  if (fp.isNull()) { console.log("[probe] " + className + "." + methodName + " 指针为空"); return; }
  const key = className + "." + methodName;
  Interceptor.attach(fp, {
    onEnter(args) {
      const snap = [];
      let s = "[probe] 调用 " + key;
      let n = 12;
      try { const L = args.length | 0; if (L >= 0 && L < n) n = L; } catch (e) {}
      for (let i = 0; i < n; i++) {
        let p;
        try { p = ptr(args[i]); } catch (e) { break; }
        snap.push(p);
        let cn = "?";
        try { cn = klassNameOf(p); } catch (e) {}
        s += "  arg" + i + "=" + p + "(" + cn + ")";
      }
      g_args[key] = snap;
      for (const p of snap) {
        try { if (klassNameOf(p) === "LabyrinthTempData") g_lab = p; } catch (e) {}
      }
      console.log(s);
    }
  });
  console.log("[probe] 已 hook " + key + " @ " + fp);
}

// ===== 迷宫 UI 驱动（目标：不改动内存，改为调用游戏自身的“点击节点/选择移动”handler）=====
// 注意：hookMoves / labCall / hookMovesAll 已移除——它们是“找操作”阶段引入的实验代码，
// 会挂大量 inline hook（本游戏有反篡改，且会刷屏）。当前脚本刻意保持与读地图/角色名时
// 一致的只读稳定形态。后续若要做 UI 驱动，将改用：按名字枚举方法 + NativeFunction 直接调用
// （全程零 inline hook），不破坏此稳定状态。
let g_lastHook = {};
// 安全读取 Interceptor 参数：部分方法 0 参数，直接 args[i] 会抛 "invalid array index"，必须包 try
function safeArg(a,i){ try{ return ptr(a[i]); }catch(e){ return null; } }


// 一次性读出本局已持有角色 UnitId（替代视觉识别“我有哪些角色”）
// addr 可传 LabyrinthTempData 实例地址；不传则自动定位（g_lab / hookNew / 静态单例）
// ===== 黎明界角色名解析（复用 acqIds 的 MasterData._UnitName 路径；按字段名定位，兼容偏移差异）=====
function luFindFieldPtr(obj, name){
  if(!ptrOk(obj)) return null;
  let c=g_il2cpp.object_get_class(obj), d=0;
  while(c && !c.isNull() && d<6){
    const iter=Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while(true){
      const f=g_il2cpp.class_get_fields(c, iter); if(f.isNull()) break;
      const fn=g_il2cpp.field_get_name(f); if(fn.isNull()) continue;
      if(fn.readUtf8String()===name){
        const off=g_il2cpp.field_get_offset(f).toNumber();
        try{ const p=obj.add(off).readPointer(); return ptrOk(p)?p:null; }catch(e){ return null; }
      }
    }
    c=g_il2cpp.class_get_parent(c); d++;
  }
  return null;
}
function luUnitParamInfoOne(o){
  try{
    if(!ptrOk(o)) return null;
    const md=luFindFieldSub(o,"masterdata")||luFindFieldPtr(o,"MasterData")||luFindFieldPtr(o,"_MasterData");
    if(!md) return null;
    let tmpl=null;
    const g=callIntGetter(md,"get_UnitId");
    if(g && g.ok) tmpl=g.v; else tmpl=readIdField(md,"UnitId");
    const np=luFindFieldSub(md,"unitname")||luFindFieldPtr(md,"_UnitName")||luFindFieldPtr(md,"UnitName");
    let name="?";
    if(np){
      const cn=klassNameOf(np);
      if(cn==="String"||cn==="System.String") name=readStr(np)||"?";
      else { const s=callMethod(np,"ToString"); name=(s&&!s.isNull())?(readStr(s)||"(空)"):"(解密失败:"+cn+")"; }
    }
    if(tmpl==null && name==="?") return null;
    return {tmpl, name};
  }catch(e){ return null; }
}
// 容错：直接解析失败则尝试 o 的某个指针字段（一层间接包装）
function luUnitParamInfo(up){
  if(!ptrOk(up)) return null;
  let info=luUnitParamInfoOne(up);
  if(info) return info;
  let c=g_il2cpp.object_get_class(up), d=0;
  while(c && !c.isNull() && d<6){
    const iter=Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while(true){
      const f=g_il2cpp.class_get_fields(c, iter); if(f.isNull()) break;
      const fn=g_il2cpp.field_get_name(f); if(fn.isNull()) continue;
      const off=g_il2cpp.field_get_offset(f).toNumber();
      if(off<0x8||off>0x400) continue;
      try{ const p=up.add(off).readPointer(); if(ptrOk(p)){ const i2=luUnitParamInfoOne(p); if(i2) return i2; } }catch(e){}
    }
    c=g_il2cpp.class_get_parent(c); d++;
  }
  return null;
}
// 从 LabyrinthTempData.UnitParameterDictionary(+0x30) 建 {模板id:名字} 映射
function luBuildNameMap(lab){
  const map={};
  const dict=lab.add(0x30).readPointer();
  if(!ptrOk(dict)) return map;
  const rows=enumDict(dict);
  for(const r of rows){
    const info=luUnitParamInfo(r.val);
    if(info && info.tmpl!=null) map[info.tmpl]=info.name;
  }
  return map;
}

// =====（续）全局 Master 表兜底：UnitParameterDictionary 未填充时，按模板id 从 Master 类实例解析名字 =====
function _hasFieldLike(klass, sub){
  let c=klass, d=0;
  while(c && !c.isNull() && d<6){
    const iter=Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while(true){
      const f=g_il2cpp.class_get_fields(c, iter); if(f.isNull()) break;
      const fn=g_il2cpp.field_get_name(f); if(!fn.isNull() && fn.readUtf8String().toLowerCase().includes(sub)) return true;
    }
    c=g_il2cpp.class_get_parent(c); d++;
  }
  return false;
}
function _hasMethodLike(klass, sub){
  let c=klass, d=0;
  while(c && !c.isNull() && d<6){
    const iter=Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while(true){
      const m=g_il2cpp.class_get_methods(c, iter); if(m.isNull()) break;
      const mn=g_il2cpp.method_get_name(m); if(!mn.isNull() && mn.readUtf8String().toLowerCase().includes(sub)) return true;
    }
    c=g_il2cpp.class_get_parent(c); d++;
  }
  return false;
}
// 按字段名子串定位字段并返回指针值（容错命名差异：_UnitName / unitName / <UnitName>k__BackingField 等）
function luFindFieldSub(obj, sub){
  if(!ptrOk(obj)) return null;
  let c=g_il2cpp.object_get_class(obj), d=0;
  while(c && !c.isNull() && d<6){
    const iter=Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while(true){
      const f=g_il2cpp.class_get_fields(c, iter); if(f.isNull()) break;
      const fn=g_il2cpp.field_get_name(f);
      if(!fn.isNull() && fn.readUtf8String().toLowerCase().includes(sub)){
        const off=g_il2cpp.field_get_offset(f).toNumber();
        try{ const p=obj.add(off).readPointer(); return ptrOk(p)?p:null; }catch(e){ return null; }
      }
    }
    c=g_il2cpp.class_get_parent(c); d++;
  }
  return null;
}
function score(n){ let s=0; if(/unit/i.test(n))s+=2; if(/master/i.test(n))s+=2; if(/data/i.test(n))s+=1; if(/info|param/i.test(n))s+=1; return s; }
let g_masterCands=null;
function luFindMasterCandidates(){
  if(g_masterCands) return g_masterCands;
  const names=[];
  if(g_il2cpp){
    const domain=g_il2cpp.domain_get();
    const cnt=Memory.alloc(8);
    const asms=g_il2cpp.get_assemblies(domain,cnt);
    const nAsm=cnt.readU64().toNumber();
    for(let i=0;i<nAsm;i++){
      const asm=asms.add(i*Process.pointerSize).readPointer();
      const image=g_il2cpp.assembly_get_image(asm);
      if(image.isNull()) continue;
      const nCls=g_il2cpp.image_class_count(image);
      for(let j=0;j<nCls;j++){
        const klass=g_il2cpp.image_get_class(image,j);
        if(klass.isNull()) continue;
        const nm=g_il2cpp.class_get_name(klass);
        if(nm.isNull()) continue;
        const s=nm.readUtf8String();
        // 放宽：命中 unit/master/chara/hero/player/data/info/param 任一即可
        if(/unit|master|chara|hero|player|data|info|param/i.test(s)) names.push(s);
      }
    }
  }
  const cands=[];
  for(const n of names){
    const k=findClass(n);
    if(!k||k.isNull()) continue;
    // 必须有"名称"字段 且 有"id"相关字段/方法（容忍命名差异）
    if(!_hasFieldLike(k,"name")) continue;
    if(!(_hasFieldLike(k,"id")||_hasMethodLike(k,"id"))) continue;
    cands.push({klass:k, name:n});
  }
  cands.sort((a,b)=>score(b.name)-score(a.name));
  g_masterCands=cands;
  console.log("[probe] 候选 Master 类 "+cands.length+" 个: "+(cands.map(c=>c.name).join(", ")||"(无)"));
  return cands;
}
// 读 Master 行实例的模板id：优先明文 int，否则按 ObscuredInt(hidden^key) 解密
function luReadUnitId(o){
  const p=luFindFieldSub(o,"unitid")||luFindFieldPtr(o,"_UnitId")||luFindFieldPtr(o,"UnitId");
  if(!p) return null;
  let v=p.readS32();
  if(v>=10000&&v<=99999999) return v;
  try{ const k=p.add(4).readS32(); const dec=(v^k)|0; if(dec>=10000&&dec<=99999999) return dec; }catch(e){}
  return null;
}
function luScanMasterInstances(klass, wanted){
  const map={}; let seen=0;
  let h=klass.toString(16).padStart(16,'0');
  let pat=[]; for(let i=0;i<8;i++) pat.push(h.substr((7-i)*2,2)); pat=pat.join(' ');
  const ranges=Process.enumerateRanges('r--');
  for(const r of ranges){
    if(r.file||r.size<0x10000) continue;
    try{
      const ms=Memory.scanSync(r.base,r.size,pat);
      for(const m of ms){
        const addr=m.address;
        try{ if(!objIsClass(addr,klass)) continue; }catch(e){ continue; }
        seen++;
        const tmpl=luReadUnitId(addr);
        if(tmpl==null||!(tmpl in wanted)) continue;
        const np=luFindFieldSub(addr,"unitname")||luFindFieldPtr(addr,"_UnitName")||luFindFieldPtr(addr,"UnitName");
        if(!np) continue;
        let name="?";
        const cn=klassNameOf(np);
        if(cn==="String"||cn==="System.String") name=readStr(np)||"?";
        else { const s=callMethod(np,"ToString"); name=(s&&!s.isNull())?(readStr(s)||"(空)"):"(解密失败:"+cn+")"; }
        map[tmpl]=name;
        if(Object.keys(map).length>=Object.keys(wanted).length) return {map, seen};
      }
    }catch(e){}
  }
  return {map, seen};
}
// 字段读法失败（如 _UnitId 是加密 getter）时的兜底：逐实例调 get_UnitId()
function luScanMasterInstancesGetter(klass, wanted){
  const map={};
  let h=klass.toString(16).padStart(16,'0');
  let pat=[]; for(let i=0;i<8;i++) pat.push(h.substr((7-i)*2,2)); pat=pat.join(' ');
  const ranges=Process.enumerateRanges('r--');
  for(const r of ranges){
    if(r.file||r.size<0x10000) continue;
    try{
      const ms=Memory.scanSync(r.base,r.size,pat);
      for(const m of ms){
        const addr=m.address;
        try{ if(!objIsClass(addr,klass)) continue; }catch(e){ continue; }
        const g=callIntGetter(addr,"get_UnitId");
        let tmpl=null; if(g&&g.ok) tmpl=g.v; else tmpl=readIdField(addr,"UnitId");
        if(tmpl==null||!(tmpl in wanted)) continue;
        const np=luFindFieldSub(addr,"unitname")||luFindFieldPtr(addr,"_UnitName")||luFindFieldPtr(addr,"UnitName");
        if(!np) continue;
        let name="?";
        const cn=klassNameOf(np);
        if(cn==="String"||cn==="System.String") name=readStr(np)||"?";
        else { const s=callMethod(np,"ToString"); name=(s&&!s.isNull())?(readStr(s)||"(空)"):"(解密失败:"+cn+")"; }
        map[tmpl]=name;
      }
    }catch(e){}
  }
  return map;
}
// 统一入口：先试 UnitParameterDictionary，缺失再退化为 Master 表
function luResolveNames(lab, ids){
  const wanted={}; ids.forEach(id=>{ if(id>=0) wanted[id]=true; });
  const result={};
  const dmap=luBuildNameMap(lab);
  for(const id in dmap){ if(id in wanted){ result[id]=dmap[id]; delete wanted[id]; } }
  if(Object.keys(wanted).length===0) return result;
  const cands=luFindMasterCandidates();
  for(const c of cands){
    const {map, seen}=luScanMasterInstances(c.klass, wanted);
    for(const id in map){ result[id]=map[id]; delete wanted[id]; }
    if(Object.keys(wanted).length===0) return result;
    if(seen>0 && Object.keys(map).length===0){   // 该类有实例但未命中 → 字段可能是加密 getter，换 get_UnitId 再扫
      const m2=luScanMasterInstancesGetter(c.klass, wanted);
      for(const id in m2){ result[id]=m2[id]; delete wanted[id]; }
      if(Object.keys(wanted).length===0) return result;
    }
  }
  return result;
}

function unitIds(addr) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  let lab = addr ? ptr(addr) : null;
  if (!lab || lab.isNull()) {
    if (g_lab && !g_lab.isNull()) lab = g_lab;
    else if (g_new["LabyrinthTempData"] && !g_new["LabyrinthTempData"].isNull()) lab = g_new["LabyrinthTempData"];
    else { const s = findLab(); if (s && !s.isNull()) lab = s; }
  }
  if (!lab || lab.isNull()) { console.log("[probe] 未定位 LabyrinthTempData；请传入地址，或先 hookNew(\"LabyrinthTempData\") 后重进黎明界"); return; }
  g_lab = lab;
  console.log("[probe] LabyrinthTempData=" + lab);
  const set = lab.add(0x28).readPointer();      // OwnUnitInfoSet (HashSet<LabyrinthUnitType>)
  if (set.isNull()) { console.log("[probe] OwnUnitInfoSet 空"); return; }
  const entries = set.add(0x18).readPointer();   // _entries
  if (entries.isNull()) { console.log("[probe] _entries 空"); return; }
  const cap = entries.add(0x18).readS32();
  const ids = [];
  for (let i = 0; i < cap; i++) {
    const slot = entries.add(0x20 + i * 16);
    let hc = -2; try { hc = slot.readS32(); } catch (e) {}
    if (hc === -1) continue;
    const v = slot.add(8).readPointer();         // LabyrinthUnitType
    if (v.isNull()) continue;
    let uid = -1; try { uid = v.add(0x10).readS32(); } catch (e) {}  // UnitId @+0x10 (明文模板id)
    if (uid >= 0) ids.push(uid);
  }
  console.log("[probe] 已有角色 模板id (n=" + ids.length + "):");
  const nameMap = luResolveNames(lab, ids);
  for (const uid of ids) {
    const name = (uid in nameMap) ? nameMap[uid] : "(名字未解析)";
    console.log("    " + uid + "  " + name);
  }
}

// 读 il2cpp 托管字符串（Il2CppString：头16B + int32 len@0x10 + UTF-16 chars@0x14）
function readStr(p) {
  try {
    if (!p || p.isNull()) return null;
    const cn = klassNameOf(p);
    if (cn !== "String" && cn !== "System.String") return "(非字符串:" + cn + ")";
    const len = p.add(0x10).readS32();
    if (len < 0 || len > 65536) return "(len=" + len + ")";
    return p.add(0x14).readUtf16String(len);
  } catch (e) { return "(err:" + e + ")"; }
}

// 读一个字段值：可能是内联 int，也可能是引用(装箱int / ObscuredInt)，后者需解引用/解密。
function readNumField(obj, off) {
  try {
    if (!obj || obj.isNull()) return null;
    const rp = obj.add(off).readPointer();
    if (!rp.isNull() && rp.compare(ptr(0x10000)) > 0 && (rp.toInt32() & 7) === 0) {
      const cn = klassNameOf(rp);
      if (cn === "Int32" || cn === "System.Int32") return rp.add(0x10).readS32();
      if (cn === "Int64" || cn === "System.Int64") return rp.add(0x10).readS64();
      if (cn.indexOf("Obscured") >= 0) { const s = callMethod(rp, "ToString"); if (s && !s.isNull()) { const t = readStr(s); if (t) { const v = parseInt(t, 10); if (!isNaN(v)) return v; } } }
      if (cn === "String" || cn === "System.String") { const t = readStr(rp); if (t) { const v = parseInt(t, 10); if (!isNaN(v)) return v; } }
    }
    return obj.add(off).readS32();
  } catch (e) { return "(err:" + e + ")"; }
}
// 按字段名子串在类层级里定位字段并读数字（用于 _UnitId 等）
function readNumFieldByName(obj, sub) {
  try {
    if (!obj || obj.isNull()) return null;
    const k = g_il2cpp.object_get_class(obj);
    let cur = k;
    for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
      const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
      while (true) {
        const f = g_il2cpp.class_get_fields(cur, iter);
        if (f.isNull()) break;
        const fn = g_il2cpp.field_get_name(f); if (fn.isNull()) continue;
        const nm = fn.readUtf8String();
        if (nm && nm.indexOf(sub) >= 0) {
          const off = g_il2cpp.field_get_offset(f).toNumber();
          return readNumField(obj, off);
        }
      }
      cur = g_il2cpp.class_get_parent(cur);
    }
  } catch (e) {}
  return null;
}
// 调属性 getter（如 get_Id / get_UnitId）：返回 {ok, v, cn}。
// 若返回 Int32/Int64 直接取数；若返回 ObscuredInt(装箱结构体) 则对其两 int 异或解密。
function callIntGetter(obj, name) {
  try {
    const r = callMethod(obj, name);
    if (!r || r.isNull()) return null;
    const cn = klassNameOf(r);
    if (cn === "Int32" || cn === "System.Int32") return { ok: true, v: r.add(0x10).readS32(), cn };
    if (cn === "Int64" || cn === "System.Int64") return { ok: true, v: r.add(0x10).readS64(), cn };
    if (cn.indexOf("Obscured") >= 0) {
      const a = r.add(0x10).readS32(), b = r.add(0x14).readS32();
      return { ok: true, v: a ^ b, cn };
    }
    return { ok: false, v: null, cn };
  } catch (e) { return { ok: false, v: null, cn: "(err:" + e + ")" }; }
}
// 退回方案：按字段名定位 ObscuredInt 字段，读两个 int 异或（启发式诊断）
function readIdField(obj, sub) {
  try {
    if (!obj || obj.isNull()) return "(无对象)";
    const k = g_il2cpp.object_get_class(obj);
    let cur = k;
    for (let d = 0; d < 12 && cur && !cur.isNull(); d++) {
      const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
      while (true) {
        const f = g_il2cpp.class_get_fields(cur, iter);
        if (f.isNull()) break;
        const fn = g_il2cpp.field_get_name(f); if (fn.isNull()) continue;
        const nm = fn.readUtf8String();
        if (nm && nm.indexOf(sub) >= 0) {
          const off = g_il2cpp.field_get_offset(f).toNumber();
          const a = obj.add(off).readS32(), b = obj.add(off + 4).readS32();
          return "(字段@0x" + off.toString(16) + " a=" + a + " b=" + b + " XOR=" + (a ^ b) + ")";
        }
      }
      cur = g_il2cpp.class_get_parent(cur);
    }
  } catch (e) { return "(err:" + e + ")"; }
  return "(无" + sub + "字段)";
}

// 读出本节点三选一刚获取的角色（UnitAcquisitionDataList）：名字 + 全局实例 id
function acqIds(addr) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  let lab = addr ? ptr(addr) : null;
  if (!lab || lab.isNull()) {
    if (g_lab && !g_lab.isNull()) lab = g_lab;
    else if (g_new["LabyrinthTempData"] && !g_new["LabyrinthTempData"].isNull()) lab = g_new["LabyrinthTempData"];
    else { const s = findLab(); if (s && !s.isNull()) lab = s; }
  }
  if (!lab || lab.isNull()) { console.log("[probe] 未定位 LabyrinthTempData"); return; }
  g_lab = lab;
  const list = lab.add(0x180).readPointer();
  if (list.isNull()) { console.log("[probe] UnitAcquisitionDataList 空"); return; }
  let n = -1;
  try {
    const k = g_il2cpp.object_get_class(list);
    let cur = k, cm = null;
    for (let d = 0; d < 8 && cur && !cur.isNull() && !cm; d++) {
      const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
      while (true) {
        const m = g_il2cpp.class_get_methods(cur, iter);
        if (m.isNull()) break;
        const mn = g_il2cpp.method_get_name(m);
        if (!mn.isNull() && mn.readUtf8String() === "get_Count") { cm = m; break; }
      }
      if (!cm) cur = g_il2cpp.class_get_parent(cur);
    }
    if (cm) {
      if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      const r = g_il2cpp.runtime_invoke(cm, list, ptr(0), ex);
      if (!r.isNull()) n = r.add(0x10).readS32();
    }
  } catch (e) {}
  if (n < 0) { try { n = list.add(0x18).readS32(); } catch (e) {} }
  console.log("[probe] UnitAcquisitionDataList n=" + n);
  const items = list.add(0x10).readPointer();
  if (items.isNull()) return;
  for (let i = 0; i < n; i++) {
    const elem = items.add(0x20 + i * 8).readPointer();
    if (elem.isNull()) continue;
    const up = elem.add(0x10).readPointer();           // UnitParam
    if (up.isNull()) { console.log("  [" + i + "] UnitParam=null"); continue; }
    const ud = up.add(0x10).readPointer();             // UniqueData (UnitData)
    let uid = "(无)";
    if (!ud.isNull()) {
      const g = callIntGetter(ud, "get_Id");
      if (g && g.ok) uid = "" + g.v + (g.cn.indexOf("Obscured") >= 0 ? "[XOR解密]" : "");
      else uid = readIdField(ud, "Id");
    }
    const md = up.add(0x30).readPointer();             // MasterData (静态定义类, 含 _UnitName / _UnitId)
    let tmpl = "(无)";
    if (!md.isNull()) {
      const g = callIntGetter(md, "get_UnitId");
      if (g && g.ok) tmpl = "" + g.v + (g.cn.indexOf("Obscured") >= 0 ? "[XOR解密]" : "");
      else tmpl = readIdField(md, "UnitId");
    }
    let name = "?";
    try {
      if (!md.isNull()) {
        const np = md.add(0x28).readPointer();          // _UnitName : ObscuredString
        if (!np.isNull()) {
          const cn = klassNameOf(np);
          if (cn === "String" || cn === "System.String") name = readStr(np) || "?";
          else { const s = callMethod(np, "ToString"); name = (s && !s.isNull()) ? (readStr(s) || "(空)") : "(解密失败:" + cn + ")"; }
        }
      }
    } catch (e) { name = "(err:" + e + ")"; }
    console.log("  [" + i + "] 实例id=" + uid + " 模板id=" + tmpl + " 名字=" + name);
  }
}

// 整合快照：当前节点 + 已有角色 + 本节点获取（替代屏幕视觉）
function perceive(addr) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  let lab = addr ? ptr(addr) : null;
  if (!lab || lab.isNull()) {
    if (g_lab && !g_lab.isNull()) lab = g_lab;
    else if (g_new["LabyrinthTempData"] && !g_new["LabyrinthTempData"].isNull()) lab = g_new["LabyrinthTempData"];
    else { const s = findLab(); if (s && !s.isNull()) lab = s; }
  }
  if (!lab || lab.isNull()) { console.log("[probe] 未定位 LabyrinthTempData；传入地址或先 hookNew(\"LabyrinthTempData\")"); return; }
  g_lab = lab;
  console.log("══════════ perceive 快照 ══════════");
  const panel = lab.add(0xd0).readPointer();   // CurrentPanel (LabyrinthPanelData)
  if (!panel.isNull()) {
    const cn = klassNameOf(panel);
    const mapInfo = panel.add(0x10).readPointer();
    const next = panel.add(0x18).readPointer();
    let nNext = -1;
    if (!next.isNull()) { try { nNext = next.add(0x18).readS32(); } catch (e) {} }
    console.log("[节点] class=" + cn + " ptr=" + panel);
    console.log("  mapInfo=" + mapInfo + " (" + klassNameOf(mapInfo) + ")");
    console.log("  NextBlockIdList=" + next + " (n=" + nNext + ")");
    if (!next.isNull()) {
      const items = next.add(0x10).readPointer();   // _items : int[]（List<int> 元素 4B）
      const nids = [];
      if (!items.isNull()) {
        for (let i = 0; i < nNext; i++) {
          try { nids.push(items.add(0x20 + i * 4).readS32()); } catch (e) {}
        }
      }
      console.log("  └ 下一节点区块id: " + (nids.length ? nids.join(", ") : "(空)"));
    }
  } else console.log("[节点] CurrentPanel 空");
  console.log("── 已有角色（unitIds）──");
  unitIds(lab);
  console.log("── 本节点获取（acqIds）──");
  acqIds(lab);
  console.log("═════════════════════════════════");
}

// ===== 全地图 dumpMap：从 LabyrinthTempData.MapDataDictionary 读出完整 5 层地图 =====
const BLOCK_TYPE = {1:"NONE",2:"NORMAL",3:"HARD",4:"TICKET",5:"EVENT",6:"RELIC",7:"SHOP",8:"BOSS",[-1]:"INVALID"};
// 粗略判断 p 是否像合法用户态托管指针（过滤 0 / 极小 / 内核地址）
function ptrOk(p){ try{ return !!p && !p.isNull() && p.compare(ptr(0x1000))>0 && p.compare(ptr(0x7fffffffffff))<0; }catch(e){ return false; } }
function safeCls(p){ try{ return ptrOk(p)?klassNameOf(p):"?"; }catch(e){ return "?"; } }
function safeEnumListRef(lp){ try{ const o=ptr(lp); return ptrOk(o)?enumListRef(o):[]; }catch(e){ return []; } }
function safeEnumListOI(lp){ try{ const o=ptr(lp); return ptrOk(o)?enumListOI(o):[]; }catch(e){ return []; } }
// ObscuredInt 结构体：hidden@0, key@4，明文 = hidden ^ key
function decOI(p){ try{ const h=p.readS32(); const k=p.add(4).readS32(); return (h^k)|0; }catch(e){return "?"; } }


// 直接读 il2cpp Dictionary_2 内部数组（_entries / _values + _count），不依赖 GetEnumerator/KeyValuePair
// 判断一个指针是否是“引用元素数组”（如 LabyrinthSectorData[] / List`1[]），而非值类型数组（Int32[] 等）
function arrayIsRefVals(v){
  let cn=""; try{ cn=klassNameOf(v); }catch(e){ return false; }
  if(!/\[\]$/.test(cn)) return false;                                  // 必须是数组
  if(/Int32|Int64|IntPtr|UInt32|UInt64|Single|Double|Boolean|Byte|Char|SByte|UInt16|Int16/.test(cn)) return false; // 值类型数组排除
  return true;
}
// 自动定位 Dictionary 的 _values 数组（.NET Framework 风格：真实 TValue[] 在 KeyCollection/ValueCollection 包装器之后）
function findValuesArray(d){
  for(const vo of [0x58,0x50,0x60,0x48,0x40,0x38,0x68,0x70]){
    let v; try{ v=d.add(vo).readPointer(); }catch(e){ continue; }
    if(ptrOk(v) && arrayIsRefVals(v)) return v;
  }
  return null;
}
function enumDict(dictPtr){
  const out=[]; const d=ptr(dictPtr);
  if(!ptrOk(d))return out;
  let entries, count;
  try{
    entries=d.add(0x18).readPointer();   // _entries : Entry[]
    count  =d.add(0x20).readS32();        // _count
  }catch(e){ return out; }
  if(!ptrOk(entries)||count<=0||count>100000)return out;
  let baseV=null;
  try{ const va=findValuesArray(d); if(ptrOk(va)) baseV=va.add(0x20); }catch(e){ baseV=null; }
  try{
    const baseE=entries.add(0x20);       // Entry[] 数据起始（IL2CPP 数组：klass8+monitor8+bounds8+len4+pad4=0x20）
    for(let i=0;i<count;i++){
      const ent=baseE.add(i*24);          // Entry: hashCode(4)+next(4)+key(4)+value(8)
      const hc=ent.readS32();
      if(hc<0)continue;                    // 空闲/分发项跳过
      const key=ent.add(8).readS32();      // TKey=int
      let val=null;
      try{ val=ent.add(16).readPointer(); }catch(e){ val=null; }   // IL2CPP: value 内联在 Entry+16
      if((!val||val.isNull()) && baseV){ try{ val=baseV.add(i*8).readPointer(); }catch(e){} }
      out.push({key,val});
    }
  }catch(e){}
  return out;
}
// 直接读 il2cpp List<T> 内部 _items 数组；引用元素（8B）回传指针
function enumListRef(listPtr){
  const out=[]; const o=ptr(listPtr);
  if(!ptrOk(o))return out;
  let items,size;
  try{ items=o.add(0x10).readPointer(); size=o.add(0x18).readS32(); }catch(e){ return out; }
  if(!ptrOk(items)||size<=0||size>100000)return out;
  try{
    const base=items.add(0x20);   // IL2CPP 数组数据基址 0x20
    for(let i=0;i<size;i++){ const e=base.add(i*8).readPointer(); if(ptrOk(e)) out.push(e); }
  }catch(e){}
  return out;
}
// 直接读 List<ObscuredInt>，内部数组每元素 12B 结构体，逐元素解密
function enumListOI(listPtr){
  const out=[]; const o=ptr(listPtr);
  if(!ptrOk(o))return out;
  let items,size;
  try{ items=o.add(0x10).readPointer(); size=o.add(0x18).readS32(); }catch(e){ return out; }
  if(!ptrOk(items)||size<=0||size>100000)return out;
  try{
    const base=items.add(0x20);   // IL2CPP 数组数据基址 0x20
    for(let i=0;i<size;i++){ out.push(decOI(base.add(i*12))); }
  }catch(e){}
  return out;
}
// 通用：打印一个 panelDataDictionary（Dictionary<int row, List<LabyrinthPanelData>>）
function dumpPanelDict(pdd, curArea, curBlock, label){
  if(!ptrOk(pdd)){ console.log(label+" 空"); return 0; }
  const rows=enumDict(pdd);
  console.log(label+" 行(row)数="+rows.length);
  let n=0;
  for(const rw of rows){
    const panels=safeEnumListRef(rw.val);
    for(const panel of panels){
      try{
        const mi=panel.add(0x10).readPointer();  // LabyrinthMapInfo
        if(!ptrOk(mi))continue;
        const area=decOI(mi.add(0x10));
        const col =decOI(mi.add(0x1C));
        const row =decOI(mi.add(0x28));
        const bid =decOI(mi.add(0x34));
        const btype=mi.add(0x40).readS32();
        const visited=decOI(mi.add(0x44));
        const quest=decOI(mi.add(0x50));
        const nbl=mi.add(0x60).readPointer();
        const nexts=safeEnumListOI(nbl);
        const tname=BLOCK_TYPE[btype]||("?"+btype);
        const mark=(bid===curBlock)?" ★当前":"";
        console.log("    ("+area+","+row+","+col+") B"+bid+" ["+tname+"] v"+visited+" q"+quest+" →["+nexts.join(",")+"]"+mark);
        n++;
      }catch(e){}
    }
  }
  return n;
}
function dumpMap(addr){
  if(!g_il2cpp){console.log("[probe] il2cpp 未就绪");return;}
  const k = findClass("LabyrinthTempData");
  // 校验某 LabyrinthTempData 实例是否“活着”：MapDataDictionary(@+0xF0) 非空且能枚举出区域
  const labAlive = (l)=>{ try{ const mdd=l.add(0xf0).readPointer(); return ptrOk(mdd) && enumDict(mdd).length>0; }catch(e){ return false; } };
  let lab=addr?ptr(addr):null;
  // 优先用 probeMap 已校验的实例，但必须确认其地图仍有效（撤退/重开后旧指针会变 stale）
  if(!lab && globalThis.LTD && !globalThis.LTD.isNull() && objIsClass(globalThis.LTD, k) && labAlive(globalThis.LTD)) lab=globalThis.LTD;
  if(!lab && g_lab && !g_lab.isNull() && objIsClass(g_lab, k) && labAlive(g_lab)) lab=g_lab;
  if(!lab||lab.isNull()){
    // LabyrinthTempData 非静态单例，每次重新堆扫描拿当前存活实例
    try{ const s=findLab(); if(s&&!s.isNull()) lab=s; }catch(e){}
  }
  // 兜底：最终选定实例地图为空（stale），强制重扫
  if(lab && !labAlive(lab)){ try{ const s=findLab(); if(s&&!s.isNull()) lab=s; }catch(e){} }
  if(!lab||lab.isNull()){console.log("[probe] 传入 LabyrinthTempData 地址（或先 perceive）");return;}
  g_lab=lab;
  const curArea=lab.add(0x40).readS32();
  const curBlock=lab.add(0x44).readS32();
  console.log("══════════ 全地图 dumpMap ══════════");
  console.log("[当前] CurrentArea="+curArea+" BlockId="+curBlock+"  区块类型: 1NONE 2NORMAL 3HARD 4TICKET 5EVENT 6RELIC 7SHOP 8BOSS");
  console.log("  坐标格式=(Area,Row,Column)；BlockId=A+列(2)+行(2) 故二者 Row/Column 顺序相反；列表按 BlockId 升序(列优先)");

  // 当前区域 SectorData 指针（与 MapDataDictionary[curArea] 指向同一对象，仅作提示，不重复展开）
  const sd=lab.add(0xD8).readPointer();
  console.log("[当前区域 SectorData @+0xD8] "+(ptrOk(sd)?(sd+" cls="+safeCls(sd)):"空"));

  // 全区域：MapDataDictionary @+0xF0（含全部 5 层区域，含当前区域，已在下方按层展开）
  const mdd=lab.add(0xF0).readPointer();
  if(mdd.isNull()){console.log("[probe] MapDataDictionary 空");console.log("═════════════════════════════════");return;}
  console.log("[地图] MapDataDictionary="+mdd+" ("+klassNameOf(mdd)+")");
  const areas=enumDict(mdd);
  console.log("  区域(area)数="+areas.length);
  let total=0;
  for(const ar of areas){
    const obj=ar.val;
    const oc=safeCls(obj);
    console.log("  [area "+ar.key+"] val="+obj+" cls="+oc);
    if(!ptrOk(obj)){ continue; }
    if(/SectorData/.test(oc)){
      total+=dumpPanelDict(obj.add(0x10).readPointer(),curArea,curBlock,"  ── [area "+ar.key+"]"+(ar.key===curArea?" ←当前区域":""));
    } else {
      // 值含 mapInfo 的面板对象：打印入口区块信息，并 inspect 学习结构
      try{
        const mi=obj.add(0x10).readPointer();  // LabyrinthPanelData.mapInfo
        if(ptrOk(mi)){
          const a=decOI(mi.add(0x10)), c=decOI(mi.add(0x1C)), r=decOI(mi.add(0x28)), b=decOI(mi.add(0x34));
          const t=mi.add(0x40).readS32(), nbl=mi.add(0x60).readPointer();
          const nx=safeEnumListOI(nbl);
          const mark=(b===curBlock)?" ★当前":"";
          console.log("    → 入口面板 ("+a+","+r+","+c+") B"+b+" ["+(BLOCK_TYPE[t]||("?"+t))+"] →["+nx.join(",")+"]"+mark);
        }
      }catch(e2){ console.log("    inspect 失败: "+e2); }
    }
  }
  console.log("[统计] MapDataDictionary 解析区块总数="+total);
  console.log("═════════════════════════════════");
}
globalThis.dumpMap = dumpMap;

// 整张地图的**数据版**（供 Python 算路线）。与 dumpMap 同一读取链，只是返回对象：
//   { curArea, curBlockId, panels:[{area,column,row,blockId,blockType,isVisited,questId,next:[...]}] }
// 链路（dump.cs 偏移已核对 / 与 dumpMap 一致）：
//   LTD +0xF0 MapDataDictionary: Dictionary<int, LabyrinthSectorData>
//     SectorData +0x10 panelDataDictionary: Dictionary<int, List<LabyrinthPanelData>>
//       LabyrinthPanelData +0x10 mapInfo(LabyrinthMapInfo)
//         Area@0x10 Column@0x1C Row@0x28 BlockId@0x34 BlockType@0x40 IsVisited@0x44 QuestId@0x50
//         NextBlockIdList: List<ObscuredInt> @0x60
function labMapSnapshot(diag) {
  const res = { curArea: null, curBlockId: null, panels: [] };
  try {
    let lab = null;
    try { const s = findLab(); if (s && !s.isNull()) lab = s; } catch (e) {}
    if (!lab) { if (diag) diag.err = "未找到 LabyrinthTempData"; return res; }
    res.curArea = lab.add(0x40).readS32();
    res.curBlockId = lab.add(0x44).readS32();
    const mdd = lab.add(0xF0).readPointer();
    if (!ptrOk(mdd)) { if (diag) diag.err = "MapDataDictionary 为空"; return res; }
    const seen = {};
    const addPanel = (panel) => {
      try {
        const mi = panel.add(0x10).readPointer();      // LabyrinthPanelData.mapInfo
        if (!ptrOk(mi)) return;
        const bid = decOI(mi.add(0x34));
        if (typeof bid !== "number" || bid <= 0 || seen[bid]) return;
        seen[bid] = 1;
        res.panels.push({
          area: decOI(mi.add(0x10)), column: decOI(mi.add(0x1C)), row: decOI(mi.add(0x28)),
          blockId: bid, blockType: mi.add(0x40).readS32(),
          isVisited: decOI(mi.add(0x44)), questId: decOI(mi.add(0x50)),
          next: safeEnumListOI(mi.add(0x60).readPointer()),
        });
      } catch (e) {}
    };
    for (const ar of enumDict(mdd)) {
      const obj = ar.val;
      if (!ptrOk(obj)) continue;
      if (/SectorData/.test(safeCls(obj))) {
        for (const rw of enumDict(obj.add(0x10).readPointer())) {
          for (const panel of safeEnumListRef(rw.val)) addPanel(panel);
        }
      } else {
        addPanel(obj);                                  // 个别区域直接放面板对象
      }
    }
    res.panels.sort((a, b) => a.blockId - b.blockId);
    if (diag) diag.count = res.panels.length;
  } catch (e) { if (diag) diag.err = "" + e; }
  return res;
}

globalThis.labMap = function () {
  if (!g_il2cpp) { console.log("[map] il2cpp 未就绪"); return null; }
  const diag = {};
  const r = labMapSnapshot(diag);
  console.log("[map] curArea=" + r.curArea + " curBlockId=" + r.curBlockId
    + "  区域数=" + new Set(r.panels.map(p => p.area)).size + "  节点数=" + r.panels.length
    + (diag.err ? ("  错误=" + diag.err) : ""));
  for (const p of r.panels) {
    console.log("[map]   (area" + p.area + ",col" + p.column + ",row" + p.row + ") B" + p.blockId
      + " [" + (BLOCK_TYPE[p.blockType] || ("?" + p.blockType)) + "] v" + p.isVisited
      + " q" + p.questId + " →[" + p.next.join(",") + "]"
      + (p.blockId === r.curBlockId ? "  ★当前" : ""));
  }
  return r;
};

// 当前已有角色（模板id + 角色名）：与 dumpMap 同健壮性——不依赖固定地址，自动定位活动 LabyrinthTempData 实例
// 数据来源：LTD.OwnUnitInfoSet(@+0x28, HashSet<LabyrinthUnitType>)，每个元素 @+0x10 是明文模板id
function dumpUnits() {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const k = findClass("LabyrinthTempData");
  const labAlive = (l)=>{ try{ const mdd=l.add(0xf0).readPointer(); return ptrOk(mdd) && enumDict(mdd).length>0; }catch(e){ return false; } };
  let lab=null;
  if(globalThis.LTD && !globalThis.LTD.isNull() && objIsClass(globalThis.LTD,k) && labAlive(globalThis.LTD)) lab=globalThis.LTD;
  if(!lab && g_lab && !g_lab.isNull() && objIsClass(g_lab,k) && labAlive(g_lab)) lab=g_lab;
  if(!lab||lab.isNull()){ try{ const s=findLab(); if(s&&!s.isNull()) lab=s; }catch(e){} }
  if(!lab||lab.isNull()){ console.log("[probe] 未定位 LabyrinthTempData（请进入黎明界，或先 probeMap()）"); return; }
  g_lab=lab;
  const set=lab.add(0x28).readPointer();
  if(!ptrOk(set)){ console.log("[probe] OwnUnitInfoSet 空"); return; }
  const entries=set.add(0x18).readPointer();
  if(!ptrOk(entries)){ console.log("[probe] _entries 空"); return; }
  const cap=entries.add(0x18).readS32();
  const ids=[];
  for(let i=0;i<cap;i++){
    const slot=entries.add(0x20 + i*16);
    let hc=-2; try{ hc=slot.readS32(); }catch(e){}
    if(hc===-1) continue;
    const v=slot.add(8).readPointer();
    if(v.isNull()) continue;
    let uid=-1; try{ uid=v.add(0x10).readS32(); }catch(e){}
    if(uid>=0) ids.push(uid);
  }
  ids.sort((a,b)=>a-b);
  const nameMap=luResolveNames(lab, ids);   // 优先 UnitParameterDictionary 内解析，缺的退回 Master 扫描
  console.log("══════════ 已有角色 (n="+ids.length+") ══════════");
  for(const uid of ids){
    const name=(uid in nameMap)?nameMap[uid]:"(名字未解析)";
    console.log("  "+uid+"  "+name);
  }
  console.log("═════════════════════════════════");
}
globalThis.dumpUnits = dumpUnits;

globalThis.callInit = callInit;
globalThis.perceive = perceive;
globalThis.dump = dumpState;
globalThis.inspect = inspect;
globalThis.dumpBattle = dumpBattle;
globalThis.findClasses = findClasses;
globalThis.findInstance = findInstance;
globalThis.fieldsOf = fieldsOf;
globalThis.methodsOf = methodsOf;
globalThis.dumpEnum = dumpEnum;
globalThis.dumpList = dumpList;
globalThis.dumpSet = dumpSet;
globalThis.unitIds = unitIds;
globalThis.acqIds = acqIds;
globalThis.readStr = readStr;
globalThis.hookNew = hookNew;
globalThis.hookMethod = hookMethod;
globalThis.hookAll = hookAll;
globalThis.dumpList = dumpList;

// 直接读 il2cpp List<T>（引用元素）：_items@0x10；T[] 数组头 0x20，元素 8B，elem[i]=0x20+i*8
function dumpList(ptrArg) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const obj = ptr(ptrArg);
  let n = -1;
  try {
    const k = g_il2cpp.object_get_class(obj);
    let cur = k, cm = null;
    for (let d = 0; d < 8 && cur && !cur.isNull() && !cm; d++) {
      const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
      while (true) {
        const m = g_il2cpp.class_get_methods(cur, iter);
        if (m.isNull()) break;
        const mn = g_il2cpp.method_get_name(m);
        if (!mn.isNull() && mn.readUtf8String() === "get_Count") { cm = m; break; }
      }
      if (!cm) cur = g_il2cpp.class_get_parent(cur);
    }
    if (cm) {
      if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      const r = g_il2cpp.runtime_invoke(cm, obj, ptr(0), ex);
      if (!r.isNull()) n = r.add(0x10).readS32();
    }
  } catch (e) {}
  let items = null;
  try { items = obj.add(0x10).readPointer(); } catch (e) {}
  if (!items || items.isNull()) { console.log("[probe] List _items 为空"); return; }
  const cap = items.add(0x18).readS32();
  if (n < 0) n = cap;
  console.log("[probe] List n=" + n + " cap=" + cap);
  for (let i = 0; i < n; i++) {
    const e = items.add(0x20 + i * 8).readPointer();
    let cn = "?";
    try { cn = klassNameOf(e); } catch (err) {}
    console.log("  [" + i + "] " + e + " (" + cn + ")");
  }
}

// 直接读 il2cpp HashSet<T>（引用元素）：_entries@0x18；Entry{int hc;int next;T val}=16B，val@+8
function dumpSet(ptrArg) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const obj = ptr(ptrArg);
  let count = -1;
  try { count = obj.add(0x20).readS32(); } catch (e) {}
  const entries = obj.add(0x18).readPointer();
  if (entries.isNull()) { console.log("[probe] HashSet _entries 为空"); return; }
  const cap = entries.add(0x18).readS32();
  console.log("[probe] HashSet _count=" + count + " cap=" + cap);
  for (let i = 0; i < cap; i++) {
    const slot = entries.add(0x20 + i * 16);
    let hc = -2;
    try { hc = slot.readS32(); } catch (e) {}
    if (hc === -1) continue; // 空槽
    const val = slot.add(8).readPointer();
    let cn = "?";
    try { cn = klassNameOf(val); } catch (e) {}
    console.log("  [" + i + "] hc=" + hc + " " + val + " (" + cn + ")");
  }
}

// 挂上某类的全部方法（跳过 Lambda/Object 基类），每次调用打印方法名。
// 用于诊断：在游戏里做操作时看哪些方法真被调到，验证 methodPtr 并暴露调用流程。
function hookAll(name) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const klass = findClass(name);
  if (!klass || klass.isNull()) { console.log("[probe] 未找到类 " + name); return; }
  const skip = ["Equals", "ToString", "GetHashCode", "GetType", "MemberwiseClone",
    "Finalize", ".ctor", "FieldGetter", "FieldSetter", "ReferenceEquals", "InternalGetHashCode"];
  let cur = klass, n = 0;
  for (let d = 0; d < 6 && cur && !cur.isNull(); d++) {
    const iter = Memory.alloc(Process.pointerSize);
    iter.writePointer(ptr(0));
    while (true) {
      const m = g_il2cpp.class_get_methods(cur, iter);
      if (m.isNull()) break;
      const mn = g_il2cpp.method_get_name(m);
      if (mn.isNull()) continue;
      const ms = mn.readUtf8String();
      if (ms[0] === "<" || skip.indexOf(ms) >= 0) continue;
      const fp = methodPtr(m);
      if (fp.isNull()) continue;
      try {
        Interceptor.attach(fp, {
          onEnter() { console.log("[probe] ▶ " + name + "." + ms); }
        });
        n++;
      } catch (e) {}
    }
    cur = g_il2cpp.class_get_parent(cur);
  }
  console.log("[probe] hookAll " + name + " 完成，挂 " + n + " 个方法");
}

// 自动捕获 LabyrinthTempData 实例：它是泛型单例，attach 前已构造、重进黎明界是复用（不重建），
// 故不靠构造钩子抓；且 IL2CPP 里 Instance 多为直接静态字段（无 get_Instance 方法）。
// 主路径：每 2s 从单例静态 Instance 字段读取（进黎明界后实例就绪即捕获）。
// 兜底：.ctor 触发时抓 this（万一有新建实例）。
// 自动捕获 LabyrinthTempData 实例。
// 模式与已验证可用的 DungeonTempData 捕获一致：hook 其 Init()（进迷宫时被调用，返回/持有实例）
// 与 .ctor（兜底），任意一处命中即抓 this/返回值。只挂这几个方法，安全不崩。
// 另加只读 2s 轮询从单例静态字段兜底。
function hookLab(){
  if(!g_il2cpp){ console.log("[probe] il2cpp 未就绪"); return; }
  const k = findClass("LabyrinthTempData");
  if(!k || k.isNull()){ console.log("[probe] 未找到 LabyrinthTempData 类"); return; }
  let nHook=0;
  let cur = k;
  while(cur && !cur.isNull()){
    const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    while(true){
      const m = g_il2cpp.class_get_methods(cur, iter);
      if(m.isNull()) break;
      const mn = g_il2cpp.method_get_name(m);
      if(mn.isNull()) continue;
      const nm = mn.readUtf8String();
      if(nm === ".ctor" || nm === "Init"){
        try{
          Interceptor.attach(m, {
            onEnter(a){
              if(g_lab && !g_lab.isNull()) return;
              try{ if(a && !a[0].isNull() && objIsClass(a[0], k)){ g_lab = a[0]; console.log("[cap] LabyrinthTempData 实例(this) = "+a[0]); } }catch(e){}
            },
            onLeave(ret){
              if(g_lab && !g_lab.isNull()) return;
              try{ if(ret && !ret.isNull() && objIsClass(ret, k)){ g_lab = ret; console.log("[cap] LabyrinthTempData 实例(ret) = "+ret); } }catch(e){}
            }
          });
          nHook++;
        }catch(e){}
      }
    }
    cur = g_il2cpp.class_get_parent(cur);
  }
  console.log("[probe] 已 hook "+nHook+" 个 Init/.ctor 用于捕获（进黎明界即触发）");
  // 只读轮询兜底（实例已存在但未触发钩子时）
  setInterval(() => {
    if(g_lab && !g_lab.isNull()) return;
    try{
      const s = getSingletonInstance(k);
      if(s && !s.isNull()){ g_lab = s; console.log("[cap] LabyrinthTempData 实例 = "+s); }
    }catch(e){}
  }, 2000);
  console.log("[probe] hookLab：每 2s 自动从单例静态字段取 LabyrinthTempData（兜底）");
  // 兜底C：加载后延迟一次堆扫描，抓取 attach 前已构造好的实例
  setTimeout(() => {
    if(g_lab && !g_lab.isNull()) return;
    try{ const f=findLab(); if(f && !f.isNull()){ g_lab=f; console.log("[cap] LabyrinthTempData 实例(堆扫描) = "+f); } }catch(e){}
  }, 4000);
}
globalThis.hookLab = hookLab;

// 调试：打印 LabyrinthTempData 继承链上每个类的静态字段数据及 Instance 字段取值，
// 用于定位"静态单例读取失败"的根因（仅在需要时 REPL 输入 probeLab()）
function probeLab(){
  if(!g_il2cpp){ console.log("[probe] il2cpp 未就绪"); return; }
  const k0 = findClass("LabyrinthTempData");
  if(!k0||k0.isNull()){ console.log("[probe] 未找到 LabyrinthTempData"); return; }
  let cur=k0;
  for(let d=0; d<12 && cur && !cur.isNull(); d++){
    const cn=g_il2cpp.class_get_name(cur);
    const cns=cn.isNull()?"?":cn.readUtf8String();
    let data=null;
    if(g_il2cpp.get_static_field_data){ try{data=g_il2cpp.get_static_field_data(cur);}catch(e){data=null;} }
    let info="[cls] "+cns+" staticData="+(data&&!data.isNull()?data:"null");
    const iter=Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
    let flds=[];
    while(true){
      const f=g_il2cpp.class_get_fields(cur,iter);
      if(f.isNull())break;
      const fn=g_il2cpp.field_get_name(f);
      const fns=fn.isNull()?"?":fn.readUtf8String();
      const off=g_il2cpp.field_get_offset(f).toNumber();
      let val="?";
      if(data&&!data.isNull()){ try{ const p=data.add(off).readPointer(); val=p.isNull()?"null":p.toString(); }catch(e){val="err";} }
      flds.push(fns+"@"+off+"="+val);
    }
    console.log(info);
    if(flds.length) console.log("   fields: "+flds.join("  "));
    cur=g_il2cpp.class_get_parent(cur);
  }
  const s=getSingletonInstance(k0);
  console.log("[probe] getSingletonInstance => "+(s&&!s.isNull()?s:"null"));
}
globalThis.probeLab = probeLab;

// 兜底C：扫描托管堆，找 klass == LabyrinthTempData 的存活对象。
// IL2CPP 对象首 8 字节即 Il2CppClass*；只扫匿名大块内存（GC 堆），避免代码段误命中。
// ★零扫描取 LabyrinthTempData（2026-10-11 加）：
//   ViewManager.Instance（runtime_invoke get_Instance，µs 级）→ currentView(+0x110)
//   → 类是 ViewLabyrinthMap 时，**+0xF8 就是 labyrinthTempData**（dump.cs 确认；旧代码也是这么读的）
//   进迷宫后主循环一直在 ViewLabyrinthMap → 这条路随时可用；取不到才退回堆扫描。
function labLtdFast() {
  const out = { ok: false, ltd: null, view: null, how: null, err: null };
  try {
    // ★**视图优先**（2026-10-16 加）：先读"当前视图挂着的 LTD" —— `ViewManager.Instance → currentView`，
    //   类为 ViewLabyrinthMap 时 `+0xF8` 就是 labyrinthTempData，这**才是当前这一局**的权威值。
    //   这段本来就每次都读（几只内存读，µs 级），原来却**读到了不采信**：缓存"类名还对"就直接 return。
    //   ⚠实机踩到的坑：旧局的 LTD 只要还没被回收，类名校验照样通过 ⇒ 缓存永远指着旧局 ⇒ `labUnits`
    //   （持有池）读到上一局的人（同一局里页面"可编入" 7→14→15、而"持有"一直是 7 ⇒ 组队算法拿残缺
    //   池子做选择，选出了单体破甲而不是 134301）。
    //   代价：几次内存读 + 一次指针比较，**不触发任何堆扫描**（不一致就直接覆盖缓存）。
    let vmLtd = null;
    let ltdOff = "+0xF8";
    try {
      const vm0 = _viewManagerInst();
      if (vm0 && !vm0.isNull()) {
        const cv0 = vm0.add(0x110).readPointer();
        if (ptrOk(cv0)) {
          out.view = klassNameOf(cv0);
          const l0 = cv0.add(0xF8).readPointer();
          if (ptrOk(l0) && klassNameOf(l0) === "LabyrinthTempData") vmLtd = l0;
          // ★cs182：不同视图挂 LTD 的偏移不同（地图视图 +0xF8，强化页 ViewLabyrinthReinforcement +0xF0）
          //   ⇒ 0xF8 不是 LTD 时再试 0xF0（类名校验仍然兜底，读错也不会认）。
          if (!vmLtd) {
            const l1 = cv0.add(0xF0).readPointer();
            if (ptrOk(l1) && klassNameOf(l1) === "LabyrinthTempData") { vmLtd = l1; ltdOff = "+0xF0"; }
          }
        }
      }
    } catch (e) {}
    if (vmLtd) {
      try {
        if (g_lab && !g_lab.isNull() && String(g_lab) !== String(vmLtd)) {
          console.log("[findMap] ★换局：视图 LTD=" + vmLtd + " ≠ 缓存 " + g_lab + " → 以视图为准");
        }
      } catch (e) {}
      g_lab = vmLtd;
      out.ok = true; out.ltd = vmLtd; out.how = (out.view || "视图") + ltdOff;
      return out;
    }
    // 不在地图视图（登录页/结算页等）⇒ 才退回缓存兜底；下面那段是原来的诊断路径（错误信息照旧）
    if (g_lab && !g_lab.isNull()) {                       // ① 缓存（校验类名，防换局后失效）
      try {
        if (klassNameOf(g_lab) === "LabyrinthTempData") { out.ok = true; out.ltd = g_lab; out.how = "缓存"; return out; }
      } catch (e) {}
      g_lab = null;
    }
    const vm = _viewManagerInst();                        // ② ViewManager.Instance → currentView
    if (!vm || vm.isNull()) { out.err = "ViewManager 实例取不到"; return out; }
    const cv = vm.add(0x110).readPointer();
    if (!ptrOk(cv)) { out.err = "currentView 为空"; return out; }
    out.view = klassNameOf(cv);
    const ltd = cv.add(0xF8).readPointer();               // ViewLabyrinthMap.labyrinthTempData @0xF8
    if (!ptrOk(ltd)) { out.err = (out.view || "?") + " 的 +0xF8 为空"; return out; }
    const kn = klassNameOf(ltd);
    if (kn !== "LabyrinthTempData") {
      out.err = "+0xF8 指向 " + kn + "（视图=" + out.view + "，不是地图视图？）";
      return out;
    }
    g_lab = ltd;                                          // ★填全局：后面所有功能都用它，不再扫
    out.ok = true; out.ltd = ltd; out.how = out.view + "+0xF8";
  } catch (e) { out.err = String(e); }
  return out;
}

function findLab(){
  if(!g_il2cpp){ console.log("[probe] il2cpp 未就绪"); return null; }
  const k = findClass("LabyrinthTempData");
  if(!k || k.isNull()){ console.log("[probe] 未找到 LabyrinthTempData 类"); return null; }
  const fast = labLtdFast();                              // ★先走零扫描（µs 级）
  if (fast.ok) {
    let info = "(未知)";
    try { const mdd = fast.ltd.add(0xf0).readPointer(); if (ptrOk(mdd)) info = "区域数=" + enumDict(mdd).length; } catch (e) {}
    console.log("[probe] LTD 直接取到（" + fast.how + "）= " + fast.ltd + " " + info + "　★跳过堆扫描");
    return fast.ltd;
  }
  console.log("[probe] 零扫描取 LTD 未成（" + (fast.err || "?") + "）→ 退回堆扫描");
  console.log("[probe] 堆扫描查找 LabyrinthTempData 实例（klass="+k+"）…");
  let h = k.toString(16).padStart(16,'0');
  let pat = [];
  for(let i=0;i<8;i++) pat.push(h.substr((7-i)*2,2));
  pat = pat.join(' ');
  let hits=[];
  const ranges = Process.enumerateRanges('r--');
  for(const r of ranges){
    if(r.file || r.size < 0x10000) continue; // 只扫匿名大块（GC 堆），排除文件映射（代码/库）
    try{
      const ms = Memory.scanSync(r.base, r.size, pat);
      for(const m of ms){
        const addr = m.address;
        try{ if(objIsClass(addr, k)) hits.push(addr); }catch(e){}
      }
    }catch(e){}
  }
  if(hits.length===0){ console.log("[probe] 堆扫描未找到 LabyrinthTempData 对象"); return null; }
  // 选 MapDataDictionary(@+0xF0) 非空且区域数最多的实例（排除 stale/未初始化副本）
  let best=null, bestScore=-1, bestInfo="(无有效地图)";
  for(const addr of hits){
    let score=0, info="(空)";
    try{
      const mdd = addr.add(0xf0).readPointer();
      if(ptrOk(mdd)){
        const areas = enumDict(mdd);
        score = areas.length;
        info = "区域数="+score;
      }
    }catch(e){}
    if(score>bestScore){ bestScore=score; best=addr; bestInfo=info; }
  }
  console.log("[probe] 堆扫描命中 "+hits.length+" 个，选取实例 = "+best+" ("+bestInfo+")");
  return best;
}
globalThis.findLab = findLab;

// 堆扫描查找【当前激活】的 ViewLabyrinthMap 实例（非单例 + 多实例消歧）
// 先严格校验 labyrinthTempData / partsLabyrinthMap 是真实对象（消除 klass 指针误命中），
// 再按 optional 的 expectedBid 反查 CurrentPanel.BlockId 做消歧。
// 不传 expectedBid 时完全不依赖坐标，直接取唯一有效实例（通常只有一个）。
function findView(expectedBid) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return null; }
  const vk  = findClass("ViewLabyrinthMap");
  const ltk = findClass("LabyrinthTempData");
  const pmk = findClass("PartsLabyrinthPanel");
  const cpk = findClass("LabyrinthPanelData");
  if (!vk || vk.isNull()) { console.log("[probe] 未找到 ViewLabyrinthMap 类"); return null; }
  const wantBid = (typeof expectedBid === "number") ? expectedBid : null;   // 仅作可选消歧，绝不硬编码坐标
  const h = vk.toString(16).padStart(16, '0');
  const pat = [];
  for (let i = 0; i < 8; i++) pat.push(h.substr((7 - i) * 2, 2));
  const kpat = pat.join(' ');
  // 排除 libil2cpp.so 内的 class/vtable 元数据误命中（真实实例在 GC 堆，不在 so 内）
  let libBase = ptr(0), libSize = 0;
  try { const mod = Process.findModuleByName('libil2cpp.so'); if (mod) { libBase = mod.base; libSize = mod.size; } } catch (e) {}
  const inLib = (a) => libSize > 0 && a.compare(libBase) >= 0 && a.compare(libBase.add(libSize)) < 0;
  const cands = [];
  for (const r of Process.enumerateRanges('r--').filter(x => !x.file && x.size >= 0x10000).sort((a,b)=>b.size-a.size).slice(0,3)) {
    if (r.file || r.size < 0x10000) continue;   // 只扫匿名大块（GC 堆），排除文件映射
    try {
      const ms = Memory.scanSync(r.base, r.size, kpat);
      for (const m of ms) {
        const a = m.address;
        if (inLib(a)) continue;
        try {
          if (!objIsClass(a, vk)) continue;
          const ltd = a.add(0xf8).readPointer();   // labyrinthTempData
          const pm  = a.add(0xd0).readPointer();   // partsLabyrinthMap
          if (ltd.isNull() || pm.isNull()) continue;
          // 真实实例判定：ltd 必须是 LabyrinthTempData 且 pm 必须是 PartsLabyrinthMap（dump.cs 确认的精确类名）
          const ltdName = klassNameOf(ltd);
          const pmName  = klassNameOf(pm);
          const good = (ltdName === "LabyrinthTempData" && pmName === "PartsLabyrinthMap");
          if (!good && globalThis.VERBOSE)
            console.log("  [warn] 候选 " + a + " 的 ltd/pm 类名异常: " + ltdName + " / " + pmName);
          let curBid = -1;
          try {
            const cp = ltd.add(0xd0).readPointer();   // CurrentPanel @ LTD+0xd0
            if (!cp.isNull() && klassNameOf(cp) === "LabyrinthPanelData") {
              const b = callMethod(cp, 'get_BlockId');
              if (b && !b.isNull()) curBid = b.add(0x10).readS32();
            }
          } catch (e) {}
          cands.push({ a: a, ltd: ltd, curBid: curBid, good: good, ltdName: ltdName, pmName: pmName });
        } catch (e) {}
      }
    } catch (e) {}
  }
  const goodOnes = cands.filter(c => c.good);
  if (cands.length === 0) { console.log("[probe] 未找到有效 ViewLabyrinthMap"); return null; }
  const tag = (wantBid === null) ? "任意节点" : ("节点 " + wantBid);
  console.log("[probe] 候选 " + cands.length + " 个（真实实例 " + goodOnes.length + " 个，BlockId 消歧=" + tag + "）:");
  goodOnes.forEach((c, i) => console.log("  [good " + i + "] " + c.a + "  LTD=" + c.ltd + "  CurrentPanel.BlockId=" + c.curBid));
  cands.slice(0, 15).forEach((c, i) => console.log("  [#" + i + "] " + c.a + "  good=" + c.good + "  ltdName=" + c.ltdName + "  pmName=" + c.pmName));
  // 选取优先级：真实实例∩指定BlockId > 真实实例 > 指定BlockId > 首个候选
  let best = goodOnes.find(c => c.curBid === wantBid)
          || goodOnes[0]
          || cands.find(c => c.curBid === wantBid)
          || cands[0];
  console.log("[probe] 选取实例 = " + best.a + " (good=" + best.good + ", BlockId=" + best.curBid + ")");
  return best.a;
}
globalThis.findView = findView;

// 一键导出当前迷宫地图上下文（无 hook），偏移均来自 dump.cs 确认：
//   VIEW+0xf8 -> LTD(labyrinthTempData)；VIEW+0xd0 -> PM(partsLabyrinthMap)
//   PM+0x68   -> SECTOR(sectorData / LabyrinthSectorData)；LTD+0xd0 -> CUR(CurrentPanel)
function probeMap(expectedBid) {
  const VIEW = findView(expectedBid);
  if (!VIEW) { console.log("[probe] 未找到 ViewLabyrinthMap，确认处于迷宫地图界面"); return null; }
  const LTD    = VIEW.add(0xf8).readPointer();
  const PM     = VIEW.add(0xd0).readPointer();
  const SECTOR = PM.add(0x68).readPointer();
  const CUR    = LTD.add(0xd0).readPointer();
  globalThis.VIEW = VIEW; globalThis.LTD = LTD; globalThis.PM = PM;
  globalThis.SECTOR = SECTOR; globalThis.CUR = CUR;
  console.log("[probe] VIEW   = " + VIEW);
  console.log("        LTD    = " + LTD + " (" + klassNameOf(LTD) + ")");
  console.log("        PM     = " + PM + " (" + klassNameOf(PM) + ")");
  console.log("        SECTOR = " + SECTOR + " (" + klassNameOf(SECTOR) + ")");
  console.log("        CUR    = " + CUR + " (" + klassNameOf(CUR) + ")");
  return { VIEW, LTD, PM, SECTOR, CUR };
}
globalThis.probeMap = probeMap;

// ===== 无 hook 读状态 / 打印地图 的便捷函数 =====

// 带异常检查的 int 参数方法调用：runtime_invoke 抛异常则返回 null（不再崩溃）
function safeCallInt(obj, name, v) {
  if (!g_il2cpp || !g_il2cpp.runtime_invoke) return null;
  const k = g_il2cpp.object_get_class(obj);
  const r = findMethodLike(k, name);
  if (!r) return null;
  if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
  const a = Memory.alloc(Process.pointerSize); a.writePointer(ptr(v));   // ARM64 上 runtime_invoke 按 8 字节槽读参，必须 8 字节缓冲区，否则高位垃圾把 int 当指针
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  const ret = g_il2cpp.runtime_invoke(r.m, obj, a, ex);
  if (!ex.readPointer().isNull()) return null;   // 抛出异常（如 KeyNotFoundException）→ 视为无此节点
  return ret;
}

// 读取 List<int> 元素，返回 "1, 2, 3"。blockId 一般为 10000+，优先选含合理值的偏移（0x10 / 0xc 自动判定）
function enumIntList(listPtr) {
  try {
    const lp = ptr(listPtr);
    const arr = lp.add(0x10).readPointer();   // _items (int[])
    const size = lp.add(0x18).readS32();       // _size
    if (arr.isNull() || size <= 0 || size > 4096) return "[]";
    const readAt = (baseOff) => {
      const out = [];
      for (let i = 0; i < size && i < 256; i++) out.push(arr.add(baseOff + i * 4).readS32());
      return out;
    };
    // il2cpp int[] 元素起点 = arr + 0x20（对象头0x10 + 数组头0x10）；兜底试 0x10 / 0xc
    const a20 = readAt(0x20), a10 = readAt(0x10), a0c = readAt(0xc);
    const hasBlock = (a) => a.some(v => v >= 1000 && v < 100000);
    if (hasBlock(a20)) return "[" + a20.join(", ") + "]";
    if (hasBlock(a0c)) return "[" + a0c.join(", ") + "]";
    if (hasBlock(a10)) return "[" + a10.join(", ") + "]";
    return "[" + a20.join(", ") + "]";   // 都无合理值，返回 0x20（多半就是真实 0）
  } catch (e) { return "ERR:" + e; }
}

// 读取 Dictionary<int, T> 的 key 列表：遍历 _slots，自动挑选「有效正整数最多」的 Slot 布局。
// key 偏移候选含 0x0（key 在 slot 首部）；并排除「看起来像对象指针低32位」的超大值（读到了 value 字段）。
function enumDictIntKeys(dictPtr) {
  try {
    const d = ptr(dictPtr);
    const slots = d.add(0x18).readPointer();   // _slots (Slot[])
    const count = d.add(0x20).readS32();        // _count
    if (slots.isNull() || count <= 0 || count > 16384) return "[]";
    const layouts = [
      [0x10,0x18,0x0],[0xc,0x18,0x0],[0x10,0x18,0x8],[0x10,0x20,0x0],[0xc,0x14,0x0],
      [0x10,0x18,0xc],[0x10,0x18,0x10],[0x10,0x10,0x0],[0xc,0x18,0xc],[0x10,0x18,0x14]
    ];
    let bestOut = [], bestScore = -1;
    for (const [hb, ss, ko] of layouts) {
      const out = [];
      let score = 0;
      for (let i = 0; i < count; i++) {
        const slot = slots.add(hb + i * ss);
        let key;
        try { key = slot.add(ko).readS32(); } catch (e) { key = -1; }
        if (key > 0 && key < 0x70000000) score++;   // 有效正整数（排除指针截断值）
        out.push(key);
      }
      if (score > bestScore) { bestScore = score; bestOut = out; }
    }
    return "[" + bestOut.join(", ") + "]";
  } catch (e) { return "ERR:" + e; }
}

// 取真实面板字典：LabyrinthSectorData.<panelDataDictionary>（Dictionary<int, LabyrinthPanelData>）
// 注意：LTD.<MapDataDictionary>（LTD+0xf0）是另一个字典（keys 1~5、value 为 null），不是面板表
function getMapDict() {
  try { const p = globalThis.SECTOR.add(0x10).readPointer(); return p.isNull() ? null : p; } catch (e) { return null; }
}
// 诊断：裸 dump 面板字典的内部数组，定位 key/value 真实偏移
function dumpDict() {
  const d = getMapDict();
  if (!d) { console.log("[probe] getMapDict 失败"); return; }
  console.log("[dumpDict] dict=" + d);
  console.log("  @0x10(_buckets)=" + d.add(0x10).readPointer());
  console.log("  @0x18(_entries)=" + d.add(0x18).readPointer());
  console.log("  @0x20(_count)  =" + d.add(0x20).readS32());
  console.log("  @0x24(_version)=" + d.add(0x24).readS32());
  const arr = d.add(0x18).readPointer();
  if (arr.isNull()) { console.log("  _entries 为 null"); return; }
  console.log("[dumpDict] _entries=" + arr + "  klass=" + klassNameOf(arr));
  console.log("=== _entries 原始 qword 扫描（仅标注 Panel/Labyrinth/Map/Dictionary 类指针）===");
  for (let base = 0x0; base <= 0x1f0; base += 0x10) {
    const parts = [];
    for (let j = 0; j < 2; j++) {
      const off = base + j * 8;
      try {
        const q = arr.add(off).readPointer();
        let tag = "";
        try { const cn = klassNameOf(q); if (cn.match(/Panel|Labyrinth|Map|Dictionary|List|Int32|Array/i)) tag = " [" + cn + "]"; } catch (e) {}
        parts.push(off.toString(16) + ":" + q + tag);
      } catch (e) { parts.push(off.toString(16) + ":?"); }
    }
    console.log("  " + parts.join("   "));
  }
}
globalThis.dumpDict = dumpDict;
// 诊断：raw dump 一个 List<int> 的底层数组，确认元素偏移（排查 next=[0,0]）
function rawIntList(listPtr, n) {
  n = n || 16;
  try {
    const lp = ptr(listPtr);
    const arr = lp.add(0x10).readPointer();   // _items (int[])
    const size = lp.add(0x18).readS32();       // _size
    console.log("[raw] _items=" + arr + "  _size=" + size);
    if (arr.isNull()) return;
    const a10 = [], a0c = [];
    for (let i = 0; i < n; i++) {
      try { a10.push(arr.add(0x10 + i * 4).readS32()); } catch (e) { a10.push("?"); }
      try { a0c.push(arr.add(0xc + i * 4).readS32()); } catch (e) { a0c.push("?"); }
    }
    console.log("  @0x10: " + a10.join(", "));
    console.log("  @0xc : " + a0c.join(", "));
  } catch (e) { console.log("ERR:" + e); }
}
globalThis.rawIntList = rawIntList;
// int 参数包：runtime_invoke 的 params 是 void**，值参数需指向独立存储（避免把 int 当指针解引用）
function intArg(v) {
  const params = Memory.alloc(Process.pointerSize);
  const buf = Memory.alloc(Process.pointerSize); buf.writePointer(ptr(v));
  params.writePointer(buf);
  return params;
}
// 按 blockId 从面板字典取面板（用 Dictionary.get_Item，绕开同名 lambda 的 GetLabyrinthPanelDataFromBlockId）
let _getItemMethod = null;
function getPanel(bid) {
  const d = getMapDict();
  if (!d) return null;
  if (!_getItemMethod) {
    const r = findMethodLike(g_il2cpp.object_get_class(d), "get_Item");
    if (!r) { console.log("[probe] 未在 MapDataDictionary 上找到 get_Item"); return null; }
    _getItemMethod = r.m;
  }
  if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  const ret = g_il2cpp.runtime_invoke(_getItemMethod, d, intArg(bid), ex);
  if (!ex.readPointer().isNull()) return null;
  return ret;
}
globalThis.getPanel = getPanel;
// 诊断：确认 MapDataDictionary 结构与 get_Item 返回类型
function dumpMapDict() {
  const d = getMapDict();
  if (!d) { console.log("[probe] MapDataDictionary 为空或读取失败"); return; }
  console.log("[probe] MapDataDictionary @ " + d + "  类=" + klassNameOf(d));
  console.log("[probe] get_Count = " + invokeGetCount(d));
  console.log("[probe] keys = " + enumDictIntKeys(d));
  const p = getPanel(10403);
  console.log("[probe] get_Item(10403) -> " + (p && !p.isNull() ? klassNameOf(p) : "null"));
}
globalThis.dumpMapDict = dumpMapDict;

// 探查面板到底存在哪：SECTOR / PM 的字段 + MapDataDictionary 每个 value 的真实类型
function explorePanels() {
  const LTD = globalThis.LTD, SECTOR = globalThis.SECTOR, PM = globalThis.PM, CUR = globalThis.CUR;
  if (!LTD) { console.log("[probe] 先跑 probeMap()"); return; }
  console.log("===== SECTOR (LabyrinthSectorData) 字段 =====");
  dumpFields(SECTOR);
  console.log("===== PM (PartsLabyrinthMap) 字段 =====");
  dumpFields(PM);
  console.log("===== MapDataDictionary 每个 value =====");
  const d = LTD.add(0xf0).readPointer();
  const count = invokeGetCount(d);
  console.log("  count=" + count);
  for (let k = 1; k <= count; k++) {
    const p = callMethod(d, "get_Item", intArg(k));
    if (!p || p.isNull()) { console.log("  key " + k + " -> null"); continue; }
    const cn = klassNameOf(p);
    let extra = "";
    if (cn.indexOf("Panel") >= 0 || cn.indexOf("Labyrinth") >= 0 || cn.indexOf("Map") >= 0) {
      let bid = "?"; try { bid = unboxInt(callMethod(p, "get_BlockId")); } catch (e) {}
      let nx = "?"; try { const lst = callMethod(p, "get_NextBlockIdList"); if (lst && !lst.isNull()) nx = enumIntList(lst); } catch (e) {}
      extra = "  BlockId=" + bid + "  next=" + nx;
    }
    console.log("  key " + k + " -> " + cn + extra);
  }
  console.log("===== 当前节点 CUR (BlockId=" + unboxInt(callMethod(CUR, "get_BlockId")) + ") 的 NextBlockIdList =====");
  try { const lst = callMethod(CUR, "get_NextBlockIdList"); console.log("  next=" + (lst && !lst.isNull() ? enumIntList(lst) : "null")); } catch (e) { console.log("  ERR:" + e); }
}
globalThis.explorePanels = explorePanels;

// 从面板字典直接裸读 key+value：value 可能是 LabyrinthPanelData，也可能是 List<int>（邻接表）。
// 经验布局：_entries 数组元素数据起点 hb=0x28，条目步长 0x18，key@+0x0，value@+0x8。
function readPanelDict() {
  const d = getMapDict();
  if (!d) return null;
  const slots = d.add(0x18).readPointer();   // _entries (Entry[])，指向数组对象
  const count = d.add(0x20).readS32();        // _count
  if (slots.isNull() || count <= 0 || count > 16384) return [];
  const hbs = [0x28, 0x10, 0x20, 0x0, 0x18, 0x30];
  const strides = [0x18, 0x14, 0x10];
  const kos = [0x0, 0x8, 0xc];
  const vos = [0x8, 0xc, 0x10, 0x14, 0x0];
  for (const hb of hbs) for (const st of strides) for (const ko of kos) for (const vo of vos) {
    let ok = true;
    for (let i = 0; i < count; i++) {
      const e = slots.add(hb + i * st);
      const val = e.add(vo).readPointer();
      let cn = "?"; try { cn = klassNameOf(val); } catch (e) { cn = "?"; }
      if (val.isNull() || !cn.match(/Panel|Labyrinth|Map|List|Dictionary|Int32|Array/i)) { ok = false; break; }
    }
    if (ok) {
      const out = [];
      for (let i = 0; i < count; i++) {
        const e = slots.add(hb + i * st);
        let key = -1; try { key = e.add(ko).readS32(); } catch (e) {}
        const val = e.add(vo).readPointer();
        out.push({ key, val, valClass: (()=>{try{return klassNameOf(val);}catch(e){return "?";}})() });
      }
      return out;
    }
  }
  return [];
}
globalThis.readPanelDict = readPanelDict;

// 把字典条目 value 描述成可读字符串：List 直接展开整数，面板则取 BlockId + next
function describeVal(it) {
  const cn = it.valClass || "";
  if (cn.indexOf("List") >= 0) {
    let s = "?"; try { s = enumIntList(it.val); } catch (e) { s = "ERR:" + e; }
    return cn + " " + s;
  }
  if (cn.indexOf("Panel") >= 0 || cn.indexOf("Labyrinth") >= 0 || cn.indexOf("Map") >= 0) {
    let b = "?"; try { b = unboxInt(callMethod(it.val, "get_BlockId")); } catch (e) {}
    let nx = "?"; try { const nl = callMethod(it.val, "get_NextBlockIdList"); if (nl && !nl.isNull()) nx = enumIntList(nl); } catch (e) {}
    return cn + " BlockId=" + b + " next=" + nx;
  }
  return cn;
}
globalThis.describeVal = describeVal;

// 详细打印每个字典条目：key / value 类 / 内容（需先 probeMap()）
function dumpPanels() {
  if (!globalThis.LTD) { console.log("[probe] 先跑 probeMap()"); return; }
  const list = readPanelDict();
  if (!list) { console.log("[probe] panelDataDictionary 读取失败"); return; }
  console.log("===== 面板字典（共 " + list.length + " 条）=====");
  for (const it of list) {
    console.log("  key=" + it.key + "  " + describeVal(it));
  }
}
globalThis.dumpPanels = dumpPanels;

// 打印整张迷宫地图（邻接关系）
function printMap() {
  if (!globalThis.LTD) { console.log("[probe] 先跑 probeMap()"); return; }
  const d = getMapDict();
  if (!d) { console.log("[probe] panelDataDictionary 读取失败"); return; }
  const curBid = unboxInt(callMethod(globalThis.CUR, "get_BlockId"));
  console.log("===== 迷宫地图（当前节点 BlockId=" + curBid + "）=====");
  console.log("[probe] panelDataDictionary Count = " + invokeGetCount(d));
  const list = readPanelDict();
  console.log("[probe] 共 " + list.length + " 条（来源：panelDataDictionary 直接裸读）");
  for (const it of list) {
    console.log("  key=" + it.key + " -> " + describeVal(it));
  }
}
globalThis.printMap = printMap;

// 读取 List<引用类型> 的元素指针数组（object[] 元素起点尝试多种 hb）
function readRefList(listPtr) {
  const lp = ptr(listPtr);
  const arr = lp.add(0x10).readPointer();   // _items
  const size = lp.add(0x18).readS32();       // _size
  if (arr.isNull() || size <= 0 || size > 4096) return [];
  for (const hb of [0x10, 0x20, 0x18, 0x8]) {
    try {
      const cand = [];
      for (let i = 0; i < size; i++) cand.push(arr.add(hb + i * 8).readPointer());
      let objCount = 0;
      for (const p of cand) {
        if (!p.isNull()) { let cn = "?"; try { cn = klassNameOf(p); } catch (e) { cn = "?"; } if (cn !== "?" && cn.indexOf("err") < 0) objCount++; }
      }
      if (objCount >= size * 0.6) return cand;
    } catch (e) { /* 试下一个 hb */ }
  }
  return [];
}
globalThis.readRefList = readRefList;

// 打印屏幕上可见面板（PM.visualPanelList）：每个的 BlockId 与 NextBlockIdList
function dumpVisualPanels() {
  if (!globalThis.PM) { console.log("[probe] 先跑 probeMap()"); return; }
  const listPtr = globalThis.PM.add(0x70).readPointer();
  if (listPtr.isNull()) { console.log("[probe] visualPanelList 为空"); return; }
  const size = listPtr.add(0x18).readS32();
  console.log("===== visualPanelList (count=" + size + ") =====");
  const elems = readRefList(listPtr);
  let idx = 0;
  for (const p of elems) {
    if (p.isNull()) { console.log("  [" + (idx++) + "] null"); continue; }
    let cn = "?"; try { cn = klassNameOf(p); } catch (e) {}
    let b = "?"; try { b = unboxInt(callMethod(p, "get_BlockId")); } catch (e) {}
    let nx = "?"; try { const nl = callMethod(p, "get_NextBlockIdList"); if (nl && !nl.isNull()) nx = enumIntList(nl); } catch (e) {}
    console.log("  [" + (idx++) + "] " + cn + "  BlockId=" + b + "  next=" + nx);
  }
}
globalThis.dumpVisualPanels = dumpVisualPanels;

// dump 第 idx 个可视面板（PartsLabyrinthPanel）的字段，找它包着的 LabyrinthPanelData / 标号字段
function dumpVisualPanelFields(idx) {
  if (!globalThis.PM) { console.log("[probe] 先跑 probeMap()"); return; }
  const elems = readRefList(globalThis.PM.add(0x70).readPointer());
  if (!elems.length || idx < 0 || idx >= elems.length) { console.log("[probe] 无该面板（count=" + elems.length + "）"); return; }
  const p = elems[idx];
  console.log("===== visualPanel[" + idx + "] = " + p + " (" + klassNameOf(p) + ") =====");
  dumpFields(p);
}
globalThis.dumpVisualPanelFields = dumpVisualPanelFields;

// 读当前节点的真实邻接：CUR.mapInfo.<NextBlockIdList>（LabyrinthMapInfo @ CUR+0x10，邻接 List @ +0x60）
// 这给出的是 blockId 形式的"可前往节点"，比 CUR.NextBlockIdList(= [0,0]) 更可靠
function getCurNeighbors() {
  if (!globalThis.CUR) { console.log("[probe] 先跑 probeMap()"); return; }
  const curBid = unboxInt(callMethod(globalThis.CUR, "get_BlockId"));
  let nlStr = "?";
  try {
    const nl = globalThis.CUR.add(0x18).readPointer();   // LabyrinthPanelData.<NextBlockIdList>
    nlStr = enumIntList(nl);
  } catch (e) { nlStr = "ERR:" + e; }
  console.log("[probe] 当前节点 BlockId=" + curBid + "  可前往=" + nlStr);
}
globalThis.getCurNeighbors = getCurNeighbors;

// 按关键词（数组或单字符串）过滤某实例的全部方法名（含父类，跳过 lambda/编译器生成方法）
// 用于快速定位“移动/确认/选节点”相关 API。已做全量异常保护，避免遍历到坏父类指针时 fault。
function grepMethods(inst, kws) {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const kw = (typeof kws === "string") ? [kws] : kws;
  const k = ptr(inst);
  console.log("[grepMethods] " + klassNameOf(k) + "  过滤=" + JSON.stringify(kw));
  let cur = k, shown = 0, depth = 0;
  while (cur && !cur.isNull() && depth < 10) {
    depth++;
    try {
      const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
      while (true) {
        let m;
        try { m = g_il2cpp.class_get_methods(cur, iter); } catch (e) { m = ptr(0); }
        if (!m || m.isNull()) break;
        let s = "?";
        try { const mn = g_il2cpp.method_get_name(m); if (mn && !mn.isNull()) s = mn.readUtf8String(); } catch (e) {}
        if (s === "?" || isGeneratedMethod(m, s)) continue;
        let dc = "?";
        try { const mc = g_il2cpp.method_get_class(m); if (mc && !mc.isNull()) dc = g_il2cpp.class_get_name(mc).readUtf8String(); } catch (e) {}
        if (kw.some(function (x) { return s.indexOf(x) >= 0; })) { console.log("  " + s + "   <- decl:" + dc); shown++; }
      }
    } catch (e) {}
    try { cur = g_il2cpp.class_get_parent(cur); } catch (e) { cur = ptr(0); }
  }
  console.log("  (共 " + shown + " 个匹配)");
}
globalThis.grepMethods = grepMethods;

// （注：完整的 5 区域 + 节点类型 + 邻接 全地图由上方 dumpMap()（line ~1442）提供，这里不再重复定义）

// 显示当前地图状态 + 角色状态（需先 probeMap()）
function showState() {
  if (!globalThis.CUR) { console.log("[probe] 先跑 probeMap()"); return; }
  const curBid = unboxInt(callMethod(globalThis.CUR, "get_BlockId"));
  console.log("===== 地图状态（当前 BlockId=" + curBid + "）=====");
  dumpFields(globalThis.CUR);
  const next = callMethod(globalThis.CUR, "get_NextBlockIdList");
  console.log("可前往节点: " + (next && !next.isNull() ? enumIntList(next) : "(无)"));
  console.log("===== 角色状态 =====");
  dumpFields(globalThis.LTD);
  console.log("--- 参战角色 UnitParameterDictionary 的 key（unitId 列表）---");
  console.log(enumDictIntKeys(globalThis.LTD.add(0x30).readPointer()));
  console.log("--- OwnUnitInfoSet @0x28 ---");
  dumpFields(globalThis.LTD.add(0x28).readPointer());
  console.log("--- UnitAcquisitionDataList @0x180 ---");
  dumpFields(globalThis.LTD.add(0x180).readPointer());
}
globalThis.showState = showState;

// 诊断：列出每个真实 ViewLabyrinthMap 候选的 labyrinthTempData / partsLabyrinthMap 实际类名与当前节点，
// 用于确认字段偏移是否正确（不过滤，纯观察）。找到 ltd=LabyrinthTempData、pm=PartsLabyrinthPanel、
// BlockId=当前节点的那一行即为激活视图。
function diagView(limit) {
  const vk = findClass("ViewLabyrinthMap");
  if (!vk || vk.isNull()) { console.log("[probe] 未找到 ViewLabyrinthMap 类"); return; }
  const h = vk.toString(16).padStart(16, '0');
  const pat = [];
  for (let i = 0; i < 8; i++) pat.push(h.substr((7 - i) * 2, 2));
  const kpat = pat.join(' ');
  const lim = (typeof limit === "number") ? limit : 30;
  let n = 0;
  for (const r of Process.enumerateRanges('r--').filter(x => !x.file && x.size >= 0x10000).sort((a,b)=>b.size-a.size).slice(0,3)) {
    if (r.file || r.size < 0x10000) continue;
    try {
      const ms = Memory.scanSync(r.base, r.size, kpat);
      for (const m of ms) {
        const a = m.address;
        if (inLib(a)) continue;
        try {
          if (!objIsClass(a, vk)) continue;
          const ltd = a.add(0xf8).readPointer();
          const pm  = a.add(0xd0).readPointer();
          let cp = ptr(0), bid = "?";
          try { cp = ltd.add(0xd0).readPointer(); } catch (e) {}
          try { if (!cp.isNull()) { const b = callMethod(cp, "get_BlockId"); if (b && !b.isNull()) bid = b.add(0x10).readS32(); } } catch (e) {}
          console.log("[cand] " + a + "  ltd=" + ltd + "(" + klassNameOf(ltd) + ")  pm=" + pm + "(" + klassNameOf(pm) + ")  BlockId=" + bid);
          n++; if (n >= lim) return;
        } catch (e) {}
      }
    } catch (e) {}
  }
  console.log("[probe] 共 " + n + " 个候选（已显示前 " + lim + "）");
}
globalThis.diagView = diagView;

// 便捷封装：以 int 为参数的方法调用 / 拆箱 int 返回值（runtime_invoke 的 int 返回是装箱对象）
globalThis.callInt = function (o, n, v) { return safeCallInt(o, n, v); };
globalThis.unboxInt = function (p) { try { if (!p || p.isNull()) return null; return p.add(0x10).readS32(); } catch (e) { return null; } };

function main() {
  const klass = findClass(TARGET_CLASS);
  if (klass.isNull()) { console.log("[probe] 未找到类 " + TARGET_CLASS); return; }
  g_klass = klass;
  console.log("[probe] 已找到 " + TARGET_CLASS + "，开始抓取实例…");

  // 先试自动路径（静态字段；runtime_invoke 路径会崩，已弃用）
  let inst = tryStaticInstance(klass);
  if (inst) { g_inst = inst; dumpState(); }

  // 钩子兜底（重进黎明界即触发）
  hookCapture(klass);

  if (!g_inst) {
    console.log("[probe] 自动路径未命中：请退出并重进黎明界一次，或 REPL 输入 callInit()");
  }

  let lastDump = buildDumpString(); // 基线，避免启动后重复打印
  setInterval(() => {
    // 每周期重新确认静态字段里的单例实例（进黎明界可能新建/替换实例），跟踪最新
    const live = tryStaticInstance(klass);
    if (live && (!g_inst || !live.equals(g_inst))) {
      g_inst = live;
      console.log("[probe] 实例已刷新为 " + live);
    }
    if (!g_inst) return;
    // 仅在字段变化时打印，避免无变化时刷屏
    const s = buildDumpString();
    if (s !== lastDump) {
      lastDump = s;
      console.log("[probe] " + s);
    }
  }, 3000);
}

const timer = setInterval(() => {
  if (initIl2Cpp()) { clearInterval(timer); console.log("[probe] il2cpp 就绪（交互模式：已跳过 main()/hookLab()，无自动钩子/扫描）"); }
}, 250);
//



globalThis.diagKlass = function() {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return; }
  const ltk = findClass("LabyrinthTempData");
  const pmk = findClass("PartsLabyrinthMap");
  console.log("[diag] LTD klass=" + ltk + "  PM klass=" + pmk);
  if (!ltk || ltk.isNull()) { console.log("[diag] 未找到 LabyrinthTempData 类，findClass 可能有问题"); return; }
  function scanKlass(kls) {
    const out = [];
    for (const r of Process.enumerateRanges("r--").filter(x => !x.file && x.size >= 0x1000).sort((a,b)=>b.size-a.size)) {
      if (r.file || r.size < 0x1000) continue;
      try {
        const kb = kls.toString(16).padStart(16, "0").match(/../g).reverse().join(" ");
        const ms = Memory.scanSync(r.base, r.size, kb);
        for (const m of ms) {
          const a = m.address;
          try { if (objIsClass(a, kls)) out.push(a); } catch (e) {}
        }
      } catch (e) {}
    }
    return out;
  }
  const lts = scanKlass(ltk);
  console.log("[diag] LabyrinthTempData 实例数=" + lts.length + " -> " + lts.join(", "));
  if (lts.length > 0) {
    const o = lts[0];
    console.log("[diag] LTD[0]=" + o);
    try { console.log("  BlockId(int@0x44)=" + o.add(0x44).readS32()); } catch(e){ console.log("  BlockId err"); }
    try { const cp = o.add(0xD0).readPointer(); console.log("  CurrentPanel@0xD0=" + cp + "  null?" + cp.isNull()); } catch(e){ console.log("  CurrentPanel err"); }
    try { const sd = o.add(0xD8).readPointer(); console.log("  SectorData@0xD8=" + sd + "  null?" + sd.isNull()); } catch(e){ console.log("  SectorData err"); }
  }
  const pms = scanKlass(pmk);
  console.log("[diag] PartsLabyrinthMap 实例数=" + pms.length + " -> " + pms.join(", "));
};

globalThis.findMap = function() {
  if (!g_il2cpp) { console.log("[probe] il2cpp 未就绪"); return null; }
  const ltk = findClass("LabyrinthTempData");
  const cpk = findClass("LabyrinthPanelData");
  if (!ltk || ltk.isNull()) { console.log("[findMap] LabyrinthTempData 类未找到"); return null; }
  if (!cpk || cpk.isNull()) { console.log("[findMap] LabyrinthPanelData 类未找到"); return null; }
  let insts = [];
  const fast = labLtdFast();                              // ★先走零扫描（缓存 → ViewLabyrinthMap+0xF8）
  if (fast.ok) {
    insts = [fast.ltd];
    if (JS_VERBOSE) console.log("[findMap] LTD 直接取到（" + fast.how + "）= " + fast.ltd + "　★跳过堆扫描");
  } else {
    console.log("[findMap] 零扫描取 LTD 未成（" + (fast.err || "?") + "）→ 退回堆扫描");
    for (const r of Process.enumerateRanges("r--").filter(x => !x.file && x.size >= 0x1000).sort((a,b)=>b.size-a.size)) {
      if (r.file || r.size < 0x1000) continue;
      try {
        const kb = ltk.toString(16).padStart(16, "0").match(/../g).reverse().join(" ");
        const ms = Memory.scanSync(r.base, r.size, kb);
        for (const m of ms) {
          const a = m.address;
          try { if (objIsClass(a, ltk)) insts.push(a); } catch(e){}
        }
      } catch(e){}
    }
    console.log("[findMap] LabyrinthTempData 实例数=" + insts.length);
  }
  const cand = [];
  for (const o of insts) {
    let cp = null, cpNull = true;
    try { cp = o.add(0xD0).readPointer(); cpNull = cp.isNull(); } catch(e){}
    if (cpNull) continue;
    let isPanel = false;
    try { isPanel = objIsClass(cp, cpk); } catch(e){}
    if (!isPanel) continue;
    let bid = 0;
    try { bid = o.add(0x44).readS32(); } catch(e){}
    let next = [];
    try {
      const list = cp.add(0x18).readPointer();
      const size = list.add(0x18).readS32();
      const items = list.add(0x10).readPointer();
      if (size > 0 && size < 64) { for (let i=0;i<size;i++) next.push(items.add(0x20 + i*4).readS32()); }
    } catch(e){}
    cand.push({o:o, cp:cp, bid:bid, next:next});
  }
  // ★这一行在"换区途中读空"时会**每次调用**都打（一秒钟好几行）→ 默认关；
  //   真要查为什么读不到，把 JS_VERBOSE 改 true。
  if (JS_VERBOSE) console.log("[findMap] 有效活跃实例(CP 为 LabyrinthPanelData) 数=" + cand.length);
  for (const c of cand) {
    console.log("[findMap] LTD=" + c.o + "  BlockId=" + c.bid + "  CurrentPanel=" + c.cp + "  NextBlockIdList=[" + c.next.join(", ") + "]");
  }
  return cand;
};



function readListInt(listObj) {
  const out = [];
  if (!listObj || listObj.isNull()) return out;
  try {
    const items = listObj.add(0x10).readPointer();
    if (items.isNull()) return out;
    const len = items.add(0x18).readS32();      // ★数组 length 在 +0x18（原来读 +0x10 是 bounds 指针）
    if (len < 0 || len > 100000) return out;
    for (let i = 0; i < len; i++) out.push(items.add(0x20 + i*4).readS32());
  } catch(e){}
  return out;
}
// （已移除"直接改内存版" moveTo：直接写 LTD 的 BlockId/CurrentPanel 不合规范、游戏不认）
// （已清理）点面板版 moveTo（onClickPanel + b__0 直调）会撞 ART 断言，已被 moveThread/clickNodeThread 取代。

// （已清理）diagCrash —— 旧的一次性崩溃诊断（含 Process.setExceptionHandler），已移除。
function _listCount(l) {
  const exc = Memory.alloc(8); exc.writePointer(ptr(0));
  const c = g_il2cpp.object_get_class(l);
  const m = findMethodLike(c, "get_Count");
  if (!m) return -1;
  const r = g_il2cpp.runtime_invoke(m.m, l, ptr(0), exc);
  if (!exc.readPointer().isNull()) return -1;
  return r.add(0x10).readS32();
}
function _listItem(l, i) {
  const exc = Memory.alloc(8); exc.writePointer(ptr(0));
  const c = g_il2cpp.object_get_class(l);
  const m = findMethodLike(c, "get_Item");
  if (!m) return ptr(0);
  const ib = Memory.alloc(4); ib.writeInt(i);
  const pa = Memory.alloc(8); pa.writePointer(ib);
  const r = g_il2cpp.runtime_invoke(m.m, l, pa, exc);
  if (!exc.readPointer().isNull()) return ptr(0);
  return r;
}
function _getBlockId(pd) {
  const exc = Memory.alloc(8); exc.writePointer(ptr(0));
  const c = g_il2cpp.object_get_class(pd);
  const m = findMethodLike(c, "get_BlockId");
  if (!m) return -1;
  const r = g_il2cpp.runtime_invoke(m.m, pd, ptr(0), exc);
  if (!exc.readPointer().isNull()) return -1;
  return r.add(0x10).readS32();
}
// （已清理）_callMove —— 旧的"直接调 AddLabyrinthMovePostParam 发包"路径（绕过 UI 事件链），已移除。

// ---------- 走真实"确认"路径（触发 OK 处理器 b__0，等价点确认按钮） ----------
// 嵌套类全名分隔符可能是 . / / +，用后缀粗筛；但 <>c__DisplayClass26_0 在多个外层类里都可能存在，
// 所以进一步要求该类自身有方法名含 "openSelectConfirm"——只有 ViewLabyrinthMap 的那个闭包类才满足
function findClassBySuffix(suffix) {
  if (!g_il2cpp) return null;
  const domain = g_il2cpp.domain_get();
  const cnt = Memory.alloc(8);
  const asms = g_il2cpp.get_assemblies(domain, cnt);
  const nAsm = cnt.readU64().toNumber();
  for (let i = 0; i < nAsm; i++) {
    const asm = asms.add(i * Process.pointerSize).readPointer();
    const image = g_il2cpp.assembly_get_image(asm);
    if (image.isNull()) continue;
    const nCls = g_il2cpp.image_class_count(image);
    for (let j = 0; j < nCls; j++) {
      const klass = g_il2cpp.image_get_class(image, j);
      if (klass.isNull()) continue;
      const nmPtr = g_il2cpp.class_get_name(klass);
      if (nmPtr.isNull()) continue;
      const nm = nmPtr.readUtf8String();
      if (!nm || !nm.endsWith(suffix)) continue;
      // class_get_methods 是迭代器：每次返回单个方法、把遍历状态写入 iter，返回 null 结束
      const iter = Memory.alloc(Process.pointerSize);
      iter.writePointer(ptr(0));
      let ok = false;
      while (true) {
        const mm = g_il2cpp.class_get_methods(klass, iter);
        if (mm.isNull()) break;
        const sPtr = g_il2cpp.method_get_name(mm);
        if (!sPtr.isNull()) {
          const s = sPtr.readUtf8String();
          if (s && s.indexOf("openSelectConfirm") >= 0) { ok = true; break; }
        }
      }
      if (ok) return klass;  // 只有自含 openSelectConfirm 方法的闭包类（即 ViewLabyrinthMap 的）才认
    }
  }
  return null;
}
// 确认 OK 处理器：ViewLabyrinthMap.<>c__DisplayClass26_0.<openSelectConfirm>b__0
function getB0() {
  const cls = findClassBySuffix("<>c__DisplayClass26_0");
  if (!cls || cls.isNull()) { console.log("[getB0] 未找到 ViewLabyrinthMap 的 <>c__DisplayClass26_0"); return null; }
  console.log("[getB0] cls=" + cls + " name=" + g_il2cpp.class_get_name(cls).readUtf8String());
  let m = findMethodAny(cls, "<openSelectConfirm>b__0"); // 优先用 findMethodAny（b__0 是编译器生成方法）
  if (!m) {
    // 兜底：用迭代器在该类里按子串定位（防方法名编码差异）
    const iter = Memory.alloc(Process.pointerSize);
    iter.writePointer(ptr(0));
    while (true) {
      const mm = g_il2cpp.class_get_methods(cls, iter);
      if (mm.isNull()) break;
      const sPtr = g_il2cpp.method_get_name(mm);
      if (!sPtr.isNull()) {
        const s = sPtr.readUtf8String();
        if (s && s.indexOf("openSelectConfirm") >= 0) { m = mm; break; }
      }
    }
    if (!m) {
      console.log("[getB0] 未找到 <openSelectConfirm>b__0，该类方法列表:");
      const iter2 = Memory.alloc(Process.pointerSize); iter2.writePointer(ptr(0));
      while (true) {
        const mm = g_il2cpp.class_get_methods(cls, iter2);
        if (mm.isNull()) break;
        const sp = g_il2cpp.method_get_name(mm);
        if (!sp.isNull()) console.log("   " + sp.readUtf8String());
      }
      return null;
    }
  }
  return { cls, m };
}
// 在正确 attach 到 ART 运行时的上下文中执行 fn。
// 本构建实测：il2cpp_thread_attach 只登记 il2cpp 线程表、未把 art::Thread* 写进 gs:[0xe0]，
// 故托管代码里的 monitor 锁会 SEGV(libart access-violation)。优先走 Java.perform
// （JNI AttachCurrentThread，真正建立 ART 线程上下文），失败则退回 il2cpp_thread_attach，最后兜底直接执行。
function withArt(fn) {
  try {
    if (typeof Java !== 'undefined' && Java.available) return Java.perform(fn);
  } catch (e) {
    // debug 版 ART 的 suspend 检查点 brk 会被 Java 桥报成 "breakpoint triggered"，但操作已完成，属良性，吞掉
    if (String(e).indexOf('breakpoint triggered') >= 0) { console.log("[withArt] 忽略良性 breakpoint triggered（ART 检查点；操作已完成）"); return; }
    console.log("[withArt] Java.perform 失败（退回 il2cpp_thread_attach）: " + e);
  }
  if (g_il2cpp && g_il2cpp.thread_attach) {
    try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {}
  }
  return fn();
}
globalThis.withArt = withArt;

// 在"游戏自己的主线程"上执行 fn：主线程是完整 ART 线程，suspend 检查点 brk 会被 ART 正常接管，
// 不会像 Java.perform 那样把我们调用的游戏逻辑中断在半途。fn 异步执行（投递到主线程 looper）。
function withMain(fn) {
  try {
    if (typeof Java !== 'undefined' && Java.available && Java.scheduleOnMainThread) {
      Java.scheduleOnMainThread(fn);
      return true;
    }
  } catch (e) { console.log("[withMain] scheduleOnMainThread 失败: " + e); }
  return false;
}
globalThis.withMain = withMain;

// 把指针按小端拆成 8 字节扫描模板（Memory.scanSync 用空格分隔的 hex 字节）
function _ptrPattern(p) {
  return p.toString(16).padStart(16, "0").match(/../g).reverse().join(" ");
}
// 在堆里定位游戏真实创建的 <>c__DisplayClass26_0 实例：
// 其字段 <>4__this@0x10 == vm，_nextPanelData@0x18 == foundData（由 openSelectConfirm new 出来）。
// 注意：该实例的 <>9__1@0x20（Action<LabyrinthMoveReceiveParam> 回调）往往为 null（游戏只在确认按钮真正被点时才填），
// 故命中后需在 Step2 里补填合法委托，否则服务器回包会崩。
function _findDisplayClass26(vm, foundData, cls) {
  const pat = _ptrPattern(foundData);
  const ranges = Process.enumerateRanges("rw-").concat(Process.enumerateRanges("r--"))
    .filter(x => !x.file && x.size >= 0x1000).sort((a, b) => b.size - a.size);
  for (const r of ranges) {
    try {
      const hits = Memory.scanSync(r.base, r.size, pat);
      for (const h of hits) {
        const obj = h.address.sub(0x18); // _nextPanelData 在 +0x18
        try {
          if (!obj.readPointer().equals(cls)) continue;
          if (!obj.add(0x10).readPointer().equals(vm)) continue;
          if (!obj.add(0x18).readPointer().equals(foundData)) continue;
          return obj;
        } catch (e) {}
      }
    } catch (e) {}
  }
  return null;
}
// （已清理）旧的"手搓委托 + 直调 b__0"整条路径，已被 confirmThread（在游戏线程触发 b__0）取代，故移除：
//   _callOpenSelectConfirm / _delegateKlass（依赖被裁剪的反射 API：field_get_type/type_get_class 等）
//   _makeMoveCallback / _invokeConfirmB0 / confirmNow / _callMove

// 解 il2cpp 跳板：methodPointer 常是一段 `jmp rel32`(直接) 或 `jmp [rip+disp]`(间接) 跳板，Frida 无法在 jmp 上插桩。
// 追到真实函数体（同模块内的 jmp 目标）再返回；支持直接/间接两种跳板，最多追 8 级防止死循环。
function _resolveThunk(fp) {
  try {
    let p = fp;
    for (let i = 0; i < 8; i++) {
      const ins = Instruction.parse(p);
      if (!ins) break;
      const s = ins.toString();
      const op = ins.operands[0];
      if (op && s.indexOf('jmp') === 0) {
        let t = null;
        if (op.type === 'imm') {
          t = ptr(op.value);
        } else if (op.type === 'mem') {
          try { t = ptr(op.value).readPointer(); } catch (e) {}
        }
        if (t && !t.isNull()) {
          const cm = Process.findModuleByAddress(p);
          const tm = Process.findModuleByAddress(t);
          if (cm && tm && cm.path === tm.path) { p = t; continue; }
        }
      }
      break;
    }
    return p;
  } catch (e) { return fp; }
}

let g_freshClosure = null;
let g_dispCtorHooked = false;
let g_lastLoc = null;            // 上次 step1 的定位结果（供 step2 兜底扫描）
let g_lastEnterId = null;        // hookMove 观测到的真实移动 enterId（诊断用）
let g_lastCallback = null;       // hookMove 观测到的真实回调委托（诊断用）
let g_vm = null;                 // 缓存的活跃 ViewLabyrinthMap 实例（labNodes 用）

// （已清理）hookDisplayClassCtor —— 钩闭包构造器的旧方案（会撞跳板 unable-to-intercept），已移除。

/**
 * ★轻读：从 `ViewManager+0x110`（currentView）直接取 `ViewLabyrinthMap` 实例（2026-11-18）。
 *   原来 `_moveLocate` 靠 `Process.enumerateRanges + Memory.scanSync` 全堆扫类指针 —— 实测 2.6~3.7s。
 *   这里只做 3 次读 + 1 次类名比对（~1ms），再用 +0xF8(属于哪份 LTD) / +0xD0(partsMap) 校验。
 *   返回 null ⇒ 调用方退回旧的全堆扫描（不在迷宫地图 / 结构变了）。
 */
function _labyrinthMapView(ltdPtr) {
  try {
    const v = _viewManagerInst();
    if (!v || v.isNull()) return null;
    const cv = v.add(0x110).readPointer();
    if (!ptrOk(cv)) return null;
    let nm = null;
    try { nm = g_il2cpp.class_get_name(g_il2cpp.object_get_class(cv)).readUtf8String(); } catch (e) { return null; }
    if (!nm || nm.indexOf("ViewLabyrinthMap") < 0) return null;
    const parts = cv.add(0xD0).readPointer();
    if (parts.isNull()) return null;
    if (ltdPtr) {
      const ld = cv.add(0xF8).readPointer();
      if (ld.isNull() || !ld.equals(ltdPtr)) return null;   // 不是当前这份迷宫的视图
    }
    return cv;
  } catch (e) { return null; }
}

// 定位当前活跃 VM 与目标 PanelData
function _moveLocate(targetBlockId) {
  if (!g_il2cpp || !g_il2cpp.runtime_invoke) { console.log("[move] 需要 runtime_invoke 路径"); return null; }
  const ltdArr = findMap();
  if (!ltdArr || !ltdArr.length) { console.log("[move] 未找到活跃 LTD"); return null; }
  const ltd = ltdArr[0];
  const bidBefore = ltd.o.add(0x44).readS32();
  const vmk = findClass("ViewLabyrinthMap");
  if (!vmk || vmk.isNull()) { console.log("[move] ViewLabyrinthMap 类未找到"); return null; }
  const ppk = findClass("PartsLabyrinthPanel");
  if (!ppk || ppk.isNull()) { console.log("[move] PartsLabyrinthPanel 类未找到"); return null; }
  // ★轻读优先（2026-11-18）：正常在迷宫地图上是 ~1ms；只有取不到才退回全堆扫描（2.6s+）
  let vm = _labyrinthMapView(ltd.o);
  if (vm) {
    console.log("[move] 轻读 VM=" + vm);
  } else {
    console.log("[move] 轻读取不到 VM ⇒ 退回全堆扫描（慢）");
    for (const r of Process.enumerateRanges("r--").filter(x=>!x.file&&x.size>=0x1000).sort((a,b)=>b.size-a.size)) {
      if (r.file||r.size<0x1000) continue;
      try {
        const kb = vmk.toString(16).padStart(16,"0").match(/../g).reverse().join(" ");
        const ms = Memory.scanSync(r.base,r.size,kb);
        for (const m of ms) { const a=m.address; try {
          if (!objIsClass(a,vmk)) continue;
          const ld=a.add(0xF8).readPointer();
          const parts=a.add(0xD0).readPointer();
          if (!ld.isNull()&&ld.equals(ltd.o)&&!parts.isNull()) vm=a;
        } catch(e){} }
      } catch(e){}
      if (vm) break;
    }
  }
  if (!vm) { console.log("[move] 未找到已接好 parts 的活跃 VM"); return null; }
  console.log("[move] 活跃 VM=" + vm);
  const partsMap = vm.add(0xD0).readPointer();
  const listObj = partsMap.add(0x70).readPointer();
  if (listObj.isNull()) { console.log("[move] visualPanelList 为 null"); return null; }
  const count = _listCount(listObj);
  if (count < 0) { console.log("[move] 无法读取 visualPanelList 长度"); return null; }
  console.log("[move] 可视面板数=" + count);
  let found = null, foundData = null;
  for (let i=0;i<count;i++) {
    const panel = _listItem(listObj, i);
    if (panel.isNull()) continue;
    const pd = panel.add(0x70).readPointer();
    if (pd.isNull()) continue;
    const bid = _getBlockId(pd);
    if (bid === targetBlockId) { found = panel; foundData = pd; break; }
  }
  if (!found) { console.log("[move] 未在可视面板列表中找到 blockId=" + targetBlockId + " (可能不在可走范围/尚未刷新)"); return null; }
  console.log("[move] 命中可视面板=" + found + "  PanelData=" + foundData);
  return { vm, foundData, bidBefore, panel: found };
}

// （已清理）diagNode / clickNode(raw) —— 探查与"原始线程"点击的临时工具，已移除；保留 clickNodeThread。

// ============================================================================
// 【旧方案 · 手动工具】runOnGameThread / clickNodeThread / confirmThread / moveThread
// 走的是"钩 Update → 在游戏线程里 runtime_invoke 调游戏内部方法"的路子。
// 它能用（游戏线程 ART/il2cpp 上下文完整，不会野指针、不会 breakpoint triggered），但：
//   1) 会临时挂 Interceptor 钩子 → 有被反 Frida 检测的风险（弱检测，最坏闪退，不封号）；
//   2) 本质是"替游戏调用内部方法"，不如真实输入干净。
// ★ 自动流程 pcr_auto.py 已改为【真实输入注入 adb shell input tap】，全程零钩子，不使用本段。
//   本段仅保留作手动调试 / 离线工具。
// ============================================================================

// 通用：在"游戏自己的主线程"上执行 fn。挂一个每帧调用的方法(Update)，在其 onEnter(此刻正运行在游戏线程、
// ART/il2cpp 上下文完整)里调用 fn，执行后自动卸载钩子。既不用 Java.perform(躲开 Frida Java 桥)，ART 状态又正确(躲开野指针)。
function runOnGameThread(fn) {
  // 借"每帧执行的主线程方法"运行 fn。候选按"是否在所有界面都跑"排序；
  // 挂上后 1s 内没触发就自动换下一个候选，避免"挂在迷宫专用 Update 上、在其它界面永不触发"。
  const cands = [["UICamera", "Update"], ["ViewManager", "Update"], ["PartsLabyrinthMap", "Update"], ["ViewLabyrinthMap", "Update"]];
  let idx = 0;
  function tryNext() {
    if (idx >= cands.length) { console.log("[gameThread] 候选 Update 均未触发"); return; }
    const c = cands[idx++];
    const ck = findClass(c[0]);
    if (!ck || ck.isNull()) return tryNext();
    const u = findMethodAny(ck, c[1]);
    if (!u || u.isNull()) return tryNext();
    const rawM = (u && u.m) ? u.m : u;
    let fp; try { fp = _resolveThunk(methodPtr(rawM)); } catch (e) { return tryNext(); }
    if (!fp || fp.isNull()) return tryNext();
    let done = false, timer = null, listener = null;
    try {
      listener = Interceptor.attach(fp, {
        onEnter() {
          if (done) return;
          done = true;
          if (timer) { clearTimeout(timer); timer = null; }
          console.log("[gameThread][游戏线程] 命中 " + c[0] + "." + c[1] + "，执行任务");
          try { fn(); } catch (e) { console.log("[gameThread] 错误: " + e); }
          setTimeout(function () { try { listener.detach(); } catch (e) {} }, 0);
        }
      });
    } catch (e) { console.log("[gameThread] 挂钩 " + c[0] + "." + c[1] + " 失败: " + e); return tryNext(); }
    console.log("[gameThread] 已在 " + c[0] + "." + c[1] + " 挂钩，等它触发…");
    timer = setTimeout(function () {
      if (done) return;
      console.log("[gameThread] " + c[0] + "." + c[1] + " 1s 未触发，换下一个候选");
      try { listener.detach(); } catch (e) {}
      tryNext();
    }, 1000);
  }
  tryNext();
  return true;
}

// 第一步：点节点（真人路径 onPanelButtonClick），弹出"移动目标确认"框。
globalThis.clickNodeThread = function(targetBlockId) {
  const loc = _moveLocate(targetBlockId);
  if (!loc || !loc.panel || loc.panel.isNull()) { console.log("[clickNodeThread] 未定位到节点面板"); return; }
  g_lastLoc = loc;
  const k = g_il2cpp.object_get_class(loc.panel);
  const mAny = findMethodAny(k, "onPanelButtonClick");
  const m = (mAny && mAny.m) ? mAny.m : mAny;
  if (!m || m.isNull()) { console.log("[clickNodeThread] 未找到 onPanelButtonClick"); return; }
  runOnGameThread(function () {
    console.log("[clickNodeThread] 触发 onPanelButtonClick(panel=" + loc.panel + ")");
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(m, loc.panel, ptr(0), ex);
    console.log("[clickNodeThread][游戏线程] 已执行，异常=" + ex.readPointer());
  });
};

// 第二步：点"确认"按钮 —— 调用本次确认框闭包 <>c__DisplayClass26_0 的 b__0（openSelectConfirm 里挂在确认按钮上的回调）。
globalThis.confirmThread = function() {
  const loc = g_lastLoc;
  if (!loc) { console.log("[confirmThread] 请先 clickNodeThread(目标)"); return; }
  const b0 = getB0();
  if (!b0) { console.log("[confirmThread] getB0 失败"); return; }
  let t = (g_freshClosure && !g_freshClosure.isNull()) ? g_freshClosure : _findDisplayClass26(loc.vm, loc.foundData, b0.cls);
  if (!t || t.isNull()) { console.log("[confirmThread] 找不到本次确认框闭包（先 clickNodeThread 弹出确认框）"); return; }
  g_freshClosure = t;
  const m = (b0 && b0.m) ? b0.m : b0;
  console.log("[confirmThread] 将调用 b__0(this=" + t + ") —— 等价真人点“确认”");
  runOnGameThread(function () {
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(m, t, ptr(0), ex);
    console.log("[confirmThread][游戏线程] b__0 已执行，异常=" + ex.readPointer());
  });
};

// 一步到位：点节点 -> 等确认框出现 -> 点确认（均在游戏线程执行）。
globalThis.moveThread = function(targetBlockId) {
  clickNodeThread(targetBlockId);
  setTimeout(function () { console.log("[moveThread] 800ms 后触发确认"); confirmThread(); }, 800);
};

// ===================== 真实触摸注入：第一步·求屏幕坐标 =====================
// 取方法指针（兼容 findMethodAny 返回原始指针 / findMethodLike 返回 {m}）
function _mInfo(klass, name) { const m = findMethodAny(klass, name); return m ? ((m && m.m) ? m.m : m) : null; }
// 打印疑似 boxed Vector3 的返回值，尝试 +0x00 / +0x10 两种布局
function _dumpVec3(label, p) {
  if (!p || p.isNull()) { console.log("[pos] " + label + " = null"); return; }
  const f = (off) => { try { return p.add(off).readFloat(); } catch (e) { return NaN; } };
  console.log("[pos] " + label + "  @+0x00=(" + f(0) + "," + f(4) + "," + f(8) + ")  @+0x10=(" + f(0x10) + "," + f(0x14) + "," + f(0x18) + ")");
}

// 诊断：把目标节点面板的世界坐标换算成屏幕坐标（全部在游戏线程执行引擎调用）
globalThis.nodeScreenPos = function(targetBlockId) {
  const loc = _moveLocate(targetBlockId);
  if (!loc || !loc.panel) { console.log("[pos] 未定位到节点"); return; }
  runOnGameThread(function () {
    try {
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      // 1) panel.get_transform()
      const mTr = _mInfo(g_il2cpp.object_get_class(loc.panel), "get_transform");
      if (!mTr) { console.log("[pos] 未找到 get_transform"); return; }
      const tr = g_il2cpp.runtime_invoke(mTr, loc.panel, ptr(0), ex);
      console.log("[pos] transform=" + tr + "  exc=" + ex.readPointer());
      if (tr.isNull()) return;
      // 2) transform.get_position()  (Vector3)
      ex.writePointer(ptr(0));
      const mPos = _mInfo(g_il2cpp.object_get_class(tr), "get_position");
      if (!mPos) { console.log("[pos] 未找到 get_position"); return; }
      const wp = g_il2cpp.runtime_invoke(mPos, tr, ptr(0), ex);
      console.log("[pos] get_position 返回=" + wp + "  exc=" + ex.readPointer());
      _dumpVec3("world(local?)", wp);
      // 3) UICamera.mainCamera（NGUI UI 相机）
      ex.writePointer(ptr(0));
      const ucK = findClass("UICamera");
      const mCam = (ucK && !ucK.isNull()) ? _mInfo(ucK, "get_mainCamera") : null;
      const cam = mCam ? g_il2cpp.runtime_invoke(mCam, ptr(0), ptr(0), ex) : ptr(0);
      console.log("[pos] UICamera.mainCamera=" + cam + "  exc=" + ex.readPointer());
      if (cam.isNull()) { console.log("[pos] 无 UI 相机（需另找相机），暂停"); return; }
      // 相机像素尺寸（用于把统一屏幕坐标换算成像素/Android 顶点）
      try {
        const ck = g_il2cpp.object_get_class(cam);
        const mPH = _mInfo(ck, "get_pixelHeight"), mPW = _mInfo(ck, "get_pixelWidth");
        ex.writePointer(ptr(0)); const ph = mPH ? g_il2cpp.runtime_invoke(mPH, cam, ptr(0), ex) : ptr(0);
        ex.writePointer(ptr(0)); const pw = mPW ? g_il2cpp.runtime_invoke(mPW, cam, ptr(0), ex) : ptr(0);
        console.log("[pos] camera pixel = " + (pw.isNull() ? "?" : pw.add(0x10).readS32()) + " x " + (ph.isNull() ? "?" : ph.add(0x10).readS32()));
      } catch (e) {}
      // 4) RectTransformUtility.WorldToScreenPoint(Camera, Vector3) -> Vector2（静态，无重载歧义）
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      if (!mW2S) { console.log("[pos] 未找到 RectTransformUtility.WorldToScreenPoint"); return; }
      const vec = Memory.alloc(16);
      vec.writeFloat(wp.add(0x10).readFloat()); vec.add(4).writeFloat(wp.add(0x14).readFloat()); vec.add(8).writeFloat(wp.add(0x18).readFloat());
      const params = Memory.alloc(16); params.writePointer(cam); params.add(8).writePointer(vec);
      ex.writePointer(ptr(0));
      const sp = g_il2cpp.runtime_invoke(mW2S, ptr(0), params, ex);   // 静态：obj=null
      console.log("[pos] WorldToScreenPoint 返回=" + sp + "  exc=" + ex.readPointer());
      if (!sp.isNull()) console.log("[pos] 屏幕坐标(unity, 左下原点) x=" + sp.add(0x10).readFloat() + " y=" + sp.add(0x14).readFloat());
    } catch (e) { console.log("[pos] 错误: " + e); }
  });
};

// ---- 通用小工具（均需在游戏线程内调用）----
function _inv(obj, name, params) {
  const m = _mInfo(g_il2cpp.object_get_class(obj), name);
  if (!m) return ptr(0);
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  return g_il2cpp.runtime_invoke(m, obj, params ? params : ptr(0), ex);
}

/**
 * ★cs186（2026-12-08）：调**无参私有/公有方法**并把托管异常带回来（`_inv` 会吞掉）。
 * 为什么需要：通用弹窗壳的「单键」在游戏里是 `new EventDelegate(this, "onClickCenterButton")`
 * 这种**字符串反射**挂上去的；il2cpp 下 `EventDelegate.Execute` 走反射桩会直接 `int3`
 * （Frida 报 `Error: breakpoint triggered`，2026-12-08 02:10 实测），
 * 但用 `il2cpp_class_get_method_from_name` 拿到的**真方法**直调是好的 ⇒ 绕开反射。
 */
function _invEx(obj, name, params) {
  try {
    if (!obj || obj.isNull()) return { ok: false, err: "no-obj" };
    const m = _mInfo(g_il2cpp.object_get_class(obj), name);
    if (!m || m.isNull()) return { ok: false, err: "no-method:" + name };
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(m, obj, params ? params : ptr(0), ex);
    const exv = ex.readPointer();
    return { ok: exv.isNull(), ex: String(exv), err: exv.isNull() ? null : ("ex:" + (_exText(exv) || "?")) };
  } catch (e) { return { ok: false, err: "" + e }; }
}
function _str(s) {
  try { if (!s || s.isNull()) return "null"; const n = s.add(0x10).readS32(); if (n < 0 || n > 400) return "?"; return s.add(0x14).readUtf16String(n); } catch (e) { return "?"; }
}
// 单行化：UI 标签常带换行（如角色名「美里\n（夏日）」）→ 折叠成空格，日志才不会断行
function _str1(s) {
  const t = _str(s);
  return (t === "null" || t === "?") ? t : t.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}
function _uiCamera() {
  const ucK = findClass("UICamera");
  const m = (ucK && !ucK.isNull()) ? _mInfo(ucK, "get_mainCamera") : null;
  if (!m) return ptr(0);
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  return g_il2cpp.runtime_invoke(m, ptr(0), ptr(0), ex);
}
function _screenOf(obj, cam, mW2S) {
  try {
    const tr = _inv(obj, "get_transform");
    if (tr.isNull()) return null;
    const wp = _inv(tr, "get_position");
    if (wp.isNull()) return null;
    const vec = Memory.alloc(16);
    vec.writeFloat(wp.add(0x10).readFloat()); vec.add(4).writeFloat(wp.add(0x14).readFloat()); vec.add(8).writeFloat(wp.add(0x18).readFloat());
    const params = Memory.alloc(16); params.writePointer(cam); params.add(8).writePointer(vec);
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    const sp = g_il2cpp.runtime_invoke(mW2S, ptr(0), params, ex);
    if (sp.isNull()) return null;
    return { x: sp.add(0x10).readFloat(), y: sp.add(0x14).readFloat() };
  } catch (e) { return null; }
}

// 列出所有 CustomUIButton 的 名称 + 屏幕坐标（用于定位确认框的"确认/取消"按钮）
globalThis.listButtons = function() {
  const ck = findClass("CustomUIButton");
  if (!ck || ck.isNull()) { console.log("[btn] 未找到 CustomUIButton"); return; }
  const pat = _ptrPattern(ck);
  const found = [];
  const ranges = Process.enumerateRanges("rw-").concat(Process.enumerateRanges("r--")).filter(x=>!x.file&&x.size>=0x1000).sort((a,b)=>b.size-a.size);
  for (const r of ranges) {
    try { const hits = Memory.scanSync(r.base, r.size, pat); for (const h of hits) { try { if (objIsClass(h.address, ck)) found.push(h.address); } catch (e) {} } } catch (e) {}
  }
  console.log("[btn] CustomUIButton 实例数=" + found.length + "（下面只在游戏线程求 active 的坐标）");
  runOnGameThread(function () {
    try {
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      const cam = _uiCamera();
      if (!mW2S || cam.isNull()) { console.log("[btn] 无相机/换算方法"); return; }
      for (const b of found) {
        let name = "?", active = "?";
        try { name = _str(_inv(_inv(b, "get_gameObject"), "get_name")); } catch (e) {}
        try { active = String(_inv(b, "get_activeInHierarchy") !== ptr(0)); } catch (e) {}
        const s = _screenOf(b, cam, mW2S);
        if (!s) continue;
        console.log("[btn] " + b + "  name=" + name + "  screen(unity)=(" + s.x.toFixed(0) + "," + s.y.toFixed(0) + ")  [android y=" + (1080 - s.y).toFixed(0) + "]");
      }
    } catch (e) { console.log("[btn] 错误: " + e); }
  });
};

// 带 1 个 int / 1 个对象 参数的调用
function _inv1i(obj, name, i) { const m = _mInfo(g_il2cpp.object_get_class(obj), name); if (!m) return ptr(0); const b = Memory.alloc(4); b.writeInt(i); const p = Memory.alloc(8); p.writePointer(b); const ex = Memory.alloc(8); ex.writePointer(ptr(0)); return g_il2cpp.runtime_invoke(m, obj, p, ex); }
function _inv1o(obj, name, o) { const m = _mInfo(g_il2cpp.object_get_class(obj), name); if (!m) return ptr(0); const p = Memory.alloc(8); p.writePointer(o); const ex = Memory.alloc(8); ex.writePointer(ptr(0)); return g_il2cpp.runtime_invoke(m, obj, p, ex); }
// 带 (对象/Type, int) 两参的调用：如 GetComponentInChildren(Type, bool includeInactive)
function _inv2oi(obj, name, o, i) {
  const m = _mInfo(g_il2cpp.object_get_class(obj), name);
  if (!m) return ptr(0);
  const ib = Memory.alloc(4); ib.writeInt(i);
  const p = Memory.alloc(16); p.writePointer(o); p.add(8).writePointer(ib);
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  return g_il2cpp.runtime_invoke(m, obj, p, ex);
}

// 已捕获的"移动目标确认"对话框实例（由 hookMoveDialog 钩 InitializeParam 得到，避开堆扫描的元数据误命中）
let g_moveDialog = null;
globalThis.hookMoveDialog = function() {
  const dk = findClass("PartsDialogLabyrinthMoveConfirm");
  if (!dk || dk.isNull()) { console.log("[dlg] 未找到 PartsDialogLabyrinthMoveConfirm"); return; }
  const mAny = findMethodAny(dk, "InitializeParam") || findMethodAny(dk, "Awake");
  const m = (mAny && mAny.m) ? mAny.m : mAny;
  if (!m || m.isNull()) { console.log("[dlg] 未找到 InitializeParam/Awake"); return; }
  const fp = _resolveThunk(methodPtr(m));
  Interceptor.attach(fp, { onEnter(args) { try { g_moveDialog = args[0]; console.log("[dlg] 捕获对话框实例=" + args[0]); } catch (e) {} } });
  console.log("[dlg] 已挂钩 @ " + fp + "（请再点一次节点弹出对话框以捕获实例）");
};

// 定位"移动目标确认"对话框并遍历其子孙，找出其中的 CustomUIButton 及其屏幕坐标
globalThis.dialogInfo = function() {
  const dk = findClass("PartsDialogLabyrinthMoveConfirm");
  if (!dk || dk.isNull()) { console.log("[dlg] 未找到 PartsDialogLabyrinthMoveConfirm"); return; }
  let found = [];
  if (g_moveDialog && !g_moveDialog.isNull()) {
    found = [g_moveDialog];
    console.log("[dlg] 使用已捕获的对话框实例=" + g_moveDialog);
  } else {
    const pat = _ptrPattern(dk);
    const ranges = Process.enumerateRanges("rw-").filter(x=>!x.file&&x.size>=0x1000).sort((a,b)=>b.size-a.size);
    for (const r of ranges) {
      try { const hits = Memory.scanSync(r.base, r.size, pat); for (const h of hits) { try { if (objIsClass(h.address, dk)) found.push(h.address); } catch (e) {} } } catch (e) {}
    }
    console.log("[dlg] 未捕获实例，堆扫描命中=" + found.length + "（建议先 hookMoveDialog() 再点节点）");
  }
  runOnGameThread(function () {
    try {
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      const cam = _uiCamera();
      if (cam.isNull() || !mW2S) { console.log("[dlg] 无相机/换算方法"); return; }
      // 取 CustomUIButton 的 System.Type：优先 il2cpp_class_get_type
      let btnType = ptr(0), uibType = ptr(0);
      try {
        const gct = Process.findModuleByName("libil2cpp.so").findExportByName("il2cpp_class_get_type");
        const cbCls = findClass("CustomUIButton");
        if (gct && cbCls && !cbCls.isNull()) btnType = new NativeFunction(gct, "pointer", ["pointer"])(cbCls);
        const ubCls = findClass("UIButton");
        if (gct && ubCls && !ubCls.isNull()) uibType = new NativeFunction(gct, "pointer", ["pointer"])(ubCls);
      } catch (e) {}
      console.log("[dlg] 待遍历对话框数=" + found.length + "  (CustomUIButton Type=" + btnType + ")");
      let k = 0;
      for (const d of found) {
        if (k++ >= 4) break;
        const s = _screenOf(d, cam, mW2S);
        console.log("[dlg] dialog=" + d + "  screen(unity)=" + (s ? "(" + s.x.toFixed(0) + "," + s.y.toFixed(0) + ")" : "?"));
        const dlgb = d.add(0x20).readPointer();   // PartsDialogAbstract.dialogBase（弹窗外壳，含按钮）
        console.log("[dlg] dialogBase(" + d + "+0x20)=" + dlgb);
        const root = _inv(!dlgb.isNull() ? dlgb : d, "get_transform");
        if (root.isNull()) continue;
        const queue = [root]; let n = 0;
        while (queue.length && n < 400) {
          const tr = queue.shift(); n++;
          let cc = 0; try { const r = _inv(tr, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
          for (let i = 0; i < cc; i++) { const ch = _inv1i(tr, "GetChild", i); if (!ch.isNull()) queue.push(ch); }
          const gobj = _inv(tr, "get_gameObject");
          if (gobj.isNull()) continue;
          const nm = _str(_inv(gobj, "get_name"));
          let tag = "";
          if (!btnType.isNull()) { try { const c = _inv1o(gobj, "GetComponent", btnType); if (!c.isNull()) tag += " [CustomUIButton]"; } catch (e) {} }
          if (!uibType.isNull()) { try { const c = _inv1o(gobj, "GetComponent", uibType); if (!c.isNull()) tag += " [UIButton]"; } catch (e) {} }
          const ss = _screenOf(tr, cam, mW2S);
          console.log("[dlg]   节点 name=" + nm + tag + "  screen(unity)=" + (ss ? "(" + ss.x.toFixed(0) + "," + ss.y.toFixed(0) + ")  [android y=" + (1080 - ss.y).toFixed(0) + "]" : "?"));
        }
        console.log("[dlg]   遍历节点数=" + n);
      }
    } catch (e) { console.log("[dlg] 错误: " + e); }
  });
};

// 求"目标节点"与"确认按钮"的 adb 触摸坐标（屏幕固定，确认按钮为 TwoButtonRight）
globalThis.tapInfo = function(targetBlockId) {
  const loc = _moveLocate(targetBlockId);
  if (!loc || !loc.panel) { console.log("[tap] 未定位到节点"); return; }
  runOnGameThread(function () {
    try {
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      const cam = _uiCamera();
      if (!mW2S || cam.isNull()) { console.log("[tap] 无相机/换算方法"); return; }
      let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
      const s = _screenOf(loc.panel, cam, mW2S);
      if (!s) { console.log("[tap] 节点坐标求解失败"); return; }
      const ax = Math.round(s.x), ay = Math.round(H - s.y);
      console.log("[tap] 屏幕高 H=" + H + "（confirmY=" + (H - 336) + "）");
      console.log("[tap] ① 点节点 " + targetBlockId + "：  adb shell input tap " + ax + " " + ay);
      console.log("[tap] ② 等 [dlg] 捕获对话框实例 后，运行 confirmPos() 动态取确认按钮坐标");
    } catch (e) { console.log("[tap] 错误: " + e); }
  });
};

// 在"已捕获的确认框"里按名字特征动态找按钮，返回其 adb 坐标（默认 TwoButtonRight=确认）
globalThis.confirmPos = function(namePart) {
  if (!g_moveDialog || g_moveDialog.isNull()) { console.log("[dlg] 尚未捕获对话框：先 hookMoveDialog() 再点节点"); return; }
  const want = (namePart || "TwoButtonRight").toLowerCase();
  const d = g_moveDialog;
  runOnGameThread(function () {
    try {
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      const cam = _uiCamera();
      if (!mW2S || cam.isNull()) { console.log("[dlg] 无相机/换算方法"); return; }
      let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
      const dlgb = d.add(0x20).readPointer();
      const root = _inv(!dlgb.isNull() ? dlgb : d, "get_transform");
      if (root.isNull()) { console.log("[dlg] 无 transform"); return; }
      const queue = [root]; let n = 0, found = null, foundName = "";
      while (queue.length && n < 400) {
        const tr = queue.shift(); n++;
        let cc = 0; try { const r = _inv(tr, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
        for (let i = 0; i < cc; i++) { const ch = _inv1i(tr, "GetChild", i); if (!ch.isNull()) queue.push(ch); }
        const gobj = _inv(tr, "get_gameObject");
        if (gobj.isNull()) continue;
        const nm = _str(_inv(gobj, "get_name"));
        if (nm.toLowerCase().indexOf(want) >= 0) { found = tr; foundName = nm; break; }
      }
      if (!found) { console.log("[dlg] 未找到名字含 '" + want + "' 的节点"); return; }
      const s = _screenOf(found, cam, mW2S);
      if (!s) { console.log("[dlg] 坐标求解失败"); return; }
      console.log("[dlg] 确认按钮='" + foundName + "' → adb shell input tap " + Math.round(s.x) + " " + Math.round(H - s.y));
    } catch (e) { console.log("[dlg] 错误: " + e); }
  });
};

// （已清理）hookBrk / brkSkipOn / brkSkipOff —— 会破坏 ART 解释器或制造连锁野指针，已移除。

// （已清理）step1 / step2 / diagPanel / moveTo 及按钮辅助函数（_findButtonClass/_findUnityEventClass/findAllButtons/_buttonOnClick）
// —— 均为"主线程调度 / 找 Button"的旧失败方案，已被 clickNodeThread/confirmThread/moveThread 取代，故移除。
// （已清理）diagMove / installTrapLog —— 装异常处理器的调试工具（会替换 Frida 内部异常处理），已移除。

// （已清理）disasmAt / disasmMethod / diagList —— 一次性反汇编/列表诊断工具，已移除。
globalThis.hookMove = function() {
  if (!g_il2cpp || !g_il2cpp.runtime_invoke) { console.log("[hookMove] 需要 runtime_invoke 路径"); return; }
  const k = findClass("ApiManager");
  if (!k || k.isNull()) { console.log("[hookMove] 未找到 ApiManager"); return; }
  const m = findMethodLike(k, "AddLabyrinthMovePostParam");
  if (!m) { console.log("[hookMove] 未找到 AddLabyrinthMovePostParam"); return; }
  const fp = methodPtr(m.m);
  if (fp.isNull()) { console.log("[hookMove] 函数指针为空"); return; }
  Interceptor.attach(fp, {
    onEnter(args) {
      try {
        const enterId = args[1].toInt32();
        const blockId = args[2].toInt32();
        const cb = args[3];
        console.log("[hookMove] >>> AddLabyrinthMovePostParam enterId=" + enterId + " blockId=" + blockId + " callback=" + cb);
        g_lastEnterId = enterId;                 // 校准：后续 step2 直接复用
        if (!cb.isNull()) g_lastCallback = cb;   // 校准：捕获真实合法回调（含正确 invoke_impl）
        const bt = Thread.backtrace(this.context, Backtracer.ACCURATE);
        const mod = Process.findModuleByName("libil2cpp.so");
        console.log("[hookMove] 调用栈(内->外, VA=addr-modBase):");
        for (const a of bt.slice(0, 12)) {
          const off = mod ? a.sub(mod.base) : a;
          console.log("   " + a + "  VA=0x" + off.toString(16) + "  " + DebugSymbol.fromAddress(a));
        }
      } catch(e) { console.log("[hookMove] onEnter 错误: " + e); }
    }
  });
  console.log("[hookMove] 已挂钩 AddLabyrinthMovePostParam @ " + fp);
};
// （已清理）hookConfirm —— 钩 UnityEvent.AddListener 的旧方案（会破坏 UI 事件系统），已移除。

// ===== 状态机锚点：读取 ViewManager.Instance.CurrentViewId（eViewId）=====
// 供 Python(frida-python) 编排：杀进程 → 启动 → attach → 按"当前界面"决定下一步
function _viewManagerInst() {
  if (!g_il2cpp) return ptr(0);
  const k = findClass("ViewManager");
  if (!k || k.isNull()) return ptr(0);
  const mAny = findMethodAny(k, "get_Instance") || findMethodAny(k, "GetInstance");
  const m = (mAny && mAny.m) ? mAny.m : mAny;
  if (!m || m.isNull()) return ptr(0);
  if (g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  try { return g_il2cpp.runtime_invoke(m, ptr(0), ptr(0), ex); } catch (e) { return ptr(0); }
}
// ★换视图 ⇒ 让"遍历缓存"作废（2026-10-22，「战斗结束动画期卡死」修复）：
//   那两个缓存存的是**上一轮的 Transform 指针**（`_walkNodes`/`_rootWalkNodes` 1.5s TTL）。
//   战斗结束 → 结算页 Instantiate → 战斗 view 销毁，这几件事就发生在 1~2s 内 ⇒ 缓存里的指针会
//   指向**已 Destroy 的对象**，再对它们 `get_gameObject/get_childCount/get_name` 就是野指针 invoke
//   （挂死或 native 崩）。而 `viewId` 恰好是"换视图"的免费信号（状态机每轮本来就读它）⇒ 一变就清。
//
//   ⚠**故意不清 `g_dialogArea`**（2026-10-22 实机核对）：它是**长驻对象**、自带
//   `get_name() === "DialogArea"` 校验，而且上面已经加了 [MAX_CHILD_COUNT] 闸门（对象半死时
//   childCount 读成垃圾 ⇒ 直接当 0，不会展开遍历）⇒ 保留它风险可控。清掉的话每场都要重做一次
//   "从 UI 根 BFS 找 DialogArea"（实测"学习并缓存"从 215ms 涨到 847ms ✗），不划算。
let g_lastViewId = -1;
function _dropWalkCaches(why) {
  try {
    g_walkCache = null; g_walkAt = 0;
    for (const k in g_rootWalk) { try { delete g_rootWalk[k]; } catch (e) {} }
    g_resBtns.win = null; g_resBtns.fail = null;   // 结算按钮指针 ⇒ 换页必然要重学
    // ★2026-11-23 盲读根因修复：换 view = UI 树重建（游戏内重启回标题 264→77→1→2→5→259→264
    //   尤其彻底），DialogArea 也可能被销毁重建。旧指针的"名字仍叫 DialogArea"自校验拦不住——
    //   Unity 延迟销毁，旧对象 get_name 依旧返回 "DialogArea" ⇒ 死指针一直被当活的用
    //   （childCount 读 0 ⇒ 顶框=无/buttons=[]/选人结构没读到 ⇒ 开局选角干等 20min，14:42/16:15 两例）。
    //   换 view 时强制重找一次（BFS 200~800ms，换页本来就有过场，一次性成本可接受）。
    g_dialogArea = null;
  } catch (e) {}
}
globalThis.getViewId = function () {
  if (!g_il2cpp) return -1;                 // il2cpp 还没就绪（脚本会每 250ms 重试初始化）
  const vm = _viewManagerInst();
  if (vm.isNull()) return -2;               // 未取到 ViewManager 实例
  let vid = -3;
  try { vid = vm.add(0x120).readS32(); } catch (e) { return -3; }    // CurrentViewId BackingField @0x120
  // ★只认**正数** viewId（2026-10-22）：场景切换的那一两帧里这个字段可能读到 0/垃圾值，若拿它比较
  //   就会"264 → 0 → 264"来回清缓存 ⇒ 每次都重新遍历（**反而更慢**）。0/负数一律忽略、不更新基线。
  if (vid > 0 && vid !== g_lastViewId) {
    g_lastViewId = vid;
    _dropWalkCaches("view=" + vid);
  }
  return vid;
};

// ===== 按"节点名"定位（供 Python 同步调用；分辨率无关）=====
// 在调用线程上直接做 raw 调用（UI getter 不涉 Java，安全），DFS 遍历整个 UI 树，
// 只回调"屏内且激活"的节点。Python 据此把"按钮名"换成当前真实坐标。
// 遍历当前界面整棵 UI 树。wantCoords=true 时**给每个节点**算屏幕坐标（贵：3 次调用/节点）；
// false 时只取名字/激活/Transform（~5 次调用/节点）。★绝大多数场景用 false：
// 先用便宜的名字/激活态筛出候选，再只对候选调 _ndXY 算坐标（见 find/findList/dialog）。

// ★子节点数闸门（2026-10-22，「战斗结束动画期卡死」修复）：
//   读 `get_childCount` 是 `r.add(0x10).readS32()` —— 若 `t` 已被 Destroy（场景切换/结算页
//   Instantiate 的瞬间读到的就是这种"半死对象"），`r` 非空但内容是垃圾 ⇒ `cc` 可能是 0x7FFFFFFF
//   这类巨大正数 ⇒ 下面 `for (i < cc)` 变成几十万次 `GetChild` invoke ⇒ **agent 线程再也不回来**、
//   同时把游戏主线程的 il2cpp 调用槽全占住（23:03 那场卡死 + 游戏自己崩就是这个形状）。
//   ⇒ 任何"按 childCount 展开"的地方都先过这道闸：正常 UI 单节点子数不可能上百，512 足够宽松。
const MAX_CHILD_COUNT = 512;
function _childCountOf(t) {
  let cc = 0;
  try { const r = _inv(t, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) { return 0; }
  return (cc >= 0 && cc <= MAX_CHILD_COUNT) ? cc : 0;
}

function _rawWalk(cb, wantCoords, rootTr) {
  try {
    if (g_il2cpp && g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
    // rootTr 可选：只走某个子树（如 DialogArea）而不是整棵 UI 树 —— "只抓需要的内容"。
    // 整棵树实测 661 节点 ≈ 1.8s；DialogArea 子树只有几十个节点。
    let tr = (rootTr && !rootTr.isNull()) ? rootTr : null;
    if (!tr) {
      const vm = _viewManagerInst();
      if (vm.isNull()) return;
      const cv = vm.add(0x110).readPointer();
      if (cv.isNull()) return;
      tr = _inv(cv, "get_transform");
      if (tr.isNull()) return;
      let p = _inv(tr, "get_parent"); let up = 0;
      while (!p.isNull() && up < 8) { tr = p; p = _inv(tr, "get_parent"); up++; }
    }
    let cam = ptr(0), mW2S = null, H = 1080, W = 1920;
    if (wantCoords) {
      const rtu = findClass("RectTransformUtility");
      mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      cam = _uiCamera();
      if (cam.isNull() || !mW2S) return;
      try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
      try { const pw = _inv(cam, "get_pixelWidth"); if (!pw.isNull()) W = pw.add(0x10).readS32(); } catch (e) {}
    }
    const st = [{ t: tr, d: 0, pn: "" }]; let n = 0;
    while (st.length && n < 12000) {
      const it = st.pop(); const t = it.t, d = it.d; n++;
      const cc = _childCountOf(t);                            // ★脏数据闸门，见 [MAX_CHILD_COUNT]
      const kids = []; for (let i = 0; i < cc; i++) { const ch = _inv1i(t, "GetChild", i); if (!ch.isNull()) kids.push(ch); }
      // 先序 DFS：子节点逆序入栈 → 出栈即先序；父名随栈项带下去（供"最上层对话框"判定用）
      const gobj = _inv(t, "get_gameObject");
      if (gobj.isNull()) continue;
      const nm = _str(_inv(gobj, "get_name"));
      for (let i = kids.length - 1; i >= 0; i--) st.push({ t: kids[i], d: d + 1, pn: nm });
      const act = _goActive(gobj);
      let ss = null, ay = null, onscr = false;
      if (wantCoords) {
        ss = _screenOf(t, cam, mW2S);
        ay = ss ? Math.round(H - ss.y) : null;
        onscr = ss ? (ss.x >= 0 && ss.x <= W && ay >= 0 && ay <= H) : false;
      }
      // 回调返回 false → 立即结束遍历（find 找到目标即停，省掉剩下几百个节点的调用）
      if (cb({ name: nm, d: d, pn: it.pn, active: act, tr: t,
               x: ss ? Math.round(ss.x) : null, y: ay, onscreen: onscr }) === false) break;
    }
  } catch (e) { console.log("[rawWalk] 错误: " + e); }
}

// ★在子树里按节点名找一次 → 返回**父子索引路径**（如 [0,3,2]）。
//   用途：给 `labBtn` 学路径 —— 下次用 `_pathAt` 直接 GetChild 链下去（O(深度)），不再遍历。
function _pathFind(rootTr, name) {
  try {
    if (!ptrOk(rootTr)) return null;
    const st = [{ tr: rootTr, path: [] }];
    let guard = 0;
    while (st.length && guard++ < 16000) {
      const it = st.pop();
      const t = it.tr;
      if (!ptrOk(t)) continue;
      let go = null;
      try { go = _inv(t, "get_gameObject"); } catch (e) { go = null; }
      if (!ptrOk(go)) continue;
      let nm = "";
      try { nm = _str(_inv(go, "get_name")); } catch (e) {}
      if (nm === name && _goActive(go) === true) return it.path;
      let cc = 0;
      try { const r = _inv(t, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
      for (let i = cc - 1; i >= 0; i--) {
        const ch = _inv1i(t, "GetChild", i);
        if (!ch.isNull()) st.push({ tr: ch, path: it.path.concat([i]) });
      }
    }
  } catch (e) {}
  return null;
}

// 沿父子索引路径取回节点（GetChild 链；任一步断开返回 null）
function _pathAt(rootTr, path) {
  try {
    let t = rootTr;
    for (let k = 0; k < path.length; k++) {
      if (!ptrOk(t)) return null;
      const ch = _inv1i(t, "GetChild", path[k]);
      if (ch.isNull()) return null;
      t = ch;
    }
    return t;
  } catch (e) { return null; }
}

/**
 * ★DFS 找出**全部**同名节点的索引链（2026-11-16）。
 *   `_pathFind` 只返回第一个 ⇒ 三选一/多格这种"同名按钮 ×N"没法用；这个把每条路径都收下来，
 *   调用方（Python/JS）自己按屏幕坐标排序后写进 `LAB_PATHS`。
 *   只遍历一次（限 guard 16000），不是热路径。
 */
function _pathFindAll(rootTr, name, max) {
  const out = [];
  try {
    if (!ptrOk(rootTr)) return out;
    const st = [{ tr: rootTr, path: [] }];
    let guard = 0;
    while (st.length && guard++ < 16000 && out.length < (max || 8)) {
      const it = st.pop();
      const t = it.tr;
      if (!ptrOk(t)) continue;
      let go = null;
      try { go = _inv(t, "get_gameObject"); } catch (e) { go = null; }
      if (!ptrOk(go)) continue;
      let nm = "";
      try { nm = _str(_inv(go, "get_name")); } catch (e) {}
      if (nm === name && _goActive(go) === true) out.push(it.path);
      let cc = 0;
      try { const r = _inv(t, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
      for (let i = cc - 1; i >= 0; i--) {
        const ch = _inv1i(t, "GetChild", i);
        if (!ch.isNull()) st.push({ tr: ch, path: it.path.concat([i]) });
      }
    }
  } catch (e) {}
  return out;
}

// 取一次相机环境（惰性算坐标时复用，别每个节点都重新查相机）
function _camEnv() {
  try {
    const rtu = findClass("RectTransformUtility");
    const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
    const cam = _uiCamera();
    if (cam.isNull() || !mW2S) return null;
    let H = 1080, W = 1920;
    try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
    try { const pw = _inv(cam, "get_pixelWidth"); if (!pw.isNull()) W = pw.add(0x10).readS32(); } catch (e) {}
    return { cam: cam, mW2S: mW2S, H: H, W: W };
  } catch (e) { return null; }
}

// 只对"已筛出的候选节点"算屏幕坐标（android 坐标，左上原点）
function _ndXY(nd, env) {
  if (!nd || !nd.tr || !env) return null;
  const ss = _screenOf(nd.tr, env.cam, env.mW2S);
  if (!ss) return null;
  const ay = Math.round(env.H - ss.y);
  return { x: Math.round(ss.x), y: ay,
           onscreen: (ss.x >= 0 && ss.x <= env.W && ay >= 0 && ay <= env.H) };
}

// 战斗状态检测（内存字段，权威判据；偏移已与 dump.cs 核对，且与 pcrtool 一致）。
//   判定"在战斗视图"：currentView 类名含 ViewBattle
//   判定"战斗中"    ：ViewBattle.battleManager(+0x100) -> BattleManager.<GameState>(+0x1DC) == PLAY(0)
//                    eBattleGameState = { PLAY:0, IDLE:1, WAIT_WAVE_END:2, NEXT_WAVE_PROCESS:3, INVALID:-1 }
//   判定"战斗结束"  ：ViewBattle.<IsResultEnable>(+0xF0) == true（结算就绪）
//   合理性校验（同 pcrtool plausibleBM）：TimeLimit(+0x1E8) ∈ [-1,10000]、startRemainTime(+0x16C) ∈ (0,10000]
// 注意：eBattleGameState **不含胜负**；胜负要看结算对话框类名（DialogLabyrinthResult /
//       DialogQuestResultWin / DialogQuestFailed …）或 eBattleResult{WIN=0,LOSE=1,TIME_OVER=2,RETIRE=3}。
const BATTLE_GS_NAME = { 0: "PLAY", 1: "IDLE", 2: "WAIT_WAVE_END", 3: "NEXT_WAVE_PROCESS", [-1]: "INVALID" };

/**
 * 极简「当前 View 类名 + 是否在战斗」（2026-11-07）。
 *
 * `labStatus` 要 150~300ms（构造全量快照），而这里只做 3 次指针读 + 一次类名解析：
 *   ViewManager+0x110 → 当前 View → klassName 里是否含 "ViewBattle"
 * 给状态机阶段 2 判"进战斗了吗"用。
 */
function labViewQuickSnapshot() {
  const t0 = Date.now();
  const out = { view: "", inBattle: false, ms: 0 };
  try {
    const vm = _viewManagerInst();
    if (vm && !vm.isNull()) {
      const cv = vm.add(0x110).readPointer();
      if (cv && !cv.isNull()) {
        out.view = klassNameOf(cv) || "";
        out.inBattle = out.view.indexOf("ViewBattle") >= 0;
      }
    }
  } catch (e) {}
  out.ms = Date.now() - t0;
  return out;
}

/**
 * 轻量「战斗结果原始值」（2026-11-07）：判胜/负不该靠"等按钮出现"，字段里就有。
 *   resultEnable = ViewBattle+0xF0（结算按钮可点）
 *   gameState    = BattleManager+0x1DC（战斗状态机枚举，胜/负不同值 —— 待标定）
 * 只读 3 次指针 + 3 次 int，比 labStatus 快一个数量级。
 */
function labBattleResultSnapshot() {
  const t0 = Date.now();
  const out = { inBattle: false, view: "", resultEnable: null, gameState: null, ms: 0 };
  try {
    const vm = _viewManagerInst();
    if (vm && !vm.isNull()) {
      const cv = vm.add(0x110).readPointer();
      if (cv && !cv.isNull()) {
        out.view = klassNameOf(cv) || "";
        out.inBattle = out.view.indexOf("ViewBattle") >= 0;
        if (out.inBattle) {
          try { out.resultEnable = cv.add(0xF0).readU8() !== 0; } catch (e) {}
          try {
            const bm = cv.add(0x100).readPointer();
            if (ptrOk(bm)) out.gameState = bm.add(0x1DC).readS32();
          } catch (e) {}
        }
      }
    }
  } catch (e) {}
  out.ms = Date.now() - t0;
  return out;
}

function battleStateSnapshot() {
  const out = { inBattle: false, viewClass: null, gameState: null, gameStateName: null, resultEnable: null, plausible: null };
  try {
    const vm = _viewManagerInst();
    if (vm.isNull()) return out;
    const cv = vm.add(0x110).readPointer();
    if (cv.isNull()) return out;
    out.viewClass = klassNameOf(cv);
    if (!out.viewClass || out.viewClass.indexOf("ViewBattle") < 0) return out;   // 不在战斗视图
    out.inBattle = true;
    out.resultEnable = (cv.add(0xF0).readU8() !== 0);                          // IsResultEnable
    const bm = cv.add(0x100).readPointer();                                    // ViewBattle.battleManager
    if (ptrOk(bm)) {
      const gs = bm.add(0x1DC).readS32();                                      // BattleManager.GameState
      const tl = bm.add(0x1E8).readFloat();                                    // TimeLimit
      const srt = bm.add(0x16C).readFloat();                                   // startRemainTime
      const okTL = (tl >= -1 && tl <= 10000), okSRT = (srt > 0 && srt <= 10000);
      out.plausible = (gs >= -1 && gs <= 3) && okTL && okSRT;
      if (gs >= -1 && gs <= 3) { out.gameState = gs; out.gameStateName = BATTLE_GS_NAME[gs] || ("?" + gs); }
    }
  } catch (e) {}
  return out;
}

/**
 * ★轻量「战斗逻辑进度」（2026-12-07）：给 180s 战斗逻辑帧看门狗用。
 *   act = round((startRemainTime - restTime) / dtFixed)   // 战斗逻辑帧（反推）
 *   dec = *(bm+0x1D4) ^ *(bm+0x1D0)                      // 战斗渲染帧
 * 只读、不扫内存；由 gameTick 每 1s 调一次，热路径只有几次指针/字段读。
 */
function battleProgressSnapshot() {
  const out = { inBattle: false, resultEnable: null, gameState: null,
                act: null, dec: null, rest: null, srt: null, dt: null, err: null };
  try {
    const vm = _viewManagerInst();
    if (!vm || vm.isNull()) return out;
    const cv = vm.add(0x110).readPointer();
    if (!cv || cv.isNull()) return out;
    const vn = klassNameOf(cv) || "";
    if (vn.indexOf("ViewBattle") < 0) return out;
    out.inBattle = true;
    try { out.resultEnable = cv.add(0xF0).readU8() !== 0; } catch (e) {}
    const bm = cv.add(0x100).readPointer();
    if (!ptrOk(bm)) return out;
    try { out.gameState = bm.add(0x1DC).readS32(); } catch (e) {}
    try { out.rest = bm.add(0x1E8).readFloat(); } catch (e) {}
    try { out.srt = bm.add(0x16C).readFloat(); } catch (e) {}
    try { out.dt = bm.add(0x288).readFloat(); } catch (e) {}
    try {
      const a = bm.add(0x1D0).readS32();
      const b = bm.add(0x1D4).readS32();
      out.dec = (a ^ b) >>> 0;
    } catch (e) {}
    if (out.dt !== null && isFinite(out.dt) && out.dt > 0 &&
        out.srt !== null && isFinite(out.srt) && out.srt > 0 &&
        out.rest !== null && isFinite(out.rest)) {
      out.act = Math.round((out.srt - out.rest) / out.dt);
    }
  } catch (e) { out.err = String(e); }
  return out;
}

// ── 共享遍历缓存（性能关键）──
// 每轮状态机要"整棵树的节点快照"好几次（dialog / find / findList / tree），
// 而一次全树遍历 ≈ 661 节点 × 数次 runtime_invoke（模拟器上几百 ms）。
// 用 TTL 把它们合并成"每 250ms 最多真正遍历一次"，其余调用读缓存 —— 直接把每轮的
// 遍历开销从 2~3 次降到 ~1 次（这是"每一步都有延迟"的主要来源之一）。
let g_walkCache = null, g_walkAt = 0;
// ★TTL 250ms → **1500ms**（2026-10-16，哨兵实锤 `[slow] findList 2455ms` / `findTextList 2459ms`）：
//   整树遍历一次 ≈1.8s，而"一轮一次"的调用 ≈2.5s 才来一次 ⇒ 250ms 的 TTL 等于**每轮都真扫** ✗。
//   1.5s 让"同一页面停留期间的多轮调用"复用同一次遍历（页面真变了最多晚 1.5s 看到 —— 我们的点击后面
//   都有 delay，且关键路径（战斗结算探测）走的是带根的 [_rootWalkNodes] 缓存，不受这里影响 ✓）。
const WALK_TTL_MS = 1500;

function _walkNodes() {
  const now = Date.now();
  if (g_walkCache && (now - g_walkAt) < WALK_TTL_MS) return g_walkCache;
  const out = [];
  _opBegin("walkNodes(全树遍历)");
  try { _rawWalk(function (nd) { out.push(nd); }, false); } catch (e) {}   // false=不算坐标（省 ~3 次调用/节点）
  finally { _opEnd(); }
  // ★TTL 时间戳必须取在**扫描结束**之后（2026-10-16 修）：
  //   整树 661 节点 ≈2s > TTL 250ms，而原来记的是"扫描**开始**时刻" ⇒ 扫描一返回缓存就已过期
  //   ⇒ **每一个 find/findList/dialog 调用都要重扫一遍**（预览页一轮里有 3 次 find ⇒ 一轮 6s+，
  //   实测"看七八秒敌人"就是这个）。改成结束后取，同一轮里连续的几次调用就能共用这一次扫描。
  g_walkCache = out; g_walkAt = Date.now();
  return out;
}

// 取"当前最上层对话框"的名字 —— 解决"多对话框同时 active、按名字找会拿到被盖住的那个"。
// 依据：DialogArea 的子节点里，**后入的子节点在 Unity 里渲染在上层**（实测：
//   战斗格子预览 = DialogQuestDetail(Clone)，队伍编组 = DialogCommonPartyEdit(Clone)，
//   两者会同时 active 且都是 DialogArea 的子节点，靠 activeInHierarchy 完全分不出来）。
// 先序 DFS 会按兄弟顺序访问，故"最后一个匹配的"就是最上层的那个。
let g_dialogArea = null;   // 缓存 DialogArea 的 Transform（长驻对象，指针对不上就重找）
let g_footerTr = null;     // ★2026-11-12：底部导航层 `PartsFooter` 的 Transform（`_subtreeRoot("footer")` 用）
let g_dlgBfs = 0;          // DialogArea 被"重扫"的次数（用于诊断：每轮都在涨 ⇒ 缓存失配 → 全树 BFS 开销）
let g_vmScans = 0;         // ★查"活跃 ViewManager"时的**全堆扫描**次数（1~2s 级的重活；Python 侧看到它涨就出声）

// ★失败退避（2026-10-12 性能修复）：找不到 DialogArea 时（换页中/不在迷宫），原来**每次调用**
//   都重做"向上 8 层 + 全树 BFS（最多 12000 节点）"；而调用方在缓存为空时每轮都会来问 ⇒ 白烧。
//   改成：找失败后 1s 内直接返回 null；找到就清零。bgs 计数仍在真扫的那层（诊断口径不变）。
var g_dlgAreaFailAt = 0;
const DLG_AREA_BACKOFF_MS = 1000;
function _findDialogAreaTr() {
  if (Date.now() - g_dlgAreaFailAt < DLG_AREA_BACKOFF_MS) return null;
  const _r = _findDialogAreaTrRaw();
  if (_r && !_r.isNull()) { g_dlgAreaFailAt = 0; return _r; }
  g_dlgAreaFailAt = Date.now();
  return null;
}
function _findDialogAreaTrRaw() {
  g_dlgBfs++;
  try {
    const vm = _viewManagerInst();
    if (vm.isNull()) return null;
    const cv = vm.add(0x110).readPointer();
    if (cv.isNull()) return null;
    let tr = _inv(cv, "get_transform");
    if (tr.isNull()) return null;
    let p = _inv(tr, "get_parent"); let up = 0;
    while (!p.isNull() && up < 8) { tr = p; p = _inv(tr, "get_parent"); up++; }
    const q = [tr]; let n = 0;
    while (q.length && n < 12000) {
      const t = q.shift(); n++;
      const gobj = _inv(t, "get_gameObject");
      if (!gobj.isNull() && _str(_inv(gobj, "get_name")) === "DialogArea") return t;
      const cc = _childCountOf(t);                          // ★脏数据闸门，见 [MAX_CHILD_COUNT]
      for (let i = 0; i < cc; i++) { const ch = _inv1i(t, "GetChild", i); if (!ch.isNull()) q.push(ch); }
    }
  } catch (e) {}
  return null;
}

// 取"当前最上层对话框"的名字。
// 依据：DialogArea 的子节点里，**后入的子节点在 Unity 里渲染在上层**（实测：
//   战斗格子预览 = DialogQuestDetail(Clone)，队伍编组 = DialogCommonPartyEdit(Clone)，
//   两者会同时 active、都是 DialogArea 的子节点，靠 activeInHierarchy 完全分不出来）。
// 性能：走"缓存 DialogArea + 只数它的子节点"（约 15 次调用），**不要**每次全树遍历
// （661 节点 × 若干 invoke ≈ 3000 次调用，每轮多花几百毫秒，是每步卡顿的来源之一）。
// DialogArea 的 Transform（带缓存 + 失配重找）。给"只遍历子树"的调用当根用。
function _dialogAreaTr() {
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    return (g_dialogArea && !g_dialogArea.isNull()) ? g_dialogArea : null;
  } catch (e) { return null; }
}

/**
 * 窗口名归一化（2026-11-06 状态机基础设施）：
 *   `DialogLabyrinthSelection(Clone)` → `DialogLabyrinthSelection`
 *   `DialogCommonBig(Instance)`      → `DialogCommonBig`
 * 只去掉 Unity 实例化后缀，**不碰业务前缀**——状态机要拿它当稳定 key。
 */
function _normWindowName(nm) {
  if (!nm) return "";
  let s = String(nm);
  // 反复剥掉末尾的 (...) 后缀（可能嵌套，如 Name(Clone)(1)）
  for (let i = 0; i < 3; i++) {
    const t = s.replace(/\s*\([^()]*\)\s*$/, "").trim();
    if (t === s) break;
    s = t;
  }
  return s;
}

/**
 * 轻量「当前窗口 + 编组页队伍索引」（2026-11-07，Boss 三队状态机）。
 *
 * Boss 战的 3 个队挤在同一个 `DialogCommonPartyEdit` 里，点「战斗开始」多数是**切到下一队**，
 * 窗口名不变 ⇒ 只看窗口判不出"点没点上"。`nowSelectParty`（DialogCommonPartyEdit+0x208 → +0x148）
 * 就是当前选中的队伍索引，把它和窗口名组合成二元判据。
 *
 * 返回 `{ top, idx, ms }`：top=归一化窗口名，idx=当前队伍（-1 = 读不到/不在编组页）。
 */
/**
 * 轻量「单个角色的图标坐标」（2026-11-07）：只对**命中 uid 的那一个** icon 做投影。
 *
 * `labParty` 慢的根源是一次给 21 个 icon 全做 world-to-screen（~700ms），
 * 而编队时每次只需要"我要点的那个人"在哪 ⇒ 1 次投影 ≈ 20ms。
 *
 * ★`via` 决定**先找哪个区域**（2026-11-07，与 Kotlin 端 `findUnitCoord` 同款，两边不能混用）：
 *   · `"槽位"` → 队伍那一排（`plate+0xC8`）优先 —— **撤人**点的是底排那张卡，
 *     点角色一览里的同 id 卡**不会撤人**；
 *   · `"一览"`/其它 → 角色一览（`scrollController+0x70 useUnitIconList`）优先 —— **加人**点的是一览里那张。
 *   一览的卡还必须落在**裁剪带**内才算可点（同 `labPartySnapshot` 的 `vis` 规则）。
 *
 * @param uid 目标角色 id
 * @param via "槽位" / "一览"（可空 = 一览优先）
 * @return `{ top, uid, via, src, found, x, y, ms }`
 */
function labPartyIconPosSnapshot(uid, via) {
  const t0 = Date.now();
  const out = { top: "", uid: uid | 0, via: (via || ""), src: "", found: false, x: 0, y: 0, ms: 0 };
  try {
    out.top = _normWindowName(_topDialogName() || "");
    if (out.top === "DialogCommonPartyEdit") {
      let d = g_partyDlg;
      if (!d || d.isNull()) {
        const f = labPartyFind();
        if (f && f.ok) { d = f.ptr; g_partyDlg = d; }
      }
      if (d && !d.isNull()) {
        const abs = d.add(0x208).readPointer();
        if (ptrOk(abs)) {
          const env = _camEnv();
          const slotIcons = [];        // 队伍那一排（plate+0xC8，5 格）
          const listIcons = [];        // 角色一览（scrollController+0x70）
          let band = null;             // 一览的裁剪带（可见性判定）
          try {
            const plate = abs.add(0x68).readPointer();
            if (ptrOk(plate)) {
              const arr = plate.add(0xC8).readPointer();
              let size = 0; try { size = arr.add(0x18).readS32(); } catch (e) {}
              if (size > 0 && size <= 30) {
                for (let i = 0; i < size; i++) {
                  let ic = null; try { ic = arr.add(0x20 + i * 8).readPointer(); } catch (e) { continue; }
                  if (ptrOk(ic)) slotIcons.push(ic);
                }
              }
            }
          } catch (e) {}
          try {
            const sc = abs.add(0x70).readPointer();
            if (ptrOk(sc)) {
              const lst = sc.add(0x70).readPointer();
              let n = ptrOk(lst) ? listCount(lst) : 0;
              if (n > 0) n = Math.min(n, 64);
              const items = ptrOk(lst) ? lst.add(0x10).readPointer() : ptr(0);
              for (let i = 0; i < n; i++) {
                const ic = ptrOk(items) ? items.add(0x20 + i * 8).readPointer() : ptr(0);
                if (ptrOk(ic)) listIcons.push(ic);
              }
              try {
                const cc = sc.add(0x20).readPointer();
                if (ptrOk(cc)) {
                  const pan = cc.add(0x28).readPointer();
                  if (ptrOk(pan)) band = (_panelClipScreen(pan, env) || {}).band || null;
                }
              } catch (e) {}
            }
          } catch (e) {}
          const wantSlot = (out.via === "槽位" || out.via === "slot");
          const order = wantSlot ? ["slot", "list"] : ["list", "slot"];
          for (const src of order) {
            const arr = src === "slot" ? slotIcons : listIcons;
            for (const icon of arr) {
              let u = 0; try { u = partyUnitIdOfIcon(icon).unitId; } catch (e) {}
              if (u !== out.uid) continue;
              if (!env) break;
              let ss = null;
              try { ss = _screenOf(icon, env.cam, env.mW2S); } catch (e) {}
              if (!ss) continue;
              const x = Math.round(ss.x), y = Math.round(env.H - ss.y);
              if (src === "list" && band) {
                const m = 10;
                if (!(x >= band.left + m && x <= band.right - m && y >= band.top + m && y <= band.bottom - m)) continue;
              }
              out.x = x; out.y = y; out.found = true; out.src = src;
              break;
            }
            if (out.found) break;
          }
        }
      }
    }
  } catch (e) {}
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★「角色一览」当前窗口的 unitId 列表（2026-11-07，**不投影** ⇒ ~1ms）。
 *
 * 来源：`abs(DialogCommonPartyEdit+0x208) +0x70` = scrollController → `+0x70 useUnitIconList`
 *   （滑走就换内容的那一屏"内容对象"）。
 *
 * ★为什么单独要这个：**滚动一览**时"队伍那一排"（`plate+0xC8`）**不会变**，只有一览会变 ⇒
 *   判断"滚到位了没"必须看**一览**的列表，不能看槽位。
 */
function _partyListIds(abs) {
  const out = [];
  try {
    if (!ptrOk(abs)) return out;
    const sc = abs.add(0x70).readPointer();
    if (!ptrOk(sc)) return out;
    const lst = sc.add(0x70).readPointer();
    let n = ptrOk(lst) ? listCount(lst) : 0;
    if (n > 0) n = Math.min(n, 64);
    const items = ptrOk(lst) ? lst.add(0x10).readPointer() : ptr(0);
    for (let i = 0; i < n; i++) {
      const ic = ptrOk(items) ? items.add(0x20 + i * 8).readPointer() : ptr(0);
      // ★空指针**跳过**（与 `labPartySnapshot` 的 `scrollIcons` 循环同款）——
      //   两边列表必须逐项一致，否则"Kotlin 侧快照签名"和"agent 侧轻量签名"对不上。
      if (!ptrOk(ic)) continue;
      let uid = 0;
      try { uid = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
      out.push(uid);
    }
  } catch (e) {}
  return out;
}

/**
 * 轻量「编队决策包」（2026-11-07）：决策真正需要的三样东西，**不读坐标、不读名字**。
 *
 * `labParty` 是"全量压缩包"（21 个 icon 各做一次投影 + 3 个 label，893ms），
 * 而编队决策只用：屏上是谁（ids）、已编了谁（members）、当前第几队（idx）。
 *
 * 返回 `{ top, idx, ids[], listIds[], members[], ms }`；ids 里 0 = 空槽。
 */
function labPartyPlanSnapshot() {
  const t0 = Date.now();
  const out = { top: "", idx: -1, ids: [], listIds: [], members: [], ms: 0 };
  try {
    out.top = _normWindowName(_topDialogName() || "");
    if (out.top === "DialogCommonPartyEdit") {
      let d = g_partyDlg;
      if (!d || d.isNull()) {
        const f = labPartyFind();
        if (f && f.ok) { d = f.ptr; g_partyDlg = d; }
      }
      if (d && !d.isNull()) {
        const abs = d.add(0x208).readPointer();
        if (ptrOk(abs)) {
          try { out.idx = abs.add(0x148).readS32(); } catch (e) {}
          out.listIds = _partyListIds(abs);
          const plate = abs.add(0x68).readPointer();
          if (ptrOk(plate)) {
            try {
              const nm = plate.add(0x178).readPointer();
              out.members = _intListOf(nm) || [];
            } catch (e) {}
            const arr = plate.add(0xC8).readPointer();
            let size = -1;
            try { size = arr.add(0x18).readS32(); } catch (e) {}
            if (size > 0 && size <= 30) {
              for (let i = 0; i < size; i++) {
                let icon = null;
                try { icon = arr.add(0x20 + i * 8).readPointer(); } catch (e) { continue; }
                // ★空指针**跳过**（与 `labPartySnapshot` 的 `icons` 循环同款）——
                //   两边列表必须逐项一致，否则"Kotlin 侧快照签名"和"agent 侧轻量签名"对不上。
                if (!ptrOk(icon)) continue;
                let uid = 0;
                try { uid = partyUnitIdOfIcon(icon).unitId; } catch (e) {}
                out.ids.push(uid);
              }
            }
          }
        }
      }
    }
  } catch (e) {}
  out.ms = Date.now() - t0;
  return out;
}

/**
 * 轻量「编队页图标清单」（2026-11-07）：只读 `PartsPartyEditPlate+0xC8` 数组的
 * **长度 + 每格 unitId**，不读坐标/名字/相机投影（那些才是 `labParty` 的大头）。
 *
 * 用途：替代编队流程里的两个固定等待（进场 1.5s、滚动后 1.5s）——
 *   · 进场：轮询到 `ids` 非空且连续两次相同 ⇒ 卡片铺好了；
 *   · 滚动：轮询到 `ids` 变化 ⇒ 滚到位了。
 *
 * 返回 `{ top, idx, count, ids[], ms }`；**ids 里的 0 = 空槽/读不到**。
 */
function labPartyIconsSnapshot() {
  const t0 = Date.now();
  const out = { top: "", idx: -1, count: -1, ids: [], listIds: [], ms: 0 };
  try {
    out.top = _normWindowName(_topDialogName() || "");
    if (out.top === "DialogCommonPartyEdit") {
      let d = g_partyDlg;
      if (!d || d.isNull()) {
        const f = labPartyFind();
        if (f && f.ok) { d = f.ptr; g_partyDlg = d; }
      }
      if (d && !d.isNull()) {
        const abs = d.add(0x208).readPointer();
        if (ptrOk(abs)) {
          try { out.idx = abs.add(0x148).readS32(); } catch (e) {}
          out.listIds = _partyListIds(abs);
          const plate = abs.add(0x68).readPointer();
          if (ptrOk(plate)) {
            const arr = plate.add(0xC8).readPointer();
            let size = -1;
            try { size = arr.add(0x18).readS32(); } catch (e) {}
            out.count = size;
            if (size > 0 && size <= 30) {
              for (let i = 0; i < size; i++) {
                let icon = null;
                try { icon = arr.add(0x20 + i * 8).readPointer(); } catch (e) { continue; }
                // ★空指针**跳过**（与 `labPartySnapshot` 的 `icons` 循环同款）——
                //   两边列表必须逐项一致，否则"Kotlin 侧快照签名"和"agent 侧轻量签名"对不上。
                if (!ptrOk(icon)) continue;
                let uid = 0;
                try { uid = partyUnitIdOfIcon(icon).unitId; } catch (e) {}
                out.ids.push(uid);
              }
            }
          }
        }
      }
    }
  } catch (e) {}
  out.ms = Date.now() - t0;
  return out;
}

function labPartyIdxSnapshot() {
  const t0 = Date.now();
  const out = { top: "", idx: -1, ms: 0 };
  try {
    out.top = _normWindowName(_topDialogName() || "");
    if (out.top === "DialogCommonPartyEdit") {
      let d = g_partyDlg;
      if (!d || d.isNull()) {
        const f = labPartyFind();
        if (f && f.ok) { d = f.ptr; g_partyDlg = d; }
      }
      if (d && !d.isNull()) {
        const abs = d.add(0x208).readPointer();
        if (ptrOk(abs)) out.idx = abs.add(0x148).readS32();
      }
    }
  } catch (e) {}
  out.ms = Date.now() - t0;
  return out;
}

/**
 * 轻量「当前窗口」：只走 DialogArea 的子节点，**不构造快照、不扫全树**。
 * 给状态机做 60ms 级轮询用（`labStatus` 要 150~300ms，太慢）。
 *
 * 返回 `{ top, raw, ms }`：top = 归一化名（空串 = 没有对话框），raw = 原始名。
 */
function labTopSnapshot() {
  const t0 = Date.now();
  const out = { top: "", raw: "", ms: 0 };
  try {
    const raw = _topDialogName() || "";
    out.raw = raw;
    out.top = _normWindowName(raw);
  } catch (e) {}
  out.ms = Date.now() - t0;
  return out;
}

function _topDialogName() {
  try {
    const t = _topDialogGo();
    return t ? t.name : null;
  } catch (e) { return null; }
}

// ★★"当前最上层对话框"—— **唯一权威实现**（2026-11-08）。
//   DialogArea 的子节点里，取**索引最大的、active 的、名字以 "Dialog" 开头**的那个。
//   ★`_topDialogName`（labTop，仪表盘/状态机用）和 `_findExTopPart`（EX 三连页查找用）
//     **必须用同一个**判定 —— 否则两边认为"最上层"是不同的一层：
//     实测 2026-11-08：labTop 说最上层已是 DialogCommonBig(setting 页)，
//     而 EX 查找因为"这一层没命中就往下一层退" ⇒ 一直读到下面那层仍 active 的
//     ①特别装备设定(party) ⇒ 签名永远不变 ⇒ 误判"点击没生效" ⇒ 多点
//     ⇒ 决策跳成「取消」⇒ **点到了不该点的按钮**。
// ★cs196b（2026-12-08 用户实测）：结算后游戏会留一层**没初始化的 DialogCommon* 空壳**压在真页上
//   （实测：DialogCommonBig 空壳压在「宝箱开封结果」DialogCommonFullSize 之上）——
//   空壳 `baseParam@0x128 == null`、`partsDialog@0x120 == null`，它的 `onClickCenterButton` 和
//   `Hide()` 都直接 NRE，但它是 active 的，`_topDialogGo` 按"最后一个 active Dialog*"就会选中它
//   ⇒ 直调打空、真实点击也被它的按钮 collider 吃掉。
//   ⇒ 打开这个开关后，`_topDialogGo` 跳过"DialogCommon* 且**判定为空壳**"的层。
//   App 侧只在**结算页之后**打开（前面几页从没出过这个问题，不扩大影响面）。
let g_skipHollowDlg = false;

// ★★cs198（2026-12-08 实机推翻 cs196 判据）：**`partsDialog==null` 不是空壳判据**！
//   3 屏在的时候实测：4 屏那层 `DialogCommonBig` 的 `partsDialog@0x120 == 0x0`、`baseParam` 却非空
//   —— 它是**真正的 4 屏**（点它的 `CenterButtonCallback.Invoke` 能正常退出迷宫）。
//   按旧判据会被当成空壳跳过 ⇒ `labTop` 返回空串 ⇒ App 以为"没有弹窗"，直接卡死。
//
//   ★★cs202（2026-12-08 实测）：**改回 `baseParam@0x128 == null`**。
//   cs201 试过 `mainObj@0x90 == null`，实测 **真的 4 屏 mainObj 也是 null**（那次 4 屏 baseParam/parts
//   都非空、真实点击能正常回 top）⇒ 该判据把真页也判成空壳（只是 GetComponent 恰好没取到组件才没误伤），
//   等于空转。`baseParam` 才是可靠信号：`InitializeDialog()` 一定赋它，空壳必为 0；
//   实测两次 3/4 屏、两屏都是非空，空壳那次确实是 0。
//
//   ★轻量（用户："需要每个都是轻量读取或者精确读取，不要全局扫描"）：这条判据会被
//   `labTop`/`labDlgClosing`/`labDlgBox`/`labTreasureBox` 每拍各调一次 ⇒ 必须 O(1)：
//     · 类名只 `findClass` 一次（`g_hollowK` 缓存）；
//     · 组件只 `GetComponent`（不含子节点搜索），拿不到就**判非空壳**（宁可不动，不能误杀真页）。
function _dlgHollow(go) {
  try {
    if (g_hollowK === undefined) g_hollowK = findClass("DialogBase");
    const k = g_hollowK;
    if (!k || k.isNull()) return false;
    const t = _typeOf(k);
    if (t.isNull()) return false;
    let c = _inv1o(go, "GetComponent", t);
    if (!c || c.isNull()) c = _inv1o(go, "GetComponentInChildren", t);
    // ★取不到组件 ⇒ **不算空壳**（宁可不动，也不能把真页跳过去）
    if (!c || c.isNull()) return false;
    // 判据：`baseParam@0x128 == null` ⇒ 没走过 InitializeDialog（空壳）
    return !ptrOk(c.add(0x128).readPointer());
  } catch (e) { return false; }
}
let g_hollowK;

function _topDialogGo(preferOverlay) {
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    if (!g_dialogArea || g_dialogArea.isNull()) return null;
    let cc = 0;
    try { const r = _inv(g_dialogArea, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
    let go = null, nm = "";
    let ogo = null, onm = "";
    for (let i = 0; i < cc; i++) {          // 正序：后者覆盖前者 = 更上层
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (ch.isNull()) continue;
      const gobj = _inv(ch, "get_gameObject");
      if (gobj.isNull()) continue;
      const n = _str(_inv(gobj, "get_name"));
      if (!/^Dialog/.test(n)) continue;
      if (_goActive(gobj) !== true) continue;
      // ★cs196b：跳过没初始化的 DialogCommon* 空壳（partsDialog@0x120 为空）
      if (g_skipHollowDlg && /^DialogCommon/.test(n) && _dlgHollow(gobj)) continue;
      go = gobj; nm = n;
      // ★2026-11-11（商店卡片实测）：`DialogLabyrinthShop` 是**底层页面**，但它的节点索引
      //   反而比后弹的确认框大 ⇒ 只看"索引最大"会把商店当成最上层，叠加在上面的
      //   「购买完毕 / 角色加入」全被忽略（日志：DialogCommonMiddle✓ 和 DialogLabyrinthShop✓
      //   同时 active，却读到商店）。商店链需要 `preferOverlay=true`：优先取**非商店**的 active Dialog。
      if (preferOverlay && n.indexOf("DialogLabyrinthShop") < 0) { ogo = gobj; onm = n; }
    }
    if (preferOverlay && ogo) return { go: ogo, name: onm };
    return go ? { go: go, name: nm } : null;
  } catch (e) { return null; }
}

/**
 * ★★259「出发」按钮的**字段直取**（2026-11-12 用户："应该有一种直接通过节点的读取方式"）。
 *
 * `ViewLabyrinthTop`（dump.cs）：
 *   `challengeButton` @ **0xE8**（`CustomUIButton` 子类 `LabyrinthChallengeButton`）← 就是"出发"
 *   其它菜单按钮：rewardList 0xF0 / reinforcement 0xF8 / mission 0x100 / pictureBook 0x108
 *   `labyrinthTempData` @0x130
 * ⇒ 零遍历：当前 View 就是这个类时，读 +0xE8 → `get_transform` → 相机投影，直接得到按钮坐标。
 *   不需要 findList、不需要学坐标、不依赖任何缓存。
 *
 * 返回：{ok, x, y, active, cls, ms, err}
 *   · ok=false 时 `err` 说明断在哪一步（no-vm / no-view / not-top / no-btn / no-tr / no-cam）
 */
function labStartBtnSnapshot() {
  const out = { ok: false, x: 0, y: 0, active: false, cls: "", ms: 0, err: null };
  const t0 = Date.now();
  try {
    const vm = _viewManagerInst();
    if (!vm || vm.isNull()) { out.err = "no-vm"; out.ms = Date.now() - t0; return out; }
    const cv = vm.add(0x110).readPointer();
    if (!ptrOk(cv)) { out.err = "no-view"; out.ms = Date.now() - t0; return out; }
    try { out.cls = klassNameOf(cv); } catch (e) {}
    if (!/ViewLabyrinthTop/i.test(out.cls)) { out.err = "not-top"; out.ms = Date.now() - t0; return out; }
    const btn = cv.add(0xE8).readPointer();
    if (!ptrOk(btn)) { out.err = "no-btn"; out.ms = Date.now() - t0; return out; }
    try { out.btnCls = klassNameOf(btn); } catch (e) {}
    // ★找 Transform 的三条路（实测 Component.get_transform 直接 invoke 会 no-tr）：
    //   ① Component.m_GameObject(+0x10) → GameObject.get_transform
    //   ② 直接 Component.get_transform
    //   ③ 退化：把 Component 当 GameObject 试（有些字段存的是 GO 指针）
    let gob = null;
    try { const p = btn.add(0x10).readPointer(); if (ptrOk(p)) gob = p; } catch (e) {}
    if (gob) { try { out.goCls = klassNameOf(gob); } catch (e) {} }
    let tr = null;
    if (gob) { try { tr = _inv(gob, "get_transform"); } catch (e) {} }
    if (!tr || tr.isNull()) { try { tr = _inv(btn, "get_transform"); } catch (e) {} }
    if (!tr || tr.isNull()) {
      out.err = "no-tr(btn=" + out.btnCls + ",go=" + (out.goCls || "-") + ")";
      out.ms = Date.now() - t0;
      return out;
    }
    out.trCls = (function () { try { return klassNameOf(tr); } catch (e) { return "?"; } })();
    const env = _camEnv();
    if (!env) { out.err = "no-cam"; out.ms = Date.now() - t0; return out; }
    const ss = _screenOf(tr, env.cam, env.mW2S);
    if (!ss) { out.err = "no-screen"; out.ms = Date.now() - t0; return out; }
    out.x = Math.round(ss.x);
    out.y = Math.round(env.H - ss.y);
    try { out.active = _goActive(_inv(btn, "get_gameObject")) === true; } catch (e) { out.active = true; }
    out.ok = true;
  } catch (e) { out.err = String(e); }
  out.ms = Date.now() - t0;
  return out;
}

/** 定位当前商店实例：顶层是商店就用它，否则在 DialogArea 里按最上层找（与 labShop 同口径）。 */
function _shopComp() {
  try {
    const k = findClass("DialogLabyrinthShop");
    if (!k || k.isNull()) return null;
    const t = _topDialogGo();
    if (t && t.go && !t.go.isNull() && String(t.name || "").indexOf("DialogLabyrinthShop") >= 0) {
      let c = _compSelf(t.go, k);
      if (!ptrOk(c)) c = _compInChildren(t.go, k);
      if (ptrOk(c) && _shopValid(c)) return c;
    }
    const cd = _compInDialogs(k, {});
    return (ptrOk(cd) && _shopValid(cd)) ? cd : null;
  } catch (e) { return null; }
}

/**
 * ★★货架**字段轻读**（2026-11-11，给"买完确认已售"用）—— 只读 lineup 列表：
 *   `controller+0x38` 的分组 → 每件 `rewardId/price/isSold/availability`。
 *
 * 与 [labShopSnapshot] 的区别：**不**找 PurchaseButton 槽位（`_rawWalk` 113ms）、
 *   **不**算面板裁剪/相机投影、**不**读金币/按钮 —— 预计 3~5ms。
 * 用途：A 方案「买完在链内确认 isSold」，每 120ms 读一次也不心疼。
 *
 * 返回：{ok, items:[{page,idx,rewardId,price,isSold,availability}], ms, err}
 */
function labShopItemsSnapshot() {
  const out = { ok: false, items: [], ms: 0, err: null };
  const t0 = Date.now();
  try {
    const d = _shopComp();
    if (!d) { out.err = "no-shop"; out.ms = Date.now() - t0; return out; }
    const ctl = d.add(0x100).readPointer();
    if (!ptrOk(ctl)) { out.err = "no-controller"; out.ms = Date.now() - t0; return out; }
    const outer = ctl.add(0x38).readPointer();
    if (!ptrOk(outer)) { out.err = "no-lineup"; out.ms = Date.now() - t0; return out; }
    const np = _listCount(outer);
    for (let i = 0; i < np; i++) {
      const inner = _listItem(outer, i);
      if (!ptrOk(inner)) continue;
      const n = _listCount(inner);
      for (let j = 0; j < n; j++) {
        const it = _listItem(inner, j);
        if (!ptrOk(it)) continue;
        out.items.push({
          page: i, idx: j, rewardId: decOI(it.add(0x20)),
          price: decOI(it.add(0x38)), isSold: decOI(it.add(0x44)),
          availability: it.add(0x50).readS32(),
        });
      }
    }
    out.ok = true;
  } catch (e) { out.err = String(e); }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★2026-11-11：DialogArea **全部直接子节点**（名字 + active）—— 只用于排查。
 *
 * 场景：买印记的「角色加入」框（按钮 `OneButtonWhite`）会被主循环点到，但
 *   `labDlgBox.top` 一直读到商店页 ⇒ 说明它的 GameObject 名字**不是 `Dialog` 开头**
 *   （`_topDialogGo` 只认 `/^Dialog/`），链里看不见它。
 * 这里把 DialogArea 的子节点原名全列出来，一次就能知道该框叫什么。
 */
function labDlgKidsSnapshot() {
  const out = { kids: [], ms: 0, err: null };
  const t0 = Date.now();
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    if (!g_dialogArea || g_dialogArea.isNull()) { out.err = "no-dialog-area"; out.ms = Date.now() - t0; return out; }
    let cc = 0;
    try { const r = _inv(g_dialogArea, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
    for (let i = 0; i < cc; i++) {
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (ch.isNull()) continue;
      const gobj = _inv(ch, "get_gameObject");
      if (gobj.isNull()) continue;
      const n = _str(_inv(gobj, "get_name"));
      out.kids.push({ i: i, name: n, active: _goActive(gobj) === true });
    }
  } catch (e) { out.err = String(e); }
  out.ms = Date.now() - t0;
  return out;
}

// 供 Python 调用（frida-python 把 Python 的 snake_case 转为 JS 驼峰）：
//   script.exports_sync.view_id()             -> JS viewId()
//   script.exports_sync.ready()               -> JS ready()
//   script.exports_sync.find("ButtonQuest")   -> {name,x,y} 或 None（首个"屏内+激活+名字匹配"的节点）
//   script.exports_sync.tree()                -> [{name,x,y,d}, ...]（当前所有"屏内+激活"节点）
// 战斗胜利后的"选取奖励角色"页（pageTop=DialogLabyrinthSelection）—— 读出 3 张卡的真实内容。
// 结构（dump.cs，全部字段偏移已核对）：
//   DialogLabyrinthSelection(+0x140 partsItemView, +0x150 ticketId)
//     PartsLabyrinthSelectionItemView(+0x28 itemSelectionPartsList: List<PartsSelectionItemInfo>)
//       PartsSelectionItemInfo: +0x60 selectButton(CustomUIButton)=「决定」
//                              +0x98 unitChoiceIndex   +0xB8 unitInfo(LabyrinthUnitInfo)
//                              +0xB0 unitData(UnitData)  +0xA8 choiceInfo(遗物时才用)
//       LabyrinthUnitInfo(+0x10 UnitId[ObscuredInt], +0x1C UnitType, +0x20 UnitData)
// 走"堆扫描找实例 + 卡片列表校验"的老办法（同 labEventSnapshot），不依赖 activeInHierarchy。
// ★选取页读取很贵：内部是"堆扫描 512 个实例"，实测不缓存时把主循环拖到 4s/轮。
//   选取页停留期间内容不会变 → 1s 内直接复用上次结果。诊断调用（带 diag）不走缓存。
let g_selCache = null, g_selAt = 0;
const SEL_TTL_MS = 1000;

// ★★**"什么时候才允许全堆扫描"**（2026-10-16 用户方案，取代原来的"8s 失败退避"）：
//   原来一旦"精确读"（从 DialogArea 取组件）没拿到就**立刻**扫堆（实测 2150ms ✗），
//   而我又加过一道 8s 失败退避 —— 那道退避**把精确读也一起挡了** ✗ ⇒ 优化等于没生效
//   （实测 `[slow] labSelection 2260ms` 依旧）。
//   现在分级：
//     · **每轮都做精确读**（`_compInDialogs` 取组件，几十 ms ✓，代价可忽略）；
//     · 连续 **读不到 [SEL_SCAN_AFTER_MS] = 10s** 才允许**扫堆兜底**（全堆 2.2s ✗，一次就够）；
//     · 一旦读到（精确或扫堆）⇒ 计时归零，回到"只做精确读"。
//   这样"页面还没建好"的常见情况（精确读暂时拿不到）**不会**把我们拖进 2.2s 的扫描 ✗。
const SEL_SCAN_AFTER_MS = 10000;
let g_selMissAt = 0;
function _selScanDue() {
  const now = Date.now();
  if (g_selMissAt === 0) g_selMissAt = now;
  return (now - g_selMissAt) >= SEL_SCAN_AFTER_MS;
}
function _selScanDone() { g_selMissAt = 0; }
let g_selFastSaid = false;      // "DialogArea 快捷路没走通"的诊断只打一次

// 实例缓存校验：这个地址现在还"像个活的选取页"吗（只读 3 个指针，不扫描）
function _selPickValid(d) {
  try {
    const view = d.add(0x140).readPointer();
    if (!ptrOk(view)) return false;
    // ★放宽（2026-10-16）：原来还要"`+0x28` 的列表长度 ∈ [1,8]"，而实测**组件拿到了却校验不过**
    //   （`[sel] DialogArea 快捷路没走通：组件=0x… 校验=不过 ⇒ 退回堆扫描`）⇒ 那条快捷路白建 ✗。
    //   现在只要求"`+0x140` 指向一个 `Parts*` 结构"（页面本体）+ 列表指针可读；**卡片数**留给
    //   `_selDialogList`（它仍要求 1..8 ✓）与读卡流程去校验 ⇒ 校验不过也不会误判 ✓。
    const vn = _safeKlassOf(view);
    if (vn && vn.indexOf("Parts") >= 0) return true;
    const list = view.add(0x28).readPointer();
    if (!ptrOk(list)) return false;
    const n = _listCount(list);
    return (n > 0 && n <= 8);
  } catch (e) { return false; }
}

function labSelectionSnapshot(diag, force) {
  const _now = Date.now();
  // force=true：绕过 1s 读缓存（用于"卡片滑入动画期间读到屏外坐标"时的重读 —— 否则缓存会让重读
  //   在 1s 内一直返回旧的屏外坐标，白白多等 1s）。命中缓存写回不变，因此 force 之后普通调用仍快。
  if (!diag && !force && g_selCache && (_now - g_selAt) < SEL_TTL_MS) return g_selCache;
  const res = { ticketId: null, cards: [] };
  const k = findClass("DialogLabyrinthSelection");
  if (!k || k.isNull()) { if (diag) diag.err = "未找到 DialogLabyrinthSelection 类"; return res; }
  const rtu = findClass("RectTransformUtility");
  const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
  const cam = _uiCamera();
  if (cam.isNull() || !mW2S) { if (diag) diag.err = "无相机/换算方法"; return res; }
  let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
  // ★缓存优先：命中就用"上次选中的那个实例"（O(1) 校验），跳过 1~2s 的全堆扫描。
  //   页面存活期间实例地址不变；换页/销毁时校验失败 → 自动回到扫描路径。
  const _hitSel = diag ? null : _instCacheGet("labSel", "DialogLabyrinthSelection", _selPickValid);
  // ★同 [_selDialogList]：**先走 DialogArea**（零堆扫描、几十 ms ✓），堆扫描只作兜底（全堆 ≈2.2s ✗）
  let insts = _hitSel ? [_hitSel] : null;
  // ★★多候补（2026-10-17 修"选人第二轮卡死"）：一轮里会有**多次**选择（打完 Boss：遗物 + 选人 ×2），
  //   而**上一轮那个对话框实例会留在 DialogArea 里、卡片列表已清空** ✗ ⇒ 只取"第一个命中"会每轮都
  //   读到那个空实例（实测探针 `d` 40s 不变、`n=0`）⇒ 判"没卡片列表"⇒ 不敢点 ⇒ 卡到丢缓存/自愈重启 ✗。
  //   这里把 DialogArea 里**所有**同类实例都并进来（[_selDlgCandidates]，新的在前），下面按"列表 1..8"挑。
  const _many = _selDlgCandidates(k, 4);
  if (_many.length) {
    if (!insts) insts = _many.slice();
    else for (const c of _many) {
      let dup = false;
      for (let i = 0; i < insts.length; i++) if (String(insts[i]) === String(c)) { dup = true; break; }
      if (!dup) insts.push(c);
    }
  }
  if (!insts) {
    const _cd = _compInDialogs(k);
    if (ptrOk(_cd) && _selPickValid(_cd)) { _instCachePut("labSel", _cd); insts = [_cd]; }
  }
  // ★扫堆兜底：**只在连续 10s 精确读都拿不到时**才做（见 [SEL_SCAN_AFTER_MS]）。
  //   用带校验的扫描：默认上限只数"校验通过"的实例（假命中不占名额）。
  if (!insts && _selScanDue()) {
    insts = _scanKlassValid(k, diag ? 8 : 4, _selPickValid);
    _selScanDone();
  }
  if (diag) { diag.scanned = insts.length; diag.cached = !!_hitSel; diag.probe = []; }
  let pickd = null, firstList = null;
  for (const d of insts) {
    try {
      const view = d.add(0x140).readPointer();
      if (!ptrOk(view)) { if (diag) diag.probe.push({ d: String(d), view: "null" }); continue; }
      const list = view.add(0x28).readPointer();
      if (!ptrOk(list)) { if (diag) diag.probe.push({ d: String(d), view: String(view), list: "null" }); continue; }
      const n = _listCount(list);
      let units = 0;
      if (n > 0 && n <= 8) {
        for (let i = 0; i < n; i++) {
          const it = _listItem(list, i);
          if (ptrOk(it) && ptrOk(it.add(0xB8).readPointer())) units++;
        }
      }
      if (diag) diag.probe.push({ d: String(d), viewCls: klassNameOf(view), list: String(list), n: n, units: units });
      if (n <= 0 || n > 8) continue;
      if (!firstList) firstList = { d: d, list: list, n: n };
      if (!units) continue;                  // 优先"有 unitInfo"的；没有也接受（放宽，见下）
      pickd = { d: d, list: list, n: n };
      break;
    } catch (e) { if (diag) diag.probe.push({ d: String(d), err: "" + e }); }
  }
  if (!_hitSel && pickd) _instCachePut("labSel", pickd.d);   // 首次扫描选出 → 记下来给后续轮次
  if (_hitSel && !pickd) _instCacheDel("labSel");            // 缓存实例已失效 → 丢掉，下轮重扫
  if (!pickd) pickd = firstList;               // 放宽：有卡片列表就先用（unitInfo 偏移可能不同）
  if (!pickd) { if (diag) diag.err = "没有卡片列表(0<n<=8)的 DialogLabyrinthSelection"; return res; }
  if (diag) diag.picked = String(pickd.d) + " n=" + pickd.n;
  try { res.ticketId = pickd.d.add(0x150).readS32(); } catch (e) {}
  for (let i = 0; i < pickd.n; i++) {
    const it = _listItem(pickd.list, i);
    if (!ptrOk(it)) continue;
    const c = { i: i, choiceIndex: null, unitId: null, unitType: null, decideX: null, decideY: null,
                npc: null, topText: null, bottomText: null };
    try { c.choiceIndex = it.add(0x98).readS32(); } catch (e) {}
    const ui = it.add(0xB8).readPointer();
    if (ptrOk(ui)) {
      c.unitId = decOI(ui.add(0x10));
      // ★unitType：选人卡片（LabyrinthUnitInfo 之类）的 UnitType 是**明文** int @0x1C（1=USER 2=NPC）。
      //   实测 NPC 卡 0x1C=2、USER 卡 0x1C=1（与注释原本一致；之前 decOI 解密明文反而得乱值，是错的）。
      let ut = null;
      try { ut = ui.add(0x1c).readS32(); } catch (e) {}
      c.unitType = ut;
      c.npc = (c.unitType === 2);
    }
    const sb = it.add(0x60).readPointer();          // selectButton =「决定」
    if (ptrOk(sb)) {
      const ss = _screenOf(sb, cam, mW2S);
      if (ss) { c.decideX = Math.round(ss.x); c.decideY = Math.round(H - ss.y); }
    }
    // 卡面内容：按类型取 unitParts(+0x48) / relicParts(+0x50) / ticketParts(+0x58)，谁在显示就用谁。
    // PartsDetail: +0x10 Object  +0x30 UnregisteredObject  +0x40 TopTextLabel  +0x48 BottomLabel
    // （NPC 与否不看这里，看 unitInfo.UnitType —— 见上面 c.npc）
    for (const off of [0x48, 0x50, 0x58]) {
      const pd = it.add(off).readPointer();
      if (!ptrOk(pd)) continue;
      const ob = pd.add(0x10).readPointer();
      if (!ptrOk(ob) || _goActive(ob) !== true) continue;
      const un = pd.add(0x30).readPointer();
      c.unreg = (ptrOk(un) && _goActive(un) === true);   // 仅供参考：实测**不是** NPC 标志
      const tl = pd.add(0x40).readPointer();
      if (ptrOk(tl)) { try { c.topText = _str1(_inv(tl, "get_text")); } catch (e) {} }
      const bl = pd.add(0x48).readPointer();
      if (ptrOk(bl)) { try { c.bottomText = _str1(_inv(bl, "get_text")); } catch (e) {} }
      break;
    }
    res.cards.push(c);
  }
  res.cards.sort((a, b) => (a.decideX == null ? 1e9 : a.decideX) - (b.decideX == null ? 1e9 : b.decideX));
  if (!diag) { g_selCache = res; g_selAt = _now; }      // 只缓存成功结果（诊断调用不污染缓存）
  if (res.cards && res.cards.length) _selScanDone();    // 读到了 ⇒ 扫堆计时归零（回到"只做精确读"）
  return res;
}

// ── 编队页（pageTop=DialogCommonPartyEdit）：读出"编队界面的组成方式"（★只读，不点）──
// 偏移来源：pcrtool/worker/js/peizhi_tools.js（readParty / unitIdFromIcon）+ dump.cs 核对字段顺序：
//   DialogCommonPartyEdit:        +0x110 btnDecide  +0x120 btnCancel  +0x158 exEquipButton
//                                 +0x208 commonPartyEdit(PartsCommonPartyEditAbstract)
//   PartsCommonPartyEditAbstract: +0x38 unitParameterDic(Dictionary<int,UnitParameter>)
//                                 +0x40 PartyEditType   +0x50 selectPlate  +0x68 editPlate
//                                 +0xB8 organizeFixedUnitId  +0xC8 limitedUnitIdList(List<int>)
//   PartsPartyEditPlate:          +0xC8 unitIconArray(IUnitIcon[])  ← "已编成"那一排（含助っ人）
//                                  size@数组+0x18，第 i 项@+0x20+i*8
//   UnitIcon:                     +0x118 unitId(明文 S32)  +0x48 unitNameLabel
//                                 +0x50 statusNameLabel  +0x60 statusValueLabel（切 POWER 排序后=战力）
//     其它子类要穿透：UnitIconGauge→+0xB0、UnitIconTravel/SupportQuest→+0x38、UnitIconSupport→+0x40→+0xB0
const PARTY_ICON_INNER = { UnitIcon: [], UnitIconGauge: [0xB0], UnitIconTravel: [0x38],
                           UnitIconSupportQuest: [0x38], UnitIconSupport: [0x40, 0xB0] };

/** ★类指针 → {cls, path}：原来每个 icon 都要 `class_get_name().readUtf8String()`
 *  （建一次 16 格的 uid 映射要读 16 次类名字符串，是预热里最贵的一块）。类不会卸载 ⇒ 缓存安全。 */
const g_picInfoByKlass = Object.create(null);
function _picInfoOf(icon) {
  let k = null;
  try { k = g_il2cpp.object_get_class(icon); } catch (e) { return { cls: "err", path: null }; }
  if (!k || k.isNull()) return { cls: "no-class", path: null };
  const key = String(k);
  let v = g_picInfoByKlass[key];
  if (v === undefined) {
    let cls = "?";
    try { cls = klassNameOf(icon); } catch (e) {}
    v = { cls: cls, path: PARTY_ICON_INNER[cls] || null };
    g_picInfoByKlass[key] = v;
  }
  return v;
}

function partyUnitIdOfIcon(icon) {
  const info = _picInfoOf(icon);
  const cls = info.cls, path = info.path;
  let p = icon, inner = false;
  if (path && path.length) {
    inner = true;
    for (const off of path) { p = p.add(off).readPointer(); if (!ptrOk(p)) return { unitId: 0, cls: cls, inner: true }; }
  }
  return { unitId: p.add(0x118).readS32(), cls: cls, inner: inner };
}

function partyLabelText(obj, off) {
  try { const l = obj.add(off).readPointer(); if (!ptrOk(l)) return null; return _str1(_inv(l, "get_text")); } catch (e) { return null; }
}

// List<int> → [ints]（复用 listCount 的两套布局兜底）
function _intListOf(p) {
  const out = [];
  try {
    if (!ptrOk(p)) return out;
    const n = listCount(p);
    if (n <= 0 || n > 100) return out;
    const items = p.add(0x10).readPointer();
    if (!ptrOk(items)) return out;
    for (let i = 0; i < n; i++) out.push(items.add(0x20 + i * 4).readS32());   // ★+0x20：数组数据起点
  } catch (e) {}
  return out;
}

// 托管 int[]（如 PartsCommonPartyEditAbstract.scrollUnitIdArray +0x178）：
//   元素布局同 List 的"内部数组" —— 长度 @+0x18、数据从 +0x20 起、每项 4 字节
function _intArrayOf(p, maxN) {
  const out = [];
  try {
    if (!ptrOk(p)) return out;
    const n = p.add(0x18).readS32();
    const lim = Math.min(Math.max(n | 0, 0), maxN || 256);
    for (let i = 0; i < lim; i++) out.push(p.add(0x20 + i * 4).readS32());
  } catch (e) {}
  return out;
}

// Dictionary<int, T> → {count, cap, keys}
// ★IL2CPP 的 Entry 是 **24 字节**（hashCode@+0 / next@+4 / key@+8 / pad@+12 / value@+16）——
//   和 enumDict 用同一套读法。**别按 .NET 的 16 字节步长读**：实测踩过，编组页
//   unitParameterDic 读出 [110301, 102501, 2137126304]（第三项起就是步长错位读到的垃圾）。
function _dictIntKeys(d) {
  const out = { count: -1, cap: -1, keys: [] };
  try {
    if (!ptrOk(d)) return out;
    const e = d.add(0x18).readPointer();
    if (ptrOk(e)) { try { out.cap = e.add(0x18).readS32(); } catch (e2) {} }
    try { out.count = d.add(0x20).readS32(); } catch (e2) {}
    for (const r of enumDict(d)) if (typeof r.key === "number") out.keys.push(r.key);
    if (!(out.count >= 0 && out.count <= 4096)) out.count = out.keys.length;
  } catch (e) {}
  return out;
}

let g_partyCache = null, g_partyAt = 0, g_partyCacheXY = true;   // ★g_partyCacheXY=true 表示缓存里**带坐标**
const PARTY_TTL_MS = 1000;

// ── ★编组页"定案版"定位（2026-10-11 加）──
// 为什么不再靠堆扫描：DialogCommonPartyEdit 是**会被复用的对话框**，堆里既有"别的对象存着这个类
//   指针的字段槽"、也有没初始化的池化 clone —— 旧的弱校验（3 个指针非空 + 数组长度 0~30，n=0 也放行）
//   正好把后者放进来，于是越读越像"页面是空的"（实机：按钮全 None / 图标 0 / 字典 -1）。
//   ★改用和选角色页同一条**已经跑通**的路：DialogArea 的**子节点名**就是 pageTop 给的那个
//   （DialogCommonPartyEdit(Clone)）→ GetComponentInChildren(类, includeInactive=true) → 真实例。
const PARTY_CLS = "DialogCommonPartyEdit";
let g_partyDlg = null, g_partyDlgAt = 0;

/** ★编队页"页签探测"的缓存（键 = 最上层对话框 Transform 指针）—— 见 [labPartySnapshot] 里那段注释：
 *  同一对话框存活期间页签坐标不变，没必要每轮重走整棵子树（那是 `[slow] labParty ~950ms` 的大头）。 */
let g_partyTabsCache = null;

// ★只在这个地址**确实可读**时才去读类名：object_get_class 会在 libil2cpp 里解引用，
//   碰到垃圾/未映射地址会把游戏直接打崩。先用 Process.findRangeByAddress 兜一道（没这个 API 就退回旧行为）。
function _safeKlassOf(p) {
  try {
    if (!ptrOk(p)) return "";
    if (typeof Process.findRangeByAddress === "function") {
      const r = Process.findRangeByAddress(p);
      if (!r || String((r && r.protection) || "").indexOf("r") < 0) return "";
    }
    const nm = klassNameOf(p);
    // ★"err"/"null"/"no-class" 是 `klassNameOf` 的**错误/空返回值**，而它们恰好也是合法标识符
    //   ⇒ 原来那句正则会让它们**通过**，于是一整排槽位打成 `0x10=err`（看着像"读不到"，其实
    //   "读到了但不是对象"）。2026-10-16 抓取结算页时踩到，这里一并挡掉。
    if (nm === "err" || nm === "null" || nm === "no-class" || nm === "?") return "";
    return /^[A-Za-z_][A-Za-z0-9_`.<>+]*$/.test(nm) ? nm : "";
  } catch (e) { return ""; }
}

// 指针槽里"像对象"的列出来（诊断用：一次跑完就知道哪个偏移挂的是什么类）
function _slotDump(o, from, to) {
  const out = [];
  try {
    for (let off = from; off <= to; off += 8) {
      const kn = _safeKlassOf(o.add(off).readPointer());
      if (kn) out.push("0x" + off.toString(16) + "=" + kn);
    }
  } catch (e) {}
  return out;
}

// ── ★战斗结算页"对象字段"抓取（2026-10-16 用户："做一个抓取试试"）────────────────
//   目的：让结算按钮**从内存字段读**（像迷宫结算页 `DialogLabyrinthResult+0x108 →ItemView+0x48` 那样
//   现算坐标），从而战斗中**彻底不扫树**（现在靠 `findTextIn` 全树遍历，一次最坏 6s）。
//   这一次只抓证据：
//   · 最上层对话框：名字 + GameObject 指针 + **字段槽（0x10..0x140）里挂的类名** + 身上的组件实例；
//   · 屏内"像按钮"的节点：GameObject 指针 + **候选组件（类名@实例指针）** + 槽位（只对屏内的 dump）。
//   ⇒ 有了"类名 + 实例指针 + 偏移"，下一版就能按类读字段、算出按钮坐标，不再遍历树。
// ★本构建的 GameObject **没有 `GetComponent(Type)`**（dump.cs 已确认，见 labCharaPageQuick 里的注释）
//   ⇒ 一律用 `GetComponentInChildren(Type, includeInactive=true)`（Unity 语义：**先查自己**、再查子节点）
//   —— 2026-10-16 抓取结算页时踩到：`_compSelf` 全部扑空、退到"子树里第一个"，于是所有节点读成同一个
//   `CustomUILabel@0x7b9e7ce21320`，等于没抓到东西。
function _compSelfTry(go, klass) {
  try {
    if (!ptrOk(go) || !klass || klass.isNull()) return ptr(0);
    const t = _typeOf(klass);
    if (t.isNull()) return ptr(0);
    let c = _inv2oi(go, "GetComponentInChildren", t, 1);
    if (!c || c.isNull()) c = _inv1o(go, "GetComponentInChildren", t);
    if (!c || c.isNull()) c = _inv1o(go, "GetComponent", t);
    return (c && !c.isNull()) ? c : ptr(0);
  } catch (e) { return ptr(0); }
}
const _DUMP_COMPS = ["CustomUILabel", "UIButton", "Button", "MyButton", "MyButtonBase",
                     "ItemView", "CustomButton", "RectTransform", "CanvasRenderer"];
// 组件所在：优先"自己身上"（`_compSelfTry`），没有再退"子树里第一个"（`_compInChildren`）——
// ★这个区分很重要：含子节点会拿到"子树里第一个"，多格页面会全读成同一个对象（2026-10-11 踩过）。
function _dumpComps(go) {
  const r = [];
  for (let i = 0; i < _DUMP_COMPS.length; i++) {
    const cn = _DUMP_COMPS[i];
    try {
      const k = findClass(cn);
      if (!k || k.isNull()) continue;
      let c = _compSelfTry(go, k), how = "self";
      if (!ptrOk(c)) { c = _compInChildren(go, k); how = "child"; }
      if (ptrOk(c)) r.push(cn + "@" + String(c) + "(" + how + ")");
    } catch (e) {}
  }
  return r;
}
// ★★"学一次，之后只校验"的**结算按钮指针缓存**（2026-10-16 用户："试一下"）：
//   背景：胜利页那颗「下一步」**不在结算对话框字段里**（`PartsQuestResultFormer` 里只有文字 ✗），
//   它在**结算 prefab 的骨架**下（`TopParts/BottomParts/ButtonAnimator/Button/NextButton`）——
//   实测这些节点**同一 session 内指针稳定**（两场战斗里 `TopParts@0x7b9f7f8f7280` / `FormerButtons@…7240`
//   完全一样 ✓）。
//   做法：① 先按缓存指针"读 + 校验（节点名 + 屏内）"⇒ 约 3 次调用、**零遍历** ✓；
//         ② 缓存没有/校验不过 ⇒ 走一次**只限 DialogArea** 的遍历去"学"（便宜 ✓，与窄档同量级），
//            并把最优候选记下（优先 `NextButton` ✓ 否则**取最右** —— 两页实测可用按钮都在右下 ✓）；
//         ③ 换版本/换页面结构 ⇒ 校验失败 ⇒ 自动丢弃重学 ✓（**只慢不误** ✓）。
// ★按页面**分槽**缓存（2026-10-16 用户："下一步/重新挑战都能学吗？"）：
//   两个都要能学 ✓，但**绝不能共用一个槽** ✗ —— 否则失败页上会命中"胜利页那颗"（标签是「下一步」）
//   ⇒ 被判成**胜利** ✗。所以按页分槽，并且**用结算对话框本体的存在来判页**（顶框名这里是
//   `DialogBackKeyCapture` 外壳 ✗ 不可用）。
const g_resBtns = {};                                      // "win"/"fail" -> {tr,name,at}
const RES_WIN_LABELS = ["下一步", "次へ", "Next"];
const RES_FAIL_LABELS = ["挑战", "Retry", "重新挑战", "撤退"];
function _resPageKind() {                                  // 便宜：两次 GetComponentInChildren
  try {
    const kf = findClass("DialogQuestFailed");
    if (kf && !kf.isNull() && ptrOk(_compInDialogs(kf))) return "fail";
    const kw = findClass("DialogQuestResultWin");
    if (kw && !kw.isNull() && ptrOk(_compInDialogs(kw))) return "win";
  } catch (e) {}
  return null;
}

// ★★"只认页"的**便宜**探测（2026-10-23，两层化的第 1 层）：
//   战斗中每 300ms 问一次，答"结算页出来了没有" —— DialogArea 在战斗中基本是空的
//   （`childCount = 0`）⇒ 整个判断就是"几次 findClass + 几次 get_childCount"，**个位数毫秒**。
//   ⇒ 认出来之前**什么都不做**（不找按钮、不扫树）；认出来之后 Kotlin 侧先静置 1s 再找按钮。
//   ⚠比 `_resPageKind` 多认一个 `DialogLabyrinthExResult`（EX 迷宫战斗的结算页）：
//     只认 win/fail 的话 EX 战永远"认不出"⇒ 不会进入找按钮流程（会卡到超时）。
function _resPageKindLite() {
  try {
    const p = _resPageKind();
    if (p) return p;
    const ke = findClass("DialogLabyrinthExResult");
    if (ke && !ke.isNull() && ptrOk(_compInDialogs(ke))) return "ex";
  } catch (e) {}
  return null;
}
function _resLabelMatch(which, label) {
  const arr = (which === "fail") ? RES_FAIL_LABELS : RES_WIN_LABELS;
  for (let i = 0; i < arr.length; i++) if (label.indexOf(arr[i]) >= 0) return true;
  return false;
}
function battleResultBtn(minY) {
  const out = { ok: false };
  try {
    const env = _camEnv();
    if (!env) return out;
    const page = _resPageKind();                              // ① 先认页（win/fail/null）
    out.page = page;
    const slot = page ? g_resBtns[page] : null;
    if (slot && ptrOk(slot.tr)) {                             // ② 缓存校验（页一致 + 节点名 + 屏内）
      let good = false;
      try {
        const go = _inv(slot.tr, "get_gameObject");
        const nm = ptrOk(go) ? _str(_inv(go, "get_name")) : "";
        const ss = _screenOf(slot.tr, env.cam, env.mW2S);
        if (nm === slot.name && ss) {
          const x = Math.round(ss.x), y = Math.round(env.H - ss.y);
          if (x >= 0 && x <= env.W && y >= 0 && y <= env.H && (minY == null || y >= minY)) {
            let label = "";
            try {
              const uk = findClass("CustomUILabel");
              const lb = (uk && !uk.isNull()) ? _compInChildren(go, uk) : ptr(0);
              label = ptrOk(lb) ? (_str1(_inv(lb, "get_text")) || "") : "";
            } catch (e) {}
            // ★标签也要**符合本页语义**（win 页必须是「下一步」类、fail 页必须是「挑战」类 ✓）——
            //   不然"结构变了但指针恰好还能读"时会误判胜负 ✗
            if (page == null || _resLabelMatch(page, label)) {
              out.ok = true; out.hit = "缓存"; out.name = nm; out.x = x; out.y = y; out.label = label;
              good = true;
              // ★2026-11-18：附带**窗口层级链**（每页只取一次）——供改造成固定路径取证用
              try {
                const pk = "btn:" + page;
                if (!g_resPathSaid[pk]) {
                  const p = _pathChainOf(slot.tr);
                  if (p) { g_resPathSaid[pk] = true; out.path = p; }
                }
              } catch (e) {}
            }
          }
        }
      } catch (e) {}
      if (good) return out;
      if (page) g_resBtns[page] = null;                       // 校验不过 ⇒ 作废、重学
    }
    const root = _dialogAreaTr();                             // ③ 学习（只走 DialogArea ✓ 便宜）
    // ★★2026-10-22 **卡死修复**：原来 `root` 为 null 时会退化成 `_walkNodes()`（**全树**）。而
    //   `root` 为 null 的时刻恰好就是"结算页刚 Instantiate / 场景正在换 view"那一瞬（ViewManager
    //   的 currentView 正在被替换，`_findDialogAreaTr` 的 BFS 拿不到 DialogArea）—— 此时全树遍历最贵
    //   （节点最多 + 一半对象正在 Destroy），且 `_walkNodes()` 的 1.5s TTL 缓存里存的是**上一轮**的
    //   Transform，那批对象可能已销毁 ⇒ 在野指针上 `get_gameObject/get_name` ⇒ 挂死或直接崩。
    //   实测（2026-10-22 22:58 日志）：23:03:02 顶框出现结算页 → 13s 无日志 → 帧冻 10s → 游戏进程没了。
    //   ⇒ 拿不到 DialogArea 就**直接返回"未找到"**（不猜、不扫）：Kotlin 侧还有 `findTextIn(top/dialog)`
    //     这条路（23:06:34 那次命中就是它），它同样拿不到就返回空 ⇒ 功能不受影响，只是不再白烧。
    if (!root) { out.err = "noDialogArea"; return out; }
    const list = _rootWalkNodes(root, "dialog");
    const re = /Next|Retry|End|Decide|Resume|Continue/i;
    const cands = [];
    for (let i = 0; i < list.length && cands.length < 6; i++) {
      const nd = list[i];
      if (!nd || nd.active !== true || !nd.tr) continue;
      if (!re.test(nd.name)) continue;
      const ss = _screenOf(nd.tr, env.cam, env.mW2S);
      if (!ss) continue;
      const x = Math.round(ss.x), y = Math.round(env.H - ss.y);
      if (x < 0 || x > env.W || y < 0 || y > env.H) continue;
      if (minY != null && y < minY) continue;
      let label = "";
      try {
        const go = _inv(nd.tr, "get_gameObject");
        const uk = findClass("CustomUILabel");
        const lb = (uk && !uk.isNull() && ptrOk(go)) ? _compInChildren(go, uk) : ptr(0);
        label = ptrOk(lb) ? (_str1(_inv(lb, "get_text")) || "") : "";
      } catch (e) {}
      if (!label) continue;                                   // 无标签 ⇒ 判不了胜负 ⇒ 不认（不猜 ✓）
      cands.push({ tr: nd.tr, name: nd.name, x: x, y: y, label: label });
    }
    if (!cands.length) return out;
    cands.sort(function (a, b) {                              // 本页语义标签优先 → NextButton → 最右
      const am = (page && _resLabelMatch(page, a.label)) ? 1 : 0;
      const bm = (page && _resLabelMatch(page, b.label)) ? 1 : 0;
      if (am !== bm) return bm - am;
      const an = /Next/i.test(a.name) ? 1 : 0, bn = /Next/i.test(b.name) ? 1 : 0;
      if (an !== bn) return bn - an;
      return b.x - a.x;
    });
    const best = cands[0];
    if (page) g_resBtns[page] = { tr: best.tr, name: best.name, at: Date.now() };
    out.ok = true;
    out.hit = (page ? "" : "（页未认出，不缓存）") + "学习并缓存";
    out.name = best.name; out.x = best.x; out.y = best.y; out.label = best.label;
    out.cands = cands.length;
    // ★2026-11-18：附带**窗口层级链**（每页只取一次）——胜利页就是靠这里取的
    try {
      const pk = "btn:" + page;
      if (page && !g_resPathSaid[pk]) {
        const p = _pathChainOf(best.tr);
        if (p) { g_resPathSaid[pk] = true; out.path = p; }
      }
    } catch (e) {}
    return out;
  } catch (e) { out.err = String(e); }
  return out;
}

// ★★2026-11-18：**一次性「窗口路径」取证**。
//   按钮的 GameObject 名是通用 prefab 名（实测 `common_btn_s_sub_6` 这种），**没有语义名**
//   ⇒ 按名字正则永远定位不到（这正是 `battleResultBtn` 学习路对失败页失效的原因）。
//   但它在层级里的位置是固定的 ⇒ 从按钮 transform 向上走父链，把每层的
//   `名字[同级索引]` 记下来，就能改成「从 DialogArea 一路 GetChild」的纯固定路径。
//   每个对话框类只取一次（进程内），开销 = 每层 3 次 invoke × 深度(~6)。
let g_resPathSaid = {};
function _pathChainOf(tr) {
  const segs = [];
  let cur = tr, depth = 0;
  while (cur && !cur.isNull() && depth < 12) {
    let nm = "";
    try { nm = _str(_inv(_inv(cur, "get_gameObject"), "get_name")); } catch (e) {}
    let idx = -1;
    try {
      const r = _inv(cur, "GetSiblingIndex");
      if (r && !r.isNull()) idx = r.add(0x10).readS32();
    } catch (e) {}
    segs.unshift(nm + "[" + idx + "]");
    try { cur = _inv(cur, "get_parent"); } catch (e) { cur = null; }
    depth++;
  }
  return segs.join("/");
}

// ── ★★2026-11-18：结算按钮的**固定层级路径** ──────────────────────────────────────
// 实测取证（10:27 失败页那条日志）：
//   _Game(Clone)[0]/UI Root[0]/FrontArea[4]/IgnoreBlurLayer[1]/DialogArea[0]/
//   DialogQuestFailed(Clone)[6]/Main[0]/contents[0]/Anchor[4]/UIButton_Next[2]
// ⇒ 从「结算对话框」往下就是这条固定链：Main → contents → Anchor → UIButton_Next。
// 每层先按记录的索引取、并**校验名字**；索引漂了就在同层按名字找（同层子节点很少）。
// 全程**不扫对话框字段、不遍历树、不做名字正则匹配**（名字是通用 prefab 名，正则本来也靠不住）。
//   失败页（10:27 取证）：DialogQuestFailed → Main[0]/contents[0]/Anchor[4]/UIButton_Next[2]
//   胜利页（11:25 取证）：DialogQuestResultWin → Main[0]/PartsFormer[1]/FormerButtons[4]/
//                         TopParts[0]/BottomParts[1]/ButtonAnimator[0]/Button[0]/NextButton[0]
const RES_FAIL_SUB = {
  cls: "DialogQuestFailed", kind: "fail",
  names: ["Main", "contents", "Anchor", "UIButton_Next"],
  idxs: [0, 0, 4, 2],
};
const RES_WIN_SUB = {
  cls: "DialogQuestResultWin", kind: "win",
  names: ["Main", "PartsFormer", "FormerButtons", "TopParts", "BottomParts",
          "ButtonAnimator", "Button", "NextButton"],
  idxs: [0, 1, 4, 0, 1, 0, 0, 0],
};
// ★2026-11-22 实测（普通胜利**第二页** PartsQuestResultLater）：dlg 链 [6,0,0,0,5,1,0,0,3]
//   ⇒ 相对 DialogQuestResultWin 壳 = [0,0,0,5,1,0,0,3]，按钮名 NextButtonLarge。
//   names=null ⇒ 走 [_pathAt] 纯索引下降（不校验每层名字；实测最稳、最快）。
const RES_WIN_LATER = {
  cls: "DialogQuestResultWin", kind: "win", later: true,
  names: null,
  idxs: [0, 0, 0, 5, 1, 0, 0, 3],
};
// ★2026-11-22 实测（BOSS/EX **第二页**）：dlg 链 [5,0,0,0,5,1,0,0,3]
//   ⇒ 相对 DialogLabyrinthExResult 壳 = [0,0,0,5,1,0,0,3]（与普通战第二页结构相同，只是壳不同）。
const RES_BOSS_LATER = {
  cls: "DialogLabyrinthExResult", kind: "exwin", dualKind: true, later: true,
  names: null,
  idxs: [0, 0, 0, 5, 1, 0, 0, 3],
};
//   BOSS/EX 胜利页（2026-11-18 15:24 取证，节点 30701）：DialogLabyrinthExResult →
//     Main[0]/PartsFormer[1]/Main[0]/BottomParts[4]/BottomParent[0]/NextButton[0]
//   kind 用 "exwin" 只为日志可辨；app 侧只按 "fail" 与否分胜负，这里会被当胜利。
//   ★★2026-11-19 BOSS 失败页样本已取证（实测 30701 节点、队伍仅 135801）：
//     pageTop=DialogLabyrinthExResult、resPageKind="ex"、固定路径按钮 label=「重新挑战」
//     @(1078,676)，节点 Main[0]/PartsFormer[1]/Main[0]/BottomParts[4]/BottomParent[0]/NextButton[0]；
//     onClick 挂 EventDelegate → DialogLabyrinthExResult.onExit；`battleResultPress` 直调
//     成功（ex=0x0）→ 落到 DialogQuestDetail（回编队页）。实测该次 `battleResultPath` 的
//     stage="scan"（固定路径未命中，壳内扫描兜底命中），但组件指针正确、直调无碍。
//   ★★2026-11-19 BOSS 胜利页样本（同页连点两颗）：第一页 NextButton label「下一步」→
//     `DialogLabyrinthExResult.onClickNextFormer`（target = dlg 自身），**直调有效**（ex=0x0）；
//     第二页 NextButtonLarge(1109,656) → `PartsQuestResultLater.onClickNext`，直调有效 →
//     落到 DialogLabyrinthSelection（三选一）。
//   ★★2026-11-20 翻案（探测工具实测）：普通战胜利页直调**其实有效**。旧"Execute ok 但页面不动"
//     的根因是**没读对实例** —— 从 `DialogQuestResultWin+0x108` 字段槽拿按钮，命中的是上一场
//     残留壳的非激活实例（DialogArea 下同名壳有两份，见 _resPathOne 的 active 校验注释）。
//     本次按"只认激活层级"的扫描链拿到同方法名按钮（stage="scan" → CustomUIButton →
//     onClickOff=0xC8 → OnClickNext/PartsQuestResultFormer，matches=1），EventDelegate.Execute
//     一次即推进：NextButton → NextButtonLarge（第二页）→ onClickNext → 出结算页（viewId 29→264）。
//     两页直调都真生效，app 侧已放开（Kotlin battleResultPressOrTap 不再对 win 走坐标分支）。
const RES_BOSS_SUB = {
  cls: "DialogLabyrinthExResult", kind: "exwin",
  // ★2026-11-18 16:02 取证：BOSS 失败与胜利是**同一个 NextButton 节点**，只是 label 不同
  //   （失败「重新挑战」/ 胜利「下一步」）。dualKind ⇒ 按读到的 label 自己判胜负，
  //   命中失败标签就把 kind 改成 "fail"（app 侧按 fail 与否分流）。
  dualKind: true,
  names: ["Main", "PartsFormer", "Main", "BottomParts", "BottomParent", "NextButton"],
  idxs: [0, 1, 0, 4, 0, 0],
};

function _descendFixed(base, names, idxs) {
  let cur = base;
  for (let i = 0; i < names.length; i++) {
    const cc = _childCountOf(cur);
    if (cc <= 0) return null;
    const want = names[i], wantIdx = idxs[i];
    let ch = null;
    if (wantIdx >= 0 && wantIdx < cc) {
      const t = _inv1i(cur, "GetChild", wantIdx);
      if (t && !t.isNull()) {
        try {
          const nm = _str(_inv(_inv(t, "get_gameObject"), "get_name"));
          if (nm === want) ch = t;
        } catch (e) {}
      }
    }
    if (!ch) {                                  // 索引漂了 ⇒ 同层按名字找
      for (let k = 0; k < cc && k < 32; k++) {
        const t = _inv1i(cur, "GetChild", k);
        if (!t || t.isNull()) continue;
        try {
          const nm = _str(_inv(_inv(t, "get_gameObject"), "get_name"));
          if (nm === want) { ch = t; break; }
        } catch (e) {}
      }
    }
    if (!ch) return null;
    cur = ch;
  }
  return cur;
}

/**
 * ★2026-11-18：取 **DialogArea 下名为 `clsName` 的那个对话框的 transform**（= 路径的起点）。
 *
 * ⚠不能用 `_compInDialogs(cls).get_transform()`：那个用的是 `GetComponentInChildren`，
 *   命中的组件**不一定挂在对话框根节点上**（可能在更深的子节点）⇒ 拿到的 transform 不是根，
 *   "从对话框根往下"的固定路径就会整条对不上（实测：赢/输两条路径都 path-miss，只能落到第 2/3 档）。
 */
function _dlgRootByName(clsName) {
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    if (!g_dialogArea || g_dialogArea.isNull()) return null;
    const cc = _childCountOf(g_dialogArea);
    let fallback = null;
    for (let i = cc - 1; i >= 0; i--) {                    // 倒序 = 最上层优先
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (!ch || ch.isNull()) continue;
      const go = _inv(ch, "get_gameObject");
      if (!go || go.isNull()) continue;
      const nm = _str(_inv(go, "get_name"));
      if (nm === clsName || nm.indexOf(clsName) === 0) {   // 兼容 "...(Clone)"
        // ★2026-11-18 实测：DialogArea 下会**同时存在两份**同名壳（上一场结算页没销毁、
        //   只是 inactive）。倒序第一份可能就是残留壳 ⇒ 在其下 `_descendFixed` 会找到
        //   inactive 的旧 NextButton，点了毫无反应（连点 5 次无效的根因之一）。
        //   这里只认**激活**的那份；全都不激活时才退回第一份（保持原行为，给诊断用）。
        let actv = true;
        // ★2026-11-22 BUG 修复：同 [_dlgRootsByName]，必须用 [_goActive]（_inv(...) 返回装箱指针）
        try { const a = _goActive(go); actv = (a !== false); } catch (e2) { actv = true; }
        if (actv) return ch;
        if (!fallback) fallback = ch;
      }
    }
    return fallback;
  } catch (e) { return null; }
}

/**
 * ★2026-11-22（实测）：取 DialogArea 下**所有**同名对话框 transform（倒序=最上层优先）。
 *   原来 [_dlgRootByName] 只返回一个，且"倒序第一份 active"仍可能是**残留壳**
 *   （它 active=true、但内部按钮 inactive）⇒ 固定路径判 node-inactive，永远落到扫描。
 *   实测（普通胜利第一页）：真按钮在 dlg[6]，而 `_dlgRootByName` 取到了另一份。
 *   ⇒ 改成"逐个壳试路径，取第一个按钮真激活的"。
 */
function _dlgRootsByName(clsName) {
  const out = [];
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    if (!g_dialogArea || g_dialogArea.isNull()) return out;
    const cc = _childCountOf(g_dialogArea);
    for (let i = cc - 1; i >= 0; i--) {                    // 倒序 = 最上层优先
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (!ch || ch.isNull()) continue;
      const go = _inv(ch, "get_gameObject");
      if (!go || go.isNull()) continue;
      const nm = _str(_inv(go, "get_name"));
      if (nm === clsName || nm.indexOf(clsName) === 0) {   // 兼容 "...(Clone)"
        let actv = true;
        // ★2026-11-22 BUG 修复：`_inv(...)` 返回**装箱对象指针**，不是 JS true ⇒ 必须用 [_goActive]
        //   （读 +0x10 的字节）。原来写成 `_inv(...) === true` 恒为 false ⇒ 固定路径恒判 inactive。
        try { const a = _goActive(go); actv = (a !== false); } catch (e2) {}
        out.push({ tr: ch, active: actv, idx: i });
      }
    }
  } catch (e) {}
  return out;
}

/** 在**指定壳**上按一条固定路径取结算按钮（[_resPathOne] 的单壳版） */
function _resPathOneAt(spec, base) {
  const out = { ok: false, kind: spec.kind, base: spec.cls };
  try {
    // names=null ⇒ 纯索引下降（第二页 PartsQuestResultLater 用，结构名不稳定）
    const btnTr = spec.names ? _descendFixed(base, spec.names, spec.idxs) : _pathAt(base, spec.idxs);
    if (!btnTr) { out.err = "path-miss:" + spec.cls; return out; }
    const env = _camEnv();
    if (!env) { out.err = "no-cam"; return out; }
    const ss = _screenOf(btnTr, env.cam, env.mW2S);
    if (!ss) { out.err = "no-screen"; return out; }
    const x = Math.round(ss.x), y = Math.round(env.H - ss.y);
    if (x < 0 || x > env.W || y < 0 || y > env.H) { out.err = "offscreen"; return out; }
    let label = "";
    try {
      const go = _inv(btnTr, "get_gameObject");
      const uk = findClass("CustomUILabel");
      const lb = (uk && !uk.isNull() && ptrOk(go)) ? _compInChildren(go, uk) : ptr(0);
      label = ptrOk(lb) ? (_str1(_inv(lb, "get_text")) || "") : "";
    } catch (e) {}
    // dualKind（BOSS/EX 同一按钮）：胜利「下一步」→ 保持 spec.kind；失败「重新挑战/撤退」→ kind="fail"。
    if (spec.dualKind) {
      if (_resLabelMatch("fail", label)) out.kind = "fail";
      else if (!_resLabelMatch("win", label)) { out.err = "label:" + label; return out; }
    } else if (!_resLabelMatch(spec.kind, label)) {
      // ★★2026-11-19（用户实测取证）：**失败页同一条路径上既可能是「重新挑战」也可能是「下一步」** ——
      //   诊断输出：DialogQuestFailed/Main[0]/contents[0]/Anchor[4]/UIButton_Next[2]「下一步」@(1079,659)。
      //   原来 fail 标签集不含「下一步」⇒ 整条路径 ok=false ⇒ 回落树遍历（慢且不一定认得出）。
      //   ⇒ 对失败页也**按标签定 kind**：win 标签标成 "failnext"（app 侧按"失败但可以继续"处理）。
      if (spec.cls === "DialogQuestFailed" && _resLabelMatch("win", label)) {
        out.kind = "failnext";
      } else {
        out.err = "label:" + label; return out;
      }
    }
    // ★2026-11-18 实测：节点必须**真在激活层级**。结算第二页（PartsQuestResultLater）显示时，
    //   第一页（PartsQuestResultFormer）的 NextButton 仍挂在层级里、只是 inactive ⇒
    //   不校验就会每次都点到那颗"看不见的旧按钮"（连点 5 次毫无反应，comp 指针一直不变）。
    try {
      const goA = _inv(btnTr, "get_gameObject");
      // ★2026-11-22 BUG 修复：`_inv(...)` 返回装箱指针，不能和 `true` 比 ⇒ 用 [_goActive]。
      //   原来这里恒判"未激活"⇒ 固定路径永远失败、一直落到树扫描（stage 一直 scan）。
      if (ptrOk(goA) && _goActive(goA) === false) {
        out.err = "node-inactive"; return out;
      }
    } catch (eA) {}
    out.ok = true; out.x = x; out.y = y; out.label = label;
    if (spec.later) out.stage = "later";
    // ★直调用（2026-11-18）：把**按钮组件**一起带出去 —— 坐标给坐标点击用，组件指针给直调用。
    //   取法同 `_pressNow`：本构建没有 `GetComponent(Type)` ⇒ 走 `_compSelfTry`（先查自己再查子节点）。
    try {
      const go2 = _inv(btnTr, "get_gameObject");
      if (ptrOk(go2)) {
        const cand = ["CustomUIButton", "UIButton"];
        for (let ci = 0; ci < cand.length; ci++) {
          const k = findClass(cand[ci]);
          if (!k || k.isNull()) continue;
          const c = _compSelfTry(go2, k);
          if (ptrOk(c)) { out.comp = String(c); out.compCls = cand[ci]; break; }
        }
      }
    } catch (e2) {}
  } catch (e) { out.err = String(e); }
  return out;
}

/**
 * 按一条固定路径取结算按钮：`{ok,x,y,label,kind,base}` / `{ok:false,err}`。
 * ★2026-11-22：遍历**所有**同名壳（active 优先），取第一个按钮真激活的 —— 解决
 *   "残留壳 active 但按钮 inactive"导致固定路径恒失效、永远扫树的问题。
 *   全失败时返回**优先级最高那份**的错误（active 壳的错误更能反映真实状态，noScan 判断用得上）。
 */
function _resPathOne(spec) {
  try {
    const roots = _dlgRootsByName(spec.cls);
    if (!roots || !roots.length) return { ok: false, kind: spec.kind, err: "no-dialog:" + spec.cls };
    const actives = roots.filter(function (r) { return r.active; });
    const inactives = roots.filter(function (r) { return !r.active; });
    const order = actives.concat(inactives);
    let firstErr = null;
    for (let i = 0; i < order.length; i++) {
      const o = _resPathOneAt(spec, order[i].tr);
      if (o.ok) return o;
      if (!firstErr) firstErr = o;
    }
    return firstErr || { ok: false, kind: spec.kind, err: "no-dialog:" + spec.cls };
  } catch (e) { return { ok: false, kind: spec.kind, err: String(e) }; }
}

/**
 * ★2026-11-18：结算**第二页**（`PartsQuestResultLater`）的**只读**定位。
 *
 * 它和第一页不是同一个 prefab（按钮叫 `NextButtonLarge`，方法 `onClickNext`），
 * 固定下标链读不到 ⇒ 只能在结算壳内按名字找（当前页同名节点只有 1 个，matches=1 已验证）。
 * 走这条时 `stage="later"`，app 侧据此知道"这一下是第二页的「下一步」"。
 *
 * @return `{ok,kind:"win",stage:"later",x,y,label,comp,compCls}` / `{ok:false,err}`
 */
/**
 * ★cs129（2026-11-21）：迷宫结算壳按钮**纯字段槽直取**，绝不扫 UI 树。
 *
 * 背景（诊断包 lab-diag_20261121_202746，2026-11-21 用户实测卡结算）：原 `_resBtnScan("lab")`
 * 第一步 `_walkForRoot` 在这页的大子树上一次 **4092ms** ⇒ `battleResultPress` 首段
 * `T_FAST=3s` 超时 ⇒ 被当成"没投出去"退坐标 ⇒ ②屏第一下点早了、一次性闸门不让重试
 * ⇒ 卡住等人工。项目注释早就记着"迷宫结算页 UI 树很大 ⇒ 一次 3.1~3.7s"。
 *
 * 按钮就在对象字段里（dump.cs 实证）：
 *   PartsLabyrinthResultItemView+0x48 = CustomUIButton nextButton
 *   PartsLabyrinthResultScoreView+0x68 = CustomUIButton closeButton
 * 判屏/选哪套偏移完全复用 `labResultSnapshot`（同源，避开 cs128 那次"两套偏移读错屏"）。
 * ★失败就返回失败——**不退化到全树遍历**（用户 2026-11-21 明确要求）。
 */
function _labBtnByField(out) {
  try {
    const snap = labResultSnapshot();
    if (!snap || !snap.ok || !snap.which) {
      out.err = "lab-field: 判屏失败 " + (snap ? (snap.err || "no-which") : "snap=null");
      return out;
    }
    const want = snap.which;                       // "next" | "close"
    const k = findClass("DialogLabyrinthResult");
    let d = (k && !k.isNull()) ? _instCacheGet("labResult", "DialogLabyrinthResult", _labResultValid) : null;
    if (!d && k && !k.isNull()) {
      const cd = _compInDialogs(k);
      if (ptrOk(cd) && _labResultValid(cd)) d = cd;
    }
    if (!d) { out.err = "lab-field: 没有结算对话框实例"; return out; }
    // 跟 labResultSnapshot 用**同一套**偏移，否则读到隐藏那份（cs128 教训）
    const useB = String(snap.offsets || "").indexOf("0x248") >= 0;
    const part = d.add(want === "close" ? (useB ? 0x250 : 0x110)
                                        : (useB ? 0x248 : 0x108)).readPointer();
    if (!ptrOk(part)) { out.err = "lab-field: part 空（" + want + "）"; return out; }
    const btn = part.add(want === "close" ? 0x68 : 0x48).readPointer();
    if (!ptrOk(btn)) { out.err = "lab-field: button 空（" + want + "）"; return out; }
    const cn = klassNameOf(btn);
    if (cn.indexOf("CustomUIButton") < 0 && cn.indexOf("UIButton") < 0) {
      out.err = "lab-field: 按钮字段不是 UIButton（" + cn + "）";
      return out;
    }
    out.comp = String(btn);
    out.compCls = cn;
    out.node = (want === "close") ? "CloseButton" : "NextButton";
    out.screen = want;
    out.x = snap.x; out.y = snap.y;
    out.stage = "field";
    try {
      const go = _inv(btn, "get_gameObject");
      const uk = findClass("CustomUILabel");
      const lb = (uk && !uk.isNull() && ptrOk(go)) ? _compInChildren(go, uk) : ptr(0);
      out.label = ptrOk(lb) ? (_str1(_inv(lb, "get_text")) || "") : "";
    } catch (e) {}
    out.ok = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

function _resBtnScan(cls, kind) {
  const out = { ok: false, kind: kind, stage: "scan", label: null, node: null, err: null };
  try {
    // ★cs129：迷宫结算壳走字段槽直取（零树遍历）；失败直接返回，不退化到全树扫
    if (kind === "lab") return _labBtnByField(out);
    const base = _dlgRootByName(cls);
    if (!base) { out.err = "no-dialog:" + cls; return out; }
    // ★不能把类名当 rootName 传给 `_findNodeP`：`_subtreeRoot` 只认 battle/view/footer/
    //   top/dialog/layer/result 这些 kind，传类名直接返回 null（err 就是「根…不存在」）。
    //   这里在**已拿到的壳**里遍历，范围小、代价可控。
    const list = _walkForRoot("resScan_" + cls, base);
    if (!list) { out.err = "walk-fail"; return out; }
    const re = /^(NextButton(Large)?|UIButton_Next|CloseButton)$/;   // ★cs124：+CloseButton（50801 迷宫结算②屏）
    let nd = null;
    // ★cs128（0.7.12 首局实测复盘）：cs127 自己读 +0x248/+0x250 判屏是**错的** —— 读链
    //   [labResultSnapshot] 内部对 +0x108/+0x110 与 +0x248/+0x250 两套偏移做 rank 择优，
    //   就因为"活的那份"不固定；硬编码一套就会读错 ⇒ ②屏仍被判成「下一步」、直调白投
    //   （01:41:03.755 实录）。改成**真同源**：直接复用读链的结论（snap.which）；
    //   读链失败才退化到自己按两套偏移的"互斥激活"判。
    let labScreen = null;
    if (kind === "lab") {
      try {
        const snap = labResultSnapshot();
        if (snap && snap.ok && snap.which) labScreen = snap.which;
      } catch (e8) {}
      if (labScreen === null) {
        try {
          const dk = findClass("DialogLabyrinthResult");
          let d = (dk && !dk.isNull()) ? _instCacheGet("labResult", "DialogLabyrinthResult", _labResultValid) : null;
          if (!d && dk && !dk.isNull()) {
            const cd = _compInDialogs(dk);
            if (ptrOk(cd) && _labResultValid(cd)) d = cd;
          }
          if (d) {
            const onAt = function (off) {
              try { const p = d.add(off).readPointer(); return ptrOk(p) ? (_goActive(_inv(p, "get_gameObject")) === true) : null; } catch (e9) { return null; }
            };
            const pickSet = function (offIt, offSc) {
              const it = onAt(offIt), sc = onAt(offSc);
              if (it === true && sc !== true) return "next";
              if (sc === true && it !== true) return "close";
              return null;
            };
            labScreen = pickSet(0x248, 0x250) || pickSet(0x108, 0x110);
          }
        } catch (e8) {}
      }
    }
    // 判出屏就按屏挑节点（互斥正则）；判不出（实例没读到/两部件同态）保留旧行为
    const pickRe = labScreen === "close" ? /^CloseButton$/
                 : labScreen === "next" ? /^(NextButton(Large)?|UIButton_Next)$/
                 : re;
    for (let li = 0; li < list.length; li++) {
      const it = list[li];
      if (it.active !== true) continue;                 // ★关键：只认激活的那颗
      if (!pickRe.test(it.name || "")) continue;
      nd = it; break;
    }
    if (!nd || !ptrOk(nd.tr)) { out.err = labScreen ? ("no-node@" + labScreen) : "no-node"; return out; }
    out.node = nd.name;
    try {
      const env = _camEnv();
      const p = env ? _ndXY(nd, env) : null;
      if (p) { out.x = p.x; out.y = p.y; }
    } catch (e2) {}
    // label 再校验一次：别把「重新挑战」当「下一步」点了
    let label = "";
    try {
      const go0 = _inv(nd.tr, "get_gameObject");
      const uk = findClass("CustomUILabel");
      const lb = (uk && !uk.isNull() && ptrOk(go0)) ? _compInChildren(go0, uk) : ptr(0);
      label = ptrOk(lb) ? (_str1(_inv(lb, "get_text")) || "") : "";
    } catch (e4) {}
    out.label = label;
    // ★2026-11-20（用户实测，公会专属页）：失败页同一条 UIButton_Next 也可能是「下一步」
    //   （onClick 同为 DialogQuestFailed.onClickNextButton）。_resPathOne 已有 failnext 特例，
    //   但这条扫描兜底没有 ⇒ 公会版失败页（固定路径 inactive 时）整条 battleResultPathBtn miss。
    //   补同款：失败壳 + win 标签 ⇒ kind="failnext"（app 侧按"失败但可继续"处理）。
    if (kind === "fail" && cls === "DialogQuestFailed" && _resLabelMatch("win", label)) {
      out.kind = "failnext";
    } else if (kind === "lab") {
      // ★cs124（2026-11-20 探测实测）：50801 迷宫结算壳 `DialogLabyrinthResult` 两屏：
      //   ①「下一步」= NextButton（PartsLabyrinthResultItemView.onClickNextButton）
      //   ②「关闭」  = CloseButton（PartsLabyrinthResultScoreView.onClickCloseButton）
      //   两屏都认（label 存 out.label 供 app 侧分屏），不按 win/fail 标签集拒。
      if (!label) { out.err = "label-empty"; return out; }
      // ★cs127：screen 优先取上面的同源判屏（parts 激活态）；读不到再按 label 兜底
      out.screen = labScreen || ((label.indexOf("关闭") >= 0) ? "close" : "next");
    } else if (kind === "win" ? !_resLabelMatch("win", label) : !_resLabelMatch("fail", label)) {
      out.err = "label:" + label;
      return out;
    }
    try {
      const go = _inv(nd.tr, "get_gameObject");
      if (ptrOk(go)) {
        const cand = ["CustomUIButton", "UIButton"];
        for (let ci = 0; ci < cand.length; ci++) {
          const k = findClass(cand[ci]);
          if (!k || k.isNull()) continue;
          const c = _compSelfTry(go, k);
          if (ptrOk(c)) { out.comp = String(c); out.compCls = cand[ci]; break; }
        }
      }
    } catch (e3) {}
    out.ok = true;
    return out;
  } catch (e) { out.err = String(e); return out; }
}

/** 兼容旧调用点：第二页 = 结算壳内扫描到的那颗激活按钮 */
function _resLaterOne() { return _resBtnScan("DialogQuestResultWin", "win"); }

/**
 * ★2026-11-18：结算按钮的**固定层级路径**（主路径）——失败页 → 普通胜利页 → BOSS/EX 胜利页。
 *
 * ★★2026-11-21（用户："完全拒绝重扫描，只保留轻读取"）：新增 `noScan` —— 为 true 时**只做固定
 *   路径（a/b/c）+ lab 字段槽快查，不做 d~h 的 `_resBtnScan` 子树遍历**。结算页刚出现、按钮还
 *   没落位时，固定路径会返回 offscreen，此时再扫 200+ 节点子树**必然也找不到**，却是 1.5~2s 的
 *   重活（把 agent 单通道堵住、连 gameFocused 都超时 = 用户体感的"胜利画面卡几秒"）。
 *   app 侧把"静置后的快速轮询"全用 noScan（每拍几 ms），子树扫描只留给之后的全套兜底。
 * @return `{ok,kind:"fail"|"win"|"exwin",x,y,label,ms}` / `{ok:false,err,ms}`
 */
function battleResultPathBtn(noScan, fixedOnly) {
  // ★cs128：迷宫结算壳在前台时，a~g 的固定路径/扫描**全是白花**（no-dialog×5 + no-node×2，
  //   实测首查共 ~3.5s，把 app 侧 4s 直调窗口耗光 ⇒ pressFn 记"没投出去"干等 3s 才坐标兜底）。
  //   先便宜探一下壳在不在（get_gameObject 活性），在就直接试 lab —— 其余场合（战斗结算壳）
  //   探测一次 miss 只花几 ms，不影响原链路。
  try {
    if (_dlgRootByName("DialogLabyrinthResult")) {
      const h0 = _resBtnScan("DialogLabyrinthResult", "lab");
      if (h0.ok) return h0;
    }
  } catch (e0) {}
  const a = _resPathOne(RES_FAIL_SUB);
  if (a.ok) return a;
  const b = _resPathOne(RES_WIN_SUB);
  if (b.ok) return b;
  // ★2026-11-22：普通胜利**第二页**（PartsQuestResultLater / NextButtonLarge）固定路径
  const b2 = _resPathOne(RES_WIN_LATER);
  if (b2.ok) return b2;
  const c = _resPathOne(RES_BOSS_SUB);
  if (c.ok) return c;
  // ★2026-11-22：BOSS/EX **第二页**（PartsQuestResultLater / NextButtonLarge）固定路径
  const c2 = _resPathOne(RES_BOSS_LATER);
  if (c2.ok) return c2;
  // ★★cs180（用户 2026-12-06「战斗结束有时候会卡一下」）：**早期只走固定路径**。
  //   实测根因：认出结算页后第一拍就调本函数，而下面的 d~h 六条 `_resBtnScan`（壳内 active 扫描）
  //   在"结算壳刚创建、按钮还没铺进去"的窗口里要烧 **1.1~3.0s**（日志：`battleResultPath（已等 2449ms）`
  //   + `gameFocused/viewId` 跟着超时 = 用户看到的"卡一下"）。固定路径（a/b/c/b2/c2）只要 4~16ms。
  //   ⇒ app 侧在认出后的头 [RESULT_FIXED_ONLY_MS] 只允许固定路径，扫不动就不扫，200ms 再来一遍。
  if (fixedOnly) {
    return { ok: false, err: "fixedOnly(未就绪): " + a.err + " / " + b.err + " / " + c.err };
  }
  // ★noScan：**只有"确实没落位"（三档任一 offscreen）才禁扫描** —— 这时按钮在屏外，
  //   扫 200+ 节点子树必然也找不到，纯属重活（堵单通道 = 胜利画面卡几秒）。
  //   ⚠**`node-inactive` 不能当"未就绪"跳过扫描**（2026-11-22 实机实测踩坑）：
  //     固定路径可能命中**上一场残留壳的非激活按钮**（DialogArea 下同名壳有两份），
  //     而真按钮在另一份壳里是 active 的 —— 此时跳过扫描会一直失败、白等到全套兜底。
  //     所以 node-inactive 一定放行给扫描，由扫描按"只认激活层级"拿到真按钮。
  //   ★app 侧只在**本场还没认过按钮**（第一页）时传 noScan；第二页（已认过）传 allowScan。
  if (noScan) {
    // ★2026-11-22 实测（BOSS 战 11:31）：`RES_BOSS_SUB` 未落位时返回 **node-inactive**，
    //   此时下面的 f/g 子树扫描实测也是 no-node（白烧 3.3s）。BOSS/EX 页**只有一份壳**、
    //   不存在普通战那种"残留壳"问题 ⇒ 这里把 c 的 node-inactive 也当未落位。
    //   （a/b 保持只认 offscreen：普通战可能命中残留壳的 inactive 按钮，真按钮在别处 active。）
    const notPlaced = (a.err === "offscreen") || (b.err === "offscreen") ||
                      (c.err === "offscreen") || (c.err === "node-inactive");
    if (notPlaced) {
      return { ok: false, err: "noScan(未落位): " + a.err + " / " + b.err + " / " + c.err };
    }
  }
  // ★第二页（PartsQuestResultLater）：第一页的节点此时 inactive、会被上面挡掉，
  //   这里补上"结算第二页"的识别，否则 app 会误判成"不在结算页"而卡住。
  // ★固定路径失效（版本改了层级深度：实测真实 `NextButton` 在 d=13，而旧路径只有 8 层，
  //   中途落到另一套 inactive 节点上 ⇒ 点了没反应）⇒ 退到"壳内按 active 扫描"。
  //   一次覆盖第一页 `NextButton`、第二页 `NextButtonLarge`、失败页 `UIButton_Next`。
  const d = _resBtnScan("DialogQuestResultWin", "win");
  if (d.ok) return d;
  const e = _resBtnScan("DialogQuestFailed", "fail");
  if (e.ok) return e;
  const f = _resBtnScan("DialogLabyrinthExResult", "win");
  if (f.ok) return f;
  const g = _resBtnScan("DialogLabyrinthExResult", "fail");
  if (g.ok) return g;
  // ★cs124（2026-11-20 探测实测）：50801 最终 Boss 之后的迷宫结算壳（两屏：①NextButton「下一步」
  //   ②CloseButton「关闭」）。放在最后 —— 它只在打穿全图时出现，且 fail/win/boss 壳不存在时才会走到。
  const h = _resBtnScan("DialogLabyrinthResult", "lab");
  if (h.ok) return h;
  return { ok: false, err: a.err + " / " + b.err + " / " + c.err + " / " + d.err + " / " + e.err + " / " + f.err + " / " + g.err + " / " + h.err };
}

/**
 * ★★结算按钮**直调**（2026-11-18）：失败「重新挑战/撤退」、胜利「下一步」、BOSS/EX 双态按钮，
 * 都复用 [battleResultPathBtn] 同一套固定层级路径定位（4~16ms、零扫描），
 * 拿到组件后**不投坐标**，直接在游戏线程触发 `onClick` → `EventDelegate.Execute`（结果见 `pressNodePoll`）。
 *
 * ★为什么不继续用坐标：结算页要连点十几下，`input tap` 每次 ~110ms；
 *   历史上 1.4s 连点 7 下把系统 input 拖到无响应，随后 lmkd 以 "device is not responding" 杀进程。
 *   直调是进程内调用，没有这块开销，也不受按钮入场动画/遮挡影响。
 *
 * @return `{queued, kind:"fail"|"win"|"exwin", label, compCls, err}`；未投递则是错误对象
 */
function battleResultPress() {
  const out = { queued: false, kind: null, label: null, compCls: null, node: null, stage: null, err: null };
  try {
    // ★定位统一交给 `battleResultPathBtn`（固定路径 → 壳内 active 扫描兜底），
    //   本函数只负责"投递到游戏线程直调"，避免两处各写一套找按钮逻辑、口径不一致。
    const hit = battleResultPathBtn();
    if (!hit || !hit.ok) { out.err = "结算按钮没找到：" + (hit ? hit.err : "null"); return out; }
    out.kind = hit.kind; out.label = hit.label; out.compCls = hit.compCls || null;
    out.node = hit.node || null; out.stage = hit.stage || "path";
    if (!hit.comp) { out.err = "按钮组件指针缺失"; return out; }
    const comp = ptr(hit.comp);
    if (!ptrOk(comp)) { out.err = "按钮组件指针无效"; return out; }
    if (!_dispInstall()) { out.err = "派发钩子装不上"; return out; }
    g_pressRes = { pending: true, which: "battleResult" };
    g_dispQ.push(function () {
      const o = { kind: hit.kind, label: hit.label, ok: false, via: null, ex: null, err: null };
      try { _pressCompPtr(comp, o); } catch (e) { o.err = "" + e; }
      o.pending = false;
      g_pressRes = o;
    });
    out.queued = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★战斗结算按钮"字段读"（见 RPC 注册处注释）。零扫描：只用 `_compInDialogs` 拿对话框组件。
function battleResultMem() {
  const out = { ok: false, cands: [] };
  try {
    const env = _camEnv();
    if (!env) return out;
    const classes = ["DialogQuestFailed", "DialogQuestResultWin", "DialogLabyrinthExResult", "DialogLabyrinthResult"];
    for (let ci2 = 0; ci2 < classes.length; ci2++) {
      const cn = classes[ci2];
      const k = findClass(cn);
      if (!k || k.isNull()) continue;
      const d = _compInDialogs(k);
      if (!ptrOk(d)) continue;
      // 两级：① 对话框自身字段 ② 它的 `Parts*` 零件字段（胜利页的按钮在零件里 ✓）
      const holders = [{ ptr: d, src: cn }];
      for (let po = 0x10; po <= 0x280; po += 8) {
        try {
          const pp = d.add(po).readPointer();
          const pn = _safeKlassOf(pp);
          if (pn && pn.indexOf("Parts") === 0) {
            holders.push({ ptr: pp, src: cn + "+0x" + po.toString(16) });
            if (holders.length >= 4) break;
          }
        } catch (e) {}
      }
      for (let hi = 0; hi < holders.length; hi++) {
        const h = holders[hi];
        for (let off = 0x10; off <= 0x1f8; off += 8) {
          let cp = null, cl = "";
          try { cp = h.ptr.add(off).readPointer(); cl = _safeKlassOf(cp); } catch (e) { continue; }
          if (!cl || cl.indexOf("CustomUIButton") < 0) continue;
          let tr = _inv(cp, "get_transform");
          if (!tr || tr.isNull()) {
            const g = cp.add(0x20).readPointer();
            if (ptrOk(g)) { try { tr = _inv(g, "get_transform"); } catch (e) {} }
          }
          if (!tr || tr.isNull()) continue;
          const ss = _screenOf(tr, env.cam, env.mW2S);
          if (!ss) continue;
          const x = Math.round(ss.x), y = Math.round(env.H - ss.y);
          if (x < 0 || x > env.W || y < 0 || y > env.H) continue;        // 屏外 = 读歪了，丢掉
          let label = "";
          try {                                                          // ★紧邻槽位 = 配对标签（0x118→0x120）
            const lp = h.ptr.add(off + 8).readPointer();
            const ln = _safeKlassOf(lp);
            if (ln && ln.indexOf("CustomUILabel") >= 0) label = _str1(_inv(lp, "get_text")) || "";
          } catch (e) {}
          // ★2026-11-19（用户）：**每个候选都要带路径** —— 原来按【对话框类名】去重，
          //   只给第一个候选算 path，后面的全是空串 ⇒ "失败页显示【下一步】"那种情况
          //   就算读到了这颗按钮，也拿不到它的层级路径（无法新增固定路径）。
          //   候选一般 1~3 个，每个算一次 `_pathChainOf` 也就几十次 invoke，可接受。
          let pth = "";
          try { pth = _pathChainOf(tr); } catch (e) {}
          if (pth) g_resPathSaid[cn] = true;
          out.cands.push({
            x: x, y: y, label: label,
            src: h.src + "+0x" + off.toString(16),
            path: pth,
          });
        }
      }
      if (out.cands.length) break;
    }
    out.ok = out.cands.length > 0;
  } catch (e) { out.err = String(e); }
  return out;
}

function battleResultDump() {
  const out = { ok: false, top: null, topGo: null, topCls: null, topComp: null,
                topCompSlots: [], hits: [], dlgChildren: [], dlgSlots: [], btnCands: [],
                partSlots: [] };
  const t0 = Date.now();
  try {
    const topTr = _topDialogTr();
    if (topTr) {
      const go = _inv(topTr, "get_gameObject");
      if (ptrOk(go)) {
        out.top = _str(_inv(go, "get_name"));
        out.topGo = String(go);
        // ★关键证据：**对话组件对象**上的字段（不是 GameObject 的槽位——Unity 的 GameObject 里
        //   不是"字段→对象"结构，dump 出来只会得到一排假类名）。
        //   迷宫结算页就是这条路：`DialogLabyrinthResult+0x108 → ItemView+0x48` = 「下一步」坐标。
        out.topCls = String(out.top).replace(/\(Clone\)$/, "");
        const k = findClass(out.topCls);
        const c = (k && !k.isNull()) ? _compSelfTry(go, k) : ptr(0);
        if (ptrOk(c)) {
          out.topComp = String(c);
          out.topCompSlots = _slotDump(c, 0x10, 0x1C0);
        }
        // ★顶框常是 `DialogBackKeyCapture`（返回键外壳，没有同名组件）⇒ 顺手把 DialogArea 里
        //   **每个 `Dialog*` 子节点**都记一行（名字 + 拿到的同名组件指针），结算对话框本体就在其中，
        //   下次就知道了"该读哪个类"。
        const d = _dialogAreaTr();
        if (d) {
          let cc = 0;
          try { const rcc = _inv(d, "get_childCount"); cc = rcc.isNull() ? 0 : rcc.add(0x10).readS32(); } catch (e) {}
          const row = [];
          // ★上限 12 → 200（2026-10-16 用户："你直接调200吧，临时的"）：取证期间宁多勿漏
          //   —— 原来 12 个名额可能被遮罩/战斗中对话框占满、结算对话框连"看一眼"的机会都没有。
          for (let i = 0; i < cc && i < 200; i++) {
            const ch = _inv1i(d, "GetChild", i);
            if (ch.isNull()) continue;
            const cgo = _inv(ch, "get_gameObject");
            if (!ptrOk(cgo)) continue;
            const nm = String(_str(_inv(cgo, "get_name"))).replace(/\(Clone\)$/, "");
            const ck = findClass(nm);
            const cc2 = (ck && !ck.isNull()) ? _compSelfTry(cgo, ck) : ptr(0);
            // ★真正的结算对话框本体的**字段槽**（`DialogQuestResultWin` 这类）——这就是要找
            //   `+0x?? → ItemView/Button` 的地方（迷宫结算页是 `DialogLabyrinthResult+0x108`）。
            //   只有 `Dialog*` 且拿到组件时才 dump（其余是遮罩/外壳，没用且贵）。
            // ★上限 3 → **200（临时，2026-10-16 用户："你直接调200吧"）**：3 个名额会被
            //   `PartsDialogDarkFilter`/`DialogFlatoutPlayer` 这类先出现的对话框占满，**真正的结算对话框
            //   被挤掉** ⇒ `btnCands` 里看不到它（21:45 那次就是）。取证期间宁多勿漏。
            // ★只对**相关对话框**取证（2026-10-16 三次修）：`PartsDialogDarkFilter` ×5、
            //   `DialogFlatoutPlayer`、`DialogBackKeyCapture` 这些**不是结算本体**，逐个 dump 0x400 的槽位
            //   是纯浪费（实测 dump 一次 5~6s ⇒ 把游戏帧读冻 ⇒ 被判"卡死"并重启 ✗）。
            if (ptrOk(cc2) && /^(DialogLabyrinth|DialogQuest|DialogBattle|Dialog.*Result)/.test(nm) &&
                out.dlgSlots.length < 200) {
              // ★范围 0x200 → **0x400**（2026-10-16）：`DialogLabyrinthExResult` 的按钮字段在
              //   `0x108/0x118`（在旧范围内 ✓），但普通战的 `DialogQuestResultWin` 在 `0x10..0x1F8`
              //   里**没有任何按钮字段** ⇒ `btnCands` 只报出了 `DialogFlatoutPlayer` ✗。取证期宁可多扫。
              out.dlgSlots.push({ cls: nm, ptr: String(cc2), slots: _slotDump(cc2, 0x10, 0x400) });
              // ★★再挖一层：把该对话框里的 **`Parts*` 零件**的字段也 dump 出来（2026-10-16 六次修）。
              //   实测 `DialogQuestResultWin+0x100=PartsQuestResultFormer`（WIN 页零件）、
              //   `+0x128=PartsQuestResultLater`（金币页零件）—— **「下一步」按钮就在这些零件里**，
              //   所以对话框自己的字段里看不到 `CustomUIButton`（`btnCands` 为空就是这个原因）。
              //   拿到 `零件+0x?? = CustomUIButton` 之后，读法就是：对话框 → 零件 → 按钮组件 → transform → 坐标 ✓。
              const parts = [];
              for (let po = 0x10; po <= 0x280; po += 8) {
                try {
                  const pp = cc2.add(po).readPointer();
                  const pn = _safeKlassOf(pp);
                  if (!pn || pn.indexOf("Parts") !== 0) continue;
                  parts.push({ off: "0x" + po.toString(16), cls: pn, ptr: String(pp),
                               slots: _slotDump(pp, 0x10, 0x1c0) });
                  if (parts.length >= 3) break;
                } catch (e) {}
              }
              if (parts.length) out.partSlots.push({ cls: nm, parts: parts });
              // ★★★决定性一步（2026-10-16）：把该对话框字段里**"像按钮"的引用直接算成屏幕坐标**
              //   —— 哪个偏移算出 (1664,984)/(960,996) 这种坐标，那个偏移就是那颗按钮 ⇒ 之后
              //   `battleResultBtns` 就能"读一个指针 + 3 次调用"拿到坐标，**彻底不遍历树**。
              const cenv = _camEnv();
              if (cenv) {
                const cands2 = [];
                for (let off = 0x10; off <= 0x3f8; off += 8) {   // ★同上：0x1F8 → 0x3F8（2026-10-16）
                  let cp = null, cn2 = "";
                  try { cp = cc2.add(off).readPointer(); cn2 = _safeKlassOf(cp); } catch (e) { continue; }
                  if (!cn2 || !/Button|ItemView|Decide|Next/.test(cn2)) continue;
                  try {
                    // ★三级兜底取 Transform（2026-10-16 四次修）：只用 `组件.get_transform()` 会在
                    //   **结算本体**的按钮上取不到 ⇒ 明明 `0x3a8/0x3b0=CustomUIButton` 就摆在那儿，
                    //   `btnCands` 却是空的 ✗。依次试：组件自身 → `+0x20 GameObject` → `+0x50 Transform`
                    //   （后两个偏移是我们实测过的：`UIButton+0x20=GameObject`、`CustomUILabel+0x50=Transform`）。
                    let tr2 = _inv(cp, "get_transform");
                    if (!tr2 || tr2.isNull()) {
                      const go2 = cp.add(0x20).readPointer();
                      if (ptrOk(go2)) { try { tr2 = _inv(go2, "get_transform"); } catch (e) {} }
                    }
                    if (!tr2 || tr2.isNull()) {
                      const t2 = cp.add(0x50).readPointer();
                      if (ptrOk(t2)) { try { tr2 = _safeKlassOf(t2) ? t2 : null; } catch (e) {} }
                    }
                    if (!tr2 || tr2.isNull()) continue;
                    const ss = _screenOf(tr2, cenv.cam, cenv.mW2S);
                    if (!ss) continue;
                    cands2.push("0x" + off.toString(16) + "=" + cn2 +
                                "(" + Math.round(ss.x) + "," + Math.round(cenv.H - ss.y) + ")");
                  } catch (e) {}
                }
                if (cands2.length) out.btnCands.push({ cls: nm, cands: cands2 });
              }
            }
            row.push(nm + (ptrOk(cc2) ? "@" + String(cc2) : ""));
          }
          out.dlgChildren = row;
        }
      }
    }
    out.t1 = Date.now() - t0;
    let env = null;
    const re = /Button|Btn|Next|Retry|End|Decide/i;
    _rawWalk(function (nd) {
      if (out.hits.length >= 8) return;
      if (nd.active !== true) return;
      if (!re.test(nd.name)) return;
      const go = nd.tr ? _inv(nd.tr, "get_gameObject") : null;
      if (!ptrOk(go)) return;
      if (!env) { env = _camEnv(); if (!env) return; }        // 惰性：只对命中节点算坐标
      const p = _ndXY(nd, env);
      if (!p || !p.onscreen) return;                          // 结算按钮一定在屏内
      const rec = { name: nd.name, go: String(go), x: p.x, y: p.y };
      try {
        const uk = findClass("CustomUILabel");
        const lb = ptrOk(uk) ? _compSelfTry(go, uk) : ptr(0);
        rec.text = ptrOk(lb) ? _str1(_inv(lb, "get_text")) : "";
      } catch (e) { rec.text = "?"; }
      rec.comps = _dumpComps(go);
      // ★★把命中节点的组件**直接算成屏幕坐标**（2026-10-16 六次修，决定性一层）：实测三个「下一步」
      //   节点（`ButtonAnimator(959,984)`/`Button(959,984)`/`NextButton(1664,984)`）**共用同一个
      //   UIButton 组件** ⇒ "这颗组件的 transform 落在哪"就决定了我们该点哪 -> 直接把答案打出来。
      try {
        const cenv2 = _camEnv();
        if (cenv2) {
          rec.compXY = {};
          for (let ci = 0; ci < rec.comps.length; ci++) {
            const s = rec.comps[ci];
            if (s.indexOf("(self)") < 0) continue;
            const cp2 = ptr(parseInt(s.substring(s.lastIndexOf("@") + 1), 16));
            if (!ptrOk(cp2)) continue;
            let tr3 = _inv(cp2, "get_transform");
            if (!tr3 || tr3.isNull()) {
              const g3 = cp2.add(0x20).readPointer();
              if (ptrOk(g3)) { try { tr3 = _inv(g3, "get_transform"); } catch (e) {} }
            }
            if (!tr3 || tr3.isNull()) continue;
            const ss2 = _screenOf(tr3, cenv2.cam, cenv2.mW2S);
            if (ss2) rec.compXY[s.substring(0, s.indexOf("@"))] =
              "(" + Math.round(ss2.x) + "," + Math.round(cenv2.H - ss2.y) + ")";
          }
        }
      } catch (e) {}
      // ★前 3 个命中额外 dump **组件自己的字段槽**：将来"按字段读坐标"就看这里
      //   （迷宫结算页是 `ItemView+0x48`；战斗这边要找等价的 `UIButton/ItemView +0x??`）。
      if (out.hits.length < 3) {
        rec.compSlots = {};
        for (let ci = 0; ci < rec.comps.length; ci++) {
          const s = rec.comps[ci];
          if (s.indexOf("(self)") < 0) continue;
          const at = s.lastIndexOf("@");
          const cp = ptr(parseInt(s.substring(at + 1), 16));
          if (ptrOk(cp)) rec.compSlots[s.substring(0, s.indexOf("@"))] = _slotDump(cp, 0x10, 0x100);
        }
      }
      // ★★父链（2026-10-16 七次修）：**胜利页那颗「下一步」不在结算对话框字段里**
      //   （`PartsQuestResultFormer` 的字段只有 `CustomUILabel` 文字 ✗）⇒ 它是**全局按钮**
      //   （与 `ButtonAnimator(959,984)`/`Button(959,984)` 共用同一个 `UIButton` 组件 ✓ = 全局 prefab）
      //   ⇒ 必须知道它**挂在哪个常驻对象下**。这里从命中节点往上走 6 层，记下每层节点名 + GameObject 指针
      //   （3 次调用/层，很便宜 ✓）。拿到宿主之后，`battleResultMem` 就能照"宿主+偏移"的方式读它 ✓。
      try {
        rec.anc = [];
        let t4 = nd.tr;
        for (let up = 0; up < 6 && t4 && !t4.isNull(); up++) {
          const g4 = _inv(t4, "get_gameObject");
          if (!ptrOk(g4)) break;
          rec.anc.push(_str(_inv(g4, "get_name")) + "@" + String(g4));
          t4 = _inv(t4, "get_parent");
        }
      } catch (e) {}
      out.hits.push(rec);
    }, false, _dialogAreaTr());     // ★只走 DialogArea（2026-10-16 三次修）：全树 + 每命中算坐标/读组件
                                    //   实测 ≈1.8s，而结算按钮**实测都在 DialogArea 里**（`root=dialog` 命中 ✓）
    out.ok = true;
  } catch (e) { out.err = String(e); }
  out.t2 = Date.now() - t0;
  return out;
}

// ★强判据：PartsPartyEditLabyrinth(+0x1A0 = labyrinthTempData) 必须就是我们手里那个 LTD
//   （普通格子和 Boss 格都是这个零件；Boss 的"3 队"以后单独看）。null = 取不到，不做判定。
function _partyLtdOk(abs) {
  try {
    const ltd = abs.add(0x1A0).readPointer();
    let cur = null;
    try { cur = (g_lab && !g_lab.isNull()) ? g_lab : null; } catch (e) {}
    if (!cur) { try { const lf = labLtdFast(); if (lf && lf.ok) cur = lf.ltd; } catch (e) {} }
    if (!ptrOk(ltd) || !cur || !ptrOk(cur)) return null;
    return String(ltd) === String(cur);
  } catch (e) { return null; }
}

// 这个实例真的"像个活的编组页"吗：零件类名必须是 PartsPartyEdit* + editPlate 必须挂上；
//   如果是迷宫零件（PartsPartyEditLabyrinth）还要 LTD 对上（对不上 = 垃圾实例 → 一票否决）
function _partyDlgValid(d) {
  try {
    if (!ptrOk(d)) return false;
    const abs = d.add(0x208).readPointer();
    if (!ptrOk(abs)) return false;
    const cn = _safeKlassOf(abs);
    if (!(cn && cn.indexOf("PartsPartyEdit") === 0)) return false;
    if (!ptrOk(abs.add(0x68).readPointer())) return false;
    if (cn === "PartsPartyEditLabyrinth" && _partyLtdOk(abs) === false) return false;
    return true;
  } catch (e) { return false; }
}

// 从 DialogArea 子树拿"真实例"：倒序遍历（后加的在上层，同 pageTop 口径），
//   优先 active 的那个；同名的 inactive 池化 clone 只作为最后手段并记录下来。
function labPartyFind() {
  const out = { ok: false, ptr: null, node: null, active: null, absCls: null, tried: 0, cands: [], err: null };
  try {
    const k = findClass(PARTY_CLS);
    if (!k || k.isNull()) { out.err = "没有这个类：" + PARTY_CLS; return out; }
    const t = _typeOf(k);
    if (!t || t.isNull()) { out.err = "取 System.Type 失败"; return out; }
    if (!g_dialogArea || g_dialogArea.isNull() || !_dialogAreaOk(g_dialogArea)) {
      g_dialogArea = _findDialogAreaTr();
    }
    if (!g_dialogArea || g_dialogArea.isNull()) { out.err = "没找到 DialogArea"; return out; }
    let cc = 0;
    try { const r = _inv(g_dialogArea, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
    for (let i = cc - 1; i >= 0; i--) {
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (ch.isNull()) continue;
      const go = _inv(ch, "get_gameObject");
      if (go.isNull()) continue;
      let c = null;
      try { c = _inv2oi(go, "GetComponentInChildren", t, 1); } catch (e) {}      // includeInactive=true
      if (!c || c.isNull()) { try { c = _inv1o(go, "GetComponentInChildren", t); } catch (e) {} }
      if (!c || c.isNull()) continue;
      out.tried++;
      const act = _goActive(go);
      const good = _partyDlgValid(c);
      let nm = null; try { nm = _str(_inv(go, "get_name")); } catch (e) {}
      const rec = { i: i, node: nm, ptr: String(c), active: act, ok: good };
      try { rec.absCls = _safeKlassOf(c.add(0x208).readPointer()); } catch (e) {}
      if (!good) { try { rec.why = "校验不过（零件类名/plate/LTD 不符）"; } catch (e) {} }
      out.cands.push(rec);
      if (good && act === true) { out.pick = c; out.hit = rec; break; }          // 活跃优先，命中即停
      if (good && !out.pick) { out.pick = c; out.hit = rec; }                    // 先记下，继续找有没有活跃的
    }
    if (out.pick) {
      out.ok = true; out.ptr = out.pick;
      out.node = out.hit ? out.hit.node : null;
      out.active = out.hit ? out.hit.active : null;
      out.absCls = out.hit ? out.hit.absCls : null;
      g_partyDlg = out.pick;
      return out;
    }
    out.err = "DialogArea 子树里没有可用的 " + PARTY_CLS
      + "（同名节点 " + out.tried + " 个，都过不了校验）";
  } catch (e) { out.err = String(e); }
  return out;
}

/**
 * ★2026-11-17（用户）：**只判「编组页实例在不在」**——给"点前复查"用的极轻接口。
 *
 * 为什么不用 `labPartyLite`：那个虽然叫"轻量"，仍要读整份决策快照（5 个槽位 + 21 个一览
 * 共 **26 次坐标投影** + 一堆字段）⇒ 百毫秒级。而复查只需要一个布尔值。
 * 这里：缓存命中时只做 `_partyDlgValid`（读 klass + 2 个指针，微秒级）；
 * 缓存失效才走一次 `labPartyFind`（扫 DialogArea 子树，几十 ms，只在刚打开/关闭时发生）。
 *
 * @return `{ ok, via, top, ms }`；via = cache | find | none
 */
function labPartyPresentSnapshot() {
  const t0 = Date.now();
  const out = { ok: false, via: "none", top: "", ms: 0 };
  try {
    try { out.top = _normWindowName(_topDialogName() || ""); } catch (e) {}
    let d = null;
    try { if (g_partyDlg && !g_partyDlg.isNull() && _partyDlgValid(g_partyDlg)) d = g_partyDlg; } catch (e) {}
    if (d && !d.isNull()) { out.ok = true; out.via = "cache"; }
    else {
      const f = labPartyFind();
      if (f && f.ok) { out.ok = true; out.via = "find"; }
      else out.err = (f && f.err) || "no-party";
    }
  } catch (e) { out.err = String(e); }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * @param diag   诊断模式（多打一些字段）
 * @param skipXY **跳过「队伍那一排」每个 icon 的坐标投影**（2026-11-07）：
 *               槽位坐标只在**点撤人**时要用 ⇒ 改成点击前调 `labPartyIconPos(uid, "槽位")` 现取（~20ms）。
 *               ⚠**角色一览（`scrollIcons`）的坐标仍然要算** —— 决策靠它的 `vis`（裁剪带可见性）
 *                 判断"这个人在不在屏上可点 / 要往哪边滚"，跳了就没法决策了。
 */
function labPartySnapshot(diag, skipXY) {
  const _now = Date.now();
  // ★缓存**按"带不带坐标"分叉**（2026-11-07）：带坐标（full）和 noXY 两种快照内容不同，
  //   共用一个缓存 ⇒ 1s 内先读 noXY 再读 full 会拿到**没有坐标的旧读** ⇒ 槽位坐标读成 null。
  if (!diag && g_partyCache && g_partyCacheXY === !skipXY && (_now - g_partyAt) < PARTY_TTL_MS) return g_partyCache;
  const res = { jsBuild: JS_BUILD, pageTop: null, dlg: null, dlgNode: null, abs: null, absCls: null,
                ltdOk: null, partyEditType: null, nowSelectParty: null, fixedUnitId: null,
                limited: [], limitChara: [], usable: [], special: [], partyDic: {}, scrollIds: [],
                dict: null, plate: null, plateCls: null, nowMember: [], nowMemberN: -1,
                partyDicN: -1, iconCount: -1, icons: [],
                slots: [], scroll: null, scrollCls: null, scrollN: -1, scrollDataMax: null,
                scrollIcons: [], labelTitle: null, buttons: {}, partyTabs: {}, found: null, err: null, diag: null };
  try { res.pageTop = _topDialogName() || ""; } catch (e) {}
  // ── 定位：① 缓存真实例 ② DialogArea 子树按节点名取组件（权威） ③ 兜底堆扫描（旧路）
  let d = null;
  if (!diag) {
    try { if (g_partyDlg && !g_partyDlg.isNull() && _partyDlgValid(g_partyDlg)) d = g_partyDlg; } catch (e) {}
  }
  if (!d) {
    if (!diag && (Date.now() - g_partyDlgAt) < 400) { res.err = "编队页零件未就绪（上一轮刚找过）"; return res; }
    g_partyDlgAt = Date.now();
    const f = labPartyFind();
    res.found = { ok: f.ok, node: f.node, active: f.active, absCls: f.absCls,
                  tried: f.tried, cands: f.cands, err: f.err };
    if (f.ok) d = f.ptr;
    if (!d) {
      // 兜底：老路（堆扫描）——★受 [_scanGate] 闸门约束（2026-10-17）：编队页**每场战斗都来**，
      //   页面刚建时子树里还没有对话框是正常的，此时扫堆（数秒 ✗）纯属自伤。等够 10s 才扫一次。
      if (!_scanGate("party")) {
        res.found.scanSkipped = true;
        res.err = "编组页还没建好（DialogArea 里没有）→ 下一轮再读";
        return res;
      }
      const k = findClass(PARTY_CLS);
      if (k && !k.isNull()) {
        const insts = _scanKlassValid(k, 4, _partyDlgValid);
        res.found.scan = insts.length;
        if (insts.length) d = insts[0];
      }
    }
    if (!d) { res.err = "没找到编组页真实例（" + ((res.found && res.found.err) || "?") + "）"; return res; }
    _scanGateHit("party");
    try { g_partyDlg = d; } catch (e) {}
  }
  res.dlg = String(d);
  try { res.dlgNode = _str(_inv(_inv(d, "get_transform"), "get_name")); } catch (e) {}
  try {                                  // 标题（自检：正常应写着「队伍编组」之类）
    const lt = d.add(0x100).readPointer();
    if (ptrOk(lt)) res.labelTitle = _str1(_inv(lt, "get_text"));
  } catch (e) {}
  const abs = d.add(0x208).readPointer();
  res.abs = String(abs);
  res.absCls = _safeKlassOf(abs);
  res.ltdOk = _partyLtdOk(abs);                    // ★自证：+0x1A0 必须等于我们的 LTD
  try { res.partyEditType = abs.add(0x40).readS32(); } catch (e) {}
  try { res.nowSelectParty = abs.add(0x148).readS32(); } catch (e) {}
  try { res.fixedUnitId = abs.add(0xB8).readS32(); } catch (e) {}
  try { res.limited = _intListOf(abs.add(0xC8).readPointer()); } catch (e) {}
  try { res.limitChara = _intListOf(abs.add(0xC0).readPointer()); } catch (e) {}
  try { res.usable = _intListOf(abs.add(0x150).readPointer()); } catch (e) {}          // 可编入
  try { res.special = _intListOf(abs.add(0x158).readPointer()); } catch (e) {}
  try { res.scrollIds = _intArrayOf(abs.add(0x178).readPointer(), 512); } catch (e) {} // 滚动表全量
  try { res.dict = _dictIntKeys(abs.add(0x38).readPointer()); } catch (e) {}
  try {                                            // ★已编成（权威）：Dictionary<eSelectParty, List<int>>
    const pd = abs.add(0x160).readPointer();
    if (ptrOk(pd)) {
      // ★原始 _count：用来区分"字典真是空的"和"我们读法不对"（两者表现都是"读到空"）
      try { res.partyDicN = pd.add(0x20).readS32(); } catch (e2) {}
      for (const r of enumDict(pd)) {
        if (r && r.key !== undefined && r.key !== null) res.partyDic[String(r.key)] = _intListOf(r.val);
      }
    }
  } catch (e) {}
  const env = _camEnv();
  // ── ★编组页顶部"队伍1/2/3"页签探测（2026-10-16 加）─────────────────────────────
  //   用户截图确认：顶部那三个页签**可以直接点**（"1 2 3"式分页，点谁切谁），右下角那颗只是
  //   "下一页"（显示下一队名，到最后一队才变「挑战」）。要接"切到 2/3 队把残员撤下来"就必须
  //   能定位页签，而游戏里这些节点的**名字我们还没掌握** ⇒ 先把候选（名字含 party/team/tab/
  //   select 的节点）连坐标一起报上来，实机看一眼就能定名（下一版再接真页签坐标）。
  try {
    const tr = _topDialogTr();
    if (tr) {
      // ★★页签探测结果**按对话框实例缓存**（2026-10-17）：同一对话框存活期间页签坐标不变，而原来
      //   **每轮都重走一遍整棵对话框子树**（~200 节点 × ~5 次调用 ⇒ 实测 `[slow] labParty 950~1000ms`
      //   每轮一次 ✗，一进编队页就刷十几次）。现在只在该对话框第一次读时走一遍 ✓。
      const _pk = String(tr);
      const _hit = (g_partyTabsCache && g_partyTabsCache.key === _pk) ? g_partyTabsCache : null;
      if (_hit) {
        res.tabCand = _hit.cand;
        res.partyTabs = _hit.tabs;
      } else {
        const cand = [];
        _rawWalk(function (nd) {
          if (nd.active !== true) return;
          if (!/party|team|tab|select/i.test(nd.name)) return;
          cand.push(nd);
        }, false, tr);
        if (cand.length) {
          const out = [];
          for (const nd of cand) {
            let p = null;
            try { p = env ? _ndXY(nd, env) : null; } catch (e2) {}
            out.push({ name: nd.name, x: p && p.onscreen ? p.x : null,
                       y: p && p.onscreen ? p.y : null });
          }
          res.tabCand = out.slice(0, 40);
          // ★顺带定下"队伍页签"坐标（实机 2026-10-16 探到名字，见日志"编组页页签候选"）：
          //   `PartsPartySelectButton1/2/3` = 顶部「队伍1/队伍2/队伍3」页签（y≈180，x≈195/432/669）。
          //   点它就是**直接切到第 N 队**（右下角那颗只显示"下一队名"、是"下一页"，走到最后一队还会变成
          //   「挑战」，所以撤别队残员必须用这里的页签）。
          //   ⚠别和角色筛选页签（`TabButton_All`/`TabButton_Talent_*`）搞混 —— 名字里没有 PartySelect。
          res.partyTabs = {};
          for (const o of out) {
            const m = /^PartsPartySelectButton(\d+)$/.exec(o.name || "");
            if (m && o.x != null && o.y != null) res.partyTabs[m[1]] = { x: o.x, y: o.y };
          }
        }
        g_partyTabsCache = { key: _pk, cand: res.tabCand, tabs: res.partyTabs };
      }
    }
  } catch (e) {}
  {                                                // 按钮（+ 按钮上的文字：靠文字核对，不靠猜）
    const BTN = { decide: 0x110, cancel: 0x120, exequip: 0x158 };
    const uk = findClass("CustomUILabel");
    for (const nm in BTN) {
      try {
        const b = d.add(BTN[nm]).readPointer();
        if (!ptrOk(b)) continue;
        const it = { ptr: String(b), x: null, y: null, text: null };
        if (env) {
          const ss = _screenOf(b, env.cam, env.mW2S);
          if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); }
        }
        try {
          const go = _inv(b, "get_gameObject");
          if (ptrOk(go) && uk && !uk.isNull()) {
            const lb = _compInChildren(go, uk);
            if (ptrOk(lb)) it.text = _str1(_inv(lb, "get_text"));
          }
        } catch (e) {}
        res.buttons[nm] = it;
      } catch (e) {}
    }
  }
  // ── 已编成那一排：PartsPartyEditPlate(+0x68) ──
  //   +0xC8 unitIconArray(IUnitIcon[])  ← 画面上那排图标（含助っ人/空槽）
  //   +0x178 nowMemberUnitIdList(List<int>) ← ★"现在编了谁"（短、权威，优先信它）
  const plate = abs.add(0x68).readPointer();
  res.plate = String(plate);
  if (ptrOk(plate)) {
    res.plateCls = _safeKlassOf(plate);
    try {
      const nm = plate.add(0x178).readPointer();
      res.nowMemberN = ptrOk(nm) ? listCount(nm) : -1;      // ★原始 List._size（区分真空/读法错）
      res.nowMember = _intListOf(nm);
    } catch (e) {}
    const arr = plate.add(0xC8).readPointer();
    let size = -1; try { size = arr.add(0x18).readS32(); } catch (e) {}
    res.plateArrN = size;
    res.iconCount = size;
    if (size > 0 && size <= 30) {
      for (let i = 0; i < size; i++) {
        let icon = null;
        try { icon = arr.add(0x20 + i * 8).readPointer(); } catch (e) { continue; }
        if (!ptrOk(icon)) continue;
        let uid = 0, cls = "?";
        try { const r = partyUnitIdOfIcon(icon); uid = r.unitId; cls = r.cls; } catch (e) {}
        const it = { i: i, unitId: uid, cls: cls, name: null, statusName: null, statusValue: null };
        if (cls === "UnitIcon") {                  // 只有基础 UnitIcon 保证有这三个 label 偏移
          it.name = partyLabelText(icon, 0x48);
          it.statusName = partyLabelText(icon, 0x50);
          it.statusValue = partyLabelText(icon, 0x60);
        }
        if (env && !skipXY) {
          try { const ss = _screenOf(icon, env.cam, env.mW2S);
                if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); } } catch (e) {}
        }
        res.icons.push(it);
      }
      res.slots = res.icons.filter(function (o) { return o.unitId > 0; })
        .sort(function (a, b) {
          return ((a.x == null ? 1e9 : a.x) - (b.x == null ? 1e9 : b.x)) || (a.i - b.i);
        });
    }
  }
  // ── 候选角色（没编入的，自动选人要点的就是这些）：scrollController(+0x70) ──
  //   +0x70 useUnitIconList(List<IUnitIcon>) ← 一屏 8 个"内容对象"（滑走就换内容）
  const sc = abs.add(0x70).readPointer();
  res.scroll = String(sc);
  if (ptrOk(sc)) {
    res.scrollCls = _safeKlassOf(sc);
    try { res.scrollDataMax = sc.add(0x84).readS32(); } catch (e) {}
    // ★候选列表的裁剪面板：scrollController(+0x70=useUnitIconList) → 基类 +0x20 curUIScrollContent
    //   → +0x28 curUIPanel(UIPanel)。finalClipRegion → 屏幕可见矩形（商店页已验证同款做法）。
    //   用来区分"useUnitIconList 里的缓冲/被裁行"和"真正可见可点的行"（110301 在 y=844 底行即此例）。
    try {
      const _cc = sc.add(0x20).readPointer();
      if (ptrOk(_cc)) {
        const _pan = _cc.add(0x28).readPointer();
        if (ptrOk(_pan)) res.band = (_panelClipScreen(_pan, env).band) || null;
      }
    } catch (e) { res.bandErr = "" + e; }
    const lst = sc.add(0x70).readPointer();
    res.scrollN = ptrOk(lst) ? listCount(lst) : -1;
    const n = (res.scrollN > 0) ? Math.min(res.scrollN, 64) : 0;
    const items = ptrOk(lst) ? lst.add(0x10).readPointer() : ptr(0);
    for (let i = 0; i < n; i++) {
      const ic = ptrOk(items) ? items.add(0x20 + i * 8).readPointer() : ptr(0);
      if (!ptrOk(ic)) continue;
      const it = { i: i, ptr: String(ic), cls: _safeKlassOf(ic), unitId: 0, x: null, y: null };
      try { it.unitId = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
      if (env) {
        try { const ss = _screenOf(ic, env.cam, env.mW2S);
              if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); } } catch (e) {}
      }
      // ★可见性：图标中心是否落在候选列表裁剪带内。带内才算"屏上可点"；
      //   缓冲行/被裁行（y=844 那条底行等）vis=false → 交给 Python 走"滚动把它滚进带内"。
      if (it.x != null && it.y != null && res.band) {
        const _b = res.band, _m = 10;
        it.vis = (it.x >= _b.left + _m && it.x <= _b.right - _m
                  && it.y >= _b.top + _m && it.y <= _b.bottom - _m);
      } else {
        it.vis = (it.x != null);            // 没 band 兜底：有坐标就算可见（旧行为，避免回归）
      }
      res.scrollIcons.push(it);
    }
  }
  if (diag) {                                      // 现场：每个对象槽里挂的是什么类（一次跑完就能定案）
    res.diag = { dlg: _slotDump(d, 0x10, 0x268), abs: _slotDump(abs, 0x10, 0x1B0) };
    if (ptrOk(plate)) res.diag.plate = _slotDump(plate, 0x10, 0x1B0);
    if (ptrOk(sc)) res.diag.scroll = _slotDump(sc, 0x10, 0xD0);
  }
  if (!diag) { g_partyCache = res; g_partyAt = _now; g_partyCacheXY = !skipXY; }
  return res;
}

/**
 * ★★「编队决策**精简读**」（2026-11-07 用户："只取需要的内容就好了，不用都取吧"）。
 *
 * `labParty` 是**整页快照**：29 个 icon 每个带 3 个中文 label（87 次 native 读）+ 40 个页签候选
 *   + 一堆诊断字段（plate/limited/special/dict/…）⇒ 每轮编队页都要序列化/传输/解析一大坨，
 *   而**决策根本用不到**（Kotlin 侧从来没读过 name/statusName/statusValue/limited/special/…）。
 *
 * 这里只取**决策真正要用的**：
 *   · `nowMember`   权威队伍名单（谁在队里）
 *   · `icons`       槽位：unitId + **x/y**（撤人按 x 从小到大一批点完 ⇒ 坐标必须带；
 *                  只投影这 5 个，便宜）
 *   · `scrollIcons` 一览当前窗口：unitId + x/y + vis（**要投影**：vis 决定"谁能直接点、谁要滚"）
 *   · `usable` / `scrollIds` / `partyDic` / `nowSelectParty` / `band`
 *   · `buttons`     「战斗开始」「特别装备」坐标（要点 ⇒ 必须）
 *   · `err` / `ltdOk`
 * **去掉**：每个 icon 的 name/statusName/statusValue、页签候选（另走 `labPartyTabs`）、全部诊断字段。
 *
 * ⚠字段名与 `labParty` **保持一致** ⇒ Kotlin 侧 `PartyPlan` / `MazeLoop` 一行都不用改。
 */
function labPartyLiteSnapshot() {
  const res = { top: "", nowMember: [], icons: [], scrollIcons: [], usable: [], scrollIds: [],
                partyDic: {}, nowSelectParty: null, buttons: {}, band: null,
                ltdOk: null, err: null };
  try {
    res.top = _normWindowName(_topDialogName() || "");
    let d = null;
    try { if (g_partyDlg && !g_partyDlg.isNull() && _partyDlgValid(g_partyDlg)) d = g_partyDlg; } catch (e) {}
    if (!d) {
      const f = labPartyFind();
      if (f && f.ok) { d = f.ptr; try { g_partyDlg = d; } catch (e) {} }
    }
    if (!d || d.isNull()) { res.err = "没找到编组页真实例"; return res; }
    const abs = d.add(0x208).readPointer();
    if (!ptrOk(abs)) { res.err = "编组页 abs 读不到"; return res; }
    try { res.ltdOk = _partyLtdOk(abs); } catch (e) {}
    try { res.nowSelectParty = abs.add(0x148).readS32(); } catch (e) {}
    try { res.usable = _intListOf(abs.add(0x150).readPointer()); } catch (e) {}
    try { res.scrollIds = _intArrayOf(abs.add(0x178).readPointer(), 512); } catch (e) {}
    try {
      const pd = abs.add(0x160).readPointer();
      if (ptrOk(pd)) {
        for (const r of enumDict(pd)) {
          if (r && r.key !== undefined && r.key !== null) res.partyDic[String(r.key)] = _intListOf(r.val);
        }
      }
    } catch (e) {}
    const env = _camEnv();
    // ── 按钮（要点 ⇒ 坐标必须有）──
    {
      const BTN = { decide: 0x110, cancel: 0x120, exequip: 0x158 };
      for (const nm in BTN) {
        try {
          const b = d.add(BTN[nm]).readPointer();
          if (!ptrOk(b)) continue;
          const it = { x: null, y: null };
          if (env) {
            const ss = _screenOf(b, env.cam, env.mW2S);
            if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); }
          }
          res.buttons[nm] = it;
        } catch (e) {}
      }
    }
    // ── 槽位（**要坐标**：撤人按 x 从小到大一批点完，见下方说明）──
    const plate = abs.add(0x68).readPointer();
    if (ptrOk(plate)) {
      try { res.nowMember = _intListOf(plate.add(0x178).readPointer()); } catch (e) {}
      const arr = plate.add(0xC8).readPointer();
      let size = -1; try { size = arr.add(0x18).readS32(); } catch (e) {}
      if (size > 0 && size <= 30) {
        for (let i = 0; i < size; i++) {
          let ic = null;
          try { ic = arr.add(0x20 + i * 8).readPointer(); } catch (e) { continue; }
          if (!ptrOk(ic)) continue;
          let uid = 0;
          try { uid = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
          const it = { i: i, unitId: uid, x: null, y: null };
          if (env) {
            try { const ss = _screenOf(ic, env.cam, env.mW2S);
                  if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); } } catch (e) {}
          }
          res.icons.push(it);
        }
      }
    }
    // ── 一览（要坐标 + vis：vis 决定"谁能直接点、谁要滚"）──
    const sc = abs.add(0x70).readPointer();
    if (ptrOk(sc)) {
      try {
        const _cc = sc.add(0x20).readPointer();
        if (ptrOk(_cc)) {
          const _pan = _cc.add(0x28).readPointer();
          if (ptrOk(_pan)) res.band = (_panelClipScreen(_pan, env).band) || null;
        }
      } catch (e) {}
      const lst = sc.add(0x70).readPointer();
      const n = ptrOk(lst) ? Math.min(listCount(lst), 64) : 0;
      const items = ptrOk(lst) ? lst.add(0x10).readPointer() : ptr(0);
      for (let i = 0; i < n; i++) {
        const ic = ptrOk(items) ? items.add(0x20 + i * 8).readPointer() : ptr(0);
        if (!ptrOk(ic)) continue;
        const it = { i: i, unitId: 0, x: null, y: null, vis: false };
        try { it.unitId = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
        if (env) {
          try { const ss = _screenOf(ic, env.cam, env.mW2S);
                if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); } } catch (e) {}
        }
        if (it.x != null && it.y != null && res.band) {
          const _b = res.band, _m = 10;
          it.vis = (it.x >= _b.left + _m && it.x <= _b.right - _m
                    && it.y >= _b.top + _m && it.y <= _b.bottom - _m);
        } else {
          it.vis = (it.x != null);            // 没 band 兜底：有坐标就算可见（旧行为）
        }
        res.scrollIcons.push(it);
      }
    }
  } catch (e) { res.err = "" + e; }
  return res;
}

// ══════════════════════════════════════════════════════════════════════════════
// ★★编组页「加 / 减角色」直调（2026-11-18 实测定案）
//
// 同一颗 `UnitIcon` 点下去，打给**两个不同对象**就是两种语义（同名方法、不同类）：
//   加 → `PartsPartyEditScrollController.onClickUnitIcon(UnitIcon)`   （abs+0x70）
//   减 → `PartsPartyEditPlate.onClickUnitIcon(UnitIcon)`              （abs+0x68）
// ★为什么必须自己指定目标：池里 icon 的 `CustomUIButton.onClick` 只挂了 ScrollController
//   一条委托 ⇒ 走 `EventDelegate.Execute` 永远只有"加"这一条路；"减"只能手动打给 Plate。
//
// · 参数必须是 **UnitIcon 实例**：传 GameObject 会抛异常（实测 ex≠0）。
// · 定位必须发生在**游戏线程**（runtime_invoke），List 用**数组直读**
//   （`+0x10` → `+0x20+i*8`）；走 `get_Item` 的 `_listItem` 在这个对象上会静默返回空。
// · 全程按 unitId 定位：不看槽位序号、不投屏幕坐标。池子格子位置固定（不排序就不动）。
// · 「已选」状态 = `CheckIcon(+0x88)` 的 GameObject `activeInHierarchy`。
// · ⚠ 直调改完**不会刷新视图** ⇒ 池子留白（后面的格子不前移）；
//   `ForceUpdateUnitIconParams` / `ForceItemUpdate` / `UpdateSelectMember` 实测**都不重排**。
//   ⇒ 改完要么重开一次编组页，要么一次会话内改完直接 `decide`。
//   ⇒ **别调** `SC.onRemoveUnitIcon`：它会把 icon 从视图列表里删掉，那个角色连池子都找不到。
// · 编组页的增删是**草稿**：`cancel` 丢弃改动，只有 `decide`（战斗开始）才提交。
// ══════════════════════════════════════════════════════════════════════════════
const PARTY_BTN_OFF = { decide: 0x110, cancel: 0x120, exequip: 0x158 };

/** 编组页数据对象：`DialogCommonPartyEdit +0x208` → abs（plate / scrollController 都挂在它下面） */
function _partyAbs() {
  try {
    const f = labPartyFind();
    if (!f || !f.ok) return { err: "没找到编组页实例" };
    const abs = f.ptr.add(0x208).readPointer();
    if (!ptrOk(abs)) return { err: "编组页 abs 读不到" };
    return { abs: abs, dlg: f.ptr };
  } catch (e) { return { err: "" + e }; }
}

// 槽位（队伍那一排）：`abs+0x68` → plate → `+0xC8` = UnitIcon[]
function _partySlotIcon(abs, i) {
  try {
    const plate = abs.add(0x68).readPointer();
    if (!ptrOk(plate)) return ptr(0);
    const arr = plate.add(0xC8).readPointer();
    if (!ptrOk(arr)) return ptr(0);
    return arr.add(0x20 + i * 8).readPointer();
  } catch (e) { return ptr(0); }
}
function _partySlotCount(abs) {
  try {
    const plate = abs.add(0x68).readPointer();
    if (!ptrOk(plate)) return -1;
    const arr = plate.add(0xC8).readPointer();
    if (!ptrOk(arr)) return -1;
    return arr.add(0x18).readS32();
  } catch (e) { return -1; }
}

// 角色池：`abs+0x70` → scrollController → `+0x70` = List<UnitIcon>（数据数组直读）
function _partyPoolIcon(abs, i) {
  try {
    const sc = abs.add(0x70).readPointer();
    if (!ptrOk(sc)) return ptr(0);
    const lst = sc.add(0x70).readPointer();
    if (!ptrOk(lst)) return ptr(0);
    const items = lst.add(0x10).readPointer();
    if (!ptrOk(items)) return ptr(0);
    return items.add(0x20 + i * 8).readPointer();
  } catch (e) { return ptr(0); }
}
function _partyPoolCount(abs) {
  try {
    const sc = abs.add(0x70).readPointer();
    if (!ptrOk(sc)) return -1;
    const lst = sc.add(0x70).readPointer();
    return ptrOk(lst) ? listCount(lst) : -1;
  } catch (e) { return -1; }
}

/** 图标「已选」= CheckIcon(+0x88) 的 GameObject 是否 active（与截图上的打钩/变暗一致） */
function _partyIconChecked(ic) {
  try {
    const c = ic.add(0x88).readPointer();
    if (!ptrOk(c)) return null;
    const go = _inv(c, "get_gameObject");
    return ptrOk(go) ? _goActive(go) : null;
  } catch (e) { return null; }
}

/** ★轻读：已选（槽位/队伍顺序）+ 可选（角色池，含各格已选状态）。字段直取，零遍历。 */
function labPartySlotsSnapshot() {
  const res = { ok: false, party: [], slots: [], pool: [], ms: 0, err: null };
  const t0 = Date.now();
  try {
    const a = _partyAbs();
    if (a.err) { res.err = a.err; res.ms = Date.now() - t0; return res; }
    const abs = a.abs;
    const ns = _partySlotCount(abs);
    for (let i = 0; i < ns && i < 10; i++) {
      const ic = _partySlotIcon(abs, i);
      if (!ptrOk(ic)) continue;
      let uid = 0; try { uid = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
      res.slots.push({ i: i, unitId: uid, checked: _partyIconChecked(ic) });
      if (uid) res.party.push(uid);
    }
    const np = _partyPoolCount(abs);
    for (let i = 0; i < np && i < 64; i++) {
      const ic = _partyPoolIcon(abs, i);
      if (!ptrOk(ic)) continue;
      let uid = 0; try { uid = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
      res.pool.push({ i: i, unitId: uid, checked: _partyIconChecked(ic) });
    }
    res.ok = true;
  } catch (e) { res.err = "" + e; }
  res.ms = Date.now() - t0;
  return res;
}

/** 池里按 uid 找图标（每件任务都要重新找：上一次点击会改队伍） */
function _partyFindPoolIcon(abs, uid) {
  const n = _partyPoolCount(abs);
  for (let i = 0; i < n; i++) {
    const ic = _partyPoolIcon(abs, i);
    if (!ptrOk(ic)) continue;
    let u = 0; try { u = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
    if (u === uid) return { ic: ic, i: i };
  }
  return null;
}

/**
 * ★队伍区（`plate+0xC8`）按 uid 找图标 —— **撤人专用**（2026-11-18 实测）。
 *
 * 为什么撤人不走池子：`useUnitIconList` 是**虚拟列表**（一屏 8 个对象、滑走换内容），
 * 目标没被滚进池子 List 就没有 UnitIcon 可定位；而队伍区那 5 个槽位**始终可见**且
 * 数组常驻。实测把队伍区 icon 直接传给 `Plate.onClickUnitIcon` 可正常撤人
 * （ex=0x0、队伍 5→4）⇒ 撤人从此**不依赖翻页/滚动**，也无须关心池子状态。
 */
function _partyFindSlotIcon(abs, uid) {
  const n = _partySlotCount(abs);
  for (let i = 0; i < n; i++) {
    const ic = _partySlotIcon(abs, i);
    if (!ptrOk(ic)) continue;
    let u = 0; try { u = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
    if (u === uid) return { ic: ic, i: i };
  }
  return null;
}

/** 打一发：kind='add' → ScrollController；'remove' → Plate */
function _partyPressIcon(ic, kind, out, absOpt) {
  // ★`absOpt`：批量时由调用方传进来，省掉每件一次 `_partyAbs()`（= 重扫 DialogArea 子树 ~15ms/件）
  let abs = absOpt || null;
  if (!abs) {
    const a = _partyAbs();
    if (a.err) { out.err = a.err; return out; }
    abs = a.abs;
  }
  const tgtOff = (kind === "remove") ? 0x68 : 0x70;
  const target = abs.add(tgtOff).readPointer();
  if (!ptrOk(target)) { out.err = "目标对象为空"; return out; }
  const kls = g_il2cpp.object_get_class(target);
  const m = _findMethodNP(kls, "onClickUnitIcon", 1);
  if (!m) { out.err = "没找到 onClickUnitIcon(1)"; return out; }
  const args = Memory.alloc(8);
  args.writePointer(ic);
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  g_il2cpp.runtime_invoke(m, target, args, ex);
  const exv = ex.readPointer();
  out.ex = String(exv);
  out.via = (kind === "remove" ? "Plate" : "ScrollCtrl") + ".onClickUnitIcon";
  out.ok = exv.isNull();
  if (!out.ok) out.err = "调用抛异常";
  return out;
}

/**
 * ★预热（只在**第一件**任务里做一次）：把 `labPartyFind` 子树扫描后的缓存、目标对象的
 * `onClickUnitIcon` 方法查找、池子数组读全部打热。
 *
 * 为什么放在**游戏线程的任务里**而不是 RPC 里先跑：`labPartyFind` 内部要 `runtime_invoke`
 * （get_childCount / GetChild / GetComponentInChildren），非游戏线程直调有 ART 断言风险
 * —— 所以预热也只能在派发队列里做，顺路搭第一件的车（不额外占一帧）。
 */
function _partyWarm(abs, kind, out, want) {
  const map = Object.create(null);
  const t0 = Date.now();
  try {
    const tgt = abs.add(kind === "remove" ? 0x68 : 0x70).readPointer();
    if (ptrOk(tgt)) {
      const k = g_il2cpp.object_get_class(tgt);
      out.warm = !!_findMethodNP(k, "onClickUnitIcon", 1);
    }
    // ★add 从**池子**找（必须先滚进虚拟 List）；remove 从**队伍区**找（plate+0xC8，5 格常驻、
    //   不依赖滚动）。两者都是"目标 uid 凑齐就停"，没凑齐的由任务里的对应 Find 兜底全扫。
    const isRm = (kind === "remove");
    const n = isRm ? _partySlotCount(abs) : _partyPoolCount(abs);
    let need = 0;
    if (want) { for (const kk in want) need++; }
    let got = 0;
    for (let i = 0; i < n; i++) {
      const ic = isRm ? _partySlotIcon(abs, i) : _partyPoolIcon(abs, i);
      if (!ptrOk(ic)) continue;
      let u = 0; try { u = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
      if (!u || map[u]) continue;
      map[u] = { ic: ic, i: i };
      if (want && want[u]) {
        got++;
        if (need && got >= need) { out.scan = i + 1; break; }
      }
    }
    out.listN = n;
    out.mapN = Object.keys(map).length;
  } catch (e) { out.warmErr = "" + e; }
  out.msWarm = Date.now() - t0;
  return map;   // 批次内 uid → {ic,i}（池子/队伍区数据数组在这轮增删里不动）
}

/**
 * ★地图 HUD「撤退」**轻读取直调**（2026-12-02，cs146，两段式，结果见 `pressNodePoll`）。
 *
 * 背景：`pressNode("^LabyrinthRetireButton$")` 不传根 ⇒ agent 走 `_walkNodes()` 整树遍历
 * （600+ 节点 ≈2.2s/次，只有 1.5s 缓存）—— 实测撤退链三次都是 2270/2277/2288ms，就是它。
 * 这里**零遍历**：`ViewManager+0x110` → 当前视图（必须 ViewLabyrinthMap）
 * → `GameObject.GetComponentInChildren(PartsLabyrinthMapInformation)`（原生调用，几 ms）
 * → 队列里调 `onClickRetireButton()`（按钮 onClick 绑的就是这个方法）。
 * 任何一步没成都返回 `{ok:false, err}`，调用方退回「按名字直调」。
 */
function labMapRetirePress() {
  const out = { ok: false, queued: false, via: null, view: null, info: null, ex: null, err: null };
  try {
    const vm = _viewManagerInst();
    if (!vm || vm.isNull()) { out.err = "no-vm"; return out; }
    const cv = vm.add(0x110).readPointer();
    if (!ptrOk(cv)) { out.err = "no-view"; return out; }
    out.view = klassNameOf(cv);
    if (!/ViewLabyrinthMap/i.test(out.view)) { out.err = "not-map:" + out.view; return out; }
    const tr = _inv(cv, "get_transform");
    const go = (tr && !tr.isNull()) ? _inv(tr, "get_gameObject") : null;
    if (!ptrOk(go)) { out.err = "no-go"; return out; }
    const k = findClass("PartsLabyrinthMapInformation");
    if (!k || k.isNull()) { out.err = "no-class"; return out; }
    const info = _compInChildren(go, k);
    if (!ptrOk(info)) { out.err = "no-hud-comp"; return out; }
    out.info = String(info);
    if (!_mInfo(g_il2cpp.object_get_class(info), "onClickRetireButton")) {
      out.err = "没有 onClickRetireButton 方法";
      return out;
    }
    if (!_dispInstall()) { out.err = "派发钩子装不上"; return out; }
    g_pressRes = { pending: true, via: "mapInfo" };
    g_dispQ.push(function () {
      const o = { ok: false, via: "mapInfo", info: String(info), ex: null, err: null, pending: false };
      try { o.ex = String(_inv(info, "onClickRetireButton")); o.ok = true; }
      catch (e) { o.err = "" + e; }
      g_pressRes = o;
    });
    out.queued = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

/**
 * ★编组页三颗按钮**直调**（两段式，结果见 `pressNodePoll`）：`decide` / `cancel` / `exequip`。
 *
 * 三颗都是 `DialogCommonPartyEdit` 上的 `CustomUIButton` 字段（`+0x110/+0x120/+0x158`），
 * 走 `onClick` → `EventDelegate.Execute`（同 `_pressNow` 口径，兜底无参 `OnClick()`）。
 *
 * ★`exequip` 就是打开「特别装备三连页」的那颗按钮 —— 三连页的整套直调从这里进。
 * ★`decide` 是**提交**（战斗开始）；编组页的增删是草稿，`cancel` 会丢弃改动。
 */
function labPartyBtn(which) {
  const OFF = { decide: 0x110, cancel: 0x120, exequip: 0x158 };
  const out = { ok: false, queued: false, which: String(which), via: null, ex: null, err: null };
  if (!OFF[which]) { out.err = "which 只能是 decide / cancel / exequip"; return out; }
  try {
    const f = labPartyFind();
    if (!f || !f.ok) { out.err = "没找到编组页实例"; return out; }
    const comp = f.ptr.add(OFF[which]).readPointer();
    if (!ptrOk(comp)) { out.err = "按钮字段为空"; return out; }
    if (!_dispInstall()) { out.err = "派发钩子装不上"; return out; }
    g_pressRes = { pending: true, which: String(which) };
    g_dispQ.push(function () {
      const o = { which: String(which), ok: false, via: null, ex: null, err: null };
      try { _pressCompPtr(comp, o); } catch (e) { o.err = "" + e; }
      o.pending = false;
      g_pressRes = o;
    });
    out.queued = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

/**
 * ★「编组页顶部页签」（队伍1/2/3）。
 *
 * ★★**直接命中，不用遍历整棵对话框子树**（2026-11-07 用户问"boss页会不会有直接命中的方法"——有）：
 *   `abs(DialogCommonPartyEdit+0x208)` → `+0x50` = **PartsPartyEditSelectPlate**
 *     → `+0x28` = **PartsPartySelectButton[]**（dump.cs 实证）← 就是「队伍1/2/3」那排页签
 *       每个元素 `PartsPartySelectButton`：`+0x20` = CustomUIButton btn（投影取坐标），
 *       GameObject 名字里带队伍号（`PartsPartySelectButton2(Clone)`）。
 *   ⇒ 普通战数组里**只有 1 个**（没有 2/3 队）⇒ 一眼就知道"不用切队"，**连遍历都不用**。
 *
 * 兜底：直接命中失败（偏移对不上 / 类名不符）才退回老的 `_rawWalk` 整树遍历。
 */
function labPartyTabsSnapshot() {
  const res = { top: "", tabCand: [], partyTabs: {}, err: null };
  try {
    res.top = _normWindowName(_topDialogName() || "");
    let d = null;
    try { if (g_partyDlg && !g_partyDlg.isNull() && _partyDlgValid(g_partyDlg)) d = g_partyDlg; } catch (e) {}
    if (!d) {
      const f = labPartyFind();
      if (f && f.ok) { d = f.ptr; try { g_partyDlg = d; } catch (e) {} }
    }
    if (!d || d.isNull()) { res.err = "没找到编组页真实例"; return res; }
    const env = _camEnv();
    const abs = d.add(0x208).readPointer();
    if (ptrOk(abs)) {
      // ── ① 直接命中：`abs+0x50` = PartsPartyEditSelectPlate → `+0x28` = 页签数组 ──
      try {
        const plate = abs.add(0x50).readPointer();
        if (ptrOk(plate)) {
          const arr = plate.add(0x28).readPointer();
          let n = -1; try { n = arr.add(0x18).readS32(); } catch (e) {}
          if (n > 0 && n <= 8) {
            const cand = [], tabs = {};
            let okAll = true;
            for (let i = 0; i < n; i++) {
              // ★★2026-11-07 修（实测 19:56:32「[slow] labPartyTabs 749ms」）：
              //   IL2CPP **数组**：length 在 +0x18、**数据从 +0x20 开始**（+0x10 是 bounds 指针！）。
              //   原来多读了一层 `arr.add(0x10).readPointer()` ⇒ 元素指针全是垃圾 ⇒ 类名校验失败
              //   ⇒ **每次都退回整树遍历**（~750ms）。别的地方读数组都是直接 `arr+0x20+i*8`（见 labPartyIconPos）。
              const psb = ptrOk(arr) ? arr.add(0x20 + i * 8).readPointer() : ptr(0);
              if (!ptrOk(psb)) { okAll = false; break; }
              const cls = klassNameOf(psb);
              // ★类名校验：偏移猜错时会读到别的东西 ⇒ 别硬用
              if (cls && cls.indexOf("PartsPartySelectButton") < 0) { okAll = false; break; }
              let nm = "";
              try { nm = _str(_inv(_inv(psb, "get_transform"), "get_name")); } catch (e) {}
              let x = null, y = null;
              try {
                const btn = psb.add(0x20).readPointer();
                if (ptrOk(btn) && env) {
                  const ss = _screenOf(btn, env.cam, env.mW2S);
                  if (ss) { x = Math.round(ss.x); y = Math.round(env.H - ss.y); }
                }
              } catch (e) {}
              cand.push({ name: nm, x: x, y: y });
              const m = /^PartsPartySelectButton(\d+)/.exec(nm || "");
              if (m && x != null && y != null) tabs[m[1]] = { x: x, y: y };
            }
            if (okAll) {
              res.tabCand = cand;
              res.partyTabs = tabs;
              res.hit = "direct";           // 命中方式（direct=直接读数组 / walk=整树兜底）
              return res;
            }
            res.err = "直接命中失败（offset 或类名对不上）→ 退回整树遍历";
          } else {
            res.err = "页签数组读不到（n=" + n + "）→ 退回整树遍历";
          }
        }
      } catch (e) { res.err = "" + e; }
    }
    // ── ② 兜底：整棵对话框子树遍历（老办法，慢 ~900ms）──
    const tr = _topDialogTr();
    if (!tr) { res.err = "没有顶层对话框"; return res; }
    const _pk = String(tr);
    const _hit = (g_partyTabsCache && g_partyTabsCache.key === _pk) ? g_partyTabsCache : null;
    if (_hit) {
      res.tabCand = _hit.cand;
      res.partyTabs = _hit.tabs;
      res.hit = "walk(cached)";
      return res;
    }
    const cand = [];
    _rawWalk(function (nd) {
      if (nd.active !== true) return;
      if (!/party|team|tab|select/i.test(nd.name)) return;
      cand.push(nd);
    }, false, tr);
    const out = [];
    for (const nd of cand) {
      let p = null;
      try { p = env ? _ndXY(nd, env) : null; } catch (e2) {}
      out.push({ name: nd.name, x: p && p.onscreen ? p.x : null,
                 y: p && p.onscreen ? p.y : null });
    }
    res.tabCand = out.slice(0, 40);
    res.partyTabs = {};
    for (const o of out) {
      const m = /^PartsPartySelectButton(\d+)/.exec(o.name || "");
      if (m && o.x != null && o.y != null) res.partyTabs[m[1]] = { x: o.x, y: o.y };
    }
    res.hit = "walk";
    g_partyTabsCache = { key: _pk, cand: res.tabCand, tabs: res.partyTabs };
  } catch (e) { res.err = "" + e; }
  return res;
}

// ══════════════════════════════════════════════════════════════════════════════
// ★特别装备（EX 装备）三连页 —— 2026-10-11 实机节点名 + dump.cs 字段核对
//   ①「特别装备设定」  容器 DialogCommonFullSize(Clone) → 零件 PartsDialogPartyExtraEquip
//       按钮 ThreeButtonLeft/Center/Right = 取消 / 自动装备 / 装备确定
//       ★isChangeExtraEquip() = **有没有改动** ⇒ 决定点「装备确定」还是「取消」（= 用户说的"没变化就不亮"）
//   ②「自动特别装备设定」容器 DialogCommonBig(Clone) → 零件 PartsDialogRecommendSettingExtraEquip
//       4 行 AllSlot/WeaponSlot/ArmorSlot/AccessorySlot：SelectSort_XXX / SelectSort_XXX_Label
//       复选框 PartsDialogCommonItem_CHECK_BOX；按钮 TwoButtonLeft/Right = 取消 / 确认
//   ③「优先属性值」    容器 DialogCommonFullSize(Clone) → 零件 PartsDialogExtraEquipSort
//       选项 filterList1..3 里的 PartsUnitSortTypeToggle(Clone)；按钮 TwoButtonLeft/Right
//   ★① 和 ③ 的**节点名一模一样**（DialogCommonFullSize(Clone)）⇒ pageTop 分不开，
//     必须靠"里面的零件类名"定位（下面 _findPartTop 就是从 DialogArea 最上层往下找零件）。
// ══════════════════════════════════════════════════════════════════════════════
const EXEQ_PARTY_CLS = "PartsDialogPartyExtraEquip";
const EXEQ_SETTING_CLS = "PartsDialogRecommendSettingExtraEquip";
const EXEQ_SORT_CLS = "PartsDialogExtraEquipSort";

// 无参 bool 方法 → true/false（如 isChangeExtraEquip() / get_IsSelected()）
function _invBool(obj, name) {
  try {
    if (!ptrOk(obj)) return null;
    const m = _mInfo(g_il2cpp.object_get_class(obj), name);
    if (!m) return null;
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    const r = g_il2cpp.runtime_invoke(m, obj, ptr(0), ex);
    if (r.isNull() || !ex.readPointer().isNull()) return null;
    return r.add(0x10).readU8() !== 0;
  } catch (e) { return null; }
}

// ★★特别装备三连页的**组件查找缓存**（2026-11-08）：
//   `GetComponentInChildren` 要遍历整棵子树 —— 在**编组页**上问签名极贵（那棵树很大，
//   实测能把"预览页出现→点挑战"拖到 7~8s）。
//   缓存"上一次查过的那个对话框对象 ⇒ 结果"，指针相同就直接复用：
//     · 正缓存：命中 ⇒ 直接拿 comp/top（省掉整棵子树遍历，EX 页内轮询几乎零成本）
//     · 负缓存：这个对话框**里没有** EX 组件（编组页）⇒ 直接返回"不在三连页"（同样省掉遍历）
//   指针不同（换对话框 / 游戏重启后地址复用）⇒ 重新查并更新缓存。
//   ⚠ 负缓存成立的前提：EX 三连页是 DialogArea 下**独立的**顶层对话框（不是编组页 go 的子对象）——
//     否则编组页上 `GetComponentInChildren` 会假命中 EX 类。实测在编组页上签名恒为 ""，前提成立。
let _exeqCache = null;   // { dlg: NativePointer, top: 'party'|'setting'|'sort'|null, comp: ptr, dlgName: string }

// ★找出"当前这一层"是哪一页：从 DialogArea **最上层**往下一层层看，**第一个**含我们三类零件之一的
//   激活对话框就是它 —— 返回 {top:'party'/'setting'/'sort', comp, dlg, dlgName}。
//   为什么必须"第一个命中即返回"：① 特别装备设定那层页在 ②③ 打开时**仍然 active**（叠在下面），
//   如果反过来"谁先匹配谁赢"（或按固定优先级挑），就会永远读到下面那一层（2026-10-11 踩过）。
function _findExTopPart() {
  try {
    const cls = { party: EXEQ_PARTY_CLS, setting: EXEQ_SETTING_CLS, sort: EXEQ_SORT_CLS };
    const kk = {};
    for (const nm in cls) { const k = findClass(cls[nm]); if (k && !k.isNull()) kk[nm] = k; }
    if (!Object.keys(kk).length) return null;
    const tt = {};
    for (const nm in kk) { const t = _typeOf(kk[nm]); if (t && !t.isNull()) tt[nm] = t; }
    // ★★**只认最上层**（与 `_topDialogName` 完全同一套判定）——
    //   最上层不是 EX 页 ⇒ 返回 null（"当前不在三连页"），**绝不往下一层回退**。
    //   为什么不能回退：①特别装备设定那层页在 ②③ 打开时**仍然 active**（叠在下面），
    //   回退就会永远读到 ①（旧页）⇒ 签名不变 ⇒ 误判"点击没生效" ⇒ 多点 ⇒ 点错按钮。
    const top = _topDialogGo();
    if (!top) return null;
    const go = top.go;
    const dlgName = top.name;
    // 缓存（同一个对话框对象 ⇒ 直接复用；正缓存 2s TTL / 负缓存 1.5s TTL）
    if (_exeqCache && _exeqCache.dlg.equals(go)) {
      if (_exeqCache.top && Date.now() - (_exeqCache.at || 0) < 2000) {
        return { top: _exeqCache.top, cls: cls[_exeqCache.top], comp: _exeqCache.comp, dlg: go, dlgName: dlgName };
      }
      if (!_exeqCache.top && Date.now() - (_exeqCache.at || 0) < 1500) return null;
    }
    // ★只在这一层里找 EX 组件
    for (const nm in tt) {
      let c = null;
      try { c = _inv2oi(go, "GetComponentInChildren", tt[nm], 1); } catch (e) {}
      if (!c || c.isNull()) { try { c = _inv1o(go, "GetComponentInChildren", tt[nm]); } catch (e) {} }
      if (c && !c.isNull()) {
        _exeqCache = { top: nm, comp: c, dlg: go, dlgName: dlgName, at: Date.now() };
        return { top: nm, cls: cls[nm], comp: c, dlg: go, dlgName: dlgName };
      }
    }
    // ★这一层没有 EX 组件 ⇒ 负缓存（编组页上反复问签名时省掉整棵大树遍历）
    _exeqCache = { top: null, comp: null, dlg: go, dlgName: dlgName, at: Date.now() };
    return null;
  } catch (e) {}
  return null;
}

// 某层对话框**子树内**的按钮（按名字）→ 坐标。
// ★必须限定在该子树里：Two/ThreeButton* 在别的弹窗里也有同名的，全树找会串坐标
// ★★通用按钮的**字段偏移**（dump.cs `DialogFundationObject`）：
//   oneButtonWhite 0x28 / oneButtonBlue 0x38 / twoLeft 0x48 / twoRight 0x58
//   threeLeft 0x70 / threeCenter 0x80 / threeRight 0x98
//   路径：对话框组件(DialogCommonAbstract) → +0x118 fundationObject → +偏移 = CustomUIButton
const _DLG_BTN_OFF = {
  OneButtonWhite: 0x28, OneButtonBlue: 0x38,
  TwoButtonLeft: 0x48, TwoButtonRight: 0x58,
  ThreeButtonLeft: 0x70, ThreeButtonCenter: 0x80, ThreeButtonRight: 0x98,
};
let _dlgAbsType = null;

/**
 * ★★**按需**取对话框的通用按钮（**不遍历子树**）—— 2026-11-08。
 *
 * 为什么要它：遍历整棵子树找按钮，在①页要 **350ms+**（DialogCommonFullSize =
 * 编组页的大容器，树里有几十张卡 + 一堆按钮）⇒ 这就是"点一下等半秒"的大头。
 * 而按钮其实是**对话框的固定字段** ⇒ 直接按偏移取 ⇒ 几 ms。
 */
function _dlgBtnByField(dlgComp, name, env) {
  const off = _DLG_BTN_OFF[name];
  if (off == null || !dlgComp || dlgComp.isNull() || !env) return null;
  try {
    const fo = dlgComp.add(0x118).readPointer();      // DialogCommonAbstract.foundationObject
    if (!ptrOk(fo)) return null;
    const btn = fo.add(off).readPointer();            // CustomUIButton
    if (!ptrOk(btn)) return null;
    // ★★**必须核对名字 + 激活状态**（2026-11-08 实测踩到）：
    //   对话框的按钮**字段全都存在**（不管这一页显示的是 One/Two/Three 哪种行），
    //   例如①页显示 ThreeButton 行时，twoRightButton 字段仍指向一个对象 ⇒
    //   直接按偏移取会**拿到"这一页根本没显示的按钮"**（坐标还是投影得出来）⇒ 点错。
    //   ⇒ 名字要对得上、而且必须**在层级里是激活的**。
    let g = null;
    try { g = _inv(btn, "get_gameObject"); } catch (e) {}
    if (!g || g.isNull()) return null;
    let nm = "";
    try { nm = _str(_inv(g, "get_name")); } catch (e) {}
    if (nm !== name) return null;
    let act = false;
    try { act = _invBool(g, "get_activeInHierarchy"); } catch (e) {}
    if (!act) return null;
    const tr = _inv(btn, "get_transform");
    if (!ptrOk(tr)) return null;
    const p = _ndXY({ tr: tr }, env);
    if (!p || !p.onscreen) return null;
    return { name: name, x: p.x, y: p.y, id: String(g), btnPtr: String(btn) };
  } catch (e) { return null; }
}

/**
 * ★拿最上层对话框的 **`DialogBase`** 组件（不是 `DialogCommonAbstract`）。
 *
 * 为什么要它：`DialogCommonAbstract` 只是 `DialogBase` 的一个子类（通用确认框），
 *   而**三选一页 `DialogLabyrinthSelection` 是 `DialogBase` 的直接子类** ⇒ 只按
 *   `DialogCommonAbstract` 找会拿不到它，把这个页面的退出 tween / isProcess 全漏掉。
 *   `isProcess@0xB4`、`outMainTweenAlpha@0xE0` 都是 `DialogBase` 的字段，对两类页面通用。
 */
let _dlgBaseType = null;
function _dlgBaseComp(go) {
  try {
    if (!_dlgBaseType) {
      const k = findClass("DialogBase");
      if (!k || k.isNull()) return null;
      const t = _typeOf(k);
      if (!t || t.isNull()) return null;
      _dlgBaseType = t;
    }
    let c = null;
    try { c = _inv1o(go, "GetComponent", _dlgBaseType); } catch (e) {}
    if (!c || c.isNull()) {
      try { c = _inv2oi(go, "GetComponentInChildren", _dlgBaseType, 1); } catch (e) {}
    }
    return (c && !c.isNull()) ? c : null;
  } catch (e) { return null; }
}

/** ★拿最上层对话框的 `DialogCommonAbstract` 组件（按钮地基在它里面） */
function _dlgCommonComp(go) {
  try {
    if (!_dlgAbsType) {
      const k = findClass("DialogCommonAbstract");
      if (!k || k.isNull()) return null;
      const t = _typeOf(k);
      if (!t || t.isNull()) return null;
      _dlgAbsType = t;
    }
    let c = null;
    try { c = _inv1o(go, "GetComponent", _dlgAbsType); } catch (e) {}
    if (!c || c.isNull()) {
      try { c = _inv2oi(go, "GetComponentInChildren", _dlgAbsType, 1); } catch (e) {}
    }
    return (c && !c.isNull()) ? c : null;
  } catch (e) { return null; }
}

/**
 * ★★通用弹窗「按钮轻读」（2026-11-09）—— 与 [dialogButtonsSnapshot] 的"子树遍历"相对。
 *
 * 动机：dialog() 走 `_rawWalk(DialogArea)`，设备日志实测冷遍历 0.5~0.6s、大结算页 3~3.9s，
 *   且点击间隔 270ms > 180ms 快照 TTL ⇒ 每下点击都要重付一次。EX 三连页早就把这套读法
 *   换成了"按字段直取"（labExBtn，30ms）⇒ 通用弹窗照搬：
 *   `DialogCommonAbstract +0x118 fundationObject → One/Two/ThreeButton*`（dump.cs 核对），
 *   `DialogCommonBig / Middle / FullSize` 都是它的**直接子类、无自有字段** ⇒ 偏移通用。
 *
 * ★零遍历、零扫堆、零索引路径学习，只做：
 *   `_topDialogGo()`（与 labTop 同一个"最上层"权威判定）→ `GetComponent(DialogCommonAbstract)`
 *   → 7 个字段读 + 名字/activeInHierarchy 校验 → **只投影命中的那几颗**。
 * ★[topCls] 对不上不给按钮（不越框点）；一颗都没命中 ⇒ ok=false，
 *   调用方退回 `dialog()` 兜底（壳结构变了/不是通用弹窗），绝不硬点。
 */
function labDlgBtnSnapshot(topCls) {
  const out = { ok: false, top: "", buttons: [], ms: 0, err: null, src: "field" };
  const t0 = Date.now();
  const norm = function (s) { return String(s || "").replace(/\(Clone\)$/, ""); };
  try {
    const t = _topDialogGo();
    const top = t ? norm(t.name) : "";
    out.top = top;
    if (topCls && top !== norm(topCls)) { out.err = "top-mismatch"; out.ms = Date.now() - t0; return out; }
    if (!t || !top) { out.err = "no-dialog"; out.ms = Date.now() - t0; return out; }
    const comp = _dlgCommonComp(t.go);
    if (!comp) { out.err = "no-DialogCommonAbstract"; out.ms = Date.now() - t0; return out; }
    const env = _camEnv();
    if (!env) { out.err = "no-cam"; out.ms = Date.now() - t0; return out; }
    const names = ["OneButtonWhite", "OneButtonBlue", "TwoButtonLeft", "TwoButtonRight",
                   "ThreeButtonLeft", "ThreeButtonCenter", "ThreeButtonRight"];
    for (let i = 0; i < names.length; i++) {
      const b = _dlgBtnByField(comp, names[i], env);
      if (b) out.buttons.push(b);
    }
    out.ok = out.buttons.length > 0;
    if (!out.ok) out.err = "no-active-button";
  } catch (e) { out.err = String(e); }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★★「通用确认框**出现**」轻读（2026-11-10，给"点地图节点 → 是否前往"这一步用）。
 *
 * 为什么不能像关闭那样读 `inMainTweenAlpha`：窗口出现前对象还不存在，手上没有东西可读。
 *   能读的最早信号在**容器层**：`_topDialogGo()`（DialogArea 直接子节点、最上层 active），
 *   窗口 `SetActive(true)` 那一刻就有；再按 `DialogCommonAbstract` 的两个按钮字段判结构：
 *   `TwoButtonLeft`(0x48) + `TwoButtonRight`(0x58) 都激活且在屏内 ⇒ 就是「取消/确认」框。
 *   单按钮的 DialogCommonSmall（"获得道具"那类）没有 TwoButton* ⇒ 天然排除。
 *
 * ★为什么带 `ptr`：连续两个同名窗口（如两个 DialogCommonSmall）用名字看是"没变"，
 *   用顶层 GameObject 指针能立刻区分"上一个已销毁、这一个新建"。
 * ★轻读：`_topDialogGo` + GetComponent(DialogCommonAbstract) + 2 个按钮字段（各自名字/激活/投影），
 *   实测 2~4ms（labDlgBtn 全查 7 颗是 30ms 级）。
 *
 * 返回：{ok, top, raw, ptr, compCls, hasLeft, hasRight, left:{name,x,y,id}, right:{...}, path, ms, err}
 *   · ok = 两颗按钮都齐（结构上就是取消/确认）——这时 `right` 就是可点的确认；
 *   · ptr 非空但 ok=false ⇒ 窗口已在、按钮还没激活（继续等）；
 *   · ptr 为空 ⇒ 连对话框都没有（直接移动/进战斗）；
 *   · `path` / `compCls` 只用于"读不到时排查断在哪一步"。
 */
function labDlgPairSnapshot() {
  const out = { ok: false, top: "", raw: "", ptr: null, compCls: null,
                hasLeft: false, hasRight: false, left: null, right: null,
                path: "", ms: 0, err: null };
  const t0 = Date.now();
  try {
    const t = _topDialogGo();
    if (!t || !t.go || t.go.isNull()) { out.path = "no-top-dialog"; out.ms = Date.now() - t0; return out; }
    out.ptr = String(t.go);
    out.raw = String(t.name || "");
    out.top = _normWindowName(out.raw);
    const comp = _dlgCommonComp(t.go);
    if (!comp) { out.path = "no-DialogCommonAbstract"; out.ms = Date.now() - t0; return out; }
    try { out.compCls = klassNameOf(comp); } catch (e) {}
    const env = _camEnv();
    if (!env) { out.path = "no-cam"; out.ms = Date.now() - t0; return out; }
    out.path = "ok";
    const L = _dlgBtnByField(comp, "TwoButtonLeft", env);
    const R = _dlgBtnByField(comp, "TwoButtonRight", env);
    out.hasLeft = !!L; out.hasRight = !!R;
    out.left = L; out.right = R;
    out.ok = !!(L && R);
  } catch (e) { out.err = String(e); out.path = "err"; }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★★弹窗「箱体」轻读（2026-11-10，商店动画链用）—— 一次拿全：
 *   顶层指针 + top + 关闭已启动（out tween）+ 出现已启动（in tween）+ 7 个按钮槽位。
 *
 * 为什么合成一个：商店每一步都要判「新框出现 → 点确认 → 框开始消失 → 下一个框出现」，
 *   分开调 labDlgPair + labDlgClosing + labDlgBtn 是 3 次 RPC（~10ms）且中间状态可能变；
 *   这里一次 ~5~8ms，同一帧内一致。
 *
 * ★不读文字（慢且受换行影响）：按钮靠**槽位名**（OneButtonWhite/TwoButtonRight/...）区分，
 *   哪个槽位 active 就点哪个 —— 与 labDlgBtn / EX 那套同一口径。
 *
 * 返回：{ok, top, raw, ptr, compCls,
 *        proc, outStarted, outFactor, closing,     // 关闭（DialogBase.outMainTweenAlpha @0xE0）
 *        inStarted, inFactor, opening,             // 出现（DialogBase.inMainTweenAlpha @0xD8）
 *        buttons:[{name,x,y,id}], path, ms, err}
 *   · ptr == null ⇒ 没有对话框（商店页面/地图/战斗中）
 *   · closing = 退出动画正在跑，或整条页已消失
 *   · opening 只作诊断（入场 tween started && factor<0.95），**不要**拿它当"新框出现"的唯一判据：
 *     入场播完后 started 仍是 1、factor=1；新框识别以 **ptr 变化** 为准。
 */
function labDlgBoxSnapshot() {
  const out = { ok: false, top: "", raw: "", ptr: null, compCls: null,
                proc: null, outStarted: null, outFactor: null, closing: false,
                inStarted: null, inFactor: null, opening: false,
                buttons: [], path: "", ms: 0, err: null };
  const t0 = Date.now();
  try {
    // ★商店链用 preferOverlay：商店是底层页面，但节点索引更大；叠加在上面的确认框要优先
    const t = _topDialogGo(true);
    if (!t || !t.go || t.go.isNull()) { out.path = "no-top-dialog"; out.closing = true; out.ms = Date.now() - t0; return out; }
    out.ptr = String(t.go);
    out.raw = String(t.name || "");
    out.top = _normWindowName(out.raw);
    const dc = _dlgCommonComp(t.go) || _dlgBaseComp(t.go);
    if (!dc || dc.isNull()) { out.path = "no-DialogBase"; out.closing = true; out.ms = Date.now() - t0; return out; }
    out.path = "ok";
    try { out.compCls = klassNameOf(dc); } catch (e) {}
    try {
      out.proc = dc.add(0xB4).readU8();               // DialogBase.isProcess
      const oa = dc.add(0xE0).readPointer();          // outMainTweenAlpha（关闭）
      if (!oa.isNull()) {
        out.outStarted = oa.add(0x68).readU8();
        out.outFactor = Math.round(oa.add(0x78).readFloat() * 1000) / 1000;
        out.closing = (out.outStarted === 1 && out.outFactor < 0.95);
      }
      const ia = dc.add(0xD8).readPointer();          // inMainTweenAlpha（出现）
      if (!ia.isNull()) {
        out.inStarted = ia.add(0x68).readU8();
        out.inFactor = Math.round(ia.add(0x78).readFloat() * 1000) / 1000;
        out.opening = (out.inStarted === 1 && out.inFactor < 0.95);
      }
    } catch (e) { out.err = String(e); }
    const comp = _dlgCommonComp(t.go);
    if (comp) {
      const env = _camEnv();
      if (env) {
        const names = ["OneButtonWhite", "OneButtonBlue", "TwoButtonLeft", "TwoButtonRight",
                       "ThreeButtonLeft", "ThreeButtonCenter", "ThreeButtonRight"];
        for (let i = 0; i < names.length; i++) {
          const b = _dlgBtnByField(comp, names[i], env);
          if (b) out.buttons.push(b);
        }
      }
    }
    out.ok = true;
  } catch (e) { out.err = String(e); out.path = "err"; }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★cs128：结算尾段**探针**（用户 2026-11-21："加探针吧，验证一次花的时间比较多"）——
 *   一次采集"演出壳/FullSize/Big 能不能直调"所需的全部信息，跑一局就能定方案：
 *   ① 顶框（[_topDialogGo] 同源）+ DialogCommon/DialogBase 组件类名
 *   ② 字段槽按钮（OneButtonWhite 等七槽，[labDlgBoxSnapshot] 同款 [_dlgBtnByField]）
 *   ③ 直调候选方法名（skip/onClick/close/next/center/finish/onKey/tap，跳过编译器生成方法）
 *   ④ 对象字段（本类+两层父类，指针字段标注目标类名）——找回调/按钮/演出状态槽位
 *   ⑤ 壳内 active 且名字带 Button/btn/Skip/Next/Close/Center 的节点 + 屏幕坐标 + 按钮组件
 * 只读、不点（不影响本局推进）；app 侧在"结算后加速"阶段每个**新顶框类**调一次。
 */
function probeShell() {
  const out = { ok: false, top: "", raw: "", ptr: null, compCls: null,
                buttons: [], methods: [], fields: [], nodes: [], ms: 0, err: null };
  const t0 = Date.now();
  try {
    const t = _topDialogGo(true);
    if (!t || !t.go || t.go.isNull()) { out.err = "no-top-dialog"; return out; }
    out.ptr = String(t.go);
    out.raw = String(t.name || "");
    out.top = _normWindowName(out.raw);
    const go = t.go;
    const dc = _dlgCommonComp(go) || _dlgBaseComp(go);
    if (dc && !dc.isNull()) {
      try { out.compCls = klassNameOf(dc); } catch (e) {}
      const env = _camEnv();
      if (env) {
        const names = ["OneButtonWhite", "OneButtonBlue", "TwoButtonLeft", "TwoButtonRight",
                       "ThreeButtonLeft", "ThreeButtonCenter", "ThreeButtonRight"];
        for (let i = 0; i < names.length; i++) {
          const b = _dlgBtnByField(dc, names[i], env);
          if (b) out.buttons.push(b);
        }
      }
    }
    const k = g_il2cpp.object_get_class(go);
    // ① 直调候选方法名（类 + 父链，跳过编译器生成）
    let cur = k;
    for (let d = 0; d < 6 && cur && !cur.isNull() && out.methods.length < 40; d++) {
      const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
      while (true) {
        const m = g_il2cpp.class_get_methods(cur, iter);
        if (m.isNull()) break;
        const mn = g_il2cpp.method_get_name(m);
        if (mn.isNull()) continue;
        const s = mn.readUtf8String();
        if (/skip|onClick|close|next|center|finish|onKey|tap/i.test(s) && !isGeneratedMethod(m, s)) {
          out.methods.push(s);
        }
      }
      cur = g_il2cpp.class_get_parent(cur);
    }
    // ② 对象字段（本类 + 两层父类；指针字段标目标类名）
    let c = k;
    for (let d = 0; d < 3 && c && !c.isNull() && out.fields.length < 60; d++) {
      const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
      while (true) {
        const f = g_il2cpp.class_get_fields(c, iter);
        if (f.isNull()) break;
        const fn = g_il2cpp.field_get_name(f);
        if (fn.isNull()) continue;
        const off = g_il2cpp.field_get_offset(f).toNumber();
        let v = "";
        try {
          const p = go.add(off);
          try { const r = p.readPointer(); v = ptrOk(r) ? ("ptr→" + klassNameOf(r)) : "null"; }
          catch (e) { try { v = "i32=" + p.readS32(); } catch (e2) {} }
        } catch (e) {}
        out.fields.push("[" + off.toString(16) + "] " + fn.readUtf8String() + " = " + v);
        if (out.fields.length >= 60) break;
      }
      c = g_il2cpp.class_get_parent(c);
    }
    // ③ 壳内按钮样节点（active）+ 屏幕坐标 + 按钮组件（CustomUIButton/UIButton）
    const env = _camEnv();
    if (env) {
      const list = _walkForRoot("probeShell_" + out.top, go);
      if (list) {
        const re = /Button|btn|Skip|Next|Close|Center/i;
        const ucls = [findClass("CustomUIButton"), findClass("UIButton")];
        for (let i = 0; i < list.length && out.nodes.length < 16; i++) {
          const nd = list[i];
          if (!nd || nd.active !== true || !nd.tr) continue;
          if (!re.test(nd.name || "")) continue;
          const rec = { name: nd.name };
          try { const ngo = _inv(nd.tr, "get_gameObject"); if (ptrOk(ngo)) {
            for (const uk of ucls) { if (uk && !uk.isNull()) { const cc = _compSelfTry(ngo, uk); if (ptrOk(cc)) { rec.compCls = klassNameOf(cc); break; } } }
          } } catch (e) {}
          try { const ss = _screenOf(nd.tr, env.cam, env.mW2S); if (ss) {
            rec.x = Math.round(ss.x); rec.y = Math.round(env.H - ss.y);
          } } catch (e) {}
          out.nodes.push(rec);
        }
      }
    }
    out.ok = true;
  } catch (e) { out.err = String(e); }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★★通用弹窗「关闭已启动」轻读（2026-11-09 定案）—— 替代"等窗口消失"当"这一下点生效了"。
 *
 * 为什么不能用 labTop 当判据：窗口关闭动画固定 200ms、退出 tween 跑完还要 ~300ms，
 *   对象到 **+800ms** 才整体消失 ⇒ 150ms / 270ms 的 probe 必然读到残留窗口
 *   ⇒ 判"没生效" ⇒ 补点第二下（第二下可能落在已经出现的地图节点上）。
 *
 * 实测 7 段关闭（门票 Big/Middle、遗物 Big、战后选人 Middle，2026-11-09）：
 *   · 按钮层 mState / initEnable / IsPressed / curBoxCollider **全程不变**
 *     （游戏关弹窗不经"禁用按钮"，回调里直接 Close() ⇒ 按钮上没有"已点击"标记）
 *   · `DialogBase.isProcess`(0xB4) 0→1 与退出 tween（mStarted=1、mFactor 0→1）
 *     在 **+200~300ms** 启动
 *   · 整条页（顶层 Dialog → DialogCommonAbstract）到 +800ms 才消失
 * ⇒ 用「退出动画已启动」当"点生效了"，比等窗口消失早 500~600ms；
 *   没启动就继续重试 ⇒ 不会"点了没反应就放弃"。
 *
 * ★零 hook、只读字段（不 invoke），实测 3~6ms。返回：
 *   {top, raw, path, proc, started, factor, closing, ms, err}
 *   closing = 退出动画正在跑（started=1 且 factor<0.95），或整条页已消失。
 *   ⚠基线 factor 可能是 1（上一次 out tween 跑完的残留）、proc 可能是 1（打开过程中），
 *     所以只能认「started 变 1 且 factor 从小往上涨」，**不能只看 proc==1**。
 */
function labDlgClosingSnapshot() {
  const out = { top: "", raw: "", path: "", proc: null, started: null, factor: null,
                closing: false, ms: 0, err: null };
  const t0 = Date.now();
  try {
    const t = _topDialogGo();
    out.raw = t ? String(t.name || "") : "";
    out.top = _normWindowName(out.raw);
    if (!t || !t.go || t.go.isNull()) {
      out.path = "no-top-dialog"; out.closing = true; out.ms = Date.now() - t0; return out;
    }
    // ★先按 DialogCommonAbstract 找（有类型缓存、快），拿不到再按 DialogBase 找 ——
    //   三选一（DialogLabyrinthSelection）是 DialogBase 直接子类，只按前者会整个漏掉。
    const dc = _dlgCommonComp(t.go) || _dlgBaseComp(t.go);
    if (!dc || dc.isNull()) {
      out.path = "no-DialogBase"; out.closing = true; out.ms = Date.now() - t0; return out;
    }
    out.path = "ok";
    out.proc = dc.add(0xB4).readU8();              // DialogBase.isProcess
    try {
      const oa = dc.add(0xE0).readPointer();       // outMainTweenAlpha（退出动画）
      if (!oa.isNull()) {
        out.started = oa.add(0x68).readU8();       // UITweener.mStarted
        out.factor = Math.round(oa.add(0x78).readFloat() * 1000) / 1000;
        out.closing = (out.started === 1 && out.factor < 0.95);
      }
    } catch (e) { out.err = String(e); }
  } catch (e) { out.err = String(e); out.path = "err"; }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★三选一页的**阶段 1 探针**（2026-11-09）：顶框名 + 关闭判据 + 顺带诊断。
 *
 * 三选一（`DialogLabyrinthSelection`）也是 `DialogBase` 子类 ⇒ 退出 tween / isProcess 与
 *   确认框同源（`labDlgClosing` 已按 DialogBase 兜底），所以判据也相同：
 *   顶框已不是这个壳，或退出动画已启动（`started=1 && factor<0.95`）。
 * ★实测结论（2026-11-09，多局）：三选一页**没有**可读的退出 tween（`tw` 全程 0/0），
 *   真正的换页在点击后 ~1s（选卡动画）⇒ 判据实际落在「顶框变了」；`closing` 字段
 *   保留给"将来能读到 tween"的情况。
 *
 * 诊断字段（**只进 probe 轨迹日志，不参与判据** —— 已实测证伪）：
 *   · selNum       = `PartsLabyrinthSelectionItemView.selectionNum@0x38`（实测恒为 3，不是已选数量）
 *   · listN        = view+0x28 列表长度（实测选入前后不变）
 *   · remainText   = `DialogLabyrinthSelection+0x138` 文本（"还剩N次"，只跨页变化）
 *   · remainActive = `+0x130` GameObject 是否显示
 *   · cardIdx[]    = 每卡 `PartsSelectionItemInfo+0x98 unitChoiceIndex`
 *
 * 零 hook；只读字段 + 一次 `get_text`（UILabel 常规 getter），实测 11~18ms。
 * `_selDialogList(true)` = 不扫堆，拿不到就报 no-sel-instance（避免把游戏拖慢）。
 */
function labSelStateSnapshot() {
  const out = { ms: 0, path: "", top: "", inst: "", selNum: null, listN: null,
                remainText: null, remainActive: null, cardIdx: [], proc: null,
                started: null, factor: null, closing: false, tw: null, err: null };
  const t0 = Date.now();
  try {
    const t = _topDialogGo();
    out.top = _normWindowName(t ? String(t.name || "") : "");
    // ① 先读 DialogBase 通用状态：**不依赖三选一实例**，顶框是任意 DialogBase 子类就能读。
    //    这两项（isProcess / 退出 tween）才是"这个页面何时开始消失"的直接证据。
    if (t && t.go && !t.go.isNull()) {
      const db = _dlgCommonComp(t.go) || _dlgBaseComp(t.go);
      if (db && !db.isNull()) {
        try { out.proc = db.add(0xB4).readU8(); } catch (e) {}
        try {
          const oa = db.add(0xE0).readPointer();     // outMainTweenAlpha
          if (!oa.isNull()) {
            out.started = oa.add(0x68).readU8();
            out.factor = Math.round(oa.add(0x78).readFloat() * 1000) / 1000;
            out.tw = out.started + "/" + out.factor;
            // 与确认框同一个判据：退出动画在跑（started=1 且 factor 还没到 1）
            out.closing = (out.started === 1 && out.factor < 0.95);
          }
        } catch (e) { out.tw = "err"; }
      }
    }
    // ② 再读三选一特有字段（拿不到实例也不影响上面的通用状态）
    const sl = _selDialogList(true);
    if (!sl) { out.path = "no-sel-instance"; out.ms = Date.now() - t0; return out; }
    out.inst = "" + sl.d;
    out.listN = sl.n;
    const view = sl.d.add(0x140).readPointer();      // partsItemView
    if (!ptrOk(view)) { out.path = "no-parts-view"; out.ms = Date.now() - t0; return out; }
    out.path = "ok";
    out.selNum = view.add(0x38).readS32();           // ← 待定语义
    const rl = sl.d.add(0x138).readPointer();        // remainSelectionNumLabel
    if (ptrOk(rl)) { try { out.remainText = _str1(_inv(rl, "get_text")); } catch (e) { out.remainText = "err"; } }
    const ro = sl.d.add(0x130).readPointer();        // remainSelectionNumObject
    if (ptrOk(ro)) { try { out.remainActive = (_goActive(ro) === true); } catch (e) {} }
    for (let i = 0; i < sl.n && i < 8; i++) {
      try {
        const it = _listItem(sl.list, i);
        out.cardIdx.push(ptrOk(it) ? it.add(0x98).readS32() : null);
      } catch (e) { out.cardIdx.push(null); }
    }
  } catch (e) { out.err = String(e); out.path = "err"; }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★公会选择页（263）「卡列表」**轻读**（2026-11-09 定型）：字段直取，实测 **9ms**
 *   —— 替代 `findList("DepartureButton")`（全树遍历，实测 500~916ms/次）。
 *
 * 结构（dump.cs 核对 + 真机验证）：
 *   ViewManager+0x110 → ViewLabyrinthGuildSetting
 *     +0xD0 settingPlateController (PartsLabyrinthGuildSettingPlateController)
 *       +0x20 curUIScrollContent (CustomUIScrollContent)
 *         +0x30 curUIWrapContent (UIWrapContent) → +0x58 mChildren (List<Transform>)
 *   每张卡：PartsLabyrinthGuildSettingPlate
 *     +0x40 guildNameLabel(text) / +0x50 departureButton(投影坐标) / +0x20 clearedDifficultyObject
 *   +0xF0 labyrinthTempData → +0x1C GuildId / +0x5C Difficulty / +0x60 SelectDifficulty
 *
 * 拿不到 wrap 列表时退回「遍历 scrollContent 的 GameObject children」。
 * 零 hook、只读字段 + 少量 invoke（get_text / get_transform），不点任何东西。
 */
function labGuildCardsSnapshot() {
  const out = { ms: 0, ok: false, view: null, hasCtrl: null, hasScroll: null, hasWrap: null,
                childCount: null, wrapCount: null, ltd: null, cards: [],
                W: null, H: null, cardKlassFound: null, err: null };
  const t0 = Date.now();
  try {
    const vm = _viewManagerInst();
    const cv = vm.isNull() ? ptr(0) : vm.add(0x110).readPointer();
    out.view = cv.isNull() ? null : klassNameOf(cv);
    if (ptrOk(cv) && out.view === "ViewLabyrinthGuildSetting") {
      const ctrl = cv.add(0xD0).readPointer();
      out.hasCtrl = ptrOk(ctrl);
      const ltd = cv.add(0xF0).readPointer();
      if (ptrOk(ltd)) {
        out.ltd = {
          guildId: ltd.add(0x1C).readS32(),
          difficulty: ltd.add(0x5C).readS32(),
          selectDifficulty: ltd.add(0x60).readS32(),
          difficultyMax: ltd.add(0x64).readS32(),
        };
      }
      if (ptrOk(ctrl)) {
        const scroll = ctrl.add(0x20).readPointer();
        out.hasScroll = ptrOk(scroll);
        if (ptrOk(scroll)) {
          const wrap = scroll.add(0x30).readPointer();
          out.hasWrap = ptrOk(wrap);
          const trs = [];
          if (ptrOk(wrap)) {
            const mc = wrap.add(0x58).readPointer();          // UIWrapContent.mChildren
            if (ptrOk(mc)) {
              out.wrapCount = _listCount(mc);
              for (let i = 0; i < out.wrapCount && i < 20; i++) {
                try { const tr = _listItem(mc, i); if (ptrOk(tr)) trs.push(tr); } catch (e) {}
              }
            }
          }
          if (trs.length === 0) {
            try {
              const sgo = _inv(scroll, "get_gameObject");
              if (ptrOk(sgo)) {
                out.childCount = _inv1i(sgo, "get_childCount") | 0;
                for (let i = 0; i < out.childCount && i < 20; i++) {
                  try { const tr = _inv1o(sgo, "GetChild", i); if (ptrOk(tr)) trs.push(tr); } catch (e) {}
                }
              }
            } catch (e) {}
          }
          const env = _camEnv();
          if (env) { out.W = env.W; out.H = env.H; }
          let cardKlass = null;
          try { cardKlass = findClass("PartsLabyrinthGuildSettingPlate"); } catch (e) {}
          out.cardKlassFound = !!(cardKlass && !cardKlass.isNull());
          for (const tr of trs) {
            const one = { cls: null, name: null, x: null, y: null, on: null, clearedOn: null };
            try {
              const g = _inv(tr, "get_gameObject");
              if (!ptrOk(g)) { out.cards.push(one); continue; }
              // ★节点名（不是类名）：klassNameOf(GameObject) 只会给 "GameObject"
              try { one.cls = _str1(_inv(g, "get_name")); } catch (e) { one.cls = klassNameOf(g); }
              let card = null;
              if (cardKlass && !cardKlass.isNull()) {
                try { card = _compSelf(g, cardKlass); } catch (e) {}
                if (!ptrOk(card)) { try { card = _compInChildren(g, cardKlass); } catch (e) {} }
              }
              if (ptrOk(card)) {
                one.cls = "CARD:" + (one.cls || "");
                try {
                  const lbl = card.add(0x40).readPointer();     // guildNameLabel
                  if (ptrOk(lbl)) one.name = _str1(_inv(lbl, "get_text"));
                } catch (e) {}
                try {
                  const co = card.add(0x20).readPointer();      // clearedDifficultyObject
                  if (ptrOk(co)) one.clearedOn = _invBool(co, "get_activeSelf");
                } catch (e) {}
                try {
                  const btn = card.add(0x50).readPointer();     // departureButton
                  if (ptrOk(btn) && env) {
                    const btr = _inv(btn, "get_transform");
                    const p = ptrOk(btr) ? _ndXY({ tr: btr }, env) : null;
                    // ★2026-11-09：**不再用 onscreen 过滤** —— 半露卡（最左边那张）的
                    //   departureButton 投影点会落到 x<0，判 offscreen 就把坐标丢了，
                    //   上层误以为"不在可见区"⇒ 白拖一屏再拖回来（用户实测"拉比林斯明明在页面上"）。
                    //   这里坐标照给，只带 `on` 标记，让 Kotlin 侧决定要不要点。
                    if (p) { one.x = p.x; one.y = p.y; one.on = !!p.onscreen; }
                  }
                } catch (e) {}
              }
              out.cards.push(one);
            } catch (e) { out.cards.push(one); }
          }
        }
      }
    }
    out.ok = out.cards.length > 0;
  } catch (e) { out.err = String(e); }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★★cs148（2026-12-03，用户）：公会选择页**按公会名直调「选择」按钮**。
 *
 * 为什么不需要"路径"也不需要"可见"：卡片的 `departureButton`（`PartsLabyrinthGuildSettingPlate+0x50`）
 * 是对象字段里的 `CustomUIButton`，直接压它的 `onClick → EventDelegate.Execute` 即可，
 * 与卡片是否完整露出、是否在屏幕内**无关** ⇒ 也不用 `fullyOnScreen` 过滤。
 *
 * ⚠前提：这张卡的 plate **已被 UIWrapContent 创建**（滚动池只实例化附近的卡）。目标公会不在池里时
 *   这里会返回 `err=guild-not-found`，上层先设滚动条值（`labGuildScrollTo`）再重试。
 *
 * @param name 公会名（与卡上 `guildNameLabel` 比对，忽略空白；可传片段）
 */
function labGuildPress(name) {
  const out = { ok: false, queued: false, guild: String(name || ""), card: null, btn: null, err: null };
  try {
    if (!g_il2cpp) { out.err = "il2cpp 未就绪"; return out; }
    const vm = _viewManagerInst();
    const cv = (vm && !vm.isNull()) ? vm.add(0x110).readPointer() : ptr(0);
    if (!ptrOk(cv)) { out.err = "no-view"; return out; }
    if (!/ViewLabyrinthGuildSetting/i.test(klassNameOf(cv))) { out.err = "not-guild:" + klassNameOf(cv); return out; }
    const ctrl = cv.add(0xD0).readPointer();
    if (!ptrOk(ctrl)) { out.err = "controller 为空"; return out; }
    const scroll = ctrl.add(0x20).readPointer();
    if (!ptrOk(scroll)) { out.err = "scroll 为空"; return out; }
    const wrap = scroll.add(0x30).readPointer();
    const trs = [];
    if (ptrOk(wrap)) {
      const mc = wrap.add(0x58).readPointer();
      if (ptrOk(mc)) {
        const n = _listCount(mc);
        for (let i = 0; i < n && i < 20; i++) {
          try { const tr = _listItem(mc, i); if (ptrOk(tr)) trs.push(tr); } catch (e) {}
        }
      }
    }
    if (trs.length === 0) {
      try {
        const sgo = _inv(scroll, "get_gameObject");
        if (ptrOk(sgo)) {
          const cn = _inv1i(sgo, "get_childCount") | 0;
          for (let i = 0; i < cn && i < 20; i++) {
            try { const tr = _inv1o(sgo, "GetChild", i); if (ptrOk(tr)) trs.push(tr); } catch (e) {}
          }
        }
      } catch (e) {}
    }
    const cardKlass = findClass("PartsLabyrinthGuildSettingPlate");
    if (!cardKlass || cardKlass.isNull()) { out.err = "no-card-class"; return out; }
    const want = String(name || "").replace(/[\s\u3000\n]/g, "");
    let hitCard = null, hitBtn = ptr(0), hitName = null;
    for (const tr of trs) {
      try {
        const g = _inv(tr, "get_gameObject");
        if (!ptrOk(g)) continue;
        let card = _compSelf(g, cardKlass);
        if (!ptrOk(card)) card = _compInChildren(g, cardKlass);
        if (!ptrOk(card)) continue;
        let gn = "";
        try { const lbl = card.add(0x40).readPointer(); if (ptrOk(lbl)) gn = _str1(_inv(lbl, "get_text")) || ""; } catch (e) {}
        const gnn = gn.replace(/[\s\u3000\n]/g, "");
        if (!gnn || (want && gnn.indexOf(want) < 0)) continue;
        const b = card.add(0x50).readPointer();          // departureButton
        if (!ptrOk(b)) continue;
        hitCard = card; hitBtn = b; hitName = gn;
        break;
      } catch (e) {}
    }
    if (!hitCard) { out.err = "guild-not-found:" + want; return out; }
    out.card = String(hitCard);
    out.btn = String(hitBtn);
    out.guild = hitName;
    if (!_dispInstall()) { out.err = "派发钩子装不上" + (g_disp.err ? "：" + g_disp.err : ""); return out; }
    g_pressRes = null;
    g_dispQ.push(function () {
      const r = { ok: false, queued: false, type: "guildPress", guild: hitName, card: String(hitCard),
                  btn: String(hitBtn), via: null, ex: null, err: null };
      try { _pressCompNow(hitBtn, false, r); } catch (e) { r.err = "" + e; }
      g_pressRes = r;
    });
    out.queued = true;
    return out;
  } catch (e) { out.err = String(e); return out; }
}

function _exeqButtons(rootTr, only) {
  const out = [];
  if (!rootTr || rootTr.isNull()) return out;
  const env = _camEnv();
  if (!env) return out;
  const re = /^(One|Two|Three)Button(Left|Right|Center|White|Blue)$/;
  const found = [];
  _rawWalk(function (nd) {
    if (nd.active !== true) return;
    if (!re.test(nd.name)) return;
    // ★★2026-11-08：**只要指定的那一个按钮**（only）—— 别把整棵子树里的
    //   One/Two/ThreeButton 全投影一遍坐标（实测①页有 ~90 个 ⇒ 投影 380ms，
    //   这就是"点一下要等半秒"的大头）。only=null 时保持老行为（全部投影）。
    if (only && nd.name !== only) return;
    found.push({ name: nd.name, tr: nd.tr });
  }, false, rootTr);                                   // 先便宜地筛名字，再只给命中的算坐标
  for (const f of found) {
    const p = _ndXY({ tr: f.tr }, env);
    if (p && p.onscreen) {
      // ★带上**按钮实例标识**（GameObject 指针）——同名按钮可能有多个（"第一个"不稳定，
      //   实测重读整包时会在两个候选之间跳：TwoButtonRight (1179,960) ↔ (1150,904)）
      //   ⇒ 调用方靠它把"多点"**锁定在同一个按钮实例**上 ⇒ 绝不会点到别的目标。
      let id = "";
      let bp = "";
      try {
        const g = _inv(f.tr, "get_gameObject");
        if (g && !g.isNull()) {
          id = String(g);
          const ck2 = findClass("CustomUIButton");
          if (ck2 && !ck2.isNull()) { const c2 = _compSelfTry(g, ck2); if (ptrOk(c2)) bp = String(c2); }
        }
      } catch (e) {}
      out.push({ name: f.name, x: p.x, y: p.y, id: id, btnPtr: bp });
    }
  }
  return out;
}
// ★★坐标"在动"这件事**不在 agent 侧解决**（2026-11-08 教训）：
//   切页动画期间按钮坐标在动（实测 setting「确认」动画中 (1182,965) vs 稳定 (1179,960)），
//   曾在这里加"等一帧再读、取稳定值"（Thread.sleep）⇒ EX 页上匹配到的按钮有十几个，
//   每个都睡 ⇒ 整包读变成几秒 ⇒ **agent 单通道被占满** ⇒ 整个助手卡死
//   （labExEquip 飞了 8 秒没回包，viewId 跟着超时掉线）。
//   ⇒ 正确做法在**调用方**：每次点击前**重读整包**（坐标会随动画推进而更新），
//     没生效就在**同一次调用里接着点**（"多点是手段"），不追求一次点准。

// ★★特别装备三连页的**签名**（页身份 + 页内关键状态）。
//   整包快照（labExEquip）与轻量读（labExEquipSig）**共用这一个函数** ⇒ 两边口径永远一致。
function _exeqSigOf(top, dlgName, change, row, checked, sel) {
  // ★带**最上层容器名**：这样"页面切了"能被立刻看见（容器名变了就是换了一层），
  //   而不必等页内状态变 —— 切页动画期间的"旧页读数"也就不会把状态机带偏。
  const c = String(dlgName || "").replace(/\((Clone|Instance)\)$/, "");
  if (top === "party") return "party@" + c + "|change=" + change;
  if (top === "setting") return "setting@" + c + "|row=" + row + "|checked=" + checked;
  if (top === "sort") return "sort@" + c + "|sel=" + sel;
  return top;
}

// ★★EX 三连页的**页内状态**（签名里那几个字段）—— 抽出来给 [labExEquipSig]（只要签名）
//   和 [labExBtn]（要按钮 + 签名）**共用** ⇒ 两边的签名口径永远一致（构造上就一致）。
//   · party  → change（有没有改动）
//   · setting→ row（第一行文字）+ checked（复选框状态）
//   · sort   → sel（当前选中的那个 toggle 文字）
function _exeqPageState(f) {
  const st = { change: "null", row: "?", checked: "null", sel: "?" };
  try {
    if (f.top === "party") {
      try {
        const b = _invBool(f.comp, "isChangeExtraEquip");
        st.change = (b === true) ? "true" : ((b === false) ? "false" : "null");
      } catch (e) {}
    } else if (f.top === "setting") {
      try {
        const arr = f.comp.add(0x90).readPointer();        // CustomUILabel[]
        if (ptrOk(arr)) {
          const n = arr.add(0x18).readS32();
          if (n > 0) {
            const l = arr.add(0x20).readPointer();          // ★只读第 0 个（签名只要第一行）
            if (ptrOk(l)) st.row = _str1(_inv(l, "get_text"));
          }
        }
      } catch (e) {}
      try {
        const cb = f.comp.add(0x98).readPointer();
        if (ptrOk(cb)) {
          const tg = cb.add(0x38).readPointer();
          if (ptrOk(tg)) st.checked = (tg.add(0x81).readU8() !== 0) ? "true" : "false";
        }
      } catch (e) {}
    } else {
      try {
        const lst = f.comp.add(0xA0).readPointer();         // List<PartsUnitSortTypeToggle>
        const n = ptrOk(lst) ? _listCount(lst) : -1;
        for (let i = 0; i < (n > 0 ? Math.min(n, 24) : 0); i++) {
          const it = _listItem(lst, i);
          if (!ptrOk(it)) continue;
          if (!_invBool(it, "get_IsSelected")) continue;     // ★只读选中那个的文字
          const lb = it.add(0x30).readPointer();             // typeLabel
          if (ptrOk(lb)) st.sel = _str1(_inv(lb, "get_text"));
          break;
        }
      } catch (e) {}
    }
  } catch (e) {}
  return st;
}

// ★**极轻**：只读特别装备三连页的**签名**（就一个字符串）。
//   不算坐标、不读按钮、不回传整包 JSON —— 状态机轮询专用。
function labExEquipSig() {
  const out = { sig: null, err: null };
  try {
    const f = _findExTopPart();
    if (!f) { out.sig = ""; return out; }                 // 不在三连页里
    const ps = _exeqPageState(f);
    out.sig = _exeqSigOf(f.top, f.dlgName, ps.change, ps.row, ps.checked, ps.sel);
  } catch (e) { out.err = String(e); }
  return out;
}

// ── ★★**按需读按钮**（2026-11-08）：EX 三连页"这一步只要点的那个按钮" ──
//   返回 {sig, top, btn:{name,x,y,id}} —— **不读** labels/terms/toggles/按钮全家桶（那是"整包"）。
//   ★为什么单独一个读：整包读会把**页里其它控件**也过一遍（setting 的 4 行文字 + 复选框、
//     sort 的 11 个 toggle 文字 —— 每个都是一次游戏线程调用）⇒ 纯浪费；本流程每步只点一个按钮。
//   ★按钮的取法（和"按需"配套）：
//     · 对话框自带按钮（ThreeButtonRight…）→ **按字段**取（DialogFundationObject），
//       快路径取不到才回退遍历（见 [_dlgBtnByField] / [_exeqButtons]）。
//     · prio0（setting 页 4 行右侧按钮的第 0 个）/ check（复选框）/ rare（sort 页「稀有度」）
//       / `sort:<选项名>`（sort 页任一选项，2026-11-09 起按名字找）→ 各自的字段直取。
function _exeqXY(compPtr, env, name) {
  try {
    if (!ptrOk(compPtr) || !env) return null;
    const p = _screenOf(compPtr, env.cam, env.mW2S);
    if (!p) return null;
    const x = Math.round(p.x), y = Math.round(env.H - p.y);
    if (!(x >= 0 && x <= env.W && y >= 0 && y <= env.H)) return null;
    let id = "";
    try { const g = _inv(compPtr, "get_gameObject"); if (g && !g.isNull()) id = String(g); } catch (e) {}
    // ★cs103：把**组件指针**一起带出去 ⇒ `labExPress` 直接拿它压，不必再从 GameObject 反查组件
    return { name: name, x: x, y: y, id: id, btnPtr: String(compPtr) };
  } catch (e) { return null; }
}

function labExBtn(key, preferId) {
  const res = { sig: null, top: null, btn: null, err: null };
  try {
    const f = _findExTopPart();
    if (!f) return res;                                  // 不在三连页
    res.top = f.top;
    const ps = _exeqPageState(f);
    res.sig = _exeqSigOf(f.top, f.dlgName, ps.change, ps.row, ps.checked, ps.sel);
    const env = _camEnv();
    let btn = null;
    if (_DLG_BTN_OFF[key]) {
      const dc = _dlgCommonComp(f.dlg);
      if (dc) btn = _dlgBtnByField(dc, key, env);
      if (!btn) {                                         // 兜底：字段取不到才遍历
        const arr = _exeqButtons(_inv(f.dlg, "get_transform"), key);
        // ★★同名按钮可能**不止一个**（嵌套弹窗/槽位里的也叫 ThreeButtonRight…）⇒ 口径与老实现一致：
        //   ① preferId（GameObject 指针）命中 ⇒ 就用它（把多点**锁在同一个按钮实例**上）；
        //   ② 否则取**最靠下**的那个（y 最大 = 底部主按钮行 —— 「取消/自动装备/装备确定」「确认」那一排）。
        let best = null;
        for (const b of arr) {
          if (b.name !== key) continue;
          if (preferId && b.id === preferId) { best = b; break; }
          if (best == null || b.y > best.y) best = b;
        }
        btn = best;
      }
    } else if (key === "prio0" && f.top === "setting") {
      const arr = f.comp.add(0x88).readPointer();           // 4 行右侧按钮（CustomUIButton[]）
      if (ptrOk(arr)) {
        const el = arr.add(0x20).readPointer();             // 第 0 个
        btn = _exeqXY(el, env, "prio0");
      }
    } else if (key === "check" && f.top === "setting") {
      const cb = f.comp.add(0x98).readPointer();
      if (ptrOk(cb)) btn = _exeqXY(cb.add(0x48).readPointer(), env, "check");
    } else if (f.top === "sort" && (key === "rare" || key.indexOf("sort:") === 0)) {
      // ★2026-11-09：按**选项名**投影（不再写死「稀有度」）。真机抓到 ③ 页共 11 项，
      //   末两项是「物理防御贯穿」/「魔法防御贯穿」⇒ key = "sort:<选项名>"；"rare" 保留兼容。
      const want = (key === "rare") ? "稀有度" : key.slice(5);
      const lst = f.comp.add(0xA0).readPointer();           // List<PartsUnitSortTypeToggle>
      const n = ptrOk(lst) ? _listCount(lst) : -1;
      for (let i = 0; i < (n > 0 ? Math.min(n, 24) : 0); i++) {
        const it = _listItem(lst, i);
        if (!ptrOk(it)) continue;
        let t = null;
        try { const lb = it.add(0x30).readPointer(); if (ptrOk(lb)) t = _str1(_inv(lb, "get_text")); } catch (e) {}
        if (t === want) {
          // ★★cs103 修正（2026-11-18 实测）：排序项本体是 `PartsUnitSortTypeToggle`，
          //   **它自己既没有 `onClick` 字段、也没有无参 `OnClick()`** ⇒ 直调报
          //   "onClick 为空且没有无参 OnClick()"。真正可压的是它的 `button @0x28`
          //   （字段类型就是 `CustomUIButton`，GameObject 上也确认挂着它）。
          let cp = ptr(0);
          try { cp = it.add(0x28).readPointer(); } catch (e) {}
          if (!ptrOk(cp)) cp = it;                     // 兜底：结构变了也不至于直接失败
          btn = _exeqXY(cp, env, key);
          break;
        }
      }
    }
    res.btn = btn;
  } catch (e) { res.err = String(e); }
  // ★2026-11-21（用户）：读出按钮**可用状态**（isEnabled）。①页「自动装备」在某些角色下是
  //   **暗的**（没可装备的东西 ⇒ 禁用），直调 onClick 会绕过禁用检查（游戏真实点击走
  //   `onDisabledClick`）⇒ 误触发。app 侧据此改成"点取消收尾"。非 UIButton 控件（③页 toggle）
  //   没有该方法 ⇒ enabled 不置字段，app 侧 `has("enabled")` 为假、不误拦。
  try {
    if (res.btn && res.btn.btnPtr) {
      const p = ptr(res.btn.btnPtr);
      if (ptrOk(p)) {
        const k = g_il2cpp.object_get_class(p);
        const m = _findMethodNP(k, "get_isEnabled", 0) || findMethodAny(k, "get_isEnabled");
        if (m) {
          const ex = Memory.alloc(8); ex.writePointer(ptr(0));
          const r = g_il2cpp.runtime_invoke(m, p, ptr(0), ex);
          if (ex.readPointer().isNull() && r && !r.isNull()) res.enabled = (r.add(0x10).readU8() !== 0);
        }
      }
    }
  } catch (e) {}
  return res;
}

// ══════════════════════════════════════════════════════════════════════════════
// ★特别装备三连页的**直调**（2026-11-18，cs103）
//
// 为什么不复用 `_pressNow`：它是"按节点名找 → 压"，而 EX 页的按钮**没法按名字找**——
//   ①页有三个 `ThreeButton*`、`setting` 页的复选框/4 行按钮名字都叫同一个、
//   ③页的排序项根本不是 Button（是 `PartsUnitSortTypeToggle`）。
//   ⇒ 必须先按**页内语义**定位（`labExBtn` 已经做完了），再拿它给出的 `btnPtr` 直接压。
//
// 触发顺序（同 `_pressNow` 的口径）：
//   ① `CustomUIButton/UIButton.onClick`(List<EventDelegate>) → `EventDelegate.Execute`
//   ② 组件自己的**无参** `OnClick()`（`PartsUnitSortTypeToggle` 这类非按钮控件走这条）
// ══════════════════════════════════════════════════════════════════════════════
function _pressCompPtr(comp, out) {
  // ── ① onClick → EventDelegate.Execute ──
  let fl = null;
  try { fl = _onClickOf(comp); } catch (e) { out.err = "" + e; }
  if (fl && !fl.err) {
    out.onClickOff = fl.off;
    out.onClick = _delegateDump(fl.list, 3);
    if (out.onClick && out.onClick.count > 0) {
      const ed = findClass("EventDelegate");
      const em = (ed && !ed.isNull())
        ? (_findMethodNP(ed, "Execute", 1) || findMethodAny(ed, "Execute")) : null;
      if (em) {
        const pa = Memory.alloc(8); pa.writePointer(fl.list);   // 静态方法：实例参数传 NULL
        const ex = Memory.alloc(8); ex.writePointer(ptr(0));
        g_il2cpp.runtime_invoke(em, ptr(0), pa, ex);
        const exv = ex.readPointer();
        out.ex = String(exv);
        out.via = "EventDelegate.Execute";
        out.ok = exv.isNull();
        if (!out.ok) out.err = "EventDelegate.Execute 抛异常";
        return out;
      }
    }
  }
  // ── ② 组件自己的 OnClick()（只接受无参；带参调进去会崩）──
  try {
    const ccls = g_il2cpp.object_get_class(comp);
    const om = _findMethodNP(ccls, "OnClick", 0);
    if (om) {
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      g_il2cpp.runtime_invoke(om, comp, ptr(0), ex);
      const exv = ex.readPointer();
      out.ex = String(exv);
      out.via = "component.OnClick";
      out.ok = exv.isNull();
      if (!out.ok) out.err = "OnClick 抛异常";
      return out;
    }
  } catch (e) { out.err = (out.err ? out.err + "；" : "") + e; }
  out.err = (out.err ? out.err + "；" : "") + "onClick 为空且没有无参 OnClick()";
  return out;
}

/**
 * ★特别装备三连页**按 key 直调**（两段式，结果见 `pressNodePoll`）。
 *
 * @param key 与 `labExBtn` 同一套：`ThreeButtonLeft/Center/Right`、`TwoButtonRight`、
 *            `prio0`(②页第1行右侧)、`check`(②页复选框)、`"sort:物理防御贯穿"`(③页排序项)
 * @param preferId 上一次读到的 `btn.id`（GameObject 指针）—— 把重试**锁在同一个按钮实例**上
 * @return `{queued, key, top, sig, btn}`；未投递则是错误对象
 */
function labExPress(key, preferId) {
  const out = { ok: false, queued: false, key: key, via: null, sig: null, top: null,
                btn: null, ex: null, err: null };
  try {
    const b = labExBtn(key, preferId);
    out.sig = b.sig; out.top = b.top; out.btn = b.btn;
    if (b.err) { out.err = b.err; return out; }
    if (!b.btn) { out.err = "按钮定位失败（不在三连页 / 这一页没有该按钮）"; return out; }
    const bp = b.btn.btnPtr || "";
    if (!bp) { out.err = "按钮没有组件指针（btnPtr 空）"; return out; }
    const comp = ptr(bp);
    if (!ptrOk(comp)) { out.err = "组件指针无效"; return out; }
    if (!_dispInstall()) { out.err = "派发钩子装不上"; return out; }
    g_pressRes = { pending: true, key: key };
    g_dispQ.push(function () {
      const o = { key: key, ok: false, via: null, ex: null, err: null };
      try {
        o.btnName = b.btn ? b.btn.name : null;
        o.btnId = b.btn ? b.btn.id : null;
        _pressCompPtr(comp, o);
      } catch (e) { o.err = "" + e; }
      o.pending = false;
      g_pressRes = o;
    });
    out.queued = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// 只读快照：**只读"当前最上层"那一页**（wantBtns=false 时连按钮坐标都不算，省掉一次子树遍历）
//   ★`only` = **只要投影这一个**（按钮名 / "prio0" / "check" / "rare" /
//     `"sort:<选项名>"`，如 `sort:物理防御贯穿`）；null = 老的全量行为。
function labExEquipSnapshot(diag, wantBtns, only) {
  const res = { jsBuild: JS_BUILD, top: null, page: null, sig: null, err: null };
  const env = _camEnv();
  const xy = function (o) {
    if (!env || !o || o.isNull()) return { x: null, y: null };
    try { const ss = _screenOf(o, env.cam, env.mW2S);
          return ss ? { x: Math.round(ss.x), y: Math.round(env.H - ss.y) } : { x: null, y: null }; }
    catch (e) { return { x: null, y: null }; }
  };
  const labelTexts = function (arrPtr, maxN) {          // CustomUILabel[] → 文字
    const out = [];
    let n = 0;
    try { n = ptrOk(arrPtr) ? Math.min(arrPtr.add(0x18).readS32(), maxN || 8) : 0; } catch (e) { n = 0; }
    for (let i = 0; i < n; i++) {
      let t = null;
      try {
        const l = arrPtr.add(0x20 + i * 8).readPointer();
        if (ptrOk(l)) t = _str1(_inv(l, "get_text"));
      } catch (e) {}
      out.push(t);
    }
    return out;
  };
  const ctrlCoords = function (arrPtr, maxN, onlyIdx) {  // 组件数组 → 坐标
    const out = [];
    let n = 0;
    try { n = ptrOk(arrPtr) ? Math.min(arrPtr.add(0x18).readS32(), maxN || 8) : 0; } catch (e) { n = 0; }
    for (let i = 0; i < n; i++) {
      // ★只投影指定的那一个（onlyIdx）—— 4 个 prioBtn 全投影也就 ~16ms，但顺手省掉
      if (onlyIdx != null && i !== onlyIdx) continue;
      let p = ptr(0);
      try { p = arrPtr.add(0x20 + i * 8).readPointer(); } catch (e) {}
      const c = xy(p); c.i = i; out.push(c);
    }
    return out;
  };
  try {
    const f = _findExTopPart();
    if (!f) return res;                                  // 当前最上层不是这三页
    res.top = f.top;
    // ★★2026-11-08 实测：整包读的耗时**大头不是坐标投影，而是 `_rawWalk` 遍历整棵子树**
    //   （①页 DialogCommonFullSize = 编组页的大容器 ⇒ 遍历要 350ms+）。
    //   ⇒ **按需**：知道要哪个按钮时，按**字段**直接取（几 ms），绝不遍历。
    const isSortOnly = !!only && only.indexOf("sort:") === 0;
    const needDlgBtns = (wantBtns || diag) &&
      !(only === "prio0" || only === "check" || only === "rare" || isSortOnly);
    const o = { cls: f.cls, ptr: String(f.comp), dlg: String(f.dlg), dlgName: f.dlgName,
                buttons: [], slots: null };
    if (needDlgBtns) {
      // ★快路径：按字段取（只有"对话框自带按钮"才有字段；prio0/check/rare 走各自的字段）
      let got = null;
      if (!diag && only && _DLG_BTN_OFF[only]) {
        const dc = _dlgCommonComp(f.dlg);
        if (dc) got = _dlgBtnByField(dc, only, env);
      }
      o.buttons = got ? [got] : _exeqButtons(_inv(f.dlg, "get_transform"), isSortOnly ? null : only);
    }
    if (f.top === "party") {                             // ① 特别装备设定
      o.change = _invBool(f.comp, "isChangeExtraEquip"); // ★有没有改动
      o.canChange = null; o.unitIds = []; o.plateSlots = -1;
      try {
        const pm = f.comp.add(0x90).readPointer();
        if (ptrOk(pm)) {
          o.unitIds = _intListOf(pm.add(0x150).readPointer());
          o.canChange = (pm.add(0x170).readU8() !== 0);
        }
      } catch (e) {}
      try { const ar = f.comp.add(0x80).readPointer();
            o.plateSlots = ptrOk(ar) ? ar.add(0x18).readS32() : -1; } catch (e) {}
      if (diag) o.slots = _slotDump(f.comp, 0x10, 0x100);
      res.sig = _exeqSigOf("party", f.dlgName,
        o.change === true ? "true" : (o.change === false ? "false" : "null"), "?", "null", "?");
    } else if (f.top === "setting") {                    // ② 自动特别装备设定
      o.labels = labelTexts(f.comp.add(0x90).readPointer(), 8);   // ★4 行右侧当前值（文字）
      // ★2026-11-08：**不要按钮坐标时就不投影**（状态机轮询只要"状态变了没"，坐标是纯浪费）
      //   ★★只投影**要点的那个**（only="prio0" ⇒ 只投影第 0 行；其它 ⇒ 全投影）
      const prioOnly = (only === "prio0") ? 0 : null;
      o.prioBtn = wantBtns ? ctrlCoords(f.comp.add(0x88).readPointer(), 8, prioOnly) : [];  // 4 行右侧按钮坐标
      o.terms = []; o.checked = null; o.checkBtn = null;
      try {
        const cb = f.comp.add(0x98).readPointer();
        if (ptrOk(cb)) {
          const tg = cb.add(0x38).readPointer();
          if (ptrOk(tg)) o.checked = (tg.add(0x81).readU8() !== 0);   // UIToggle.mIsActive @0x81
          const tb = cb.add(0x48).readPointer();
          if (ptrOk(tb) && wantBtns && (!only || only === "check")) o.checkBtn = xy(tb);
        }
      } catch (e) {}
      try { const pm = f.comp.add(0xA0).readPointer();
            if (ptrOk(pm)) o.terms = _intListOf(pm.add(0x150).readPointer()); } catch (e) {}
      if (diag) o.slots = _slotDump(f.comp, 0x10, 0xC0);
      res.sig = _exeqSigOf("setting", f.dlgName, "null",
        (o.labels && o.labels.length ? (o.labels[0] || "?") : "?"),
        (o.checked === true ? "true" : (o.checked === false ? "false" : "null")), "?");
    } else {                                             // ③ 优先属性值
      o.cur = null; o.list = []; o.toggles = [];
      try {
        const pm = f.comp.add(0x98).readPointer();
        if (ptrOk(pm)) { o.cur = pm.add(0x150).readS32();
                         o.list = _intListOf(pm.add(0x158).readPointer()); }
      } catch (e) {}
      // ★2026-11-09：③ 页要投影哪个选项（`only = "sort:<选项名>"`；`"rare"` 等价于稀有度）。
      //   真机抓到的 11 项：稀有度 / 有技能 / 物理攻击力 / 魔法攻击力 / 物理防御力 / 魔法防御力 /
      //   生命值 / 物理暴击 / 魔法暴击 / **物理防御贯穿** / **魔法防御贯穿**
      let wantSort = null;
      if (only === "rare") wantSort = "稀有度";
      else if (only && only.indexOf("sort:") === 0) wantSort = only.slice(5);
      try {
        const lst = f.comp.add(0xA0).readPointer();                 // List<PartsUnitSortTypeToggle>
        const n = ptrOk(lst) ? _listCount(lst) : -1;
        for (let i = 0; i < (n > 0 ? Math.min(n, 24) : 0); i++) {
          const it = _listItem(lst, i);
          if (!ptrOk(it)) continue;
          let t = null;
          try { const lb = it.add(0x30).readPointer();               // typeLabel
                if (ptrOk(lb)) t = _str1(_inv(lb, "get_text")); } catch (e) {}
          // ★不要坐标时只带 label/sel（轮询读不需要投影坐标）
          // ★★只投影**要点的那一个**（only="sort:<选项名>" / "rare"）—— 11 个全投影 ≈ 44ms，纯浪费
          const p = (wantBtns && (!only || t === wantSort)) ? xy(it) : {};
          p.i = i; p.label = t; p.sel = _invBool(it, "get_IsSelected");
          o.toggles.push(p);
        }
      } catch (e) {}
      if (diag) o.slots = _slotDump(f.comp, 0x10, 0xB0);
      var selLbl = "?";
      for (var si = 0; si < o.toggles.length; si++) {
        if (o.toggles[si].sel) { selLbl = o.toggles[si].label || "?"; break; }
      }
      res.sig = _exeqSigOf("sort", f.dlgName, "null", "?", "null", selLbl);
    }
    res.page = o;
  } catch (e) { res.err = String(e); }
  return res;
}

// 最上层是不是"特别装备三连页"之一 → {top:'party'/'setting'/'sort', dlg} 或 {top:null}
//   （给 Python 用：这类页由我们自己驱动，**不要**再走通用弹窗的自动点）
function labExEquipTop() {
  const out = { top: null, dlg: null };
  try {
    const f = _findExTopPart();
    if (f) { out.top = f.top; out.dlg = f.dlgName; }
  } catch (e) { out.err = String(e); }
  return out;
}


// ── 选角色页（SUMMON_UNIT=1 且 pageTop 是对话框）：初始编成 / 门票召唤（★只读）──
// ★构建号：改过读逻辑就 +1。attach 时 pcr_auto 会打出来（rpc jsBuild）——用来确认
//   "正在跑的到底是哪一版脚本"，免得拿旧输出讨论半天（2026-10-10 踩过）。
// ★2026-11-22：换区三段动画加速的缓存（性能差设备友好）
//   g_mapSpeedCache：同一 Animator 指针只 invoke 一次 set_speed
//   g_animSetSpeed / g_animSetSpeedCls：Animator.set_speed 方法指针按 class 缓存，只 findMethod 一次
const g_mapSpeedCache = {};
let g_animSetSpeed = null, g_animSetSpeedCls = null;
// ★cs181（2026-12-07）：gameTick 增加战斗逻辑进度（act/dec/rest/srt/dt/ts），供 180s 逻辑帧看门狗使用。
const JS_BUILD = "cs202";   // ★cs202（2026-12-08 实测）：空壳判据**改回 `baseParam@0x128 == null`** —— cs201 的 `mainObj@0x90` 实测对真 4 屏也成立（mainObj 同样是 null），等于空转/会误杀真页；`baseParam` 由 `InitializeDialog()` 赋值，空壳必为 0、真页必非空（两次实机印证）。取不到组件时判「非空壳」（宁可不动，不误杀）。★cs201（2026-12-08 用户："需要每个都是轻量读取或者精确读取，不要全局扫描"）：空壳判据 `_dlgHollow` 改成 **O(1) 精确读** —— 只读 `DialogBase.mainObj@0x90`（Init 阶段绑定，空壳必为 0），类名走 `g_hollowK` 缓存，不再 `findClass`+`_compInChildren`（那是引擎组件搜索，每拍被 `labTop`/`labDlgClosing`/`labDlgBox` 调多次）。★cs198（2026-12-08 实机推翻 cs196 判据）：**`partsDialog==null` 不能当空壳判据** —— 4 屏 `DialogCommonBig` 实测 partsDialog=0x0 但 baseParam 非空，它是真页面（兜底① 能正常退出迷宫），旧判据会把它跳过 ⇒ labTop 返回空串 ⇒ 卡死。新判据改为「`baseParam@0x128 == null`（InitializeDialog 一定赋它）或 mainObj@0x90 与 curUIPanel@0x98 同时为空」。★cs196（2026-12-08 用户实测）：**跳过"没初始化的空壳"** —— `_topDialogGo` 可在 `g_skipHollowDlg` 打开时忽略 `DialogCommon*` 且 `partsDialog@0x120 == null` 的层（新 RPC `labDlgSkipHollow(on)`）。现场：结算后「宝箱开封结果」DialogCommonFullSize 之上压着一层没 Init 的 DialogCommonBig（baseParam=0、partsDialog=0、onClickCenterButton/Hide 都 NRE，但 active 且按钮 collider 盖在真「确认」上）⇒ 按"最后一个 active Dialog*"取层会选中它，直调打空、真实点击也被吃掉。App 侧只在结算页之后打开。另加只读诊断 `labDlgDiag`。★cs195（2026-12-08 用户）：labShop 的金币 `coin` 改读 **UserData.AlphaRupee**（权威值，服务器 labyrinth/shop_buy 的 after_currency_num 回写、扣钱立刻变），商店标签文字降为兜底并新增 `coinLabel`/`coinHow` 两个诊断字段。原因：商店「到账判据」是 `点击前金币 - 现在 >= 该件价`，而标签是滚数字动画（商店关门 200ms 内可能还显示旧值）⇒ 判"没到账"⇒ 重投同一件 ⇒ 重复提交（2026-12-08 14:42 那笔直接 205 掉线回标题，卡在加载中 2 分钟）。★cs191（2026-12-08）：**通用单键弹窗改成 delegate 驱动** —— 不再按"弹窗名 + baseParam 类型"猜该点哪个方法，改为读那颗按钮自己的 onClick delegate（mTarget + mMethodName）并直调它绑的方法；delegate 信息每次都回传，App 侧自动记进 run 日志（以后遇新弹窗不用再人工探测绑定）。旧的 settle/paramCls 判定降级为兜底（cs189 实测普通事件奖励页也带 ParamDialogMissionRewardAccept ⇒ 按类型判定不可靠）。★cs190（2026-12-08）：普通事件奖励页也带 ParamDialogMissionRewardAccept；结算特例必须由 Kotlin 传 settle=true（labResultSeen + DialogCommonBig）才启用。★cs189：★cs187c（2026-12-08 09:30 用户纠正，**撤回 cs187b 的 hideui 自动兜底**）：Boss 结算后那串 DialogLabyrinthResult/AnimationViewer/DialogCommonFullSize/DialogCommonBig 是**正常结算流程的多壳叠加**（reshow 一次恢复出 4 个壳），玩家点两次「关闭」就能退迷宫。"死页"是误判：多壳叠层下 `_compInChildren` 拿到错误层实例（baseParam=null/不在 DialogManager 栈的都是那个错误层），SetActive(false) 藏 UI = 掐断结算推进链 ⇒ 卡在结算后迷宫（09:25 用户实测）。labDlgOneButtonNow 恢复 cs187 行为（直调失败→老路）；labDlgHide 试验 RPC 保留仅供诊断（reshow 模式可恢复被藏的壳）。★cs187b（2026-12-08 09:10 误判记录）：…2026-12-08 03:27 ABORT_EXIT 复盘）：①`labDlgOneButtonNow` 组件定位加 `_compInChildren` 兜底 —— 原来只 `_compSelf`（GetComponent 限 top GO 自身），Boss 结算后的奖励单键页（DialogCommonBig）实报 `no-dialog-comp`（03:17×2 / 03:18×2）⇒ cs186 直调**从未生效**、老路 EventDelegate.Execute 又是反射桩（`breakpoint triggered`）+ 坐标无效 ⇒ 卡 129s 自愈重启归档；②宝箱直调失败（how=onClick(老路)）时失败原因带回 `err=close直调:…`（03:24 实测只打 how=老路，失败原因丢光）；③Kotlin 侧 `labDlgOneButton` 回包 null 时补日志（原静默）。★cs186（2026-12-08，用户"出分了却显示中途退出"复盘）：通用弹窗的**单键**与宝箱页「关闭」改为**直调页面自己的处理函数**（`DialogCommonAbstract.onClickCenterButton` / `PartsDialogLabyrinthTreasureBoxResult.onClickCloseButton`）—— 它们的 onClick 在游戏里是 `new EventDelegate(this,"方法名")` 这种**字符串反射**挂的，il2cpp 下 `EventDelegate.Execute` 会命中反射桩直接 `int3`（实测 `Error: breakpoint triggered`，坐标点也无效）⇒ 卡在收尾页 130s 后被看门狗杀游戏、本局记成中途退出。新增 `_invEx`（带托管异常回传的直调）。★cs185（2026-12-08）：新增 `labDlgOneButton(press)` —— 通用弹窗壳（DialogCommonBig/Middle/FullSize/Small）的**单键**按 `DialogCommonAbstract.fundationObject@0x118 → oneButtonWhite@0x28 / oneButtonBlue@0x38` 零遍历直调（用户："前面翻宝箱那一页本身也是 tap，能不能直调"）；配合 MazeLoop 把它提到 `dialog()` 之前，省掉那趟整树遍历。★cs184（2026-12-08，用户"金币肯定是个迷宫内信息的，虽然不在某个信息组里面"）：`labMapCoin` 改为**优先读 `UserData.AlphaRupee`**（局内货币 alpha_rupee，服务器 `labyrinth/shop_buy` 的 `after_currency_num` 回写；不在 LabyrinthTempData/LabyrinthStatus 里，任何页面都能读。★注意 `UserData.LabyrinthCoin`(99015) 是**迷宫币商店**的永久货币，实测 87 万，不是局内那个），地图 HUD 的 coinLabel 降为兜底 —— 它是**滚数字动画**，商店关门 200ms 内会读到半截（实测 5 / 真实 7925）⇒ 上限被低估 ⇒ 该继续的局被误撤退。新增 `labLabyrinthCoin` 只读探针。★cs183（2026-12-07，issue IL146I「一直卡在宝箱结算画面」）：新增 `labTreasureBox(press)` —— 5F Boss 宝箱开封结果页（顶框 DialogCommonFullSize）的「关闭」直调；走 PartsDialogLabyrinthTreasureBoxResult.closeButton@0xA8 零遍历，closeButton 延迟显示则报 found=true/pressed=false 让 Kotlin 点中心等下一轮。★cs182（2026-12-07）：新增 `labMapCoin`（地图 HUD 金币，PartsLabyrinthMapMenu.coinLabel）与 `labEnhanceNodes`（LabyrinthTempData.ReinforcementNodeList@0xC8 + ReinforcementPoint@0xC0）—— 分数上限要"提前"知道金币和阿尔法强化节点，不能再靠商店价格反推。★cs180（2026-12-06，用户"战斗结束有时候会卡一下"）：`battleResultPath` 新增 `fixedOnly` 参数 —— 认出结算页后的头 [RESULT_FIXED_ONLY_MS]，**只走固定路径（4~16ms）不许进 d~h 那六条壳内扫描**；实测那些扫描在"结算壳刚创建、按钮还没铺"的窗口里要 1.1~3.0s，把单通道占死（`battleResultPath 已等 2449ms` + gameFocused/viewId 超时）= 卡一下。★cs175（2026-12-06，用户"用 hook 找到 4.0 的来源"）：实测修正 —— 4.0 的来源是 **`BattleTimeScale.speedUpRate`(+0x2C)**（不是 `baseTimeScale`：cs174 实测 base 恒 1.0、写 60 结算又被游戏改回 1.0，而 rate=4/flag=1/quad=1，hook 抓的值 = rate × 缓动系数）；`labBaseTs(v, vRate, vQuad)` 改为可分别写 base/rate/quad。   // ★cs171（2026-12-06）：新增 `labTsDis(startRva, callRva)` —— **从方法入口线性反汇编**到调用点，列出末尾指令与该方法内所有 `[rip+…]` 浮点常量（判定 4.0 是硬编码还是字段读取）。cs170 的"从调用点反向回溯"实测解出垃圾指令（x86 变长无法可靠对齐），已弃用。★cs170（2026-12-06）：`labTsTrace` 的调用点诊断。★cs169（2026-12-06，用户"hook 的本来目的是找出 4.0 的来源"）：`labTsHook` 加统计（calls/nullArg/游戏写入值直方图）；新增 `labTsTrace(on,max)` / `labTsTraceDump` —— 游戏每次把 timeScale 写回 4.0 时抓调用栈（`Thread.backtrace`），按调用点去重打印 `libil2cpp.so+0x…`，可直接对 `dump.cs` 的 `// RVA:` 查方法名；并在调用点前 64B 里找 `movss xmm0,[rip+disp]` 把常量值读出来（判定 4.0 是硬编码还是字段）。★cs168（2026-12-06，用户指定"做一下 hook 试试"）：新增 `labTsHook(on,target)` —— 照 pcrtool `ub_booster.js` 的写法挂 `UnityEngine.Time.set_timeScale`：onEnter 记入参、onLeave 用 NativeFunction 补写目标值（不改寄存器），`forcing` 防重入、只在 `BattleManager.gameState==PLAY` 且入参>0 时动手；hook 只装一次不 detach，App 侧按战斗开始/结算翻标志；装不上就回退 1s 抢写。★cs167（2026-12-06）：新增 `labBmSpeed(v)` —— 读写 `BattleManager+0x164 settingBattleMaxSpeed`（int，游戏自带 4）与该类的 `+0x160 ChangeSpeedOverwriteFieldCounter`；实验目标=让游戏自己维持我们想要的战斗速度、省掉 1s 抢写。只在本场战斗实例上写，`v=null` 只读。★cs166（2026-12-06）：新增只读 `labTimeProbe` —— 一次读全 `UnityEngine.Time` 的 timeScale / deltaTime / unscaledDeltaTime / maximumDeltaTime / time / realtimeSinceStartup / frameCount，用来解释"timeScale 写 60 和写 10 差多少"（实测：60 真生效、≈62×，无 maximumDeltaTime 上限；同关卡 60 比 10 快约 1.8×，天花板是"按帧推进"）。★cs165（2026-12-05）：`labTimeScale` 加第二参数 `detail`（读 `BattleManager+0x152/0x154` 的 `isSpeedMode`/`isBattleSpeedQuadruple` 与 `gameState`）；新增 `labBmFields` —— 一次性 dump BattleManager 全部字段（名/偏移/float/int），用来找"进战斗 timeScale=4.0"的来源。★cs164（2026-12-05）：新增 `labTimeScale` —— 直调 `UnityEngine.Time.set_timeScale`（读 get 回读校验），战斗内保速（App 侧 1s 一次回读、被改回就重写），**不用 hook**（pcrtool ub_booster 的等价直调版）；实测 PCR 进战斗自身 `timeScale=4.0`（自带 4 倍速）且会**反复写回 4.0**（一场 9s 战斗被改回 5 次）⇒ 只写一次无效。安全阀：入参非有限/≤0 一律按 1.0、写前读到 ≤0/NaN 拒写；入参 null = 只读。★cs163（2026-12-05）：`_labDefineDataAll` 的 `view+0x120` 候选加 `getViewId()===264` 闸门 —— 结算页那一刻当前 view 是 ViewBattle(29)，`_findVM` 快路径必然失败 ⇒ 掉进匿名堆扫描（实测 2964ms/次、一会话 118 次，且 100% 未命中），占住单通道 ⇒ 直调排队到 3128ms、viewId/gameFocused 全超时 = 用户"结算页卡死"。地图页（含三选一弹窗，view 仍 264）行为不变，结算页只写 Instance（cs158 已认定它为活对象）。★cs162（2026-12-05）：浮点比较加 ε（`0.05f` 转 double 是 0.0500000007 ⇒ 原来每步都判成"需要写"、日志每条都打"原 0.05s"）⇒ 现改为 `> want+1e-4`、`> 1e-4`，幂等真正生效。★cs161（2026-12-05）：**撤掉 cs160 的选卡间隔钩子** —— 实测挂 `DialogLabyrinthSelection.playInAnimation` 的 MethodInfo 指针**一次都不命中**（`钩子=0`，IFix 替换体让直接调用不走该地址），且日志证实 `DefineData+0x28` 在"结算页→选卡页"之间会被游戏自己写回 0.1s、页面打开时立刻消费 ⇒ 事后补写只能压入场动画，100ms 先后出现无法稳定消除。保留 cs159 的 `labSelDelayZero`（预清）与 `_labDefineDataAll`（两候选都写）。★cs159（2026-12-05）：`_labDefineDataAll` —— 把 `LabyrinthDefineData` 的**两个候选**（单例 Instance / `ViewLabyrinthMap+0x120`）都写上，并回报各自改前/改后值（实测两者值会不一致，猜哪个是活的会打空）；`labMapMoveSpeed`/`labSelDelayZero` 均改为写全部。★cs158（2026-12-05 实测修正）：`_labDefineDataPtr` 改成**优先单例 Instance**（地图视图 +0x120 在换局/重建后可能是旧对象：读到 0 而真值已回 0.1，导致"预清"打空）；另 `labSelDelayZero` 改为**每次结算投递前都补一次**（越接近页面创建越好）。★cs157（2026-12-05 用户反馈："战后三选一有时候三张卡还是先后出现，像连续亮起的信号灯"）：新增 `labSelDelayZero` —— 只写 `LabyrinthDefineData+0x28`（卡与卡的出场间隔）清零，用于**页面创建之前**提前投（结算页点下一步前 / 地图节点确认前）；事后写 0 只能压入场动画，消不掉已排进协程的先后间隔。另把 DefineData 定位抽成 `_labDefineDataPtr()`（view+0x120 → Instance 两档）。★cs156（2026-12-05 用户："地图前进的动画可以加速吗"）：新增 `labMapMoveSpeed` —— 把 `LabyrinthDefineData+0x18`（MoveAnimationParam）的 `AnimationTime@+0x10` 写到 0.05s，地图上「前进」走位瞬间到位（幂等，每步前进前调一次；**不写 0**，会除零 NaN）。★cs155（2026-12-05 用户）：新增 `labCharaPageProbe` —— **初始选角色页的正识别**（只查最上层对话框子树里有没有 `PartsDialogLabyrinthTicketAcquireCharacter`，<1ms），替代"状态=1 且不是 Selection/Failed 就当它"的减法；上层用它把这页从"通用弹窗壳"里摘出来，省掉每轮 `dialog()` 整树扫描（实测 579+558ms/页）。★cs154（2026-12-05）：新增 `labSelSpeedup` —— 三选一/事件 n 选 1 页**出场提速**（壳+每卡 Animator.speed、`EventSelectPartsInDelayTime`→0），只写内存不点东西。★cs153（2026-12-04）：删掉 cs152 加在 `labGuildScrollTo` 上的诊断读数（`x0/x1/cnt/svCls`）—— 探针用完即删，只留返回值本身。★cs151（2026-12-04）：**probe 模式的 `ok` 改成"按钮在且有可执行 onClick"** —— 原来 probe 恒回 ok=false，调用方（`InGameReroll.tapStartConfirm`）拿 ok 判"按钮还能不能点"，于是 `enabled=true` 也被判成"已受理、不补投"，最后误判"卡在加载中"杀进程（实机 START_PROBE ok=false enabled=true）。★cs150（2026-12-04）：**子树缓存加内容签名 + 没命中丢缓存重走一遍** —— `_rootWalkNodes` 原来只校验根指针，而 `DialogArea` 的 Transform 整页不变 ⇒ 新弹的确认框在 TTL(1500ms) 内读不到节点：实测验 `pressNode("^TwoButtonRight$", root="dialog")` 要 **4 次尝试/1536ms**（`waitDlgBtnSet` 走字段读早就看见了）⇒ "点完撤退确认前卡 1.5s"的真凶。现在 `dialog` 这层用"最上层对话框 GameObject 指针"当签名，换框即失效；`_findNodeP` 再补一遍"没命中就丢缓存重走"。★cs149（2026-12-04）：新增 `_btnGate`（同源闸门：读 CustomUIButton 的 `isEnabled`/`isCollider`，真点击走的就是这一层，直调原先整个绕过）——`_pressCompNow` 恒回传 enabled/collider，**只有调用方 gate=true 才拒投**（`blocked=true` + err「按钮当前不可用（isEnabled=false）」）；本期只开刷开局（pressStepWait/pressStartBtn），MazeLoop/Navigator 未开；`_btnCompPressNow`（事件页）/`_pathBtnNow`（固定路径）只回传不拦。★cs148（2026-12-03）：新增 `labGuildPress(name)` —— 公会卡「选择」按钮按**对象字段**直调（`PartsLabyrinthGuildSettingPlate+0x50` 的 CustomUIButton → onClick→EventDelegate.Execute），与卡片可见性/滚动位置无关，替代坐标点卡（用户："改直调后直接 expect 确认框"）。★cs147（2026-12-03）：新增 `labGuildScrollTo` —— 公会选择页（263）滚动条定位（`ViewLabyrinthGuildSetting+0xD0` 控制器的 `SetScrollBarValue(v)`，v∈[0,1]），替代真实 swipe 找公会卡（用户："拖到显示对应公会可以设滚动条"）；未实机验证。★cs146（2026-12-02）：新增 `labMapRetireBtn` —— 地图 HUD「撤退」**轻读取**直调（ViewLabyrinthMap → GetComponentInChildren(PartsLabyrinthMapInformation) → onClickRetireButton，零遍历）；原先按名字直调走整树遍历（600+ 节点 ≈2.2s/次，实测撤退链 2270/2277/2288ms）。★cs145（2026-11-29）：`footer` 根**彻底去掉缓存** —— 新增 `_footerCandidates()`，每次调用现算 `UI Root` 下的 `PartsFooter*` 候选（2 次 get_parent + 十几次 GetChild，十几 ms），`_findNodeP` **逐个候选扫**、命中即停。缓存版本会指到别的视图的 PartsFooter（名字对、里面没按钮）⇒ `冒险` 四根全 0、退化整树 821ms + 坐标点。★cs144（2026-11-29）：`_findNodeP` 在 `footer` 根"没命中"时**丢弃缓存重解析一次** —— 实测 HOME 上四根全 0 的根因是 `g_footerTr` 指向另一个视图的 PartsFooter（子树非空但没有目标按钮，cs139 的"子树非空"校验挡不住）。★cs143（2026-11-29）：`footer` 定位加**诊断日志**（`[footer] 拿不到 PartsFooter {…}` 打出 vm/view/父名/UI Root/子节点清单），定位 HOME 上为什么四根全 0。★cs142（2026-11-29）：`footer` 根改**结构定位** —— 原来靠一次 `_walkNodes()` 全树按名字找 `PartsFooter`，树没建好/遍历失败就返回 null ⇒ HOME 上 `pressByName` 四根全 0、退回 `findList 821ms` + 坐标点。现在优先走 `当前View.get_parent`(=ViewsArea) → `get_parent`(=UI Root) → 子节点里找 `PartsFooter`（4~6 次调用），全树只作最后兜底。★cs141（2026-11-28）：新增 `pressEnsure` —— 直调派发钩子**提前预热**（实测第一次 pressNode 因钩子未装而失败，调用方退化到全树查找+坐标点）。★cs140（2026-11-28）：新增 `pressStartBtn` —— 259「出发」按钮的 GameObject（labyrinth_thumb_start）上没有按钮组件，真按钮在 `ViewLabyrinthTop.challengeButton(+0xE8).Button(+0x10)`（CustomUIButton）⇒ 按字段直调，不再靠坐标点（实测坐标点在原生页盖住时全打空）。同时把 `_pressNow` 的触发段抽成 `_pressCompNow` 复用。★cs139（2026-11-28）：`_subtreeRoot("footer")` 的缓存加"还活着吗"校验 —— 回标题再登录后 `g_footerTr` 可能仍指着上一局的旧 PartsFooter（子树无活跃节点）⇒ `findNode/pressNode(footer)` 全 0、`冒险` 退化成整树查找+坐标点（实测 64 次里只有 3 次直调成功）。现在命中缓存前先走一遍子树，空就丢弃重找。★cs138（2026-11-24）：购买确认框加 4 条结构路径(ShopBuyInfo|ItemName/Top/CoinBefore/CoinAfter) + labLabelAt RPC 只读文本，供点确认前做"清单 vs 框内展示"一致性校验。★cs137（2026-11-22）：labExCheckSet 探测定案——set_value(v) 后必须再触发按钮 onClick(onChangeToggleValue) 才真正生效（之前只 set_value⇒显示勾了但游戏没替换装备/没记住）。★cs136：labExCheckSet 回退 set_value（Set 触发 onChange 出问题）；换区加速回退 inAnimation 上升沿触发（区尾节点触发实测没生效）。★cs135：①labExCheckSet 改 UIToggle.Set(bool) 触发 onChange（set_value 不走事件⇒游戏不记住勾选）；②换区加速挪到主循环所有 continue 之前（区尾 BOSS 节点不经过 handleMove）。★cs134：删临时 labVictoryProbe；换区加速的 set_speed 方法指针按 class 缓存、去掉 get_speed 读回。★cs133：labVictoryProbe 写 motionSpeed 改用开头已验证有效的 mo（cs131 重取拿到未建好的新 PlayData）。★cs132：labMapTransitionSpeed 加指针缓存（应对转场组件动态创建、旧区结束提前播）。★cs131：labVictoryProbe 实验写 FlMotion._motionSpeed@0xFC 并读回验证。★cs130：labMapTransitionSpeed 扩成换区三段（trans/area/result）一起设速。★cs129：①labMapTransitionSpeed 改直读 AnimatorFunction+0x20 字段（原 get_animator 大小写错 ⇒ no-animator）；②labVictoryProbe 改探 DialogFlatoutPlayer（Flatout 引擎，原找 VictoryAnimation 错类）。★cs128（0.7.12 首局实测复盘）：①lab 屏判定改**真同源**（直接复用 labResultSnapshot().which——cs127 硬编码 +0x248/+0x250 读错套偏移，②屏仍被判成「下一步」白投）；②battleResultPathBtn 头部对 DialogLabyrinthResult 壳优先快查（此前 a~g 全 miss ~3.5s，把 app 侧 4s 直调窗口耗光 ⇒ 直调投不出去）。★cs126：isExecChoiceAnimation 闸门首版 + 跳过 spineDrama 闸门（22:44 实测早点选卡 → EVENT_EFFECT 卡死 60s+）。★cs125（2026-11-22）：新增 labSpeedup —— LabyrinthDefineData 单例演出时长压到 0.05s（②屏滚分/三块逐个/关闭按钮等待/宝箱落下），替代"结算后点屏幕中央"的盲点加速。★cs121（2026-11-20）：`labMapBusy` 补充诊断信号 —— `PartsLabyrinthMapTransition+0x28 inAnimation`（**换区过渡动画真实播放标志**）+ partsMap/phase/anim 的 active + isMapViewMode/isMoveEventNotFired/isForcePlayPanelClear。★cs120（2026-11-20）：`labCharaPagePress` 支持**uid 数组** —— 同一个游戏线程任务里连续点完（仿编组页"一次全点"），3 个角色从 ~845ms 降到 ~200ms。★cs119（2026-11-20）：新增 `labMapBusy` —— 读 `ViewLabyrinthMap` 的协程句柄 +0x100 unitMoveIE / +0x108 areaChangeMapSlideIE（**换区动画**）/ +0x110 mapModeFinish，动画期间不点节点/不重复点确认。★cs118（2026-11-20）：新增 `labShopScrollTo(v)` —— `DialogLabyrinthShop+0x100 controller.SetScrollBarValue(v)`，4 层 3×3 商店用 1.0 滚到底再直调第 3 行（替代真实 swipe）。★cs117（2026-11-20）：开局选角色页直调 `labCharaPagePress(kind,uid)` —— 卡片走 `onClickUnitIconCallback(IUnitIcon)`、「去邀请」走 `onClickDecideButton()`，按 uid 在滑窗内定位、不投坐标。★cs116（2026-11-20）：新增 `labMoveReady` —— 按 `PartsLabyrinthPanel+0x90 panelState==4` 判"地图上至少有一个可前往节点"（真·回到地图，解决事件结算空窗期误判）。★cs115（2026-11-20）：`_evFindLive(needList)` —— 跳过按钮不再要求"卡片列表非空"（演出页列表可能为空，原来会掉回文本搜索+tap）。★cs114（2026-11-20）：事件页直调 —— `labEventPress(i)` 按卡片 selectButton(+0x80) 指针触发 onClick、`labEventSkip()` 按 dramaSkipButton(+0x160) 字段直取，屏外一律拒（不再文本搜索/坐标 tap）。★cs113（2026-11-20）：回退 cs112——实测屏外(decideY=819)直调虽能触发却把卡片卡在动画里⇒补点⇒205，恢复"不在屏内就拒"+Kotlin 层 !onScreen 等落位闸门双保险。★cs112（2026-11-20，已回退）：去掉"不在屏内就拒"。★cs111（2026-11-20）：补 4 层 3×3 商店第 3 行 `ShopBuy|Buy2_0/1/2` 直调路径（不上滑直调 r2c1/r2c2）。★cs110（2026-11-19）：**并入 feat/direct-trigger**（直调 pressNode / pathTrace / 编组直调 / 商店直调）+ 保留 master 的 failnext 与"每候选都带路径"。★cs109（2026-11-19）：补 BOSS 胜利页样本 + 与普通战的差异注释（普通战 NextButton 直调假成功、必须 tap；BOSS 两页直调真有效）。★cs108（2026-11-19）：补 BOSS 失败页样本注释（`DialogLabyrinthExResult` + 「重新挑战」+ onExit 直调成功）。★cs107（2026-11-19）：编组页**滚动预热** `labPartyScrollPrime`（进页面后 SetScrollBarValue 0.5→0.9，把虚拟池格子累积创建出来，之后 add 任意角色不用再滚）。★cs106（2026-11-18）：**撤人改从队伍区（`plate+0xC8`）取 UnitIcon** —— 不依赖虚拟角色池是否滚到目标，5 人常驻可见；`_partyWarm` 按 kind 分别扫队伍区/池子。★cs105（2026-11-18）：编组页批量直调**去掉每件固定开销** —— `partyUnitIdOfIcon` 类名按类指针缓存、`_partyPressIcon` 复用批次 abs（不再每件 `_partyAbs` 重扫子树）、预热凑齐目标即停、`wasChecked` 改为 `opts.checked` 才回读；日志加 `msAbs/msWarm/msPick/msPress`。★cs104（2026-11-18）：编组页加/减角色改**串行链 + 帧级间隔（`job.notBefore`）+ 预热 + 批次内 abs/uid 复用**（`labPartyPress`，5 人 200~300ms、无重复）；`pressNodePoll` 尊重队列自标的 `pending`；`_findMethodNP` 记忆化。★cs103（2026-11-18）：**特别装备三连页直调** —— `labExPress(key)` 按页内语义定位后压 `CustomUIButton.onClick`/无参 `OnClick()`（③页排序项是 `PartsUnitSortTypeToggle`，走后者）；`labExBtn` 的按钮对象新增 `btnPtr`（组件指针）；新增 `labPartyBtn(decide|cancel|exequip)`。★cs102（2026-11-18）：编组页**加/减角色直调**（`labPartySlots` 轻读 + `labPartyPress`）—— 加 → `PartsPartyEditScrollController.onClickUnitIcon(UnitIcon)`，减 → `PartsPartyEditPlate.onClickUnitIcon(UnitIcon)`；全程按 unitId 定位、参数必须是 UnitIcon、定位在游戏线程内做；已选状态读 `CheckIcon(+0x88).active`。★cs101（2026-11-16）：地图节点改为**按 BlockId 直调**（`pressPanelStart`/`panelLocate`，复用 `_moveLocate` 定位，UIButton.onClick 优先、`onPanelButtonClick` 兜底）。★cs100（2026-11-15 · feat/direct-trigger）：新增 `pressNodeStart/pressNodePoll/pressState` —— **直调按钮**（常驻派发钩子挂 UICamera.Update + onClick→EventDelegate.Execute，两段式 RPC，替代 root 点击的第一步，尚未接入 MazeLoop）。★cs99（2026-11-12）：`labStartBtn` 取 Transform 改走 `Component.m_GameObject(+0x10)` → `GameObject.get_transform`（直接 `Component.get_transform` 实测 no-tr），并回传 btnCls/goCls/trCls 诊断。★cs98（2026-11-12）：新增 `labStartBtn` —— 259「出发」按钮字段直取（`ViewLabyrinthTop.challengeButton +0xE8` → 坐标，零遍历、零学习）。★cs97（2026-11-12）：新增 `_subtreeRoot("footer")` —— 底部导航层 `UI Root/ViewsArea/PartsFooter(Clone)`（HOME 的 `ButtonQuest` 父链实测），导航不再走整树兜底。★cs96（2026-11-12）：`findListPath` 支持**无根**（从 DialogArea 一路 get_parent 到 UI 顶）—— 用来定位"不在 view/layer/dialog/top 里"的按钮（HOME 的 `ButtonQuest` 各根全 0）。★cs95（2026-11-11）：`initIl2Cpp` 以 **domain 可用**（`il2cpp_domain_get()` 非空）作为就绪判据 —— 映射≠初始化完成；配合注入侧去掉固定 6s 静置，改由 agent 轮询就绪（Kotlin 最多等 30s）。★cs94（2026-11-11）：商店 slots **收全部** PurchaseButton（不再只收 onscreen）——屏外/半露按钮被丢会令槽位序号错位，`vis` 改按面板裁剪区判定。★cs93（2026-11-11）：`_topDialogGo(preferOverlay)` —— 商店链优先取叠加在 `DialogLabyrinthShop` 之上的确认框（商店节点索引反而更大，会把「购买完毕/角色加入」盖掉）。★cs92（2026-11-11）：新增 `labShopItems` —— 只读货架 lineup 字段（rewardId/price/isSold/availability，3~5ms），给「买完链内确认已售」用。★cs91（2026-11-11）：新增 `labDlgKids` —— 只读 DialogArea 全部直接子节点名+active，排查「角色加入」框为何不被 `_topDialogGo` 识别。★cs90（2026-11-11）：labShop 增 `resetCount` —— 读 LabyrinthTempData.ShopResetCount(+0x128)，判断本店**已刷几次**（get_resettableNum 刷新后不减，更像"上限"）。★cs89（2026-11-10）：新增 `labDlgBox` —— 弹窗箱体轻读（指针 + 关闭/出现 tween + 7 个按钮槽位，~5~8ms），给商店「新框出现 → 点确认 → 开始消失 → 下一个框」动画链用。★cs88（2026-11-10）：商店读取**不再用跨轮实例缓存** —— 每拍从当前最上层对话框现取 `_compSelf/_compInChildren`（刷新后不再读到刷新前的货架）；顶层是商店但 lineup 未填 ⇒ 直接回未就绪、不回退旧实例。★cs87（2026-11-10）：新增 `labDlgPair` —— 通用确认框**出现**轻读（`_topDialogGo` 的 GameObject 指针 + TwoButtonLeft/Right，2~4ms），给"点地图节点 → 是否前往"两步确认用。★cs86（2026-11-09）：`labGuildCards` 增加 `W`/`H`（屏幕宽高）—— 上层据此过滤**右越界**的卡（实测拉比林斯 x=2447 > 1920 被当成可见 ⇒ 点出去白等 1.8s）。★cs85（2026-11-09）：`labGuildCards` 不再用 `_ndXY.onscreen` 丢坐标 —— 半露卡（最左那张）的 departureButton 会投影到 x<0，之前被当成"不在可见区"⇒ 白拖一屏再拖回来；现在照给坐标 + `on` 标记，由 Kotlin 侧决定。★cs84（2026-11-09）：`dbgGuildCards` 转正为 **`labGuildCards`** —— 公会选择页卡列表字段直取（ViewManager→ViewLabyrinthGuildSetting+0xD0→scroll+0x20→wrap+0x30→mChildren+0x58），真机实测 **9ms**（原 findList 500~916ms），并带每卡 guildNameLabel 文本，可按名字选公会而不是"第 N 张"。★cs83（2026-11-09）【调试用·测试完请删除】：`dbgGuildCards` 修正 —— 上一版 `klassNameOf(GameObject)` 恒为 "GameObject"，改成读**节点名**；卡组件先 `_compSelf` 再 `_compInChildren`；新增 `cardKlassFound` 便于判断是不是类名找错了。★cs82（2026-11-09）【调试用·测试完请删除】：新增 `dbgGuildCards` —— 公会选择页（263）卡列表结构探针：ViewManager→ViewLabyrinthGuildSetting(+0xD0 controller→+0x20 scroll→+0x30 wrap→+0x58 mChildren)，每卡读 guildNameLabel(+0x40)/departureButton(+0x50)/clearedDifficultyObject(+0x20)，外加 LabyrinthTempData(+0xF0) 的 GuildId/Difficulty/SelectDifficulty。为了把 `findList("DepartureButton")`（~800ms 全树遍历）换成字段直取。★cs81（2026-11-09）：三选一探针改为**并进 probeState**（probe 按 150ms 节奏跑、每次读取顺带带回 proc/tween/selNum，不再同步阻塞采样）；三选一探针 RPC 由 `debugSelTrace` 转正为 `labSelState`（含 started/factor/closing）。★cs80（2026-11-09）：`labDlgClosing` 取组件改为 **DialogCommonAbstract 优先、DialogBase 兜底** —— `DialogLabyrinthSelection`（三选一页）是 DialogBase 直接子类，原先只按 DialogCommonAbstract 找会整个漏掉，读不到它的退出 tween/isProcess。配套 `debugSelTrace` 补 proc/tw。★cs79（2026-11-09）【已于 cs81 转正为 labSelState】：新增三选一页采样 `PartsLabyrinthSelectionItemView.selectionNum@0x38`、卡片列表长度、游戏显示的剩余数文本(+0x138)、剩余数 UI 是否显示(+0x130)、每卡 unitChoiceIndex(+0x98)，用来确定 selectionNum 是"已选数量"还是"选中下标"及其响应速度。★cs78（2026-11-09）：`labDlgClosing` 失败时标 `path=err`（调用方据此区分"读失败"与"窗口没了"，读失败绝不当成"已离开"）；`tapAndCheck` 阶段 1 改为**单次快照探针** `probeState`（top 与判据同源，少一次 RPC，也避免两次读之间的状态错位）。★cs77（2026-11-09）：新增 `labDlgClosing` —— 通用弹窗「关闭已启动」轻读（退出 tween 的 mStarted/factor，零 hook、3~6ms），替代"等窗口消失"当"这一下点生效了"；实测整页到 +800ms 才消失、退出 tween +200~300ms 就启动。★cs74（2026-11-09）：新增 `labDlgBtn` —— 通用弹窗按钮按 `DialogCommonAbstract +0x118` **字段直取**（零遍历，30ms 级），替代 `dialog()` 的 DialogArea 子树遍历（冷 0.5~0.6s / 大页 3~3.9s）；门票三选一两连弹改用它现取坐标。★cs73（2026-11-08）：`labStatusLite` / `labSnapshot` 补 `guildId`（`LabyrinthTempData+0x1C`）—— 局内刷"已在迷宫里要不要沿用"要核对公会，否则手动开着 A 公会的局、配置是 B 公会时会直接沿用、跑完当成 B 公会的成绩。cs72（2026-11-08）：**"最上层"只剩一个实现 + 根没了不再扫全树** —— ①`_topDialogTr`（`findList(...,"top")` 的根）改为复用 `_topDialogGo`，不再自己写一遍判据（原来有 3 份实现，正是 EX 三连页多点/点错的根源）；②`_rootWalkNodes` 的遍历缓存**加校验"根是不是同一个"**（原来只看 key ⇒ `"top"` 这个根会变，1.5s 内会把上一个对话框的子树当成当前的返回）；③新增 `_walkForRoot`：**显式给了根却取不到（如当前没有对话框）⇒ 返回空，不再退化成全树**（`findList(…,"top")` 实测 2633ms → 3ms；而且全树会捞到别处的同名节点）。cs71：**读取全面"按需"** —— ①新增 `labExBtn(key)`：EX 三连页只读**要点的那个按钮** + 当前签名（不再读整包：整包会把 setting 的 4 行文字/复选框、sort 的 11 个 toggle 文字都过一遍，纯浪费）；②新增 `labExtra()`：非分派字段（eventId/questId/eventResultId/effectNum/curChoice/remainChoice + LTD choices）拆成独立读，handler 要时才调；③`labStatusLite` 补 `next`（移动分支用，一次内存读）。cs70：**EX 整包读的按钮改按字段取**（DialogFundationObject：twoLeft 0x48 / twoRight 0x58 / threeLeft 0x70 / threeCenter 0x80 / threeRight 0x98，经对话框组件 +0x118 foundationObject），**不再遍历整棵子树**（①页遍历要 350ms+）。cs69：labExEquip(full, only) 只投影要点的那个；cs68：**"当前最上层"统一成一个实现**（_topDialogGo）—— ①_exeqFind 只查**最上层那一层**、**绝不往回退**（回退会永远读到下面那层仍 active 的①页 ⇒ 签名不变 ⇒ 误判"没生效"⇒多点⇒点错按钮）；②签名里带**最上层容器名**（"页面切了"能立刻看见）。cs67：去掉 agent 侧坐标"稳定化"（Thread.sleep 堵死单通道）；cs64：_findExTopPart 组件查找缓存；cs63：labExEquipSig 轻量签名读
// ★cs62（2026-10-22）：新增 battleSettingsStart/Poll（战斗设定只读；getter 是 IFix 模板 ⇒ 投递游戏线程执行）
// ★JS 侧详细日志开关（2026-10-11 加）：默认关。
//   关掉的是"每次调用都会打、但正常情况没信息量"的那几条（如 findMap 的"跳过堆扫描"、
//   "有效活跃实例 数="）—— 换区途中 labStatus 读空时会连续调用，一秒钟刷好几行。
//   排查"读不到地图"时把它改 true，就能看到完整过程。
const JS_VERBOSE = false;
// ★控制台日志总闸（2026-10-12）：JS 里 400+ 处 console.log 绝大多数是过程日志 ——
//   正常模式**全关**（只放行含"错误/失败/异常/[!]"等字样的行），要排查把它开 true。
//   ★只影响 JS 往控制台打的日志；RPC 的返回值（labStatus/labMap/…）完全不受影响。
const _JS_RAW_LOG = console.log.bind(console);
console.log = function () {
  try {
    const s = Array.prototype.join.call(arguments, " ");
    if (JS_VERBOSE || /\[!\]|错误|失败|异常|Crash|SIGSEGV|ERR/.test(s)) {
      _JS_RAW_LOG.apply(null, arguments);
    }
  } catch (e) { _JS_RAW_LOG.apply(null, arguments); }
};
// ★类名是**实测纠错过的**（2026-10-10）：先按 dump.cs 猜了 PartsDialogLabyrinthTicketAcquireCharacter，
//   实机堆扫描 12 个候选**全是垃圾值** → 那类不在这页上。改用**节点名反查 dump.cs** 得到：
//   PartsDialogLabyrinthSelectableChara（TypeDefIndex 7813，PartsDialogAbstract 子类）
//        +0x80 scrollViewPanel(UIPanel)   +0x88 controller(PartsLabyrinthSelectableCharaScrollController)
//   PartsLabyrinthSelectableCharaScrollController（14190）:
//        +0x30 noCharaObject   +0x38 **unitIdList(List<int>)** ← 候选角色（显示顺序，权威表）  +0x40 mdm
//   图标（取坐标 / 已选标记）：PartsSelectLabyrinthCharaIconArray（14211）:
//        +0x30 unitIcons(List<IUnitIcon>)  ← 每个内容对象一屏 8 个
//   UnitIcon: +0x118 unitId（子类穿透见 PARTY_ICON_INNER）｜+0x88 checkIcon / +0x98 mySelectIcon（active=已选）
// 定位顺序：① 从 DialogArea 的对话框子树 GetComponentInChildren(类) 直取"当前这一页"的实例（最稳，不扫堆）
//          ② 兜底：堆扫描 + 取值范围校验（含 unitId 必须像样，字段槽会立刻露馅）
// Il2CppClass* → 托管 **System.Type 对象**（GetComponent 系必须传"对象"，不是 Il2CppType*）
// ★两步（和 pcrtool/worker/js/peizhi_tools.js 里的做法一致）：
//     il2cpp_class_get_type(klass) → Il2CppType* ，再 il2cpp_type_get_object(type*) → System.Type
//   2026-10-10 实机踩过：只做第一步 → GetComponentInChildren 永远返回 null（Type 参数是无效对象）
function _typeOf(klass) {
  try {
    if (!klass || klass.isNull()) return ptr(0);
    const mod = Process.findModuleByName("libil2cpp.so");
    if (!mod) return ptr(0);
    const gct = mod.findExportByName("il2cpp_class_get_type");
    if (!gct) return ptr(0);
    const ty = new NativeFunction(gct, "pointer", ["pointer"])(klass);
    if (!ty || ty.isNull()) return ptr(0);
    const tgo = mod.findExportByName("il2cpp_type_get_object");
    if (!tgo) return ty;                    // 没第二步就只能退回旧行为（基本匹配不到，但不崩）
    return new NativeFunction(tgo, "pointer", ["pointer"])(ty);
  } catch (e) { return ptr(0); }
}

// GameObject 上取某类的组件（含子节点）：GetComponentInChildren(System.Type)
// ★2026-10-11 踩过：这个函数**一开始漏定义了**，而冒烟脚本里给它写了桩 → 一直"绿"，实机才炸。
//   现在冒烟开头会断言"产品里真的定义了这些函数"，禁止用桩掩盖缺失。
function _compInChildren(go, klass) {
  try {
    if (!ptrOk(go) || !klass || klass.isNull()) return ptr(0);
    const t = _typeOf(klass);
    if (t.isNull()) return ptr(0);
    const c = _inv1o(go, "GetComponentInChildren", t);
    return (c && !c.isNull()) ? c : ptr(0);
  } catch (e) { return ptr(0); }
}

// GameObject 自己身上的组件（**不含子节点**）—— 含子节点会拿到"子树里第一个"，
// 实测 15 格全读成同一个图标对象（2026-10-11 踩过：每格 checkIcon 都是同一个 sprite）。
function _compSelf(go, klass) {
  try {
    if (!ptrOk(go) || !klass || klass.isNull()) return ptr(0);
    const t = _typeOf(klass);
    if (t.isNull()) return ptr(0);
    const c = _inv1o(go, "GetComponent", t);
    return (c && !c.isNull()) ? c : ptr(0);
  } catch (e) { return ptr(0); }
}

// 在 DialogArea 的每个对话框子树里找该类的组件（从最上层往下找，取第一个命中）
// dbg（可选）：把"为什么没找到"记下来 —— typePtr / dlgArea / children[{name,comp}] / err
function _compInDialogs(klass, dbg) {
  const note = function (k, v) { if (dbg) dbg[k] = v; };
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    note("dlgArea", !!(g_dialogArea && !g_dialogArea.isNull()));
    if (!g_dialogArea || g_dialogArea.isNull()) return ptr(0);
    const t = _typeOf(klass);
    note("typePtr", String(t));
    if (t.isNull()) return ptr(0);
    const cc = _childCountOf(g_dialogArea);               // ★脏数据闸门，见 [MAX_CHILD_COUNT]
    note("childCount", cc);
    const kids = [];
    for (let i = cc - 1; i >= 0; i--) {                 // 倒序：后者渲染在上层
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (ch.isNull()) continue;
      const g = _inv(ch, "get_gameObject");
      if (g.isNull()) continue;
      const nm = _str(_inv(g, "get_name"));
      // ★先试 **includeInactive=true**（2026-10-17）：本构建里 1 参版（includeInactive=false）对
      //   "刚创建/被隐藏"的对话框会漏 ⇒ 商店/选择页那类"DialogArea 优先"就白建了、退化成全堆扫描（8s ✗）。
      //   与 [_compSelfTry] 同一条教训，但这里**只用于"找对话框实例"**（标签读取仍用严格版 ✓）。
      let c = _inv2oi(g, "GetComponentInChildren", t, 1);
      if (!c || c.isNull()) c = _inv1o(g, "GetComponentInChildren", t);
      kids.push({ name: nm, comp: (c && !c.isNull()) ? String(c) : null });
      if (c && !c.isNull()) { note("children", kids); return c; }
    }
    note("children", kids);
    return ptr(0);
  } catch (e) { note("err", String(e)); return ptr(0); }
}

// ★★收集 DialogArea 里**所有** `DialogLabyrinthSelection` 实例（从上到下），带**名字预筛**。
//   为什么要多候选（2026-10-17 实测卡死）：一轮里会有**多次**选择（打完 Boss：遗物 1 次 + 选人 2 次），
//   而**上一轮那个对话框实例会留在 DialogArea 里、卡片列表已清空** ✗。原来只用 `_compInDialogs`
//   取"第一个命中" ⇒ 每轮都读到那个空实例（探针里 `d` 40s 不变、`n=0`）⇒ 判"没卡片列表"⇒ 不敢点
//   ⇒ 卡到 40s 丢缓存、再自愈重启（慢且白烧）。这里把所有同类实例都收下来，由调用方挑"列表 1..8"的那份。
//   代价 ≈ 当前路径：先读 DialogArea 每个子节点的**名字**（便宜），只对名字像的子树调 GetComponentInChildren。
function _selDlgCandidates(k, max) {
  const out = [];
  try {
    if (!k || k.isNull()) return out;
    const area = _dialogAreaTr();
    if (!area) return out;
    const t = _typeOf(k);
    if (t.isNull()) return out;
    let cc = 0;
    try { const r = _inv(area, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
    for (let i = cc - 1; i >= 0 && out.length < (max || 4); i--) {   // 倒序：后者渲染在上层（新的优先）
      const ch = _inv1i(area, "GetChild", i);
      if (ch.isNull()) continue;
      const g = _inv(ch, "get_gameObject");
      if (g.isNull()) continue;
      const nm = _str(_inv(g, "get_name"));
      if (nm.indexOf("DialogLabyrinthSelection") < 0) continue;      // 只挑名字像的（省掉其余子树的深扫）
      // ★同 [_compInDialogs]：先试 includeInactive=true（对话框刚出现时可能是 inactive ✗）
      let c = _inv2oi(g, "GetComponentInChildren", t, 1);
      if (!c || c.isNull()) c = _inv1o(g, "GetComponentInChildren", t);
      if (c && !c.isNull()) out.push(c);
    }
  } catch (e) {}
  return out;
}

// 取"某个 DialogLabyrinthSelection 实例的卡片列表"（`+0x140 → +0x28`），n 必须 ∈ 1..8
function _selListOfInstance(d) {
  try {
    if (!ptrOk(d)) return null;
    const view = d.add(0x140).readPointer();
    if (!ptrOk(view)) return null;
    const list = view.add(0x28).readPointer();
    if (!ptrOk(list)) return null;
    const n = _listCount(list);
    if (n <= 0 || n > 8) return null;
    return { d: d, view: view, list: list, n: n };
  } catch (e) { return null; }
}

// List<IUnitIcon> → [{i, ptr, cls}]（数组数据起点：引用型数组 +0x20；个别版本 +0x18 → 两个都试）
function _iconListOf(p) {
  const out = [];
  try {
    if (!ptrOk(p)) return out;
    const n = _listCount(p);
    if (n <= 0 || n > 200) return out;
    const arr = p.add(0x10).readPointer();
    if (!ptrOk(arr)) return out;
    const scan = function (base) {
      const t = [];
      for (let i = 0; i < n; i++) {
        let o = null; try { o = arr.add(base + i * 8).readPointer(); } catch (e) { return t; }
        if (!ptrOk(o)) return t;
        let cls = ""; try { cls = klassNameOf(o); } catch (e) {}
        if (!/UnitIcon/.test(cls)) return t;
        t.push({ i: i, ptr: String(o), cls: cls });
      }
      return t;
    };
    let t = scan(0x20);
    if (t.length < n) { const t2 = scan(0x18); if (t2.length > t.length) t = t2; }
    for (const x of t) out.push(x);
  } catch (e) {}
  return out;
}

// 组件(+0x18)→GameObject 是否 active（判"已选"标记用）
function _compActive(c) {
  try {
    if (!ptrOk(c)) return null;
    const go = c.add(0x18).readPointer();
    if (!ptrOk(go)) return null;
    return _goActive(go);
  } catch (e) { return null; }
}

let g_csCache = null, g_csAt = 0;
const CS_TTL_MS = 1000;

// ★校验必须**卡取值范围**（尤其 unitId 要像样）：Memory.scanSync 命中的大多只是"别的对象里存着
//   这个类指针的字段槽"，光"指针非空/列表能读"挡不住（2026-10-10 实机踩过两次）。
function _csProbe(d) {
  const o = { addr: String(d), cls: "", ctrl: "", ctrlCls: "", n: null, ids: [], ok: false };
  try { o.cls = klassNameOf(d); } catch (e) {}
  try {
    const c = d.add(0x88).readPointer();                    // controller
    o.ctrl = String(c);
    if (ptrOk(c)) {
      o.ctrlCls = klassNameOf(c);
      const l = c.add(0x38).readPointer();                  // unitIdList
      o.n = ptrOk(l) ? listCount(l) : -1;
      o.ids = _intListOf(l).slice(0, 4);
    }
  } catch (e) {}
  o.ok = _csValid(d);
  return o;
}

function _csValid(d) {
  try {
    const ctrl = d.add(0x88).readPointer();                 // controller 必须在
    if (!ptrOk(ctrl)) return false;
    const lst = ctrl.add(0x38).readPointer();               // 候选表 unitIdList
    if (!ptrOk(lst)) return false;
    const n = listCount(lst);
    if (!(n >= 1 && n <= 80)) return false;
    const ids = _intListOf(lst);                            // ★取值抽查：角色 id 若是垃圾立刻露馅
    if (!ids.length) return false;
    for (let i = 0; i < Math.min(ids.length, 8); i++) {
      if (!(ids[i] >= 100000 && ids[i] < 400000)) return false;
    }
    return true;
  } catch (e) { return false; }
}

// ── 召唤/编成「候选角色」（2026-10-10 新增）──
// ★实机结论（2026-10-10 23:44 真跑）：`TempData.SummonCandidateUnitIdDictionary(+0x130)` **当时是空的**，
//   而 `TempData.SummonUnitItemId(+0x188)` 也读 0 —— 真正的"本次是哪个召唤道具"在 **LabyrinthStatus**
//   的 itemId(+0x14)（= labSnapshot 里那个 13000009）。所以本函数只做**交叉校验**用：
//   候选以 `labCharaGrid()` 逐格读到的 unitId 为准（那是页面真实显示的角色）。
//   另：已选/剩余可选 = LabyrinthStatus curChoice(+0x88) / remainChoice(+0x94)（也顺带读，供对账）。
function labSummonUnit() {
  const res = { ltd: null, itemId: null, cands: [], all: [], viewKeys: [],
                cur: null, remain: null, err: null };
  try {
    const ltd = (g_lab && !g_lab.isNull()) ? g_lab : findLab();
    if (!ltd || ltd.isNull()) { res.err = "还没抓到 LabyrinthTempData 实例"; return res; }
    res.ltd = String(ltd);
    try {                                      // ① 状态里的 itemId / 已选 / 剩余（权威）
      const st = ltd.add(0xE8).readPointer();
      if (ptrOk(st)) {
        res.itemId = decOI(st.add(0x14));
        res.cur = decOI(st.add(0x88));
        res.remain = decOI(st.add(0x94));
      }
    } catch (e) {}
    if (!res.itemId) { try { res.itemId = ltd.add(0x188).readS32(); } catch (e) {} }   // ② 兜底
    for (const r of enumDict(ltd.add(0x130).readPointer())) {
      res.all.push({ itemId: r.key, unitIds: _intListOf(r.val) });
    }
    for (const it of res.all) if (it.itemId === res.itemId) res.cands = it.unitIds;
    if (!res.cands.length && res.all.length === 1) res.cands = res.all[0].unitIds;
    try { for (const r of enumDict(ltd.add(0x1A0).readPointer())) res.viewKeys.push(r.key); } catch (e) {}
    if (!res.cands.length) {
      res.err = "候选表为空（itemId=" + res.itemId + "，表里 " + res.all.length
                + " 项）—— 以 labCharaGrid 逐格读到的 unitId 为准";
    }
  } catch (e) { res.err = "读取异常: " + e; }
  return res;
}

// ── 选角色页的「格子」：位置 + 每格是谁 + 整个图标区的"视觉指纹"（★走 UI 树）──
// 实测页面结构（节点名，2026-10-10；括号=实机看到的样子）：
//   PartsSelectLabyrinthCharaIconArray(Clone)          ← 每个内容对象一屏（8 格/行）
//     └ ButtonObj                                      ← 每格一个（有屏幕坐标）★位置就是它
//         ├ UnitTexture / UnitName                     ← 与 UnitIcon（+0x50 statusName/+0x48 name/+0x60 statusValue）同构
//         ├ StatusName(off) / StatusIcon(off) / StatusValue(off) / TopLeftSprite(off) / OverBottom
//         └ MySelectIcon（active）                     ← ★实测 = **收藏**，与"已选"无关（用户 2026-10-10 指正）
// ★"已选"由哪个节点表示**还没确认** → 不猜：算**整个图标区子树**的指纹（名字+active），
//   点一格它必变 → 重打印带出"哪个节点从 (off) 亮起来" → 就此认出真标记。
// 组件（每格的 UnitIcon / 文字 label）靠 _typeOf 两步 + GetComponentInChildren 取；
//   取不到时把"试过哪些类、拿到什么指针"一并回传（静默失败最费时间，2026-10-10 教训）。
const ICON_CLASSES = ["UnitIcon", "IUnitIcon", "UnitIconBase"];   // 逐格取图标组件时按序试
const LABEL_CLASSES = ["CustomUILabel", "UILabel", "CustomUIText", "Text"];

// ── 指纹的"抖动滤除"：UI 里有些节点在动画中反复 on/off（实测 2026-10-11：连续两次指纹翻转、
//    长度不变）→ 会把指纹噪声化。按"名字@坐标"记翻转历史，**1.5 秒内翻 ≥3 次**才算动画抖动。
//   ★不用"翻一次就算"：本页人工点选也翻转，若把点选也滤掉就永远看不出选中（当天踩过）。
let g_csPrevAct = {}, g_csFlipHist = {};
const CS_FLAP_WIN_MS = 1500, CS_FLAP_MIN = 3;
function _csFlap(key, act) {
  if (key === undefined) return false;
  const now = Date.now();
  const p = g_csPrevAct[key];
  g_csPrevAct[key] = act;
  if (p === undefined || p === act) return false;              // 没变 → 不是抖动
  const h = (g_csFlipHist[key] || []).filter(function (t) { return now - t < CS_FLAP_WIN_MS; });
  h.push(now); g_csFlipHist[key] = h;
  return h.length >= CS_FLAP_MIN;
}
function _csHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

let g_csGridCache = null, g_csGridAt = 0;
const CS_GRID_TTL_MS = 1000;                                  // ★整树遍历 ~2s：缓存 1 秒，别每轮都扫
let g_csLabelPtrs = {};                                       // 两个标签的组件指针（缓存：以后每轮只读它们）

// ★只读"已选/可选"两个标签（~1ms）：整树遍历≈2s，不能每轮都干（实机每轮 2.2s → 点了要等一大拍）。
//   指针来自上一次整树遍历；取不到/读失败就 stale=true，让 Python 退回整树遍历。
function labCharaLabelText() {
  const out = { jsBuild: JS_BUILD, labels: {}, ptr: null, stale: false, err: null };
  try {
    const ks = Object.keys(g_csLabelPtrs);
    if (!ks.length) { out.stale = true; return out; }
    const main = g_csLabelPtrs["SelectableNumLabel"] || g_csLabelPtrs[ks[0]];
    out.ptr = main ? String(main) : null;      // ★标签对象地址：变了 = 页面被重建 → 要重扫整树
    for (const nm of ks) {
      try {
        const t = _str1(_inv(g_csLabelPtrs[nm], "get_text"));
        if (!t || t === "?") out.stale = true;
        out.labels[nm] = t;
      } catch (e) { out.stale = true; out.err = String(e); }
    }
  } catch (e) { out.stale = true; out.err = String(e); }
  return out;
}

function labCharaGrid(force) {
  if (!force && g_csGridCache && (Date.now() - g_csGridAt) < CS_GRID_TTL_MS) return g_csGridCache;
  const res = { jsBuild: JS_BUILD, cells: [], labels: {}, labelProbe: [], iconProbe: [],
                decide: null, arrays: 0, n: 0, fav: 0, selN: null, flap: 0,
                plate: [], plateKids: [], plateDump: [], arrKids: [], marks: [],
                visSig: "", arrVis: [], err: null };
  let arr = -1, cur = null, cellD = -1, arrD = -1, av = "";   // ★放 try 外：收尾还要用
  let plateD = -1, plateVis = "";                             // 预览区深度 / 子树亮灭指纹
  const plateSeen = {};                                       // 预览里去重（同一个图标只记一次）
  const mkSeen = {};                                          // "标记类"节点去重
  const arrNames = {};                                        // 图标区出现过的节点名（集合）
  try {
    const kIcon = findClass("UnitIcon");
    const env = _camEnv();                                    // 坐标只在需要时算（全树算坐标≈2000 次调用）
    _rawWalk(function (nd) {
      const nm = nd.name;
      const act = (nd.active === true);
      const key = nm + "@" + nd.x + "," + nd.y;                   // 节点稳定标识（名字+坐标）
      if (nm.indexOf("PartsSelectLabyrinthCharaIconArray") >= 0) { // 新的一屏
        if (arrD >= 0) res.arrVis.push(av);
        arr++; res.arrays = arr + 1; arrD = nd.d; av = "";
        return;
      }
      const fl = _csFlap(key, act);                               // 抖动节点 → 不进指纹
      if (fl) res.flap++;
      // ★"标记类"节点全树清单（选中角标就在这类里）：名字带 select/num/order/check/mark/badge/pick
      //   点一下 → 哪个节点从 (off) 变亮 = 认出来了（差分在图标/LTD 上都没变化时用这条）
      if (/select|num|order|check|mark|badge|pick/i.test(nm)) {
        const k = nm + "@" + nd.x + "," + nd.y;
        if (!mkSeen[k] && res.marks.length < 40) {
          mkSeen[k] = 1;
          const mxy = _ndXY({ tr: nd.tr }, env) || {};
          res.marks.push({ name: nm, active: act, d: nd.d, x: mxy.x, y: mxy.y });
        }
      }
      if (arrD >= 0 && nd.d > arrD) {
        arrNames[nm] = 1;                                         // 名字集合：有"新节点出现"就能发现
        if (!fl) av += (av ? "," : "") + nm + (act ? "+" : "-");
        if (nd.d === arrD + 1 && res.arrKids.indexOf(nm) < 0 && res.arrKids.length < 24) {
          res.arrKids.push(nm);                                   // 图标数组的直接子（应是 UnitIcon(Clone)）
        }
      }
      // 顶部"已选预览"（UnitSelectPlate）：里面每个 UnitIcon 就是**已选**的角色，顺序=点击顺序。
      // ★这是"哪几格已选"最干净的来源（0 个 = 一个都没选，实测与 0/3 一致）
      if (nm === "UnitSelectPlate") { plateD = nd.d; return; }
      if (plateD >= 0 && nd.d <= plateD) plateD = -1;         // 出了预览子树就收工（别把后面的节点也算进来）
      if (plateD >= 0 && nd.d > plateD && nd.d <= plateD + 8) {      // 实测层级较深（PartyEditPlate→…→UnitIcon）
        if (nd.d <= plateD + 8 && res.plateKids.length < 40) res.plateKids.push(nm + "@" + (nd.d - plateD));
        // ★预览区整棵子树的亮灭也进指纹：选中若在这里画（队伍编成式的"上排 3 个"），点一下必然变
        if (!fl) plateVis += (plateVis ? "," : "") + nm + (act ? "+" : "-");
        if (act && res.plateDump.length < 30) res.plateDump.push({ name: nm, d: nd.d - plateD });
        try {
          const g = _inv(nd.tr, "get_gameObject");
          // ★只取自身：上一次用"退子树第一"把整张候选表都捞进来了（2026-10-11 踩过）
          const ic = _compSelf(g, kIcon);
          if (ic && !ic.isNull() && !plateSeen[String(ic)] && res.plate.length < 12) {
            plateSeen[String(ic)] = 1;
            const r = partyUnitIdOfIcon(ic);
            if (r.unitId > 0) res.plate.push({ unitId: r.unitId, cls: r.cls, ptr: String(ic) });
          }
        } catch (e) {}
      }
      if (nm === "ButtonObj") {
        let go = null, pGo = null;

        try { go = _inv(nd.tr, "get_gameObject"); } catch (e) {}
        try { const p = _inv(nd.tr, "get_parent"); if (!p.isNull()) pGo = _inv(p, "get_gameObject"); } catch (e) {}
        const xy = _ndXY({ tr: nd.tr }, env) || {};
        cur = { arr: arr, x: (xy.x == null ? null : xy.x), y: (xy.y == null ? null : xy.y),
                unitId: null, iconCls: null, iconPtr: null, iconOn: null, parent: null,
                sel: null, selTry: null, fav: false, favProp: null, h: null, kids: [], vis: "" };
        cellD = nd.d;
        try { if (pGo && !pGo.isNull()) cur.parent = _str(_inv(pGo, "get_name")); } catch (e) {}
        // ★dump.cs：UnitIcon（1337）= cell 的脚本，但它挂在 **ButtonObj 的父**上
        //   （UnitIcon.curUIButton(+0x100) 才是 ButtonObj）→ 自己找不到就找父。
        for (const pair of [["parent", pGo], ["self", go]]) {
          if (cur.iconPtr || !pair[1] || pair[1].isNull()) continue;
          try {
            // 先只取自身；自身没有才退"子树里第一个" —— 实测格子的 UnitIcon 在其子树内，
            // 且**逐格 ucht 读出不同 unitId**（cs9/cs10 验证过），所以这条退路是对的；
            // 之前把 InChildren 完全去掉 → 15 格全空（2026-10-11 踩过）。
            let ic = _compSelf(pair[1], kIcon);
            if (!ic || ic.isNull()) ic = _compInChildren(pair[1], kIcon);
            if (!ic || ic.isNull()) continue;
            cur.iconOn = pair[0]; cur.iconPtr = String(ic);
            try {
              const r = partyUnitIdOfIcon(ic);                     // UnitIcon.unitId @ +0x118
              cur.iconCls = r.cls;
              if (r.unitId > 0) cur.unitId = r.unitId;
            } catch (e) { cur.iconErr = String(e); }
            try {                                                 // 权威"已选"：UnitIcon.IsCheck（virtual 属性）
              const b = _inv(ic, "get_IsCheck");
              if (b && !b.isNull()) cur.sel = !!b.add(0x10).readS32();
            } catch (e) {}
            try {                                                 // 权威"收藏"：IsActiveMySelectIcon
              const b2 = _inv(ic, "get_IsActiveMySelectIcon");
              if (b2 && !b2.isNull()) cur.favProp = !!b2.add(0x10).readS32();
            } catch (e) {}
            // ★选中勾：UnitIcon.checkIcon(+0x88, UISprite, protected)。实测节点 active 恒 off
            //   —— NGUI 惯例是"节点常亮、用 sprite 的 enabled/alpha 显隐"，所以必须读组件而不是节点。
            const ck = ic.add(0x88).readPointer();
            if (ptrOk(ck)) {
              cur.check = {};
              try { const b = _inv(ck, "get_enabled"); if (b && !b.isNull()) cur.check.en = !!b.add(0x10).readS32(); } catch (e) {}
              try { const f = _inv(ck, "get_alpha"); if (f && !f.isNull()) cur.check.al = Math.round(f.add(0x10).readFloat() * 100) / 100; } catch (e) {}
              // ★NGUI 换图 = 切"选中"最常见手法：直接把图名读出来（实测 en/alpha 恒 1，只有图名会变）
              try { cur.check.sn = _str1(_inv(ck, "get_spriteName")); } catch (e) {}
            }
            const ms = ic.add(0x98).readPointer();                // 收藏：UnitIcon.mySelectIcon(+0x98)
            if (ptrOk(ms)) {
              cur.favIcon = {};
              try { const b = _inv(ms, "get_enabled"); if (b && !b.isNull()) cur.favIcon.en = !!b.add(0x10).readS32(); } catch (e) {}
              try { const f = _inv(ms, "get_alpha"); if (f && !f.isNull()) cur.favIcon.al = Math.round(f.add(0x10).readFloat() * 100) / 100; } catch (e) {}
              try { cur.favIcon.sn = _str1(_inv(ms, "get_spriteName")); } catch (e) {}
            }
            if (cur.check && cur.check.sn) cur.vis += ",ck:" + cur.check.sn;   // 图名进指纹 → 点选必变
            if (cur.favIcon && cur.favIcon.sn) cur.vis += ",fv:" + cur.favIcon.sn;
            if (cur.check) cur.sel = !!cur.check.en;              // 有 checkIcon 就以它为准
            cur.selTry = {};                                      // 可疑"已选"属性逐个试（哪个存在、值是多少）
            for (const gn of ["get_IsCheck", "get_IsSelect", "get_IsSelected", "get_IsChoose"]) {
              try {
                const bg = _inv(ic, gn);
                if (bg && !bg.isNull()) cur.selTry[gn.slice(4)] = !!bg.add(0x10).readS32();
              } catch (e) {}
            }
          } catch (e) { cur.iconErr = String(e); }
        }
        // 【体检】只对第一格做：父名 / 数组直接子名 / 各类试取 —— 每步单独兜住
        if (res.cells.length === 0) {
          res.iconProbe.push({ step: "parent", parent: cur.parent,
                               comp: (go && !go.isNull()) ? "self-go-ok" : null });
          for (const cn of ICON_CLASSES) {
            for (const pair of [["self", go], ["parent", pGo]]) {
              if (!pair[1] || pair[1].isNull()) continue;
              const o = { cls: cn + "@" + pair[0], klass: null, comp: null, err: null };
              try {
                const kk = findClass(cn);
                o.klass = kk ? String(kk) : null;
                if (kk && !kk.isNull()) {
                  const cp = _compSelf(pair[1], kk);
                  o.comp = (cp && !cp.isNull()) ? String(cp) : null;
                }
              } catch (e) { o.err = String(e); }
              res.iconProbe.push(o);
            }
          }
        }
        res.cells.push(cur);
        return;
      }
      if (cur && nd.d > cellD - 1) {                        // ★含 ButtonObj 的**兄弟**：选中角标挂在
        if (nm === "MySelectIcon" && act) cur.fav = true;   //   UnitIcon 根下、浮在格子右上；只统计 ButtonObj 的
        if (cur.kids.length < 40) cur.kids.push({ name: nm, active: act, flap: fl });   // 后代永远看不到它
        if (!fl) cur.vis += (cur.vis ? "," : "") + nm + (act ? "+" : "-");
        return;
      }
      if (nm.indexOf("SelectMemberNum") >= 0 || nm.indexOf("SelectableNumLabel") >= 0) {
        let go = null;
        try { go = _inv(nd.tr, "get_gameObject"); } catch (e) {
          res.labelProbe.push({ node: nm, step: "get_gameObject", err: String(e) });
        }
        if (go && !go.isNull()) {
          for (const cn of LABEL_CLASSES) {               // 逐个试 label 类（每个都留证据）
            const o = { node: nm, cls: cn, klass: null, comp: null, text: null, err: null };
            let cp = null;
            try {
              const kk = findClass(cn);
              o.klass = kk ? String(kk) : null;
              if (kk && !kk.isNull()) {
                cp = _compInChildren(go, kk);
                o.comp = (cp && !cp.isNull()) ? String(cp) : null;
                if (cp && !cp.isNull()) o.text = _str1(_inv(cp, "get_text"));
              }
            } catch (e) { o.err = String(e); }
            res.labelProbe.push(o);
            if (o.text && o.text !== "?") {
              res.labels[nm] = o.text;
              res.labels[nm + "Ptr"] = o.comp;    // ★标签组件地址：把 hook 抓到的 set_text 事件对上是哪个标签
              if (cp && !cp.isNull()) g_csLabelPtrs[nm] = cp;   // 缓存：以后每轮只读这两个标签
              break;
            }
          }
        }
        return;
      }
      if (nm === "DecideButton") {
        const dxy = _ndXY({ tr: nd.tr }, env) || {};
        res.decide = { x: dxy.x, y: dxy.y };
      }
    }, false);
  } catch (e) { res.err = "读取异常: " + e; }
  if (arrD >= 0) res.arrVis.push(av);                   // 收最后一屏
  res.n = res.cells.length;
  res.fav = res.cells.filter(function (c) { return c.fav; }).length;
  res.selN = res.cells.filter(function (c) { return c.sel === true; }).length;   // IsCheck==true 的格数
  let s = Object.keys(arrNames).sort().join(",") + "|";  // 名字集合：有新节点出现就能发现；不受 active 抖动
  for (const c of res.cells) s += c.vis + "|";           // 各格后代（已滤抖动）+ 文字 + 按钮
  s += JSON.stringify(res.labels) + "|" + JSON.stringify(res.decide);
  // ★"标记类"节点的亮灭也进指纹：选中角标就在这类里 → 点一下必然触发重打印
  s += JSON.stringify(res.marks.map(function (m) { return m.name + (m.active ? "+" : "-"); })) + "|";
  s += plateVis + "|";                                   // 预览区子树（点选若在这里画，指纹必变）
  for (const c of res.cells) c.h = _csHash(c.vis);       // 每格一个短指纹（点哪个、哪个变）
  res.visSig = _csHash(s) + ":" + s.length;
  if (!res.err) { g_csGridCache = res; g_csGridAt = Date.now(); }   // 缓存（整树遍历很贵）
  return res;
}

// ── ★差分扫描：把每格图标对象的原始字段前后对比，机械地找出"点选后被改的字段" ──
// 为什么走这条：IsCheck 恒 false、checkIcon 恒 en=true、UnitSelectPlate 子树含候选列表（三条路都废，
// 2026-10-11）→ 不再猜语义，直接看**点选后哪个偏移跳变**。Python 每约 1 秒调一次并自己 diff。
const ICON_RAW_FROM = 0x10, ICON_RAW_TO = 0x160, ICON_RAW_STEP = 4;
function labIconRaw() {
  const g = g_csGridCache;
  const out = { from: ICON_RAW_FROM, step: ICON_RAW_STEP, cells: [], err: null };
  if (!g || !g.cells || !g.cells.length) { out.err = "还没有格子缓存（先让 labCharaGrid 跑一次）"; return out; }
  try {
    for (let i = 0; i < g.cells.length; i++) {
      const c = g.cells[i];
      if (!c || !c.iconPtr) continue;
      const o = ptr(c.iconPtr);
      const w = [];
      for (let off = ICON_RAW_FROM; off <= ICON_RAW_TO; off += ICON_RAW_STEP) {
        let v = null;
        try { v = o.add(off).readS32(); } catch (e) { v = null; }
        w.push(v);
      }
      out.cells.push({ i: i, unitId: c.unitId, ptr: c.iconPtr, words: w });
    }
    try {                                              // ①' 顺带差分 LabyrinthTempData 本体
      const ltd = (g_lab && !g_lab.isNull()) ? g_lab : findLab();
      if (ltd && !ltd.isNull()) {
        const w2 = [];
        for (let off = 0x10; off <= 0x1B0; off += ICON_RAW_STEP) {
          let v = null;
          try { v = ltd.add(off).readS32(); } catch (e) { v = null; }
          w2.push(v);
        }
        out.ltd = { ptr: String(ltd), from: 0x10, words: w2 };
      }
    } catch (e) {}
    try {                                              // ③' ★"真零件"内部的列表/字典**内容**也差分
      //   对象本身不变（同址）→ 只差分对象字段是不够的；选中的 unitId 就存在这些容器里
      const ta = g_csPageObjs["PartsDialogLabyrinthTicketAcquireCharacter"];
      if (ta && !ta.isNull()) {
        // ★定案后只留这两条（其余诊断已撤掉）：
        //   +0xE8 = **已选（按点击顺序）** ／ +0x100 = 候选池（显示顺序）—— 点一下看"新增/移除"即可核对
        const d = [];
        try { d.push({ name: "acquireIdList(+0xE8) 已选", words: _intListOf(ta.add(0xE8).readPointer()) }); } catch (e) {}
        try { d.push({ name: "sortedUnitIdList(+0x100) 候选", words: _intListOf(ta.add(0x100).readPointer()) }); } catch (e) {}
        out.drill = d;
      }
    } catch (e) {}
    try {                                              // ③ 页面零件对象（从标签往上找到的）也一起差分
      for (const cn of Object.keys(g_csPageObjs)) {
        const o = g_csPageObjs[cn];
        if (!o || o.isNull()) continue;
        const w3 = [];
        for (let off = 0x10; off <= 0x1A0; off += ICON_RAW_STEP) {
          let v = null;
          try { v = o.add(off).readS32(); } catch (e) { v = null; }
          w3.push(v);
        }
        (out.page = out.page || []).push({ cls: cn, ptr: String(o), from: 0x10, words: w3 });
      }
    } catch (e) {}
  } catch (e) { out.err = "读取异常: " + e; }
  return out;
}

// GameObject[] / Component[] 这类**托管数组**：长度在 +0x18，元素从 +0x20 起每 8 字节一个指针
// （与 enumDict 里读 _entries 数组的约定一致）
function _objArrayOf(arrPtr, maxN) {
  const out = [];
  try {
    if (!ptrOk(arrPtr)) return out;
    const n = arrPtr.add(0x18).readS32();
    const lim = Math.min(Math.max(n | 0, 0), maxN || 64);
    for (let i = 0; i < lim; i++) {
      const p = arrPtr.add(0x20 + i * 8).readPointer();
      out.push(ptrOk(p) ? { ptr: String(p), cls: klassNameOf(p) } : null);
    }
  } catch (e) {}
  return out;
}

// ── ★把"已选/可选"标签往上每层 GameObject 的**组件全列出来**（2026-10-11 加）──
// 为什么：节点名已经证明是 PartsDialogLabyrinthTicketAcquireCharacter(Clone)，
//   但按类名 GetComponent 取不到 → 不再猜类名，直接问这个 GameObject："你身上有哪些组件？"
function labGoComps(deep) {
  const res = { layers: [], mbType: null, api: null, err: null };
  try {
    const lp = g_csLabelPtrs["SelectableNumLabel"] || g_csLabelPtrs["SelectMemberNum"];
    if (!lp) { res.err = "还没定位到标签（要等一次整树遍历）"; return res; }
    let mbT = ptr(0);
    try {
      const k = findClass("MonoBehaviour");
      res.mbType = k ? String(k) : null;
      mbT = _typeOf(k);
    } catch (e) {}
    let tr = _inv(lp, "get_transform");
    for (let i = 0; i < (deep || 8) && tr && !tr.isNull(); i++) {
      let go = null;
      try { go = _inv(tr, "get_gameObject"); } catch (e) {}
      if (!go || go.isNull()) break;
      const row = { i: i, name: _str(_inv(go, "get_name")), comps: [], err: null };
      if (mbT && !mbT.isNull()) {
        try {
          const arr = _inv1o(go, "GetComponents", mbT);       // GameObject.GetComponents(Type)
          res.api = "GetComponents(MonoBehaviour)";
          for (const c of _objArrayOf(arr, 32)) {
            if (c && c.cls && c.cls !== "?" && c.cls !== "no-class") row.comps.push(c.cls);
          }
        } catch (e) { row.err = String(e); }
      }
      res.layers.push(row);
      try { tr = _inv(tr, "get_parent"); } catch (e) { break; }
    }
  } catch (e) { res.err = String(e); }
  return res;
}

// ── ★找"真元素"：从"已选/可选"标签**往上爬父链**，把页面零件对象抓出来（2026-10-11 加）──
// 为什么这么干：整树遍历只拿到节点名，而"存已选集合"的控制器对象挂在某个父节点上；
//   从根往下 GetComponentInChildren 在 DialogArea 子树里全是空（实测）→ 那就**反过来**从标签往上 GetComponent。
//   拿到对象后打"指针槽类名"快照，并纳入 labIconRaw 的差分 → 点一下就知道**哪个偏移在跳**。
let g_csPageObjs = {};
// ★2026-10-11 实机定案：真页面零件就是 **PartsDialogLabyrinthTicketAcquireCharacter**
//   （父链证据：SelectableNumLabel ← common_line_text ← SelectMemberNum ←
//     PartsDialogLabyrinthTicketAcquireCharacter(Clone) ← PartsParent ← Main ← DialogCommonFullSize ← DialogArea）
//   ★别再用 PartsDialogLabyrinthSelectableChara 找实例：堆扫描出来的全是"别的对象存着这个类指针的字段槽"。
const CS_PAGE_CLASSES = ["PartsDialogLabyrinthTicketAcquireCharacter",
                         "PartsDialogLabyrinthSelectableChara",
                         "PartsLabyrinthSelectableCharaScrollController",
                         "PartsSelectLabyrinthCharaIconArray",
                         "PartsDialogAbstract", "LabyrinthPanelData"];
function labPageProbe(deep, extra) {
  const res = { layers: [], hits: [], fields: [], tried: 0, err: null };
  try {
    const lp = g_csLabelPtrs["SelectableNumLabel"] || g_csLabelPtrs["SelectMemberNum"];
    if (!lp) { res.err = "还没定位到标签（要等一次整树遍历）"; return res; }
    const clsList = CS_PAGE_CLASSES.slice();
    for (const cn of (extra || [])) if (cn && clsList.indexOf(cn) < 0) clsList.push(cn);
    res.tried = clsList.length;
    let tr = _inv(lp, "get_transform");
    for (let i = 0; i < (deep || 8) && tr && !tr.isNull(); i++) {
      let go = null;
      try { go = _inv(tr, "get_gameObject"); } catch (e) {}
      if (!go || go.isNull()) break;
      const nm = _str(_inv(go, "get_name"));
      const row = { i: i, name: nm, comps: [] };
      for (const cn of clsList) {
        let c = null;
        try {
          const k = findClass(cn);
          if (!k || k.isNull()) continue;
          const t = _typeOf(k);
          if (!t || t.isNull()) continue;
          // ★这个构建的 GameObject **没有** GetComponent(Type)（dump.cs 已确认）→ 主用 GetComponentInChildren
          c = _inv2oi(go, "GetComponentInChildren", t, 1);        // includeInactive=true
          if (!c || c.isNull()) c = _inv1o(go, "GetComponentInChildren", t);
          if (!c || c.isNull()) c = _inv1o(go, "GetComponent", t); // 有的话也试一下
        } catch (e) { continue; }
        if (c && !c.isNull()) {
          row.comps.push(cn);
          res.hits.push({ depth: i, node: nm, cls: cn, ptr: String(c) });
          g_csPageObjs[cn] = c;
        }
      }
      res.layers.push(row);
      try { tr = _inv(tr, "get_parent"); } catch (e) { break; }
    }
    for (const cn of Object.keys(g_csPageObjs)) {
      const o = g_csPageObjs[cn];
      if (!o || o.isNull()) continue;
      const f = { cls: cn, ptr: String(o), ptrSlots: [] };
      for (let off = 0x10; off <= 0x1A0; off += 4) {     // 槽里"像对象"的（类名可读）列出来
        try {
          const p = o.add(off).readPointer();
          const kn = ptrOk(p) ? klassNameOf(p) : "";
          if (kn && kn !== "?" && kn !== "no-class" && kn !== "err") {
            f.ptrSlots.push("0x" + off.toString(16) + "=" + kn);
          }
        } catch (e) {}
      }
      res.fields.push(f);
    }
    // ★真页面零件 PartsDialogLabyrinthTicketAcquireCharacter 的字段（dump.cs 偏移早就核对过，只是一直没拿到真实例）
    //   +0x80 scrollController → +0x58 useUnitIconList ｜ +0x88 selectCharacterNumLabel（★自检：应等于我们读的那个标签）
    //   +0xE0 enterId  +0xE4 ticketId ｜ +0xE8 acquireIdList ｜ +0xF0 selectableNum
    //   +0x100 sortedUnitIdList ｜ +0x138 temporaryUnitParameterDictionary（**很可能=当前已选**）
    const ta = g_csPageObjs["PartsDialogLabyrinthTicketAcquireCharacter"];
    if (ta && !ta.isNull()) {
      const o = { ptr: String(ta), uiName: null, enterId: null, ticketId: null, selectableNum: null,
                  labelPtr: null, labelOk: null, acquire: [], sorted: [], tempKeys: [],
                  ctrlCls: null, ctrlIcons: null };
      try { o.uiName = _str(_inv(_inv(ta, "get_gameObject"), "get_name")); } catch (e) {}
      try { o.enterId = ta.add(0xE0).readS32(); } catch (e) {}
      try { o.ticketId = ta.add(0xE4).readS32(); } catch (e) {}
      try { o.selectableNum = ta.add(0xF0).readS32(); } catch (e) {}
      try {
        const l = ta.add(0x88).readPointer();
        o.labelPtr = ptrOk(l) ? String(l) : null;
        const cur = g_csLabelPtrs["SelectableNumLabel"];
        o.labelOk = (ptrOk(l) && cur) ? (String(l) === String(cur)) : null;
      } catch (e) {}
      try { o.acquire = _intListOf(ta.add(0xE8).readPointer()); } catch (e) {}
      try { o.sorted = _intListOf(ta.add(0x100).readPointer()); } catch (e) {}
      try { for (const r of enumDict(ta.add(0x138).readPointer())) o.tempKeys.push(r.key); } catch (e) {}
      try {
        const c = ta.add(0x80).readPointer();
        if (ptrOk(c)) {
          o.ctrlCls = klassNameOf(c);
          const l = c.add(0x58).readPointer();
          o.ctrlIcons = ptrOk(l) ? listCount(l) : -1;
        }
      } catch (e) {}
      res.ta = o;
    }
  } catch (e) { res.err = String(e); }
  return res;
}

// ── ★选角色页"定案版"读取（2026-10-11 实机确认）──
// 真零件：PartsDialogLabyrinthTicketAcquireCharacter（父链深 3，节点名同）
//   +0xE8  acquireIdList(List<int>)   ← **已选，按点击顺序**（实机与画面逐一对应 ✓）
//   +0xF0  selectableNum(int)         ← 能选几个（3）
//   +0x100 sortedUnitIdList(List<int>)← 候选池，**显示顺序**（权威，不受滚动影响）
//   +0x88  selectCharacterNumLabel    ← "已选/可选"标签（自检用：应等于屏上那个）
// 定位：缓存 TA 组件（整树遍历时顺带拿到）；缓存空了才从标签往上找一次（1 秒最多一次）
let g_csCharaPage = null, g_csCharaPageAt = 0;
const CS_CHARA_CLS = "PartsDialogLabyrinthTicketAcquireCharacter";   // 实测确认（父链深 3 的节点同名）
// ★精准定位：从 DialogArea 的子树 GetComponentInChildren(类, includeInactive=true) 直接拿
//   （不再整树遍历、不再堆扫描；类名/节点名都是 2026-10-11 实机确认过的）
let g_csCharaMiss = 0;
function labCharaPageFind() {
  const out = { ok: false, ptr: null, node: null, err: null };
  try {
    const k = findClass(CS_CHARA_CLS);
    if (!k || k.isNull()) { out.err = "没有这个类：" + CS_CHARA_CLS; return out; }
    const t = _typeOf(k);
    if (!t || t.isNull()) { out.err = "取 System.Type 失败"; return out; }
    if (!g_dialogArea || g_dialogArea.isNull() || !_dialogAreaOk(g_dialogArea)) {
      g_dialogArea = _findDialogAreaTr();
    }
    if (!g_dialogArea || g_dialogArea.isNull()) { out.err = "没找到 DialogArea"; return out; }
    let cc = 0;
    try { const r = _inv(g_dialogArea, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
    for (let i = cc - 1; i >= 0; i--) {              // 倒序：后加的在上层
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (ch.isNull()) continue;
      const go = _inv(ch, "get_gameObject");
      if (go.isNull()) continue;
      let c = null;
      try { c = _inv2oi(go, "GetComponentInChildren", t, 1); } catch (e) {}      // includeInactive=true
      if (!c || c.isNull()) { try { c = _inv1o(go, "GetComponentInChildren", t); } catch (e) {} }
      if (c && !c.isNull()) {
        out.ok = true; out.ptr = String(c);
        try { out.node = _str(_inv(_inv(c, "get_transform"), "get_name")); } catch (e) {}
        g_csCharaPage = c;
        return out;
      }
    }
    out.err = "DialogArea 子树里没有 " + CS_CHARA_CLS;
  } catch (e) { out.err = String(e); }
  return out;
}
// DialogArea 校验（复用它，避免把别的节点当家）
function _dialogAreaOk(tr) {
  try { return _str(_inv(_inv(tr, "get_gameObject"), "get_name")) === "DialogArea"; } catch (e) { return false; }
}

// ★★2026-11-20（用户）：**开局选角色页直调**（不用翻页版）
//   页面 = PartsDialogLabyrinthTicketAcquireCharacter
//     选/取消一张卡 → `onClickUnitIconCallback(IUnitIcon)`（private，RVA 0x326F770）
//     「去邀请」      → `onClickDecideButton()`（private，RVA 0x32705A8）
//   与编组页同一套 `runtime_invoke` 形态；区别只是 target 换成页面对象本身、方法名不同。

/** 取活的页面零件（与 labCharaPageQuick 同一套缓存校验，避免读到上一局的残留指针）。 */
function _charaPageLive() {
  let ta = g_csCharaPage;
  if (ta && !ta.isNull()) {
    let sn = -1, nm = null;
    try { sn = ta.add(0xF0).readS32(); } catch (e) {}
    try { nm = _str(_inv(_inv(ta, "get_transform"), "get_name")); } catch (e) {}
    if (!(sn >= 1 && sn <= 30) || !nm || nm.indexOf(CS_CHARA_CLS) !== 0) { ta = null; g_csCharaPage = null; }
  }
  if (!ta || ta.isNull()) {
    const f = labCharaPageFind();
    if (!f || !f.ok) return { err: (f && f.err) || "没找到页面零件" };
    ta = g_csCharaPage;
  }
  if (!ta || ta.isNull()) return { err: "页面零件为空" };
  return { ta: ta };
}

/** 在当前**窗口内**（useUnitIconList，一屏 8 个）按 uid 找 IUnitIcon。 */
function _charaIconByUid(ta, uid) {
  const c = ta.add(0x80).readPointer();                 // scrollController
  if (!ptrOk(c)) return null;
  const lst = c.add(0x58).readPointer();                // useUnitIconList
  if (!ptrOk(lst)) return null;
  const n = listCount(lst);
  const items = lst.add(0x10).readPointer();
  if (!ptrOk(items)) return null;
  for (let i = 0; i < n && i < 64; i++) {
    const ic = items.add(0x20 + i * 8).readPointer();
    if (!ptrOk(ic)) continue;
    let u = 0;
    try { u = partyUnitIdOfIcon(ic).unitId; } catch (e) { continue; }
    if (u === uid) return ic;
  }
  return null;
}

/** 一发的实际执行（必须在游戏线程）。kind='pick'(uid) / 'decide'。 */
function _charaPressNow(kind, uid) {
  const out = { ok: false, kind: kind, uid: uid, via: null, ex: null, err: null, picked: null };
  const f = _charaPageLive();
  if (f.err) { out.err = f.err; return out; }
  const ta = f.ta;
  try { out.picked = _intListOf(ta.add(0xE8).readPointer()); } catch (e) {}
  try {
    const kls = g_il2cpp.object_get_class(ta);
    if (kind === "decide") {
      // 先探活：isEnableDecideButton() 为 false 说明"3 个还没选齐"，点了也白点
      let enabled = true;
      try {
        const en = _inv(ta, "isEnableDecideButton");
        if (en && !en.isNull()) enabled = (en.add(0x10).readU8() !== 0);
      } catch (e) {}
      if (!enabled) { out.err = "去邀请按钮未启用（没选齐）"; return out; }
      const m = _findMethodNP(kls, "onClickDecideButton", 0);
      if (!m) { out.err = "没找到 onClickDecideButton(0)"; return out; }
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      g_il2cpp.runtime_invoke(m, ta, ptr(0), ex);
      const exv = ex.readPointer();
      out.ex = String(exv); out.via = "onClickDecideButton";
      out.ok = exv.isNull();
      if (!out.ok) out.err = "调用抛异常";
      return out;
    }
    // pick
    const ic = _charaIconByUid(ta, uid);
    if (!ptrOk(ic)) { out.notInWindow = true; out.err = "卡片 " + uid + " 不在当前窗口内"; return out; }
    const m = _findMethodNP(kls, "onClickUnitIconCallback", 1);
    if (!m) { out.err = "没找到 onClickUnitIconCallback(1)"; return out; }
    const args = Memory.alloc(8); args.writePointer(ic);
    const ex2 = Memory.alloc(8); ex2.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(m, ta, args, ex2);
    const exv2 = ex2.readPointer();
    out.ex = String(exv2); out.via = "onClickUnitIconCallback";
    out.ok = exv2.isNull();
    if (!out.ok) out.err = "调用抛异常";
  } catch (e) { out.err = String(e); }
  return out;
}

// ★★cs155（2026-12-05 用户："应该准确识别初始选角色的页面"）：**正识别**这页 —— 只回 ok，不读任何列表/坐标。
//   判据：**最上层那个对话框**的子树里有没有 `PartsDialogLabyrinthTicketAcquireCharacter`（这页独有的零件）。
//   为什么不用"状态=1 且顶框不是 Selection/Failed"的减法：门票结果页、被报成 1 的失败页、战斗中压的框
//   都会被误认成这页；更糟的是它顶框是 `DialogCommonFullSize(Clone)`，名字像通用弹窗壳 ⇒
//   `topIsPopupShell` 判一次就又把 own-page 快路打回去 ⇒ 每轮白跑 `dialog()` 整树扫描
//   （实测 579ms + 558ms，一页白等 1.1s）。
//   只查**最上层那一个**框（一次 GetComponentInChildren，实测热态 5~6ms、首次 ~40ms 含类查找）
//   ⇒ 真弹窗压在上面时返回 false ⇒ 通用弹窗段照常处理，不会被这个判决吞掉。
function labCharaPageProbe() {
  const out = { jsBuild: JS_BUILD, ok: false, top: "", node: null, ms: 0, err: null };
  const t0 = Date.now();
  try {
    const k = findClass(CS_CHARA_CLS);
    if (!k || k.isNull()) {
      out.err = "no-class";
    } else {
      const t = _topDialogGo();
      if (!t) {
        out.err = "no-top-dialog";
      } else {
        out.top = _normWindowName(String(t.name || ""));
        const ty = _typeOf(k);
        if (!ty || ty.isNull()) {
          out.err = "no-type";
        } else {
          let c = null;
          try { c = _inv2oi(t.go, "GetComponentInChildren", ty, 1); } catch (e) {}   // includeInactive=true
          if (!c || c.isNull()) { try { c = _inv1o(t.go, "GetComponentInChildren", ty); } catch (e) {} }
          if (c && !c.isNull()) {
            out.ok = true;
            try { out.node = _str(_inv(_inv(c, "get_transform"), "get_name")); } catch (e) {}
          } else {
            out.err = "not-chara-page";
          }
        }
      }
    }
  } catch (e) { out.err = String(e); }
  out.ms = Date.now() - t0;
  return out;
}

function labCharaPageQuick() {
  const out = { jsBuild: JS_BUILD, ok: false, ta: null, node: null, cands: [], picked: [],
                selectableNum: null, label: null, cells: [], buttons: {}, friendCount: null, err: null };
  try {
    let ta = g_csCharaPage;
    // 缓存有效性：+0xF0 必须是 1..30（页面上限），否则视为失效重找
    // ★2026-10-31 补：**还要核对节点名**。上一局的面板被销毁后，旧指针偶尔仍能读出一个
    //   1..30 的数字 ⇒ 缓存被判"有效"⇒ 后面读 list 抛异常 ⇒ `out.ok` 永远停在 false，
    //   而且缓存不会自愈 ⇒ 上层白等 30s（13:52:37 那次就是这么卡死的）。
    if (ta && !ta.isNull()) {
      let sn = -1, nm = null;
      try { sn = ta.add(0xF0).readS32(); } catch (e) {}
      try { nm = _str(_inv(_inv(ta, "get_transform"), "get_name")); } catch (e) {}
      if (!(sn >= 1 && sn <= 30) || !nm || nm.indexOf(CS_CHARA_CLS) !== 0) {
        ta = null;
        g_csCharaPage = null;
      }
    }
    if (!ta || ta.isNull()) {
      if (Date.now() - g_csCharaPageAt < 500) { out.err = "页面零件未就绪"; return out; }   // 别每轮都重找
      g_csCharaPageAt = Date.now();
      const f = labCharaPageFind();
      if (!f.ok) { out.err = f.err || "没找到页面零件"; return out; }
      ta = g_csCharaPage;
    }
    out.ta = String(ta);
    try { out.node = _str(_inv(_inv(ta, "get_transform"), "get_name")); } catch (e) {}
    try { out.picked = _intListOf(ta.add(0xE8).readPointer()); } catch (e) {}          // ★已选（点击顺序）
    try { out.cands = _intListOf(ta.add(0x100).readPointer()); } catch (e) {}          // ★候选（显示顺序）
    try { out.selectableNum = ta.add(0xF0).readS32(); } catch (e) {}
    try { out.label = _str1(_inv(ta.add(0x88).readPointer(), "get_text")); } catch (e) {}
    const env = _camEnv();                       // 坐标换算环境（格子与按钮共用）
    try {                                                                             // 每格坐标（点击用）
      const c = ta.add(0x80).readPointer();                                            // scrollController
      const lst = ptrOk(c) ? c.add(0x58).readPointer() : ptr(0);                       // useUnitIconList
      const n = ptrOk(lst) ? listCount(lst) : 0;
      const items = ptrOk(lst) ? lst.add(0x10).readPointer() : ptr(0);
      for (let i = 0; i < n && i < 64; i++) {
        const ic = ptrOk(items) ? items.add(0x20 + i * 8).readPointer() : ptr(0);
        if (!ptrOk(ic)) continue;
        let uid = 0;
        try { uid = partyUnitIdOfIcon(ic).unitId; } catch (e) {}
        const it = { i: i, unitId: uid, x: null, y: null };
        if (env) {
          try { const ss = _screenOf(ic, env.cam, env.mW2S);
                if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); } } catch (e) {}
        }
        out.cells.push(it);
      }
    } catch (e) {}
    try {                              // ★四个按钮 + 两个计数标签（并**读出按钮文字**，靠文字核对而不是靠猜）
      //   +0x90 mapButton=左下「地图」｜+0x98 friendButton=左下「角色」｜+0xA0 relicButton=左下「迷宫遗物」
      //   +0xA8 decideButton=**右下「去邀请」**（本页"决定"文案就是它 —— 2026-10-11 实测 + 截图确认）
      const B = { map: 0x90, friend: 0x98, relic: 0xA0, decide: 0xA8 };
      const uk = findClass("CustomUILabel");
      for (const nm in B) {
        const b = ta.add(B[nm]).readPointer();
        if (!ptrOk(b)) continue;
        const it = { ptr: String(b), x: null, y: null, text: null };
        if (env) {
          try { const ss = _screenOf(b, env.cam, env.mW2S);
                if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); } } catch (e) {}
        }
        try {                                   // 按钮的说明文字（= 按钮上那行字）
          const go = _inv(b, "get_gameObject");
          if (ptrOk(go) && uk && !uk.isNull()) {
            const lab = _compInChildren(go, uk);
            if (lab && !lab.isNull()) it.text = _str1(_inv(lab, "get_text"));
          }
        } catch (e) {}
        out.buttons[nm] = it;
      }
      try { out.friendCount = _str1(_inv(ta.add(0xB0).readPointer(), "get_text")); } catch (e) {}
    } catch (e) {}
    out.ok = true;
  } catch (e) {
    out.err = String(e);
    // ★出错就丢掉缓存，下一轮重新找（否则坏指针会一直被当成"有效"，永久 ok=false）
    g_csCharaPage = null;
  }
  return out;
}

// ── ★抓"谁在更新计数标签"（2026-10-11 加）──
// 背景：为找"哪几格已选"已经排除了四条路 —— 节点显隐✗、图标字段差分✗、LTD 差分✗、sprite 图名✗。
// 换最直接的一招：**hook 计数标签的写入口**，抓调用栈。
//   你点一格 → 标签被 set_text('2/3'→'3/3') → 栈里就是"选中逻辑"所在方法；
//   把栈地址减去 libil2cpp 基址 = RVA → 拿 script.json（34 万个方法的 RVA→名字）反查 → 得到类名/方法名。
// 只记含 '数字/数字'（或"已选/选择"）的文本，避免 UILabel 刷屏。
let g_textHooked = null, g_textEv = [];
const TEXT_EV_MAX = 24;
function _btAddrs(ctx, n) {
  const out = [];
  try {
    const mod = Process.findModuleByName("libil2cpp.so");
    const bt = Thread.backtrace(ctx, Backtracer.ACCURATE) || [];
    for (const a of bt.slice(0, (n || 8) * 2)) {
      // ★只留 libil2cpp 内的地址：栈里常混进堆指针/其他 so
      //   （2026-10-11 实机见过某帧正好等于 SelectableNumLabel 的堆地址 → 那种帧查不到名字）
      if (!mod) { out.push({ a: String(a), off: null }); continue; }
      if (a.compare(mod.base) < 0 || a.compare(mod.base.add(mod.size)) >= 0) continue;
      out.push({ a: String(a), off: "0x" + a.sub(mod.base).toString(16) });
      if (out.length >= (n || 8)) break;
    }
  } catch (e) {}
  return out;
}
function labHookText() {
  if (g_textHooked) return g_textHooked;
  const out = { hooked: [], err: null, calls: 0, hits: 0 };
  try {
    const k = findClass("CustomUILabel");
    if (!k || k.isNull()) { out.err = "未找到类 CustomUILabel"; g_textHooked = out; return out; }
    const r = findMethodLike(k, "set_text");
    if (!r) { out.err = "未找到 CustomUILabel.set_text"; g_textHooked = out; return out; }
    const fp = methodPtr(r.m || r);
    if (!fp || fp.isNull()) { out.err = "set_text 指针为空"; g_textHooked = out; return out; }
    runOnGameThread(function () {
      Interceptor.attach(fp, {
        onEnter(a) {
          try {
            out.calls++;
            const self = (typeof safeArg === "function") ? safeArg(a, 0) : a[0];
            const sp = (typeof safeArg === "function") ? safeArg(a, 1) : a[1];
            let txt = null;
            try { if (sp && !sp.isNull()) txt = _str1(sp); } catch (e) {}
            if (!txt || !/\d\s*\/\s*\d|已选|选择/.test(txt)) return;
            out.hits++;
            if (g_textEv.length >= TEXT_EV_MAX) g_textEv.shift();
            // ★16 帧：实测调用链是 SetText ← 3 个未解析帧 ← RuntimeMethodInfo$$Invoke ← MethodBase$$Invoke
            //   ← **第 6 帧之后才是"谁发起了这次反射调用"**（上次只抓 6 帧，刚好在这之前截断）
            g_textEv.push({ ts: Date.now(), this: String(self), text: txt, bt: _btAddrs(this.context, 16) });
          } catch (e) {}
        }
      });
      out.hooked.push("CustomUILabel.set_text");
      console.log("[hook] 已挂 CustomUILabel.set_text —— 点一格，计数标签一更新就会记下调用栈");
    });
  } catch (e) { out.err = String(e); }
  g_textHooked = out;
  return out;
}
function labTextEvents() {
  let base = null;
  try { const m = Process.findModuleByName("libil2cpp.so"); if (m) base = String(m.base); } catch (e) {}
  return { base: base, n: g_textEv.length, ev: g_textEv.slice(-6) };
}

// ── ★直接问游戏：把"点击选中"时被调用的方法钩出来（2026-10-11 加）──
// 为什么不用反编译：dump.cs 只有签名、没有函数体（要看逻辑得 IDA/Ghidra）。而"哪一格被选"
// 我们猜了好几轮都不对（IsCheck 恒 false、checkIcon 恒 enabled=true）→ 改成**观测**：
//   · UISprite.set_spriteName(string)：NGUI 换图 = 切"选中/取消"最常见的手法（只记含
//     select/check/choice/fav 的图名，避免刷屏）
//   · UnitIcon 的 set_* 方法（含父类）：记 this + 参数，同一 (方法,对象,值) 只记一次
// 装好后你点一格 → 日志里出现"谁被设成了什么" → 顺藤摸瓜找到真正的字段。
let g_clickHooked = null;
function labHookClick() {
  if (g_clickHooked) return g_clickHooked;
  const out = { hooked: [], err: null, spriteCalls: 0, setterCalls: 0 };
  const arg = function (a, i) { try { return (typeof safeArg === "function") ? safeArg(a, i) : a[i]; } catch (e) { return null; } };
  try {
    runOnGameThread(function () {
      const seen = {};
      try {                                              // ① UISprite.set_spriteName(string)
        const sp = findClass("UISprite");
        const r = (sp && !sp.isNull()) ? findMethodLike(sp, "set_spriteName") : null;
        const fp = r ? methodPtr(r.m || r) : null;
        if (fp && !fp.isNull()) {
          Interceptor.attach(fp, {
            onEnter(a) {
              try {
                out.spriteCalls++;
                const nm = arg(a, 1);
                const s = (nm && !nm.isNull()) ? nm.readUtf8String() : "?";
                if (/select|check|choice|fav/i.test(s)) {
                  console.log("[hook] UISprite.set_spriteName this=" + arg(a, 0) + " → " + s);
                }
              } catch (e) {}
            }
          });
          out.hooked.push("UISprite.set_spriteName");
        }
      } catch (e) { out.err = "spriteName: " + e; }
      try {                                              // ② UnitIcon.set_*（含父类）
        const k = findClass("UnitIcon");
        let c = k, d = 0;
        while (c && !c.isNull() && d < 4) {
          const it = Memory.alloc(Process.pointerSize); it.writePointer(ptr(0));
          while (true) {
            const f = g_il2cpp.class_get_methods(c, it);
            if (f.isNull()) break;
            let nm = ""; try { nm = g_il2cpp.method_get_name(f).readUtf8String(); } catch (e) {}
            if (!/^set_/.test(nm) || seen[nm]) continue;
            const fp = methodPtr(f);
            if (!fp || fp.isNull()) continue;
            seen[nm] = 1;
            (function (name) {
              Interceptor.attach(fp, {
                onEnter(a) {
                  try {
                    out.setterCalls++;
                    const self = arg(a, 0), v = arg(a, 1);
                    const kk = name + "@" + self + "=" + v;
                    if (seen[kk]) return;
                    seen[kk] = 1;
                    console.log("[hook] UnitIcon." + name + " this=" + self + " arg=" + v);
                  } catch (e) {}
                }
              });
            })(nm);
            out.hooked.push("UnitIcon." + nm);
          }
          c = g_il2cpp.class_get_parent(c); d++;
        }
      } catch (e) { out.err = (out.err || "") + " unitIcon: " + e; }
      console.log("[hook] 已挂 " + out.hooked.length + " 个方法：" + out.hooked.join(", "));
    });
  } catch (e) { out.err = String(e); }
  g_clickHooked = out;
  return out;
}

// 扫不到时的"冷却"：别每轮都全堆扫描（实测一次 ~0.5-2s，会把主循环拖慢）
let g_csMissAt = 0;
const CS_MISS_COOLDOWN_MS = 5000;

function labCharaSelectSnapshot(diag) {
  const res = { jsBuild: JS_BUILD, pageTop: null, dlg: null, enterId: null, ticketId: null,
                selectableNum: null, acquire: [], sorted: [], info: [], tempKeys: [], label: null,
                buttons: {}, iconCount: null, icons: [], selCount: 0, err: null };
  try {
    return _labCharaSelectBody(diag, res);
  } catch (e) {                       // ★异常别再被吞掉：带回去给 Python 打出来
    res.err = "读取异常: " + e;
    return res;
  }
}

function _labCharaSelectBody(diag, res) {
  const _now = Date.now();
  if (!diag && g_csCache && (_now - g_csAt) < CS_TTL_MS) return g_csCache;
  try { res.pageTop = _topDialogName() || ""; } catch (e) {}
  res.clsName = "PartsDialogLabyrinthSelectableChara";
  const k = findClass("PartsDialogLabyrinthSelectableChara");
  if (!k || k.isNull()) { res.err = "未找到类 PartsDialogLabyrinthSelectableChara"; return res; }
  let d = diag ? ptr(0) : _instCacheGet("labCharaSel", "PartsDialogLabyrinthSelectableChara", _csValid);
  if (!d || d.isNull()) {
    const viaGo = _compInDialogs(k, diag ? (res.locate = {}) : null);   // ① 对话框子树里直取（最可靠，不扫堆）
    if (!viaGo || viaGo.isNull()) {
      if (!diag && (Date.now() - g_csMissAt) < CS_MISS_COOLDOWN_MS) {
        res.err = "本页没找到该零件（" + Math.round(CS_MISS_COOLDOWN_MS / 1000)
                  + " 秒内不再重扫，免得每轮拖慢主循环）";
        return res;
      }
      const good = _scanKlassValid(k, diag ? 12 : 8, _csValid);     // ② 兜底：堆扫描 + 严格校验
      if (diag) {
        // 诊断：再收一批"原始命中"（含字段槽）印出来比对
        // ★必须传"全收"的校验：_scanKlassValid 里 `if (!validate || !validate(addr)) continue`
        //   → 传 null 等于**全否**（上一版就栽在这，诊断表永远是 0）
        const raw = _scanKlassValid(k, 12, function () { return true; });
        res.diagInsts = raw.length;
        res.diagValid = good.length;
        res.probe = raw.map(function (x) { return _csProbe(x); });
      }
      if (!good.length) {
        g_csMissAt = Date.now();
        res.err = "没定位到「选角色页」实例（对话框子树里没有；堆扫描严格校验 0 个，原始命中 "
                  + (res.diagInsts == null ? "?" : res.diagInsts) + " 个）";
        return res;
      }
      d = good[0];
      res.how = "堆扫描";
    } else {
      d = viaGo;                                     // ★别忘了赋值（冒烟测试就是在这抓到漏掉的）
      res.how = "对话框子树 GetComponentInChildren";
    }
  }
  _instCachePut("labCharaSel", d);
  res.dlg = String(d);
  const ctrl = d.add(0x88).readPointer();               // controller
  res.ctrl = String(ctrl);
  try { res.ctrlCls = klassNameOf(ctrl); } catch (e) {}
  try { res.cands = _intListOf(ctrl.add(0x38).readPointer()); } catch (e) {}   // ★候选角色（权威）
  const env = _camEnv();
  // 屏上图标（坐标 + 已选）：内容对象 PartsSelectLabyrinthCharaIconArray(+0x30 unitIcons)
  try {
    const ak = findClass("PartsSelectLabyrinthCharaIconArray");
    const arrs = (ak && !ak.isNull()) ? _scanKlassValid(ak, 12, function (x) {
      const l = x.add(0x30).readPointer();
      if (!ptrOk(l)) return false;
      const n = listCount(l);
      return (n >= 1 && n <= 8);
    }) : [];
    res.arrCount = arrs.length;
    const seen = {};
    for (const a of arrs) {
      const ics = _iconListOf(a.add(0x30).readPointer());
      for (const x of ics) {
        const icon = ptr(x.ptr);
        let uid = 0, cls = x.cls;
        try { const r = partyUnitIdOfIcon(icon); uid = r.unitId; cls = r.cls; } catch (e) {}
        if (!(uid > 0) || seen[uid]) continue;
        seen[uid] = 1;
        const it = { i: res.icons.length, unitId: uid, cls: cls, selected: null, my: null, check: null };
        try { it.my = _compActive(icon.add(0x98).readPointer()); } catch (e) {}
        try { it.check = _compActive(icon.add(0x88).readPointer()); } catch (e) {}
        it.selected = !!(it.my || it.check);
        if (env) {
          try { const ss = _screenOf(icon, env.cam, env.mW2S);
                if (ss) { it.x = Math.round(ss.x); it.y = Math.round(env.H - ss.y); } } catch (e) {}
        }
        res.icons.push(it);
      }
    }
    res.iconCount = res.icons.length;
    res.selCount = res.icons.filter(function (o) { return o.selected; }).length;
  } catch (e) {}
  if (!diag) { g_csCache = res; g_csAt = _now; }
  return res;
}

// ── ★RPC 读路径的线程安全包装（关键修复）──
// frida 的 RPC 线程 ≠ 游戏主线程。_inv/_screenOf 全是裸 runtime_invoke，而本节开头已写明
// "通用小工具（均需在游戏线程内调用）"。只做 il2cpp_thread_attach 不够：ART 线程上下文
// (gs:[0xe0]) 仍为空 → 1) 托管 monitor 锁会 SEGV；2) 更常见的后果是 il2cpp/GC 的
// stop-the-world 要等本线程到达安全点而**永远等不到** → 游戏主线程死等 ⇒ 画面卡死、RPC 永不返回。
// 表现就是"脚本跑到一半游戏卡死"，且高频遍历时几乎必然发生。
// 用 withArt（Java.perform → JNI AttachCurrentThread）把 ART 上下文补齐后再执行，即安全。
// 注意：不开任何 Interceptor 钩子，"零钩子"架构保持不变。
function _rpcSafe(fn) {
  return function () {
    const args = Array.prototype.slice.call(arguments);
    let out;
    withArt(function () { out = fn.apply(null, args); });
    return out;
  };
}

// 本局"已持有角色"（速通组队要用：角色池，用户 2026-10-08）：
//   LabyrinthTempData+0x28 OwnUnitInfoSet: HashSet<LabyrinthUnitType>
//     LabyrinthUnitType: UnitId@0x10（**明文模板 id**，如 110301）/ UnitType@0x14（**明文** 1=USER 2=NPC）
//   ★NPC 形态也算"本轮抽到了"（抽到时账号未持有/练度不够 → 以 NPC 出场），所以两种都返回。
function labUnitsSnapshot() {
  // ★带"读了多少"的计数（2026-10-16 查"持有池读少"）：setCap = `_entries` 数组长度、
  //   setScan = 实际扫的槽、setEmpty = 空槽数、setHit = 命中对象数。
  //   用途：页面说"可编入 28"而这里只给 15 时，看 setCap/setEmpty 就能分清
  //   ① 集合本身就只有 15 个（cap≈17、空槽 2）⇒ 页面多出的是**页面侧**的东西（租借/NPC）；
  //   ② cap 明明 ≥28 却只命中 15 ⇒ 我们**漏读**（槽位步长/字段偏移不对），那才是 bug。
  const res = { unitIds: [], units: [], setCap: -1, setScan: 0, setEmpty: 0, setHit: 0, setCount: -1, setFree: -1, err: null };
  try {
    const ltd = _findLTD();
    if (!ltd) { res.err = "未定位 LabyrinthTempData"; return res; }
    const set = ltd.add(0x28).readPointer();
    if (!ptrOk(set)) { res.err = "OwnUnitInfoSet 为空"; return res; }
    // ★HashSet._count(@+0x20) / _freeCount(@+0x2C)：与 `_entries` 数组长度(cap) 交叉验证用。
    //   用途（2026-10-16 查"页面可编入 7 > 持有 3"）：`count == cap` 且都小 ⇒ **集合真的只有这么几个**
    //   （说明这不是"漏读"、而是这个字段本来就只装那些，页面侧多出的是别的来源）；
    //   若 `count > cap` 或 `cap` 很大却只命中几个 ⇒ 才是我们读法/偏移的问题。
    try { res.setCount = set.add(0x20).readS32(); } catch (e) {}
    try { res.setFree = set.add(0x2C).readS32(); } catch (e) {}
    const entries = set.add(0x18).readPointer();
    if (!ptrOk(entries)) { res.err = "OwnUnitInfoSet._entries 为空"; return res; }
    const cap = entries.add(0x18).readS32();
    res.setCap = cap;
    res.setScan = cap;
    for (let i = 0; i < cap; i++) {
      const slot = entries.add(0x20 + i * 16);
      let hc = -2; try { hc = slot.readS32(); } catch (e) {}
      if (hc === -1) { res.setEmpty++; continue; }     // -1 = 空槽
      const v = slot.add(8).readPointer();
      if (!ptrOk(v)) continue;
      let uid = -1, utype = null;
      try { uid = v.add(0x10).readS32(); } catch (e) {}   // 明文模板 id
      try { utype = v.add(0x14).readS32(); } catch (e) {} // 1=USER 2=NPC（明文@0x14；旧注释说0x1C已过时：游戏更新后字段前移4字节）
      if (uid >= 0) { res.unitIds.push(uid); res.units.push({ unitId: uid, unitType: utype }); res.setHit++; }
    }
    res.unitIds.sort(function (a, b) { return a - b; });
  } catch (e) { res.err = "" + e; }
  return res;
}

// 最上层那个 **Dialog*** 子节点的 Transform。
//   用途：结算/奖励/事件这类页面的按钮**只在最上层**；扫整个 DialogArea 会把被盖住的旧对话框
//   一起扫进去（实测 DialogArea 里同时挂着 10 个对话框）⇒ 又慢、又可能捞到**别的对话框里的同名按钮**。
// ★★2026-11-08：**改为复用 [_topDialogGo]**（不再自己写一遍判据）。
//   同一个"最上层"必须只有一个实现 —— 否则几处判定各说各话（EX 三连页就栽在这上面：
//   labTop 说最上层已是 setting，而查找还在读下面那层仍 active 的旧页 ⇒ 签名永不变化 ⇒ 多点 ⇒ 点错）。
function _topDialogTr() {
  try {
    // ★★2026-11-18（商店买印记实测踩到）：**"索引最大" ≠ "视觉最上层"** ——
    //   `DialogLabyrinthShop` 是长驻底层页、索引反而**更大**（实测商店 dlg[10]、弹出的
    //   `DialogCommonMiddle` dlg[8]）⇒ 不带 preferOverlay 时 `top` 一直返回商店，
    //   屏幕上那个框的按钮永远取不到（`root:top` 的条目全部 miss）。
    //   这里统一走 preferOverlay=true（与 `_findExTopPart` 同一判定，理由见 _topDialogGo 的 2026-11-11 注释）。
    const t = _topDialogGo(true);
    if (!t || !t.go) return null;
    const tr = _inv(t.go, "get_transform");
    return (tr && !tr.isNull()) ? tr : null;
  } catch (e) { return null; }
}

// ★★2026-11-08：**"给了根但根取不到"≠"扫全树"**。
//   实测：当前没有对话框时 `_subtreeRoot("top")` = null ⇒ 老的写法退化成 `_walkNodes()`（全树）
//   ⇒ 一次 **2633ms**（`findList(…,"top")` 实测），而且会把**别处**的同名节点一起捞出来。
//   而所有调用方本来就是"按根列表逐个试"（`top` → `dialog` → `layer`）⇒ 返回空最合适：
//   立刻试下一个根（`dialog` 7ms），或下一轮再看。全树只在**调用方没给根**时才用。
function _walkForRoot(rootName, root, force) {
  if (rootName && !root) return null;          // 显式要根、根却没了 ⇒ 空（不退化）
  return root ? _rootWalkNodes(root, rootName, force) : _walkNodes();
}

/**
 * 2026-11-29: bottom nav layer candidates, ALWAYS recomputed (NO cache).
 * Real chain: UI Root/ViewsArea/PartsFooter(Clone)/SlideBottom/ButtonQuest.
 * Cache was the bug: it could point at another view's PartsFooter (name matched, no button inside),
 * so findNode(footer) returned 0 and callers fell back to full-tree walk + coordinate tap.
 * Cost: 2x get_parent + ~10x GetChild + get_name = tens of ms, and always fresh.
 */
function _footerCandidates() {
  const out = [];
  try {
    const vm = _viewManagerInst();
    const cv = (vm && !vm.isNull()) ? vm.add(0x110).readPointer() : null;
    if (cv && ptrOk(cv)) {
      const tr = _inv(cv, "get_transform");
      const area = (tr && !tr.isNull()) ? _inv(tr, "get_parent") : null;        // ViewsArea
      const uiRoot = (area && !area.isNull()) ? _inv(area, "get_parent") : null; // UI Root
      if (uiRoot && !uiRoot.isNull()) {
        const cnt = _childCountOf(uiRoot);
        for (let i = 0; i < cnt; i++) {
          let ch = null;
          try { ch = _inv1i(uiRoot, "GetChild", i); } catch (e) { continue; }
          if (!ch || ch.isNull()) continue;
          let nm = "";
          try { nm = _str(_inv(ch, "get_name")); } catch (e) {}
          if (/^PartsFooter/i.test(nm)) out.push(ch);
        }
      }
    }
  } catch (e) {}
  if (!out.length) {   // structure path failed (view not ready) -> last resort: walk whole tree
    try {
      for (const nd of _walkNodes()) {
        if (nd.active === true && /^PartsFooter/i.test(nd.name || "")) {
          if (nd.tr && !nd.tr.isNull()) out.push(nd.tr);
        }
      }
    } catch (e) {}
  }
  return out;
}

function _subtreeRoot(kind) {
  try {
    if (kind === "battle" || kind === "view") {
      const vm = _viewManagerInst();
      if (!vm || vm.isNull()) return null;
      const cv = vm.add(0x110).readPointer();
      if (!ptrOk(cv)) return null;
      const tr = _inv(cv, "get_transform");
      return (tr && !tr.isNull()) ? tr : null;
    }
    if (kind === "footer") {
      // 2026-11-29: no cache (see _footerCandidates). Search callers iterate ALL candidates.
      const cands = _footerCandidates();
      return cands.length ? cands[0] : null;
    }
    if (kind === "top") return _topDialogTr();          // 最上层对话框（结算/奖励这类页面看这层）
    if (kind === "dialog") return _dialogAreaTr();      // 整个 DialogArea
    // ★`layer`（2026-10-17 加）＝ **DialogArea 的父层**（实机祖先链里是 `IgnoreBlurLayer`）——
    //   覆盖 "DialogArea 自己 + 同层的兄弟节点"。用途：有些按钮（如事件演出「跳过」）**既不在当前视图、
    //   也不在 DialogArea 里**，但就挂在这个层上（比整棵 UI 树小得多 ✓，遍历代价可接受 ✓）。
    if (kind === "layer") {
      const d = _dialogAreaTr();
      if (!d) return null;
      const p = _inv(d, "get_parent");
      return (p && !p.isNull()) ? p : null;
    }
    if (kind === "result") {                            // 结算对话框自己那棵
      for (const nd of _walkNodes()) {
        if (nd.active === true && nd.tr && /DialogLabyrinthResult/i.test(nd.name || "")) return nd.tr;
      }
    }
  } catch (e) {}
  return null;
}

// ★按根子树的遍历缓存（2026-10-16：战斗中"单次探测 16s → agent 被误判掉线"的元凶之一）——
//   `findTextIn` 原来对**每个 root × 每个名单**都重新 `_rawWalk` 一遍子树（一次探测 3 根 × 2 名单 = 6 遍），
//   而带根的遍历**很贵**（几百节点）。给它加上和 `_walkNodes` 同样的 250ms TTL：一轮里的多次查询共用一次遍历。
const g_rootWalk = {};
// ★TTL 250ms → **1500ms**（2026-10-16 二次：修掉 `wantCoords` 后探测仍有 16s ⇒ 剩下的成本是
//   **遍历本身**（`_rawWalk` 每节点 ≈5 次调用，几百节点一次就是 1~3s，而一次探测要 3 根 × 2 名单 = 6 遍）。
//   同一轮里的多次查询共用一次遍历 ⇒ 6 遍降到 3 遍）
const ROOT_WALK_TTL_MS = 1500;
function _rootWalkNodes(rootTr, key, force) {
  const now = Date.now();
  const c = force ? null : g_rootWalk[key];
  // ★★2026-11-08：缓存必须**校验根是不是同一个**。原来只看 key ⇒ `"top"` 这个根会变
  //   （最上层对话框换了），1.5s 内会把**上一个对话框的子树**当成当前的返回 ⇒ 读到别的页的按钮。
  //   （NativePointer 是对象、每次都是新引用 ⇒ 只能比 String()。）
  //
  // ★★2026-12-04（用户抓到的 1.5s 卡顿）：光比根指针**不够** —— 整个迷宫页里 `DialogArea` 的
  //   Transform 是同一个，`rootStr` 永远不变，于是**新弹出来的确认框在 TTL(1500ms) 内根本读不到**。
  //   实测 `pressNode("^TwoButtonRight$", root="dialog")`：4 次尝试 / 1536ms 才成功，
  //   而同时 `waitDlgBtnSet`（走字段读、不走这层缓存）早就看见按钮了 ⇒ 那 1.5s 就是在等缓存过期。
  //   ⇒ 缓存再加一条"内容签名"：`dialog` 这层用**最上层对话框的 GameObject 指针**（换框就变）。
  const rootStr = String(rootTr);
  const sig = _rootWalkSig(rootTr, key);
  if (c && c.rootStr === rootStr && (now - c.at) < ROOT_WALK_TTL_MS &&
      (sig === null || c.sig === sig)) return c.list;
  const out = [];
  try { _rawWalk(function (nd) { out.push(nd); }, false, rootTr); } catch (e) {}
  g_rootWalk[key] = { at: Date.now(), rootStr: rootStr, sig: sig, list: out };
  return out;
}

/**
 * ★2026-12-04：子树缓存的"内容签名"。只有 `dialog` 这层需要 —— 它与根指针无关、
 *   但会不断叠新框（撤退确认、奖励确认…）。返回 null 表示"这层不用校验"。
 */
function _rootWalkSig(rootTr, key) {
  try {
    if (key !== "dialog") return null;
    const t = _topDialogGo();
    return (t && t.go) ? String(t.go) : "none";
  } catch (e) { return null; }
}

// ══════════════════════════════════════════════════════════════════════════════
// ★战斗设定读取（SaveDataManager，2026-10-22；只读，验证用）
//   与 pcrtool 的 `force_settings` 同源三项：
//     UseUbSetMode（连结爆发立即发动模式）
//     ResetSkillReserveEveryTime（发动时解除立即发动模式）
//     AutoSpeedSetting.ButtonState（自动战斗·战斗速度：0=继承 1=无法继承）
//   ⚠pcrtool 注明这三个 getter 是 **IFix 模板**（补丁激活后直调会断言失败）⇒ 只能游戏主线程执行；
//     而 Frida JS 单线程，RPC 里同步等主线程回调会**死锁** ⇒ 两段式：
//     `battleSettingsStart` 投递到 [runOnGameThread]，`battleSettingsPoll` 下一轮取结果。
// ══════════════════════════════════════════════════════════════════════════════
let g_battleSetRes = null;

/** 取 SaveDataManager 单例：ManagerSingleton<SaveDataManager>.get_Instance()（同 getApiMgr 那套） */
function _saveDataMgrInst() {
  const k = findClass("SaveDataManager");
  if (!k || k.isNull()) return { err: "未找到 SaveDataManager 类" };
  const m = findMethodAny(k, "get_Instance") || findMethodAny(k, "GetInstance");
  if (!m || m.isNull()) return { err: "未找到 get_Instance / GetInstance" };
  if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  const p = Memory.alloc(8); p.writePointer(ptr(0));       // 静态方法无参数
  const r = g_il2cpp.runtime_invoke(m, ptr(0), p, ex);
  if (!ex.readPointer().isNull()) return { err: "get_Instance 抛异常" };
  if (!r || r.isNull()) return { err: "get_Instance 返回 null（单例还没建好/不在可用页）" };
  return { inst: r };
}

/** 调无参属性 getter；返回 {boxed: 指针} 或 {err} */
function _callGet(inst, name) {
  try {
    const m = _mInfo(g_il2cpp.object_get_class(inst), name);
    if (!m) return { err: "没有方法 " + name };
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    const r = g_il2cpp.runtime_invoke(m, inst, ptr(0), ex);
    if (!ex.readPointer().isNull()) return { err: name + " 抛异常" };
    return { boxed: r };
  } catch (e) { return { err: name + ": " + e }; }
}

/** 在游戏线程里执行的真正读取（值类型返回值是装箱对象 ⇒ bool 读 +0x10 的 u8） */
function _battleSettingsReadNow() {
  const g = _saveDataMgrInst();
  if (g.err) return { ok: false, err: g.err };
  const inst = g.inst;
  const out = { ok: true, jsBuild: JS_BUILD, cls: klassNameOf(inst), ptr: "" + inst };

  const ub = _callGet(inst, "get_UseUbSetMode");
  if (ub.err) out.useUbErr = ub.err;
  else out.useUbSetMode = (ub.boxed && !ub.boxed.isNull()) ? (ub.boxed.add(0x10).readU8() !== 0) : null;

  const rs = _callGet(inst, "get_ResetSkillReserveEveryTime");
  if (rs.err) out.resetErr = rs.err;
  else out.resetSkillReserveEveryTime = (rs.boxed && !rs.boxed.isNull()) ? (rs.boxed.add(0x10).readU8() !== 0) : null;

  const as = _callGet(inst, "get_AutoSpeedSetting");
  if (as.err) out.autoSpeedErr = as.err;
  else if (!as.boxed || as.boxed.isNull()) out.autoSpeedErr = "get_AutoSpeedSetting 返回 null";
  else {
    try { out.autoSpeedButtonState = as.boxed.add(0x10).readS32(); }   // 0=继承 1=无法继承
    catch (e) { out.autoSpeedErr = "读 ButtonState(+0x10) 失败: " + e; }
  }
  return out;
}

// ══════════════════════════════════════════════════════════════════════════════
// ★直调按钮（2026-11-15 · 分支 feat/direct-trigger）—— 不点屏幕，直接触发按钮自己的点击回调
//   范式取自 pcrtool：**常驻钩子只挂一次**，把"要在游戏线程做的事"排队，每帧取一件执行
//   （它挂 `BattleHeaderController.SetRestTime`；我们挂 `UICamera.Update`）。差别：按钮类/方法名
//   一律走 il2cpp 反射按名字查，**不写死 RVA** —— 游戏更新只要类名不变就还能用。
//
//   为什么两段式：Frida JS 单线程，RPC 里同步等游戏主线程返回会死锁（同 battleSettings 的坑）；
//   而所有 `runtime_invoke` 必须在游戏线程（非游戏线程直调撞过 ART 断言，见 line 2674 的教训）。
//     `pressNodeStart(nameRe, rootName, {probe})` 投递 → `pressNodePoll()` 取结果。
//   触发链（逐级降级，结果里的 `via` 说明实际走了哪条）：
//     ① 组件的 `onClick`(List<EventDelegate>) → `EventDelegate.Execute(list)`   ← NGUI 正道
//     ② 组件自己的 `OnClick()`（无参）
//     ③ 都没有 → 报错并带诊断（节点名 / 组件类 / onClick 条数 / 委托方法名）
//   `probe=true` 只探不点。
// ══════════════════════════════════════════════════════════════════════════════
const g_disp = { hooked: false, where: null, frames: 0, jobs: 0, err: null };
const g_dispQ = [];
let g_pressRes = null;
let g_pressSeq = 0;

/** 每帧取一件任务执行（一次只做一件：一帧里跑多次 runtime_invoke 会拖住游戏主循环） */
function _dispDrain() {
  g_disp.frames++;
  if (!g_dispQ.length) return;
  // ★`job.notBefore` = 任务自己要求的**最早执行时刻**（`labPartyPress` 的 50ms 间隔靠它）。
  //   为什么用时间戳而不是 `setTimeout`：QJS 的 timer 粒度实测 ~100ms ⇒ `setTimeout(50)`
  //   实际 110ms 才到；改成"每帧检查"后间隔精确到 50ms(+ ≤1 帧)。
  const head = g_dispQ[0];
  if (head && head.notBefore && head.notBefore > Date.now()) return;
  const job = g_dispQ.shift();
  g_disp.jobs++;
  try { job(); } catch (e) { console.log("[press] 任务异常: " + e); }
}

/** 装常驻派发钩子（只装一次；候选方法按"所有界面都每帧跑"排序，跟 runOnGameThread 同一套候选） */
function _dispInstall() {
  if (g_disp.hooked) return true;
  const cands = [["UICamera", "Update"], ["ViewManager", "Update"]];
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const ck = findClass(c[0]);
    if (!ck || ck.isNull()) continue;
    const u = findMethodAny(ck, c[1]);
    if (!u) continue;
    let fp; try { fp = _resolveThunk(methodPtr(u)); } catch (e) { continue; }
    if (!fp || fp.isNull()) continue;
    try {
      Interceptor.attach(fp, { onEnter() { _dispDrain(); } });
      g_disp.hooked = true; g_disp.where = c[0] + "." + c[1];
      console.log("[press] 常驻派发钩子已装 → " + g_disp.where);
      return true;
    } catch (e) { g_disp.err = String(e); }
  }
  console.log("[press] 常驻钩子装不上: " + g_disp.err);
  return false;
}

/** 字段偏移（含父类，最多 depth 层）；-1 = 没有该字段。按类指针记忆化。 */
const g_fieldOff = Object.create(null);
function _fieldOff(klass, name, depth) {
  const key = String(klass) + "/" + name;
  if (g_fieldOff[key] !== undefined) return g_fieldOff[key];
  let c = klass, d = 0, hit = -1;
  while (c && !c.isNull() && d < (depth || 6)) {
    const it = Memory.alloc(Process.pointerSize); it.writePointer(ptr(0));
    while (true) {
      const f = g_il2cpp.class_get_fields(c, it);
      if (!f || f.isNull()) break;
      let nm = ""; try { nm = g_il2cpp.field_get_name(f).readUtf8String(); } catch (e) {}
      if (nm === name) { hit = g_il2cpp.field_get_offset(f).toNumber(); break; }
    }
    if (hit >= 0) break;
    c = g_il2cpp.class_get_parent(c); d++;
  }
  g_fieldOff[key] = hit;
  return hit;
}

/** 方法参数个数（`il2cpp_method_get_param_count` 本构建可能没导出 → -1 = 未知） */
let g_paramCntFn = null, g_paramCntTried = false;
function _paramCount(m) {
  if (!g_paramCntTried) {
    g_paramCntTried = true;
    try {
      const mod = Process.findModuleByName("libil2cpp.so");
      const e = mod ? mod.findExportByName("il2cpp_method_get_param_count") : null;
      if (e) g_paramCntFn = new NativeFunction(e, "uint32", ["pointer"]);
    } catch (e) {}
  }
  if (!g_paramCntFn) return -1;
  try { return g_paramCntFn(m); } catch (e) { return -1; }
}

/**
 * 按「名字 + 参数个数」精确找方法（含父类）——
 * ★为什么不能直接用 findMethodAny：`EventDelegate.Execute` 有多个重载，`OnClick` 也可能带参，
 *   拿错重载就会用错误的参数布局调进去（＝直接崩）。nParams<0 表示"个数未知，不过滤"。
 */
/** ★按 (klass,name,nParams) 记忆化：类元数据在进程里是静态的（类不会卸载）⇒ 命中后 O(1)。
 *  之前每件派发任务都要重扫一遍方法表（几十~几百项 + 读名字符串），是批量直调里最大的一块固定开销。 */
const g_methNP = Object.create(null);
function _findMethodNP(klass, name, nParams) {
  const key = String(klass) + "/" + name + "/" + nParams;
  const hit = g_methNP[key];
  if (hit !== undefined) return hit;
  let c = klass, d = 0;
  while (c && !c.isNull() && d < 12) {
    const it = Memory.alloc(Process.pointerSize); it.writePointer(ptr(0));
    while (true) {
      const m = g_il2cpp.class_get_methods(c, it);
      if (!m || m.isNull()) break;
      let nm = ""; try { nm = g_il2cpp.method_get_name(m).readUtf8String(); } catch (e) {}
      if (nm !== name) continue;
      if (nParams < 0) { g_methNP[key] = m; return m; }
      if (_paramCount(m) === nParams) { g_methNP[key] = m; return m; }
    }
    c = g_il2cpp.class_get_parent(c); d++;
  }
  g_methNP[key] = null;
  return null;
}

/**
 * 按名字找当前页（或指定根下）第一个 active 的节点。
 * ★`xy` 可选：同名节点有多份时（地图格子全是 `PartsLabyrinthPanel(Clone)`）按**屏幕坐标最近**挑一个
 *   —— 这是唯一能区分"要走哪一格"的手段（名字全一样，指针每帧都变）。
 * @return {nd} 或 {err}；带 xy 时额外给 x/y/dist/matches
 */
function _findNodeP(re, rootName, xy) {

  const hits = [];
  if (rootName === "footer") {
    // 2026-11-29: NO CACHE - candidates recomputed every call (see _footerCandidates).
    const cands = _footerCandidates();
    if (!cands.length) {
      console.log("[footer] 没有 PartsFooter 候选（view 没建好？）");
      return { err: "根「footer」不存在（换页中？）" };
    }
    let total = 0;
    for (let ci = 0; ci < cands.length; ci++) {
      if (hits.length) break;
      const lst = _walkForRoot("footer", cands[ci]);
      if (!lst) continue;
      total += lst.length;
      for (let i = 0; i < lst.length; i++) {
        const nd = lst[i];
        if (nd.active !== true) continue;
        if (!re.test(nd.name || "")) continue;
        hits.push(nd);
      }
    }
    if (!hits.length) console.log("[footer] miss re=" + re + " cands=" + cands.length + " nodes=" + total);
  } else {
    // ★2026-12-04：两遍 —— 第一遍走缓存；**没命中就丢缓存重走一遍**（新弹出的框/刚激活的按钮
    //   可能还不在缓存里，见 _rootWalkNodes 的注释）。只在"没命中"时才多花这一遍（几十 ms）。
    for (let pass = 0; pass < 2; pass++) {
      const root = rootName ? _subtreeRoot(rootName) : null;
      const list = _walkForRoot(rootName, root, pass > 0);
      if (!list) return { err: "根「" + rootName + "」不存在（换页中？）" };
      for (let i = 0; i < list.length; i++) {
        const nd = list[i];
        if (nd.active !== true) continue;
        if (!re.test(nd.name || "")) continue;
        hits.push(nd);
      }
      if (hits.length) break;
    }
  }
  if (!hits.length) return { err: "没找到匹配节点" };
  if (!xy) return { nd: hits[0], matches: hits.length };

  const env = _camEnv();
  if (!env) return { nd: hits[0], matches: hits.length, xyErr: "相机不可用，退回第一个" };
  let best = null, bestD = 1e18;
  const pts = [];
  for (let i = 0; i < hits.length; i++) {
    let p = null;
    try { p = _ndXY(hits[i], env); } catch (e) {}
    if (!p) continue;
    pts.push({ x: p.x, y: p.y, onscreen: !!p.onscreen });
    if (!p.onscreen) continue;
    const d = Math.sqrt(Math.pow(p.x - xy[0], 2) + Math.pow(p.y - xy[1], 2));
    if (d < bestD) { bestD = d; best = { nd: hits[i], x: p.x, y: p.y, dist: Math.round(d) }; }
  }
  if (!best) return { err: "匹配节点都不在屏内", pts: pts };
  best.matches = hits.length;
  best.pts = pts;
  return best;
}

/** 读组件的 onClick 列表（NGUI：UIButton.onClick 是 List<EventDelegate>，可能在父类上） */
function _onClickOf(comp) {
  let k;
  try { k = g_il2cpp.object_get_class(comp); } catch (e) { return { err: "取类失败" }; }
  const off = _fieldOff(k, "onClick", 6);
  if (off < 0) return { err: klassNameOf(comp) + " 上没有 onClick 字段" };
  const l = comp.add(off).readPointer();
  return { off: off, list: ptrOk(l) ? l : ptr(0) };
}

/** 委托列表摘要：条数 + 前 max 条的 {类, 方法名}（诊断用） */
function _delegateDump(list, max) {
  let n = -1;
  try { n = _listCount(list); } catch (e) { n = -1; }
  const items = [];
  const lim = (n < 0) ? 0 : Math.min(n, max || 3);
  for (let i = 0; i < lim; i++) {
    let d = ptr(0); try { d = _listItem(list, i); } catch (e) {}
    if (!ptrOk(d)) continue;
    let mn = null, tgt = null, tgtPtr = null;
    try {
      // NGUI 的 EventDelegate 字段是 mMethodName（旧代码只试 methodName → 恒为 null）
      const k = g_il2cpp.object_get_class(d);
      let off = _fieldOff(k, "mMethodName", 2);
      if (off < 0) off = _fieldOff(k, "methodName", 2);
      if (off < 0) off = _fieldOff(k, "method", 2);
      if (off >= 0) mn = _str1(d.add(off).readPointer());
      // 委托目标（诊断直调 NPE 用）：mTarget 是 MonoBehaviour ⇒ 给类名
      let o2 = _fieldOff(k, "mTarget", 2);
      if (o2 < 0) o2 = _fieldOff(k, "target", 2);
      if (o2 >= 0) {
        const tp = d.add(o2).readPointer();
        if (ptrOk(tp)) { tgtPtr = tp; tgt = klassNameOf(tp); }
      }
    } catch (e) {}
    items.push({ cls: klassNameOf(d), method: mn, target: tgt, targetPtr: tgtPtr ? String(tgtPtr) : null });
  }
  return { count: n, items: items };
}

/**
 * ★cs191：取 delegate 列表的**第一条**（带目标对象指针 + 方法名）——"delegate 驱动"要用。
 * 偏移走 `_fieldOff` 运行时解析（IFix 包装下 dump.cs 的硬偏移不可靠，见 docs/dialog_button_delegate.md）。
 */
function _delegateFirst(list) {
  if (!ptrOk(list)) return null;
  let d = ptr(0);
  try { d = _listItem(list, 0); } catch (e) {}
  if (!ptrOk(d)) return null;
  const out = { cls: null, method: null, target: null, targetPtr: null };
  try { out.cls = klassNameOf(d); } catch (e) {}
  try {
    const k = g_il2cpp.object_get_class(d);
    let off = _fieldOff(k, "mMethodName", 2);
    if (off < 0) off = _fieldOff(k, "methodName", 2);
    if (off < 0) off = _fieldOff(k, "method", 2);
    if (off >= 0) out.method = _str1(d.add(off).readPointer());
    let o2 = _fieldOff(k, "mTarget", 2);
    if (o2 < 0) o2 = _fieldOff(k, "target", 2);
    if (o2 >= 0) {
      const tp = d.add(o2).readPointer();
      if (ptrOk(tp)) { out.targetPtr = tp; out.target = klassNameOf(tp); }
    }
  } catch (e) {}
  return out;
}

/**
 * ★cs191：**delegate 驱动**——读按钮 onClick 列表的第一条 delegate，直接调它绑的方法。
 *
 * 为什么比"盲调 dlg.onClickCenterButton"好：
 *   ① delegate 自带的 mTarget 就是**游戏自己绑这个按钮的那个实例**。
 *      盲调时 dlg 是靠类名在 top GO 上搜出来的（`_compSelf/_compInChildren`），
 *      叠层时可能拿到**别的层**的实例（cs188 踩过：结算后 4 个壳叠着，取错层点它不关玩家看到的那页）。
 *   ② 方法名不用猜：delegate 上写着什么就调什么 ⇒ 新绑定不用再加特例分支。
 *
 * 反射桩问题：NGUI 的 onClick 是 `new EventDelegate(this,"方法名")` 这种字符串反射，
 *   il2cpp 下 `EventDelegate.Execute` 会 `int3`（实测 `Error: breakpoint triggered`）。
 *   ⇒ 这里用 `_invEx`（`il2cpp_class_get_method_from_name` 拿真方法直调）绕开反射。
 */
function _pressByDelegate(btn) {
  const out = { ok: false, via: null, ex: null, method: null, target: null, targetPtr: null, err: null };
  try {
    const fl = _onClickOf(btn);
    if (fl.err) { out.err = fl.err; return out; }
    if (!fl.list || fl.list.isNull()) { out.err = "no-list"; return out; }
    const d = _delegateFirst(fl.list);
    if (!d) { out.err = "no-delegate"; return out; }
    out.method = d.method; out.target = d.target; out.targetPtr = d.targetPtr ? String(d.targetPtr) : null;
    if (!d.method || d.method === "null" || d.method === "?") { out.err = "delegate 无方法名（匿名委托？）"; return out; }
    if (!d.targetPtr) { out.err = "delegate 无目标对象"; return out; }
    const r = _invEx(ptr(d.targetPtr), d.method);
    out.ex = r.ex;
    out.ok = !!r.ok;
    out.via = "delegate:" + d.method + "@" + (d.target || "?");
    if (!r.ok) out.err = r.err;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

/** 真正干活的部分 —— **必须在游戏线程执行**（非游戏线程 runtime_invoke 会撞 ART 断言） */
function _pressNow(re, rootName, opt) {
  const probe = !!(opt && opt.probe);
  const out = { ok: false, probe: probe, via: null, node: null, btnCls: null,
                onClickOff: null, onClick: null, err: null, ex: null,
                x: null, y: null, dist: null, matches: null };

  const xy = (opt && opt.xy && opt.xy.length === 2) ? opt.xy : null;
  const f = _findNodeP(re, rootName, xy);
  if (f.err) { out.err = f.err; if (f.pts) out.pts = f.pts; return out; }
  const nd = f.nd;
  out.node = nd.name;
  out.matches = f.matches || 1;
  if (f.x !== undefined) { out.x = f.x; out.y = f.y; out.dist = f.dist; }
  if (f.xyErr) out.xyErr = f.xyErr;

  const go = _inv(nd.tr, "get_gameObject");
  if (!ptrOk(go)) { out.err = "节点没有 gameObject"; return out; }

  // 组件：CustomUIButton 优先，其次 UIButton（都是 NGUI 按钮，onClick 是 List<EventDelegate>）
  // ★必须用 `_compSelfTry` 而不是 `_compSelf`：本构建的 GameObject **没有 GetComponent(Type)**
  //   （见 line 4479-4482 的实测），`_compSelf` 走的是 GetComponent ⇒ 必然扑空。
  let comp = ptr(0);
  const ck = findClass("CustomUIButton");
  if (ck && !ck.isNull()) { comp = _compSelfTry(go, ck); if (ptrOk(comp)) out.btnCls = "CustomUIButton"; }
  if (!ptrOk(comp)) {
    const uk = findClass("UIButton");
    if (uk && !uk.isNull()) { comp = _compSelfTry(go, uk); if (ptrOk(comp)) out.btnCls = "UIButton"; }
  }
  if (!ptrOk(comp)) { out.err = "节点上没有 CustomUIButton / UIButton 组件（不是标准按钮）"; return out; }
  return _pressCompNow(comp, probe, out, !!(opt && opt.gate));
}

/**
 * ★2026-11-28：把「触发一个已拿到的按钮组件」抽成独立函数 —— 有些按钮**不在按名字找到的那个
 * GameObject 上**，而是挂在某个结构体字段里（例：`ViewLabyrinthTop.challengeButton(+0xE8)`
 * 的 `Button(+0x10)`；而名字叫 `labyrinth_thumb_start` 的那个 GameObject 上**没有** UIButton
 * ⇒ 按名字直调必然报"不是标准按钮"）。
 * @param out 复用调用方已填好的字段（node/x/y/matches…），这里只补 via/ok/err/ex
 */
/**
 * ★★2026-12-04：**同源闸门** —— 读「游戏自己会不会受理这一下」。
 *
 * 真点击走 UICamera → BoxCollider + `UIButton.isEnabled` 才派发；直调 `EventDelegate.Execute`
 * 把这一层整个跳过 ⇒ 游戏正处于"处理中/过渡中"（按钮被 disable）时，直调照样打进去：
 *   · 被吞（Execute 返回 0x0、页面不动）→ 白投一次；
 *   · 更糟：事件页选卡那样，客户端状态机被打断（2026-11-22 EVENT_EFFECT 死锁）。
 * 所以"现在能不能点"的**唯一同源判据**是这颗按钮自己的开关，不是 view/tween/坐标这些代理量。
 *
 * `enabled`/`collider` 恒回传（旧调用方不受影响，只多两个诊断字段）；
 * 只有调用方显式 `gate=true` 才据此拒投。
 */
function _btnGate(comp) {
  const g = { enabled: null, collider: null, ok: true, why: null };
  try {
    const en = _inv(comp, "get_isEnabled");
    if (en && !en.isNull()) g.enabled = (en.add(0x10).readU8() !== 0);
  } catch (e) {}
  try {
    const cl = _inv(comp, "get_isCollider");
    if (cl && !cl.isNull()) g.collider = (cl.add(0x10).readU8() !== 0);
  } catch (e) {}
  if (g.enabled === false) { g.ok = false; g.why = "isEnabled=false"; }
  return g;
}

function _pressCompNow(comp, probe, out, gate) {
  out = out || { ok: false, probe: !!probe, via: null, node: null, btnCls: null,
                 onClickOff: null, onClick: null, err: null, ex: null,
                 x: null, y: null, dist: null, matches: null };
  const g = _btnGate(comp);
  out.enabled = g.enabled; out.collider = g.collider;
  if (gate && g.ok !== true) {
    out.blocked = true; out.err = "按钮当前不可用（" + g.why + "）"; return out;
  }
  // ── ① onClick → EventDelegate.Execute ──
  const fl = _onClickOf(comp);
  if (fl.err) { out.err = fl.err; }
  else {
    out.onClickOff = fl.off;
    out.onClick = _delegateDump(fl.list, 3);
    if (probe) {
      // ★★2026-12-04：**probe 模式的 `ok` 语义 = 「这颗按钮还在、而且有可执行的 onClick」**
      //   （不是"真投了没抛异常"—— probe 本来就不投，恒 false 会让调用方把"按钮还在且可点"
      //   判成"已受理、不用重投"）。
      //   2026-12-04 00:47 实机：`START_PROBE … ok=false blocked=false enabled=true`
      //   ⇒ `stillClickable` 恒 false ⇒ 上一发明明没受理也不补投，最后还误判"卡在加载中"杀进程。
      out.ok = !!(out.onClick && out.onClick.count > 0);
      if (!out.ok) out.err = (out.err ? out.err + "；" : "") + "onClick 为空（probe：按钮在但没有事件）";
      return out;
    }
    if (out.onClick && out.onClick.count > 0) {
      const ed = findClass("EventDelegate");
      // Execute 有多个重载 ⇒ 必须取「1 个参数」那个（参数个数查不到时才退回按名字拿）
      const em = (ed && !ed.isNull())
        ? (_findMethodNP(ed, "Execute", 1) || findMethodAny(ed, "Execute")) : null;
      if (em) {
        const pa = Memory.alloc(8); pa.writePointer(fl.list);      // 静态方法：实例参数传 NULL
        const ex = Memory.alloc(8); ex.writePointer(ptr(0));
        g_il2cpp.runtime_invoke(em, ptr(0), pa, ex);
        const exv = ex.readPointer();
        out.ex = String(exv);
        out.via = "EventDelegate.Execute";
        out.ok = exv.isNull();
        if (!out.ok) out.err = "EventDelegate.Execute 抛异常";
        return out;
      }
      out.err = "没找到 EventDelegate.Execute（组件类 " + out.btnCls + "）";
    }
  }
  if (probe) return out;

  // ── ② 组件自己的 OnClick()（只接受**无参**的，带参调进去会崩）──
  const ccls = g_il2cpp.object_get_class(comp);
  const om = _findMethodNP(ccls, "OnClick", 0) || findMethodAny(ccls, "OnClick");
  if (om) {
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(om, comp, ptr(0), ex);
    const exv = ex.readPointer();
    out.ex = String(exv);
    out.via = "component.OnClick";
    out.ok = exv.isNull();
    if (!out.ok) out.err = "OnClick 抛异常";
    return out;
  }
  out.err = (out.err ? out.err + "；" : "") + "onClick 为空且没有 OnClick 方法";
  return out;
}

// ══════════════════════════════════════════════════════════════════════════════
// ★按 **BlockId** 直调地图节点（2026-11-16）
//   地图格子全叫 `PartsLabyrinthPanel(Clone)`，**不能按名字/坐标随便取** —— 必须按节点 id。
//   定位直接复用现有实现 `_moveLocate(targetBlockId)`（line 2883：从 PartsLabyrinthMap+0x70 的
//   可视面板列表里，按 `panel+0x70 → PanelData → BlockId` 精确命中那个 `PartsLabyrinthPanel` 实例）。
//   触发：优先该面板 GameObject 上 UIButton 的 onClick → EventDelegate.Execute；
//         兜底沿用老路径 `onPanelButtonClick`（`clickNodeThread` 用的就是它）。
// ══════════════════════════════════════════════════════════════════════════════
function _locatePanel(bid) {
  try {
    const loc = _moveLocate(bid);
    if (!loc || !loc.panel || loc.panel.isNull()) {
      return { err: "未定位到 blockId=" + bid + " 的面板（不在可走范围/列表未刷新）" };
    }
    return loc;
  } catch (e) { return { err: "定位异常: " + e }; }
}

/**
 * 组件 → 它的 GameObject。
 * ★首选 `Component.get_gameObject()`（不依赖偏移、版本无关）；
 *   实测 `PartsLabyrinthPanel` 用 `+0x20` 读到的是个叫 "root" 的对象（不是它自己）⇒ 不能只用偏移。
 */
function _panelGo(panel) {
  try {
    const go = _inv(panel, "get_gameObject");
    if (ptrOk(go)) return go;
  } catch (e) {}
  try {
    const go2 = panel.add(0x20).readPointer();
    if (ptrOk(go2)) { _inv(go2, "get_name"); return go2; }
  } catch (e) {}
  return ptr(0);
}

function _pressPanelNow(panel, bid, probe) {
  const out = { ok: false, probe: probe, via: null, blockId: bid, node: null, btnCls: null,
                onClickOff: null, onClick: null, err: null, ex: null, go: null };
  const go = _panelGo(panel);
  out.go = ptrOk(go) ? String(go) : null;
  if (ptrOk(go)) { try { out.node = _str(_inv(go, "get_name")); } catch (e) {} }

  if (ptrOk(go)) {
    let comp = ptr(0);
    const ck = findClass("CustomUIButton");
    if (ck && !ck.isNull()) { comp = _compSelfTry(go, ck); if (ptrOk(comp)) out.btnCls = "CustomUIButton"; }
    if (!ptrOk(comp)) {
      const uk = findClass("UIButton");
      if (uk && !uk.isNull()) { comp = _compSelfTry(go, uk); if (ptrOk(comp)) out.btnCls = "UIButton"; }
    }
    if (ptrOk(comp)) {
      const fl = _onClickOf(comp);
      if (!fl.err) {
        out.onClickOff = fl.off;
        out.onClick = _delegateDump(fl.list, 3);
        if (probe) return out;
        if (out.onClick.count > 0) {
          const em = _edExecOf();      // ★方法指针全局缓存（不再每轮 findClass + 方法遍历）
          if (em) {
            const pa = Memory.alloc(8); pa.writePointer(fl.list);
            const ex = Memory.alloc(8); ex.writePointer(ptr(0));
            g_il2cpp.runtime_invoke(em, ptr(0), pa, ex);
            const exv = ex.readPointer();
            out.ex = String(exv);
            out.via = "EventDelegate.Execute";
            out.ok = exv.isNull();
            if (!out.ok) out.err = "EventDelegate.Execute 抛异常";
            return out;
          }
          out.err = "没找到 EventDelegate.Execute";
        }
      } else { out.err = fl.err; }
    }
  }
  if (probe) return out;

  // 兜底：老路径（现有 clickNodeThread 用的就是这条）
  const mAny = findMethodAny(g_il2cpp.object_get_class(panel), "onPanelButtonClick");
  const m = (mAny && mAny.m) ? mAny.m : mAny;
  if (m && !m.isNull()) {
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(m, panel, ptr(0), ex);
    const exv = ex.readPointer();
    out.ex = String(exv);
    out.via = "onPanelButtonClick";
    out.ok = exv.isNull();
    if (!out.ok) out.err = "onPanelButtonClick 抛异常";
    return out;
  }
  out.err = (out.err ? out.err + "；" : "") + "既没有 UIButton.onClick 也没有 onPanelButtonClick";
  return out;
}

// ★cs159（2026-12-05）：`LabyrinthDefineData` 的**所有候选实例**（可能是同一个，也可能不是）。
//   实测 cs157/cs158 对不上：`Instance` 与 `ViewLabyrinthMap+0x120` 读到的 `+0x28` 值会不一致
//   ⇒ 不再猜"哪个是真的"，**两个都写**（都写 0 无害），并回报各自改前/改后的值，日志里一眼看出谁是活的。
//   返回 [{dd, via}]，去重（同一指针只留第一次）。
function _labDefineDataAll() {
  const list = [], seen = {};
  const push = function (p, via) {
    try {
      if (!ptrOk(p)) return;
      const k = p.toString();
      if (seen[k]) return;
      seen[k] = 1;
      list.push({ dd: p, via: via });
    } catch (e) {}
  };
  try {
    const kD = findClass("LabyrinthDefineData");
    const mI = (kD && !kD.isNull()) ? findMethodAny(kD, "get_Instance") : null;
    if (mI) {
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      const inst = g_il2cpp.runtime_invoke(mI, ptr(0), ptr(0), ex);
      if (inst && !inst.isNull() && ex.readPointer().isNull() && (!kD || objIsClass(inst, kD))) {
        push(inst, "Instance");
      }
    }
  } catch (e) {}
  try {
    // ★cs163（2026-12-05）：只有**当前 view 是迷宫地图(264)** 才去找 `ViewLabyrinthMap`。
    //   结算页那一刻当前 view 是 ViewBattle(29) ⇒ `_findVM` 的 currentView 快路径必然失败，
    //   只会掉进**匿名堆扫描**（实测 2964ms/次、一会话 118 次、100% 未命中），把 agent 单通道
    //   占住 3s ⇒ 结算「下一步」直调排队 3128ms、viewId/gameFocused 一起超时（用户"结算页卡死"）。
    //   结算页那边本来也扫不到，只写 Instance 正是 cs158 认定的活对象 ⇒ 语义不变、省 3s/结算。
    if (getViewId() === 264) {
      const ltd = _findLTD();
      const vm = ltd ? _findVM(ltd) : null;
      if (ptrOk(vm)) push(vm.add(0x120).readPointer(), "view+0x120");
    }
  } catch (e) {}
  return list;
}


rpc.exports = {
  viewId: _rpcSafe(function () { try { return getViewId(); } catch (e) { return -999; } }),
  ready: function () { return !!g_il2cpp; },
  jsBuild: function () { return JS_BUILD; },        // attach 时打印，确认跑的是哪一版
  // ── ★选角色页（2026-10-11 定案，精准读取；不再有扫描/hook/差分）──
  //    labCharaPageQuick：已选(+0xE8) / 候选(+0x100) / 可选数(+0xF0) / 标签(+0x88) / 每格坐标(+0x80→+0x58)
  //    labCharaPageFind ：仅定位（DialogArea 子树 GetComponentInChildren），调试用
  labCharaPageProbe: _rpcSafe(function () { return labCharaPageProbe(); }),
  labCharaPageQuick: _rpcSafe(function () { return labCharaPageQuick(); }),
  labCharaPageFind: _rpcSafe(function () { return labCharaPageFind(); }),
  // ★★2026-11-20（用户）：开局选角色页**直调**（两段式：runtime_invoke 必须在游戏线程）。
  //   kind='pick' 传 uid（选/取消一张卡）；kind='decide' 点「去邀请」。结果见 pressNodePoll。
  labCharaPagePress: _rpcSafe(function (kind, uidOrList, probe) {
    try {
      // ★★2026-11-20（用户）：支持**批量** —— 传数组时在同一个游戏线程任务里连续点完，
      //   像编组页那样"一次读完、一次全点"（实测 3 个角色 845ms → 目标 200~300ms）。
      //   每点一个都重新按 uid 定位（上一次点击会改 picked/列表）；失败项照样返回在 results 里。
      const list = Array.isArray(uidOrList) ? uidOrList.slice() : [uidOrList];
      if (probe) {
        if (list.length === 1) return _charaPressNow(kind, list[0]);
        const outs = list.map(function (u) { try { return _charaPressNow(kind, u); } catch (e) { return { ok: false, err: String(e) }; } });
        return { ok: outs.every(function (o) { return o.ok; }), kind: kind, results: outs };
      }
      if (!g_il2cpp) return { queued: false, err: "il2cpp 未就绪" };
      if (!_dispInstall()) return { queued: false, err: "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : "") };
      const id = ++g_pressSeq;
      g_pressRes = null;
      g_dispQ.push(function () {
        const t0 = Date.now();
        let r;
        try {
          if (list.length === 1) {
            r = _charaPressNow(kind, list[0]);
          } else {
            const outs = [];
            for (let i = 0; i < list.length; i++) {
              let o; try { o = _charaPressNow(kind, list[i]); } catch (e) { o = { ok: false, err: String(e) }; }
              outs.push(o);
            }
            r = {
              ok: outs.every(function (o) { return o.ok; }),
              kind: kind, results: outs, n: outs.length,
            };
          }
        } catch (e) { r = { ok: false, err: "执行异常: " + e }; }
        r.id = id; r.at = Date.now(); r.ms = Date.now() - t0;
        g_pressRes = r;
      });
      return { queued: true, id: id, hook: g_disp.where, queuedCount: g_dispQ.length };
    } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ↓↓↓ 探索期脚手架（整树遍历 / 堆扫描 / hook / 差分）：**已退役，不再导出**
  //     labCharaGrid / labIconRaw / labCharaLabelText / labPageProbe / labGoComps /
  //     labHookClick / labHookText / labTextEvents / labSummonUnit / labCharaSelect(+Diag)
  find: _rpcSafe(function (reStr) {
    try {
      const re = new RegExp(String(reStr), "i");
      let env = null;
      for (const nd of _walkNodes()) {                 // 读缓存（不算坐标）；名字不匹配就跳过 → 零额外调用
        if (nd.active !== true) continue;
        if (!re.test(nd.name)) continue;
        if (!env) { env = _camEnv(); if (!env) return null; }
        const p = _ndXY(nd, env);                      // 只对候选算坐标（~3 次调用/候选）
        if (p && p.onscreen) return { name: nd.name, x: p.x, y: p.y };
      }
      return null;
    } catch (e) { console.log("[find] 错误: " + e); return null; }
  }),
  // 列出"屏内+激活+名字匹配"的所有节点（DFS 顺序），供 Python 枚举多个同类按钮（如 3 个 DecideButton）
  // 同 find，但**连节点内的标签文字一起返回** → {name, text, x, y}
  //   ★用途：战斗结算那颗按钮在胜/负两页是**同一个 prefab 节点**（名字里都含 NextButton），
  //     靠标签文字分辨：胜利=「下一步」、失败=「重新挑战」（2026-10-12 实测：名字分辨不出来）。
  // ★可选根 `rootName`（2026-10-17）：与 `findList`/`findTextIn` 同一套（[_rootWalkNodes] + 1.5s TTL）。
  //   动机：全树一次 ≈2~3s ✗（实测 `[slow] findTextList 2938/3001/2910ms`，且三次之间隔了多轮 ⇒
  //   1.5s 的遍历缓存救不了），而多数调用找的是**对话框里**的东西（传 `"dialog"` 只走几十个节点 ✓）。
  findText: _rpcSafe(function (reStr, rootName) {
    try {
      const re = new RegExp(String(reStr), "i");
      const uk = findClass("CustomUILabel");
      const root = rootName ? _subtreeRoot(rootName) : null;
      const list = _walkForRoot(rootName, root);
      if (!list) return null;                 // ★显式要的根没了 ⇒ 空（不扫全树，见 [_walkForRoot]）
      let env = null;
      for (const nd of list) {
        if (nd.active !== true) continue;
        if (!re.test(nd.name)) continue;
        if (!env) { env = _camEnv(); if (!env) return null; }
        const p = _ndXY(nd, env);
        if (!p || !p.onscreen) continue;
        let t = null;
        try {
          const go = nd.tr ? _inv(nd.tr, "get_gameObject") : null;
          if (ptrOk(go) && uk && !uk.isNull()) {
            const lb = _compInChildren(go, uk);
            if (ptrOk(lb)) t = _str1(_inv(lb, "get_text"));
          }
        } catch (e) {}
        return { name: nd.name, text: t, x: p.x, y: p.y };
      }
      return null;
    } catch (e) { console.log("[findText] 错误: " + e); return null; }
  }),
  // ★只在某个子树里找文字（用户 2026-10-12："NextButton 的遍历不好，最好能准确定位"）：
  //   root="battle" ⇒ 只走战斗画布（快）；root 传空 ⇒ 整棵树（准但慢）。
  //   Python 侧的策略是**先 battle、找不到再整棵树**，所以这里错了也不会漏点。
  findTextIn: _rpcSafe(function (reStr, rootName, max, minY) {
    const out = [];
    try {
      const re = new RegExp(String(reStr), "i");
      const uk = findClass("CustomUILabel");
      const root = rootName ? _subtreeRoot(rootName) : null;
      if (rootName && !root) return out;                 // 指定了根却拿不到 → 让 Python 走整棵树
      let env = null;
      const cb = function (nd) {
        if (nd.active !== true) return;
        if (!re.test(nd.name)) return;
        if (!env) { env = _camEnv(); if (!env) return; }
        const p = _ndXY(nd, env);
        if (!p || !p.onscreen) return;
        if (minY != null && p.y < minY) return;
        let t = null;
        try {
          const go = nd.tr ? _inv(nd.tr, "get_gameObject") : null;
          if (ptrOk(go) && uk && !uk.isNull()) {
            const lb = _compInChildren(go, uk);
            if (ptrOk(lb)) t = _str1(_inv(lb, "get_text"));
          }
        } catch (e) {}
        out.push({ name: nd.name, text: t, x: p.x, y: p.y });
      };
      // ★`wantCoords` 必须是 **false**（2026-10-16 修，事故复盘）：传 true 会让 agent 给子树里
      //   **每个节点**都算一次屏幕坐标（≈3 次 il2cpp 调用/节点，几百节点 = 上千次 invoke ⇒ 十几秒），
      //   而 `cb` 里本来就只对**名字匹配**的节点算坐标 ⇒ 纯重复劳动。这一句就是"单次探测 16s"的来源。
      //   顺带：带根的遍历走 [_rootWalkNodes]（250ms TTL）⇒ 一轮里 root×名单 多次查询只遍历一次。
      // ★显式要的根没了 ⇒ 什么都不走（不扫全树，见 [_walkForRoot]）
      const _l = _walkForRoot(rootName, root);
      if (_l) { for (const nd of _l) cb(nd); }
    } catch (e) { console.log("[findTextIn] " + e); }
    return (max && out.length > max) ? out.slice(0, max) : out;
  }),
  // findText 的**列表版**：所有命中节点的 {name, text, x, y}。
  //   ★为什么需要：迷宫结算页的数值标签是 **CountUpUILabel**（自己不是文本组件，文本在子节点
  //     的 CustomUILabel 里）→ `get_text` 只会拿到 null（2026-10-12：结算页没分数就是这个原因）。
  //     这里统一走 `_compInChildren` 取子节点文字，与 findText 同一条读法。
  findTextList: _rpcSafe(function (reStr, max, minY, rootName) {
    //   minY（可选）：只收"屏幕 y ≥ minY"的节点 —— 用于定位**屏幕最底部**的按钮
    //   （战斗失败页的「结束/重新挑战」就在底部；2026-10-12）。
    //   ★`rootName`（可选，2026-10-17）：同 `findList`/`findTextIn`，传 `"dialog"` 只走 DialogArea
    //     子树（几十个节点 ✓）⇒ 那种 2~3s 的全树遍历就省了（实测 `[slow] findTextList 2938ms` ✗）。
    const out = [];
    try {
      const re = new RegExp(String(reStr), "i");
      const uk = findClass("CustomUILabel");
      const root = rootName ? _subtreeRoot(rootName) : null;
      const list = _walkForRoot(rootName, root);
      if (!list) return out;                  // ★显式要的根没了 ⇒ 空（不扫全树，见 [_walkForRoot]）
      let env = null;
      for (const nd of list) {
        if (nd.active !== true) continue;
        if (!re.test(nd.name)) continue;
        if (!env) { env = _camEnv(); if (!env) return out; }
        const p = _ndXY(nd, env);
        if (!p || !p.onscreen) continue;
        if (minY != null && p.y < minY) continue;
        let t = null;
        try {
          const go = nd.tr ? _inv(nd.tr, "get_gameObject") : null;
          if (ptrOk(go) && uk && !uk.isNull()) {
            const lb = _compInChildren(go, uk);
            if (ptrOk(lb)) t = _str1(_inv(lb, "get_text"));
          }
        } catch (e) {}
        out.push({ name: nd.name, text: t, x: p.x, y: p.y });
        if (out.length >= (max || 40)) break;
      }
    } catch (e) { console.log("[findTextList] 错误: " + e); }
    return out;
  }),
  // ★加了可选根 `rootName`（2026-10-16）：事件页原来只能**全树**找选项卡（实测 `[slow] findList 2.4~2.7s` ✗），
  //   而事件对话框就在 DialogArea 里 ⇒ 传 `"dialog"` 只走那棵子树（几十个节点 ✓）。不传则维持全树（兼容旧调用）。
  // ★★诊断用（2026-11-08）：同 `findList`，但每个命中额外带**父链**（末 6 层）。
  //   为什么需要：事件选项卡按钮在 `top`（最上层对话框子树）里只找到 **1/2** 颗，另一颗
  //   一定挂在**别的地方**。要决定"抽哪一层当根"（比整个 DialogArea 小、比最上层对话框大），
  //   必须先看清每一颗的父链。
  findListPath: _rpcSafe(function (reStr, rootName, maxDepth) {
    const out = [];
    try {
      const re = new RegExp(String(reStr), "i");
      let root = rootName ? _subtreeRoot(rootName) : null;
      if (!rootName) {
        // ★2026-11-12：无根 = 从**整棵 UI 树的最顶端**走（从 DialogArea 一路 get_parent），
        //   用来定位"不在 view/layer/dialog/top 里"的按钮（如 HOME 的 `ButtonQuest`）。
        //   只在诊断时调用（一次 ~1.8s），正常流程不走这里。
        root = _dialogAreaTr();
        for (let i = 0; i < 12 && root && !root.isNull(); i++) {
          const p = _inv(root, "get_parent");
          if (!p || p.isNull()) break;
          root = p;
        }
      }
      if (!root) return out;
      const env = _camEnv();
      const lim = (maxDepth == null) ? 30 : maxDepth;
      let visited = 0;
      const walk = function (tr, chain, depth) {
        if (!tr || tr.isNull() || depth > lim || visited > 12000) return;
        visited++;
        const cc = _childCountOf(tr);
        for (let i = 0; i < cc; i++) {
          const ch = _inv1i(tr, "GetChild", i);
          if (ch.isNull()) continue;
          let nm = "";
          try { nm = _str(_inv(_inv(ch, "get_gameObject"), "get_name")) || ""; } catch (e) {}
          const nc = chain.concat([nm]);
          if (re.test(nm)) {
            let xy = null;
            if (env) { try { const ss = _screenOf(ch, env.cam, env.mW2S); if (ss) xy = { x: Math.round(ss.x), y: Math.round(env.H - ss.y) }; } catch (e) {} }
            out.push({ name: nm, x: xy ? xy.x : null, y: xy ? xy.y : null, depth: depth + 1, path: nc.slice(-6) });
          }
          walk(ch, nc, depth + 1);
        }
      };
      walk(root, [], 0);
    } catch (e) { out.push({ err: String(e) }); }
    return out;
  }),
  findList: _rpcSafe(function (reStr, rootName) {
    const out = [];
    try {
      const re = new RegExp(String(reStr), "i");
      const root = rootName ? _subtreeRoot(rootName) : null;
      const list = _walkForRoot(rootName, root);
      if (!list) return out;                  // ★显式要的根没了 ⇒ 空（不扫全树，见 [_walkForRoot]）
      let env = null;
      for (const nd of list) {
        if (nd.active !== true) continue;
        if (!re.test(nd.name)) continue;
        if (!env) { env = _camEnv(); if (!env) break; }
        const p = _ndXY(nd, env);
        if (p && p.onscreen) out.push({ name: nd.name, x: p.x, y: p.y });
      }
    } catch (e) { console.log("[findList] 错误: " + e); }
    return out;
  }),
  // ★战斗格子预览页（DialogQuestDetail）一步到位的读法（2026-10-16 加）：
  //   一次**最上层对话框子树**遍历，同时给出 ① 最上层对话框名 ②「挑战」(UIButton_Unit) 坐标
  //   ③ 编组页零件是否在屏（防"预览页其实被编组页盖住 → 按预览页坐标点会点到「战斗开始」"）。
  //   动机：原来是 2 次整树 find（编组页零件交叉验证）+ 1 次（挑战按钮），整树 ≈2s/次
  //   ⇒ 预览页一轮 6s+（实测"看七八秒敌人"）。这里只走"最上层那个 Dialog*"的子树（几十个节点），
  //   且坐标只算给命中的节点（`_rawWalk(cb,false)` 先便宜筛名）。
  //   ★若子树里没找到（页面结构变了），调用方会退回整树 find —— 与本文件 findTextIn 同款兜底策略。
  labQuestDetail: _rpcSafe(function (startBtnRe, rootKind, pathArr) {
    const out = { top: null, start: null, party: false, nodes: 0, ms: 0, err: null };
    const t0 = Date.now();
    try {
      const re = new RegExp(String(startBtnRe || "UIButton_Unit"), "i");
      const partyRe = /^(UnitIcon(L2|L1|C|R1|R2)|ButtonDecide)$/i;
      // ★轻读优先（2026-11-16）：有路径就沿**父子索引链**直达 —— 实测 ~10ms，
      //   而下面"最上层对话框子树遍历"(204 节点) 是 230~480ms。路径失效才继续往下走。
      const nm0 = String(startBtnRe || "UIButton_Unit");
      const slot0 = g_labBtn["QDStart|" + nm0] || _pathFixed("QDStart|" + nm0, nm0);
      // ★2026-11-18：候选根链（与 `labPathPress` 同款）。表里有 `dlg` 页面名就先按名字取层，
      //   其次条目自带 root，最后退 top；跨局回喂（Kotlin 传 rootKind）时以传参为准。
      let rk0 = rootKind || null;
      if (!rk0 && slot0) {
        const c0 = [];
        if (slot0.dlg) c0.push("dlg:" + slot0.dlg);
        if (slot0.root && c0.indexOf(slot0.root) < 0) c0.push(slot0.root);
        if ((slot0.dlg || slot0.root) && c0.indexOf("top") < 0) c0.push("top");
        rk0 = c0.length ? c0 : null;
      }
      const pt0 = (pathArr && pathArr.length) ? pathArr : (slot0 && slot0.path);
      if (rk0 && pt0 && pt0.length) {
        const lb0 = _pathBtnNow(rk0, pt0, nm0, true);
        if (lb0.ok) {
          out.start = { name: nm0, x: lb0.x, y: lb0.y, hit: "路径", ms: lb0.ms };
          // ★party 用**另一个轻读**拿（2026-11-16 用户）：判"编组页是否盖在上面"不需要遍历子树，
          //   直接看最上层对话框名（`_topDialogGo` 只遍历 DialogArea 的少数子节点，~10ms）。
          //   原实现的语义本来就是"预览页被编组页盖住"，用 top 名判断反而更直接。
          try {
            const tt = _topDialogTr();
            if (tt) out.top = _str(_inv(_inv(tt, "get_gameObject"), "get_name"));
            else out.top = null;
            out.party = (out.top || "").indexOf("DialogCommonPartyEdit") >= 0;
            // 顶层不是编组页、但屏上确实有编组页零件（少见）⇒ 仍标记"未检查"，让调用方别当成 false
            if (!out.party && !out.top) out.party = null;
          } catch (e) { out.party = null; }
          out._ms = Date.now() - t0;
          return out;
        }
        out.pathMiss = lb0.err;
      }
      const tr = _topDialogTr();
      if (!tr) { out.err = "取不到最上层对话框"; out._ms = Date.now() - t0; return out; }
      out.top = _str(_inv(_inv(tr, "get_gameObject"), "get_name"));
      const want = [];
      _rawWalk(function (nd) {
        out.nodes++;
        if (nd.active !== true) return;
        if (partyRe.test(nd.name)) out.party = true;
        if (re.test(nd.name)) want.push(nd);
        // 不 return false：子树要整棵走完（节点少，顺便把编组页零件一起看出来）
      }, false, tr);
      if (want.length) {
        const env = _camEnv();
        if (env) {
          for (const nd of want) {
            const p = _ndXY(nd, env);
            if (p && p.onscreen) { out.start = { name: nd.name, x: p.x, y: p.y }; break; }
          }
        }
      }
      // ★对话框子树里没有（实测：挑战按钮常挂在 **View 层**，不在 DialogQuestDetail 子树，
      //   2026-10-20 16480 日志：子树 133 节点找不到 ⇒ 次次掉进 1s 级全树 find 兜底）
      //   ⇒ 走 `labBtn` 同款**路径缓存**：第一次学一次（~1.5s），之后沿路径直达几十 ms；
      //   学到的 root/path 回给 Kotlin 落盘 ⇒ **跨局回喂，连学习都省了**（2026-10-20 用户：
      //   "学了运行结束就没了没价值" —— 持久化之后才有价值）。
      if (!out.start) {
        const nm = String(startBtnRe || "UIButton_Unit");
        const b = _labBtnCore("QDStart|" + nm, nm, rootKind, pathArr, false);
        if (b && b.ok) {
          // ★hit 透传（2026-10-20 用户："每个学过的按钮都有日志吗"）："学习"/"路径" 让 Kotlin 能打日志
          out.start = { name: nm, x: b.x, y: b.y, hit: b.hit || "" };
          if (b.hit === "学习") { out.learnedRoot = b.root; out.learnedPath = b.path; }
        } else {
          // ★诊断（2026-10-20）：canvas 根加上后这里**不该**再静默失败——失败原因透给 Kotlin
          //   （16480 11:04 局：8 场走 find 兜底、学成日志一条没有，失败原因完全看不见）
          out.qdDiag = b ? (b.err || "not-found") : "no-cam-env";
        }
      }
    } catch (e) { out.err = "" + e; }
    out._ms = Date.now() - t0;
    return out;
  }),
  // 全量 dump（慢，少用）：这里必须给所有节点算坐标
  tree: _rpcSafe(function () {
    const out = [];
    try {
      const env = _camEnv();
      if (!env) return out;
      for (const nd of _walkNodes()) {
        if (nd.active !== true) continue;
        const p = _ndXY(nd, env);
        if (p && p.onscreen) out.push({ name: nd.name, x: p.x, y: p.y, d: nd.d });
      }
    } catch (e) {}
    return out;
  }),
  // 259(ViewLabyrinthTop) 是否"挑战中"：true/false；不在该视图或取不到 → None
  labChallenging: _rpcSafe(function () {
    try {
      const vm = _viewManagerInst();
      if (vm.isNull()) return null;
      const cv = vm.add(0x110).readPointer();
      if (cv.isNull()) return null;
      let nm = null;
      try { nm = g_il2cpp.class_get_name(g_il2cpp.object_get_class(cv)).readUtf8String(); } catch (e) {}
      if (!nm || nm.indexOf("ViewLabyrinthTop") < 0) return null;   // 非该视图 → 未知
      const cb = cv.add(0xE8).readPointer();                        // challengeButton
      if (cb.isNull()) return null;
      const go = cb.add(0x18).readPointer();                        // ChallengingObject
      if (go.isNull()) return null;
      const a = _goActive(go);
      return (a === null) ? null : !!a;
    } catch (e) { return null; }
  }),
  // ★战斗设定读取（只读，2026-10-22）：Start 投递到游戏线程 → Poll 取结果。
  //   调用约定：先用 Start，隔 ~120ms 反复 Poll 直到 `pending=false`（Kotlin 侧已封装）。
  battleSettingsStart: _rpcSafe(function () {
    g_battleSetRes = null;
    if (!g_il2cpp) return { queued: false, err: "il2cpp 未就绪" };
    try {
      const queued = runOnGameThread(function () {
        let data;
        try { data = _battleSettingsReadNow(); } catch (e) { data = { ok: false, err: "" + e }; }
        g_battleSetRes = { at: Date.now(), data: data || { ok: false, err: "空结果" } };
      });
      return { queued: !!queued };
    } catch (e) { return { queued: false, err: "" + e }; }
  }),
  battleSettingsPoll: function () {
    if (!g_battleSetRes) return { pending: true };
    const d = g_battleSetRes.data || { ok: false, err: "空结果" };
    const out = {};
    for (const k in d) out[k] = d[k];
    out.pending = false;
    out.at = g_battleSetRes.at;
    return out;
  },

  // ★直调按钮（2026-11-15 · feat/direct-trigger）：不点屏幕，直接触发节点的点击回调。
  //   两段式（同 battleSettings）：Start 投递到常驻派发钩子 → Poll 隔 ~120ms 取结果。
  //   `opt.probe=true` 只探不点（看组件类 / onClick 条数 / 委托方法名）。
  //   结果字段：{ok, via, node, btnCls, onClickOff, onClick:{count,items}, ex, err, id, root, at}
  pressNodeStart: _rpcSafe(function (nameRe, rootName, opt) {
    if (!g_il2cpp) return { queued: false, err: "il2cpp 未就绪" };
    let re;
    try { re = new RegExp(String(nameRe), "i"); } catch (e) { return { queued: false, err: "正则无效: " + nameRe }; }
    if (!_dispInstall()) return { queued: false, err: "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : "") };
    const probe = !!(opt && opt.probe);
    const xy = (opt && opt.xy && opt.xy.length === 2) ? [Number(opt.xy[0]), Number(opt.xy[1])] : null;
    const rn = (rootName && String(rootName)) ? String(rootName) : null;
    const id = ++g_pressSeq;
    g_pressRes = null;
    g_dispQ.push(function () {
      let r;
      try { r = _pressNow(re, rn, { probe: probe, xy: xy }); }
      catch (e) { r = { ok: false, probe: probe, err: "执行异常: " + e }; }
      r.id = id; r.at = Date.now(); r.root = rn;
      g_pressRes = r;
    });
    return { queued: true, id: id, hook: g_disp.where, queuedCount: g_dispQ.length };
  }),
  // ★★2026-11-28：**「出发」按钮直调**（按名字找不到按钮组件的那一类）。
  //   `ViewLabyrinthTop.challengeButton(+0xE8)` 是 `LabyrinthChallengeButton` 结构体，
  //   其中 `Button(+0x10)` 才是 `CustomUIButton`；而名字叫 `labyrinth_thumb_start` 的
  //   GameObject 上**没有**按钮组件 ⇒ `pressNode` 必然报"不是标准按钮"。
  //   这里直接拿字段里的组件去触发（结果同样写进 `g_pressRes`，复用 pressNodePoll 取）。
  pressStartBtn: _rpcSafe(function (opt) {
    if (!g_il2cpp) return { queued: false, err: "il2cpp 未就绪" };
    if (!_dispInstall()) return { queued: false, err: "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : "") };
    const probe = !!(opt && opt.probe);
    const id = ++g_pressSeq;
    g_pressRes = null;
    g_dispQ.push(function () {
      let r;
      try {
        const vm = _viewManagerInst();
        if (!vm || vm.isNull()) throw new Error("no-vm");
        const cv = vm.add(0x110).readPointer();
        if (!ptrOk(cv)) throw new Error("no-view");
        const cls = klassNameOf(cv);
        if (!/ViewLabyrinthTop/i.test(cls)) throw new Error("not-top:" + cls);
        const holder = cv.add(0xE8).readPointer();       // LabyrinthChallengeButton
        if (!ptrOk(holder)) throw new Error("no-btn-holder");
        const comp = holder.add(0x10).readPointer();     // CustomUIButton
        if (!ptrOk(comp)) throw new Error("no-btn-comp");
        const out = { ok: false, probe: probe, via: null, node: "challengeButton",
                      btnCls: "CustomUIButton", onClickOff: null, onClick: null,
                      err: null, ex: null, x: null, y: null, matches: 1 };
        r = _pressCompNow(comp, probe, out, !!(opt && opt.gate));
      } catch (e) { r = { ok: false, probe: probe, err: String(e) }; }
      r.id = id; r.at = Date.now();
      g_pressRes = r;
    });
    return { queued: true, id: id, hook: g_disp.where, queuedCount: g_dispQ.length };
  }),
  // ★★2026-11-28（实测）：`_dispInstall()` 是在**第一次直调时**才装的 —— 实测第一次
  //   `pressNode` 因"钩子还没装"直接失败，调用方就退化到"全树查找 + 坐标点"（日志：findList 774ms
  //   + `点了 ButtonQuest`），而 `[press] 常驻派发钩子已装` 出现在**这次调用之后**。
  //   ⇒ 提供显式预热：导航开始前先调一次，把钩子装好（幂等、几十 ms）。
  // ★2026-11-29：footer 定位诊断（只读）。返回 view 类名 / 父链名字 / UI Root 子节点清单 /
  //   PartsFooter 候选数 / 每个候选子树节点数与 ButtonQuest 命中数。用于定位"四根全 0"到底卡在哪。
  footerDiag: _rpcSafe(function () {
    const out = { vm: false, view: null, parent: null, uiRoot: null, kids: [], cands: [], hits: [] };
    try {
      const vm = _viewManagerInst();
      out.vm = !!(vm && !vm.isNull());
      const cv = out.vm ? vm.add(0x110).readPointer() : null;
      out.view = (cv && ptrOk(cv)) ? klassNameOf(cv) : null;
      const tr = (cv && ptrOk(cv)) ? _inv(cv, "get_transform") : null;
      const area = (tr && !tr.isNull()) ? _inv(tr, "get_parent") : null;
      out.parent = (area && !area.isNull()) ? String(_str(_inv(area, "get_name")) || "") : null;
      const uiRoot = (area && !area.isNull()) ? _inv(area, "get_parent") : null;
      out.uiRoot = (uiRoot && !uiRoot.isNull()) ? String(_str(_inv(uiRoot, "get_name")) || "") : null;
      if (uiRoot && !uiRoot.isNull()) {
        const cnt = _childCountOf(uiRoot);
        out.childCount = cnt;
        for (let i = 0; i < cnt && out.kids.length < 24; i++) {
          let ch = null;
          try { ch = _inv1i(uiRoot, "GetChild", i); } catch (e) { continue; }
          if (!ch || ch.isNull()) continue;
          let nm = "";
          try { nm = String(_str(_inv(ch, "get_name")) || ""); } catch (e) {}
          out.kids.push(nm);
          if (/^PartsFooter/i.test(nm)) out.cands.push(nm);
        }
      }
      const cands = _footerCandidates();
      out.candN = cands.length;
      for (let ci = 0; ci < cands.length; ci++) {
        let lst = null;
        try { lst = _walkForRoot("footer", cands[ci]); } catch (e) {}
        let n = 0;
        if (lst) for (let i = 0; i < lst.length; i++) {
          const nd = lst[i];
          if (nd.active === true && /^ButtonQuest$/.test(nd.name || "")) n++;
        }
        out.hits.push({ i: ci, nodes: lst ? lst.length : 0, btn: n });
      }
    } catch (e) { out.err = String(e); }
    return out;
  }),
  pressEnsure: _rpcSafe(function () {
    if (!g_il2cpp) return { ok: false, err: "il2cpp 未就绪" };
    const ok = _dispInstall();
    return { ok: !!ok, where: g_disp.where || null, err: g_disp.err || null, frames: g_disp.frames | 0 };
  }),
  pressNodePoll: function () {
    if (!g_pressRes) return { pending: true, frames: g_disp.frames, queuedCount: g_dispQ.length };
    const out = {};
    for (const k in g_pressRes) out[k] = g_pressRes[k];
    // ★★2026-11-18：队列自己标的 `pending:true`（`labPartyPress` 串行的中间态）**不能**被这里抹掉 ——
    //   否则调用方（`AgentApi.labPartyPress` 每 120ms 轮询）会在第一件完成时就拿到"完成"。
    if (out.pending !== true) out.pending = false;
    out.hook = g_disp.where;
    out.frames = g_disp.frames;
    return out;
  },
  // ★地图节点按 **BlockId** 直调（2026-11-16）：定位走现有 `_moveLocate`，
  //   定位放 JS 线程（要扫堆，别占游戏线程），触发投递到常驻钩子。
  //   结果同样写进 g_pressRes ⇒ 复用 `pressNodePoll` 取。
  pressPanelStart: _rpcSafe(function (blockId, opt) {
    if (!g_il2cpp) return { queued: false, err: "il2cpp 未就绪" };
    const bid = Number(blockId);
    if (!isFinite(bid)) return { queued: false, err: "blockId 无效: " + blockId };
    if (!_dispInstall()) return { queued: false, err: "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : "") };
    const probe = !!(opt && opt.probe);
    const loc = _locatePanel(bid);
    if (loc.err) return { queued: false, err: loc.err };
    const id = ++g_pressSeq;
    g_pressRes = null;
    g_dispQ.push(function () {
      let r;
      try { r = _pressPanelNow(loc.panel, bid, probe); }
      catch (e) { r = { ok: false, probe: probe, blockId: bid, err: "执行异常: " + e }; }
      r.id = id; r.at = Date.now();
      g_pressRes = r;
    });
    return { queued: true, id: id, blockId: bid, hook: g_disp.where,
             panel: String(loc.panel), prevBlockId: loc.bidBefore, queuedCount: g_dispQ.length };
  }),
  /** 只定位不点：确认「某个 blockId 能不能拿到面板 + 面板 GameObject」 */
  panelLocate: _rpcSafe(function (blockId) {
    const bid = Number(blockId);
    const loc = _locatePanel(bid);
    if (loc.err) return { ok: false, blockId: bid, err: loc.err };
    const go = _panelGo(loc.panel);
    return { ok: ptrOk(go), blockId: bid, panel: String(loc.panel),
             prevBlockId: loc.bidBefore, go: ptrOk(go) ? String(go) : null };
  }),

  /** 钩子/队列状态（诊断："装了没、每帧在跑没"） */
  pressState: function () {
    return { hooked: g_disp.hooked, where: g_disp.where, frames: g_disp.frames,
             jobs: g_disp.jobs, queuedCount: g_dispQ.length, err: g_disp.err };
  },

  // ★按"元素名"取按钮坐标（学一次 → 之后只校验指针，零遍历）—— 刷开局用。
  //   学习只走 **当前 View 子树 + DialogArea 子树**（不是整棵 UI 树，实测整树 ~600 节点/2s）；
  //   之后每次只做：读缓存 Transform → 校验 GameObject 名一致 → 现算屏幕坐标（约 5 次调用）。
  //   校验不过（节点被重建/换页）就作废重学一次，调用方无感。
  // ★`fresh`=true（2026-10-19）：连**进程内**缓存 `g_labBtn[key]` 也一起丢掉 ⇒ 真的重新学一次。
  //   之前 Kotlin 只不传路径，但本进程里上次学的 slot 还在 ⇒ 仍走"路径"命中，白叫一声"重新学"。
  labBtn: _rpcSafe(function (key, name, rootKind, pathArr, fresh) {
    return _labBtnCore(key, name, rootKind, pathArr, fresh);
  }),
  /**
   * ★路径轻读 + 直调（2026-11-16）：root/path 用 `labBtn` 学到的（hit="学习" 时的 root/path，
   *   可落盘跨局回喂）。一次 ≈ **6~12ms**：GetChild×深度 + 坐标 + UIButton + onClick + Execute。
   *   对照：同样的按钮走"最上层对话框子树遍历"是 230~480ms。
   *
   * ★★两段式（2026-11-16 实测教训）：`runtime_invoke` **必须在游戏线程执行**，
   *   在 RPC 线程直接 invoke 会 `Error: breakpoint triggered`（实测）。
   *   ⇒ `probe=true`：同步轻读（只读内存，任何线程安全）；
   *     `probe=false`：投递到常驻钩子（`UICamera.Update`）里执行，返回 {queued,id}，
   *                    结果照旧用 `pressNodePoll()` 取（和 pressNode/pressPanel 共用结果槽）。
   *
   * 返回（probe）: {ok, ms, x, y, name, btnCls, off, cnt, hasExec, via, ex, err}
   */
  /**
   * ★一次性找出"同名节点 ×N"的全部索引链（2026-11-16）：给三选一这类页面录 `LAB_PATHS` 用。
   *   只遍历一次（不是热路径）；返回 {paths:[[i,j,...], ...], kinds:[...]}。
   *   配套用 `labPathPress(root, path, name, true)` 逐条验证坐标，然后抄进 `LAB_PATHS`。
   */
  labPathFindAll: _rpcSafe(function (rootKind, name, max) {
    const t0 = Date.now();
    const roots = _pathRoots();
    let r = null;
    for (const x of roots) if (x.kind === rootKind) { r = x; break; }
    if (!r) return { err: "根不可用: " + rootKind, kinds: roots.map(function (x) { return x.kind; }), ms: Date.now() - t0 };
    const paths = _pathFindAll(r.tr, String(name), max || 8);
    return { root: rootKind, name: String(name), paths: paths, ms: Date.now() - t0 };
  }),
  // ★2026-11-18：路径回溯诊断（`LAB_PATHS` 失效时用它反推真实的索引链）
  //   用法：`pathTrace("DecideButton", "canvas")` → `{root,hits:[{name,path,x,y}]}`
  pathTrace: _rpcSafe(function (re, kind) {
    try { return pathTrace(re, kind); } catch (e) { return { err: String(e) }; }
  }),
  // ★2026-11-24：按 `LAB_PATHS` 的 key 走**结构路径**读一个文本节点的 `get_text`（只读不点）。
  //   用途：购买确认框弹出来后，点确认前读 `ShopBuyInfo|ItemName` 等，和清单目标比对 ——
  //   路径校验走 `_pathAt`+名字校验（与 `_pathBtnNow` 同一套），绝不会靠 y 坐标猜、也不会
  //   读到商店底层的同名标签。返回 `{ok,key,name,text,path,root,err}`。
  labLabelAt: _rpcSafe(function (key) {
    const out = { ok: false, key: String(key), name: null, text: null, path: null, root: null, err: null };
    try {
      const fx = _pathFixed(String(key), null);
      if (!fx) { out.err = "无此路径key"; return out; }
      const kinds = [fx.root || fx.dlg || "top", "dlg:" + fx.dlg];
      const tried = [];
      for (let i = 0; i < kinds.length; i++) {
        const rt = _rootTrOf(kinds[i]);
        if (!ptrOk(rt)) { tried.push(kinds[i] + "=根不可用"); continue; }
        const t2 = _pathAt(rt, fx.path);
        if (!t2 || t2.isNull()) { tried.push(kinds[i] + "=路径无效"); continue; }
        const go = _inv(t2, "get_gameObject");
        if (!ptrOk(go)) { tried.push(kinds[i] + "=无GO"); continue; }
        const nm = _str(_inv(go, "get_name"));
        if (fx.name && nm !== fx.name) { tried.push(kinds[i] + "=" + nm); continue; }
        if (_goActive(go) !== true) { tried.push(kinds[i] + "=" + nm + "(未激活)"); continue; }
        const uk = findClass("CustomUILabel");
        const lb = ptrOk(go) && uk && !uk.isNull() ? _compInChildren(go, uk) : null;
        if (!ptrOk(lb)) { tried.push(kinds[i] + "=无Label组件"); continue; }
        out.ok = true; out.name = nm; out.text = _str1(_inv(lb, "get_text"));
        out.path = fx.path; out.root = kinds[i];
        return out;
      }
      out.err = tried.join(" | ");
    } catch (e) { out.err = String(e); }
    return out;
  }),
  labPathPress: _rpcSafe(function (rootKind, pathArr, name, probe, deep, key) {
    // ★支持只给 key（走 `LAB_PATHS` 固定路径表）：没有 root/path 就从表里取，不学习
    if ((!rootKind || !pathArr || !pathArr.length) && key) {
      const fx = _pathFixed(String(key), name);
      if (fx) {
        if (!name) name = fx.name;
        pathArr = fx.path;
        // ★★2026-11-18：候选根**按优先级降级，命中即止**（用户定调"要准"）：
        //   ① `dlg:<页面名>` —— 名字是稳定指纹，不怕叠层、不怕本局弹框累积导致绝对索引漂移；
        //   ② 条目自带的 root（canvas/view/top，兼容历史条目与回喂的学习结果）；
        //   ③ `top` —— 页面名改版时的兜底，相对链同一套（top 就是某一层的 Transform）。
        const c = [];
        if (fx.dlg) c.push("dlg:" + fx.dlg);
        if (fx.root && c.indexOf(fx.root) < 0) c.push(fx.root);
        if ((fx.dlg || fx.root) && c.indexOf("top") < 0) c.push("top");
        rootKind = c.length ? c : null;
      }
    }
    if (probe) return _pathBtnNow(rootKind, pathArr, name, true, deep);
    if (!g_il2cpp) return { queued: false, err: "il2cpp 未就绪" };
    if (!_dispInstall()) return { queued: false, err: "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : "") };
    const id = ++g_pressSeq;
    g_pressRes = null;
    g_dispQ.push(function () {
      let r;
      try { r = _pathBtnNow(rootKind, pathArr, name, false); }
      catch (e) { r = { ok: false, err: "执行异常: " + e }; }
      r.id = id; r.at = Date.now();
      g_pressRes = r;
    });
    return { queued: true, id: id, hook: g_disp.where, queuedCount: g_dispQ.length };
  }),
  /**
   * ★预热缓存（2026-11-16）：新 session 第一次调用轻读要 **300ms**（findClass / 字段偏移 /
   *   相机环境 / Execute 方法指针全是冷缓存），之后才 6~12ms。
   *   60ms 级轮询前先调一次这个，把首轮尖峰挪走。返回各步耗时，便于诊断。
   */
  labWarm: _rpcSafe(function () {
    const t0 = Date.now();
    const out = { ms: 0, part: {} };
    const step = function (k, fn) {
      const a = Date.now();
      try { fn(); out.part[k] = Date.now() - a; } catch (e) { out.part[k] = "err:" + e; }
    };
    step("CustomUIButton", function () { findClass("CustomUIButton"); });
    step("UIButton", function () { findClass("UIButton"); });
    step("onClickOff", function () {
      const ck = findClass("CustomUIButton");
      if (ck && !ck.isNull()) _fieldOff(ck, "onClick", 6);
    });
    step("EventDelegate", function () { findClass("EventDelegate"); });
    step("mMethodName", function () {
      const ek = findClass("EventDelegate");
      if (ek && !ek.isNull()) _fieldOff(ek, "mMethodName", 2);
    });
    step("edExec", function () { _edExecOf(); });
    step("camEnv", function () { _camEnv(); });
    step("viewMgr", function () { _viewManagerInst(); });
    step("pathRoots", function () { _pathRoots(); });
    step("dialogArea", function () { _topDialogGo(); });
    out.ms = Date.now() - t0;
    return out;
  }),
  // ★轻量"页面签名"：{view, top}。给 Kotlin 侧的按钮坐标缓存做 key ——
  //   同一页 + 同一顶层对话框下按钮位置是稳定的，可以直接点，省掉 2s 级的全树 find。
  uiSig: _rpcSafe(function () {
    try {
      let top = null;
      try { top = _topDialogName(); } catch (e) {}
      return { view: getViewId(), top: (top && top !== "null") ? top : null };
    } catch (e) { return { view: -1, top: null, err: String(e) }; }
  }),
  // ★当前选中的难度数字（公会选择/确认页上那颗"难度N"图标）：
  //   数字是 **UISprite 图标**（不是文字）⇒ 只能读它的 sprite 名（如 labyrinth_icon_difficulty_num_5）。
  //   返回 {sprite:"…", num:5}；读不到时 num=null。
  //   ⚠用途：难度已经等于配置时**不要再去点「难度变更」**（2026-10-19 用户）。
  labDiffNum: _rpcSafe(function () {
    try {
      const sp = findClass("UISprite");
      if (!sp || sp.isNull()) return { sprite: null, num: null, err: "no UISprite" };
      const cands = [];
      for (const nd of _walkNodes()) {
        if (nd.active !== true) continue;
        if (!/difficult/i.test(nd.name)) continue;
        let go = null, comp = null;
        try { go = nd.tr ? _inv(nd.tr, "get_gameObject") : null; } catch (e) {}
        if (!ptrOk(go)) continue;
        try { comp = _compSelf(go, sp); } catch (e) {}
        if (!comp || comp.isNull()) { try { comp = _compInChildren(go, sp); } catch (e) {} }
        let sn = null;
        if (comp && !comp.isNull()) { try { sn = _str1(_inv(comp, "get_spriteName")); } catch (e) {} }
        cands.push({ name: nd.name, sn: sn });
      }
      const hit = cands.find(function (x) { return /^labyrinth_icon_difficulty_num$/i.test(x.name) && x.sn; })
        || cands.find(function (x) { return /difficulty_num/i.test(x.name) && x.sn; });
      const m = hit ? String(hit.sn).match(/(\d+)\s*$/) : null;
      return { cands: cands, sprite: hit ? hit.sn : null, num: m ? parseInt(m[1], 10) : null };
    } catch (e) { return { sprite: null, num: null, err: String(e) }; }
  }),
  // 迷宫内完整状态快照（同 labStatus()，但返回对象给 Python）。
  // 额外带 pageTop = 当前最上层对话框名，供 Python 判"现在到底是哪一页"
  // （statusType 在换页时可能不变、view 也可能不变，只有这个能准确区分）。
  // ★轻量「当前窗口」（2026-11-06 状态机）：只读 DialogArea 顶层的对话框名并归一化，
  //   不构造快照、不扫树。给 60ms 级轮询用（labStatus 要 150~300ms）。
  labTop: _rpcSafe(function () { try { return labTopSnapshot(); } catch (e) { return null; } }),
  // ★轻量「窗口 + 队伍索引」（Boss 三队：切队不换窗口，需要 idx 才判得出）
  labPartyIdx: _rpcSafe(function () { try { return labPartyIdxSnapshot(); } catch (e) { return null; } }),
  // ★极简「当前 View + 是否在战斗」（比赛了 labStatus 快一个数量级）
  labView: _rpcSafe(function () { try { return labViewQuickSnapshot(); } catch (e) { return null; } }),
  // ★轻量「战斗结果原始值」（inBattle / resultEnable / gameState，用于标定胜负判据）
  labBattleResult: _rpcSafe(function () { try { return labBattleResultSnapshot(); } catch (e) { return null; } }),
  // ★轻量「编队页图标清单」（只读长度 + unitId，替代进场/滚动后的固定 1.5s 等待）
  //   ids = 队伍那一排（plate+0xC8）；listIds = 角色一览当前窗口（scrollController+0x70）
  labPartyIcons: _rpcSafe(function () { try { return labPartyIconsSnapshot(); } catch (e) { return null; } }),
  // ★轻量「单个角色图标坐标」（只给命中 uid 的那一个做投影，~20ms）
  //   via="槽位" → 撤人（点队伍那一排）；via="一览"/空 → 加人（点角色一览）
  labPartyIconPos: _rpcSafe(function (uid, via) { try { return labPartyIconPosSnapshot(uid, via); } catch (e) { return null; } }),
  // ★轻量「编队决策包」（ids + members + idx，不读坐标/名字，~25ms）
  labPartyPlan: _rpcSafe(function () { try { return labPartyPlanSnapshot(); } catch (e) { return null; } }),
  // ★★轻量「编队决策**精简读**」（2026-11-07 用户："只取需要的内容就好了"）：
  //   只取决策真正要的字段（队伍/槽位 id/一览 id+vis/按钮坐标…），**不读**每个 icon 的中文 label、
  //   **不返回**页签候选与诊断字段 ⇒ 每轮省掉一大坨序列化+传输+解析。
  //   字段名与 `labParty` 一致 ⇒ Kotlin 侧不用改。
  labPartyLite: _rpcSafe(function () { try { return labPartyLiteSnapshot(); } catch (e) { return null; } }),

  // ★★编组页加/减角色的**轻读**：已选（槽位顺序）+ 可选（池子各格 unitId/已选状态）
  labPartySlots: _rpcSafe(function () { try { return labPartySlotsSnapshot(); } catch (e) { return { ok: false, err: String(e) }; } }),

  // ★★编组页**滚动预热**（2026-11-19）：进页面后调一次，顺序 SetScrollBarValue(0.5) → (0.9)，
  //   把虚拟角色池的格子累积创建出来 ⇒ 之后 add 直调任意角色都不用再滚（结果见 pressNodePoll）。
  //   ★原理：`useUnitIconList` 一屏 8 个、滑走换内容，但格子对象是**累积扩容**的（实测滚到底
  //     List 16→24、滚过的角色不会被踢出）；SetScrollBarValue 自带 clamp + 自动回调更新 List，
  //     不需要 ForceItemUpdate。0.9 而非 1.0：露出半行就够建对象。
  //   ★顺序必须 0.5→0.9（最后停底部）：反着来滚回中段可能回收底部对象。
  labPartyScrollPrime: _rpcSafe(function (opts) {
    const out = { queued: false, err: null, ms: 0 };
    try {
      if (!_dispInstall()) { out.err = "派发钩子装不上"; return out; }
      const gap = (opts && opts.gap != null) ? Math.max(0, opts.gap | 0) : 100;
      // ★2026-11-20（探测）：可传 values 覆盖默认 [0.5,0.9]；每步读回 bar + 池子 uid，
      //   用来实测「SetScrollBarValue(v) → 池子里是哪几个角色」的映射。默认参数行为不变。
      const values = (opts && Array.isArray(opts.values) && opts.values.length)
        ? opts.values.slice() : [0.5, 0.9];
      const readback = !!(opts && opts.readback);
      const t0 = Date.now();
      const log = [];
      g_pressRes = { pending: true, kind: "scrollPrime", steps: log, t0: t0 };

      // 在派发队列里设滚动条（runtime_invoke 必须在游戏线程）
      const pushSet = function (v, atMs) {
        const job = function () {
          const o = { op: "set", v: v, ok: false, ex: null, err: null, ms: Date.now() - t0 };
          try {
            const a = _partyAbs();
            if (a.err) { o.err = a.err; }
            else {
              const sc = a.abs.add(0x70).readPointer();
              if (!ptrOk(sc)) { o.err = "scrollController 为空"; }
              else {
                const m = _findMethodNP(g_il2cpp.object_get_class(sc), "SetScrollBarValue", 1);
                if (!m) { o.err = "没找到 SetScrollBarValue(1)"; }
                else {
                  const val = Memory.alloc(16); val.writeFloat(v);
                  const args = Memory.alloc(8); args.writePointer(val);
                  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
                  g_il2cpp.runtime_invoke(m, sc, args, ex);
                  o.ex = String(ex.readPointer());
                  o.ok = ex.readPointer().isNull();
                  if (!o.ok) o.err = "调用抛异常";
                }
              }
            }
          } catch (e) { o.err = "" + e; }
          log.push(o);
        };
        job.notBefore = t0 + atMs;
        g_dispQ.push(job);
      };
      // ★读回 bar + 池子 uid（探测用）：紧跟每个 set 之后排队，间隔 gap 让游戏刷新 List。
      const pushReadback = function (v, atMs) {
        if (!readback) return;
        const job = function () {
          const o = { op: "read", v: v, bar: null, uid: [], ms: Date.now() - t0 };
          try {
            const a = _partyAbs();
            if (!a.err) {
              o.uid = _partyListIds(a.abs);
              const sc = a.abs.add(0x70).readPointer();
              if (ptrOk(sc)) {
                const m = _findMethodNP(g_il2cpp.object_get_class(sc), "GetScrollBarValue", 0);
                if (m) {
                  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
                  const rv = g_il2cpp.runtime_invoke(m, sc, ptr(0), ex);
                  if (ptrOk(rv)) o.bar = rv.add(0x10).readFloat();
                }
              }
            }
          } catch (e) { o.err = "" + e; }
          log.push(o);
        };
        job.notBefore = atMs;
        g_dispQ.push(job);
      };
      // 默认 [0.5, 0.9]：readback 关时和原逻辑完全一致。
      for (let i = 0; i < values.length; i++) {
        const at = gap * i;
        pushSet(values[i], at);
        pushReadback(values[i], at + gap);
      }

      // 最后读回 poolN / scrollDataMax / bar，确认 List 已扩容
      const finish = function () {
        const o = { op: "done", ok: false, err: null, ms: Date.now() - t0 };
        try {
          const a = _partyAbs();
          if (a.err) { o.err = a.err; }
          else {
            const sc = a.abs.add(0x70).readPointer();
            o.poolN = _partyPoolCount(a.abs);
            if (ptrOk(sc)) {
              try { o.scrollDataMax = sc.add(0x84).readS32(); } catch (e) {}
              const m = _findMethodNP(g_il2cpp.object_get_class(sc), "GetScrollBarValue", 0);
              if (m) {
                const ex = Memory.alloc(8); ex.writePointer(ptr(0));
                const rv = g_il2cpp.runtime_invoke(m, sc, ptr(0), ex);
                if (ptrOk(rv)) { o.bar = rv.add(0x10).readFloat(); }
              }
            }
            o.ok = o.poolN > 0;
          }
        } catch (e) { o.err = "" + e; }
        log.push(o);
        g_pressRes = { pending: false, kind: "scrollPrime", steps: log, ok: !!o.ok,
                       poolN: o.poolN, scrollDataMax: o.scrollDataMax, bar: o.bar,
                       err: o.err, ms: Date.now() - t0 };
      };
      const fin = function () { finish(); };
      fin.notBefore = t0 + gap * (readback ? values.length * 2 : 2);
      g_dispQ.push(fin);

      out.queued = true;
      return out;
    } catch (e) { out.err = "" + e; return out; }
  }),
  // ★★编组页加/减角色的**直调**（两段式）：kind='add'|'remove'，uids=[...]
  //   加 → ScrollController.onClickUnitIcon(UnitIcon)；减 → Plate.onClickUnitIcon(UnitIcon)
  //   每件任务在**游戏线程**重新按 uid 定位（上一次点击会改队伍）⇒ 结果见 pressNodePoll()。
  //   ⚠ 改完不会刷新视图（池子会留白）⇒ 改完重开编组页，或直接 decide。
  labPartyPress: _rpcSafe(function (kind, uids, opts) {
    const out = { queued: false, kind: String(kind), n: 0, gap: 0, err: null };
    try {
      if (kind !== "add" && kind !== "remove") { out.err = "kind 必须是 add / remove"; return out; }
      const list = (uids && uids.length) ? uids : [];
      if (!list.length) { out.err = "uids 为空"; return out; }
      if (!_dispInstall()) { out.err = "派发钩子装不上"; return out; }
      // ★★2026-11-18 实测（用户：一次给队伍加 5 个）：**一次 push 5 件会重复添加** ——
      //   游戏侧"已选"状态的刷新比派发队列慢，`_dispDrain` 只是一帧一件，于是后面几件
      //   仍按旧视图去找、点到同一个格子。⇒ 改成**串行链**：上一件**做完** → 隔 gap 再投下一件。
      //   ★间隔不用 `setTimeout`（QJS timer 粒度 ~100ms，50ms 会被放大成 110ms），
      //     改用 `job.notBefore` 时间戳，由 `_dispDrain` 每帧检查 ⇒ 间隔 = gap + ≤1 帧。
      //   ★实测（2026-11-18，MuMu/8608）5 件总耗时：gap=50 → 400~450ms；gap=20 → 300~380ms
      //     （帧对齐会把 20 放大成 40~60）；**gap=0 → 200~290ms，连续 5 轮 add/remove 全 5/5 无重复**。
      //     ⇒ 默认 0：串行链本身就是同步点（上一件**执行完**才 push 下一件），件间天然隔 ≥1 帧；
      //       而定位是"按 uid 遍历池子数据数组"，不依赖已选视图是否刷新 ⇒ 不会再点重。
      //     `opts.gap` 仍可加大（老版本"一次 push 5 件"就是靠 300ms 延时掩盖这个问题的）。
      const gap = (opts && opts.gap != null) ? Math.max(0, opts.gap | 0) : 0;
      out.gap = gap;
      // `opts.checked=true` 才回读每件的 `wasChecked`（一次 get_gameObject + activeInHierarchy 的
      // runtime_invoke）；默认跳过 —— 批量提速靠的就是"每件只做一次 onClickUnitIcon"。
      const wantChecked = !!(opts && opts.checked);
      const log = [];
      const total = list.length;
      const want = Object.create(null);
      for (let wi = 0; wi < total; wi++) want[list[wi]] = true;
      const t0 = Date.now();
      g_pressRes = { pending: true, kind: String(kind), done: 0, total: total, gap: gap, log: log, t0: t0 };
      let i = 0;
      let absCache = null;      // ★批次内复用：`labPartyFind` 每次都要重扫 DialogArea 子树（~15ms/件）
      let uidMap = null;        // ★预热时建的 uid → {ic,i}
      const step = function (waitMs) {
        if (i >= total) return;
        const uid = list[i++];
        const warm = (i === 1);            // 第一件顺路预热（见 `_partyWarm`）
        const job = function () {
          const o = { uid: uid, ok: false, via: null, err: null, ex: null };
          try {
            let abs = null;
            // ★复用上一件的 abs：同一批次（<1s）页面不会换，重扫子树纯属浪费。
            //   校验用一次数组读（读不到就回退全扫），不碰可能悬空的组件指针。
            if (absCache) {
              try { if (_partyPoolCount(absCache) >= 0) abs = absCache; } catch (e2) { absCache = null; }
            }
            if (!abs) {
              const tA = Date.now();
              const a = _partyAbs();
              o.msAbs = Date.now() - tA;
              if (a.err) { o.err = a.err; }
              else { abs = a.abs; absCache = abs; }
            }
            if (abs) {
              if (warm) { uidMap = _partyWarm(abs, kind, o, want); }
              const tPick = Date.now();
              let hit = null;
              if (uidMap && uidMap[uid]) {
                // 复核一次（点击理论上不重建 icon，但不拿悬空指针去 runtime_invoke）
                const c = uidMap[uid];
                let u = 0; try { u = partyUnitIdOfIcon(c.ic).unitId; } catch (e) {}
                if (u === uid) hit = c;
              }
              if (!hit) {
                // ★撤人从队伍区找、加人从池子找（见 `_partyFindSlotIcon` / `_partyWarm` 注释）
                hit = (kind === "remove") ? _partyFindSlotIcon(abs, uid) : _partyFindPoolIcon(abs, uid);
              }
              o.msPick = Date.now() - tPick;
              if (!hit) { o.err = ((kind === "remove") ? "队伍里没有 " : "池里没有 ") + uid; }
              else {
                o.idx = hit.i;
                if (wantChecked) { o.wasChecked = _partyIconChecked(hit.ic); }
                const tP = Date.now();
                _partyPressIcon(hit.ic, String(kind), o, abs);
                o.msPress = Date.now() - tP;
              }
            }
          } catch (e) { o.err = "" + e; }
          o.ms = Date.now() - t0;
          log.push(o);
          // ★只有**最后一件**做完才置 pending=false：中间态必须留 `pending:true`，
          //   否则 120ms 一次的 `pressNodePoll` 会在第 1 件完成时就返回（删两个 → done=1/total=2）。
          const last = (log.length >= total);
          g_pressRes = { pending: !last, kind: String(kind), done: log.length, total: total,
                         gap: gap, log: log, last: o, ms: Date.now() - t0 };
          if (last) { g_pressRes.msTotal = Date.now() - t0; }
          else { step(gap); }        // ★走 `job.notBefore`（`_dispDrain` 每帧检查），不用 setTimeout
        };
        if (waitMs > 0) job.notBefore = Date.now() + waitMs;
        g_dispQ.push(job);
      };
      step(0);
      out.queued = true;
      out.n = total;
      return out;
    } catch (e) { out.err = "" + e; return out; }
  }),
  // ★2026-11-17：**极轻**「编组页在不在」（零投影、零字段读；给"点前复查"用，比 labPartyLite 轻一个数量级）
  labPartyPresent: _rpcSafe(function () { try { return labPartyPresentSnapshot(); } catch (e) { return null; } }),

  // ★编组页顶部页签（切队伍腾空用；以前每轮都从 labParty 里带 40 个候选回来）
  labPartyTabs: _rpcSafe(function () { try { return labPartyTabsSnapshot(); } catch (e) { return null; } }),
  // ★★**极简分派读**（2026-11-08）：只读分派要的字段（全是内存读）⇒ ~10ms；
  //   全量 labStatus 是 150~300ms（里面有一串同步调游戏方法的 decOI）。 
  labStatusLite: _rpcSafe(function () { try { return labStatusLite(); } catch (e) { return null; } }),
  // ★★**按需读：非分派字段**（2026-11-08）—— ids（event/quest/result/effect/choice）+ LTD 候选清单。
  //   只有个别 handler 用得到 ⇒ 不塞进每轮都跑的分派读（见 [labStatusLite]）。
  labExtra: _rpcSafe(function () { try { return labExtra(); } catch (e) { return null; } }),
  labStatus: _rpcSafe(function () {
    try {
      const t0 = Date.now();
      const st = labSnapshot();
      const t1 = Date.now();
      if (st) {
        st.pageTop = _topDialogName();
        const t2 = Date.now();
        const bs = battleStateSnapshot();     // 纯内存读，几乎零成本
        const t3 = Date.now();
        st.inBattle = bs.inBattle;
        st.battleView = bs.viewClass;
        st.battleState = bs.gameStateName;
        st.battleResultEnable = bs.resultEnable;
        st.battlePlausible = bs.plausible;
        // 细粒度耗时（ms）+ DialogArea 重扫累计次数，供 Python 打日志定位
        st._ms = { snap: t1 - t0, top: t2 - t1, battle: t3 - t2,
                   dlgBfs: g_dlgBfs, vmScans: g_vmScans };
      }
      return st;
    } catch (e) { return null; }
  }),
  // 地图上所有节点面板：blockId / panelState / 屏幕坐标
  labNodes: _rpcSafe(function () {
    // ★★2026-11-22（用户）：**去掉 1.5s 缓存** —— 现在只对 state 0/4 算坐标，读一次几十毫秒；
    //   缓存反而让"换区完成/事件结束"的状态滞后最多 1.5s，影响发现可前往节点的速度。
    try { return labNodesSnapshot(); } catch (e) { return null; }
  }),
  // ★2026-11-22 调试：节点 UI 标记（panelState + Cursor/LockMark/ParentObject 是否激活）
  //   用来判断"事件/选择进行中地图节点是否真的可点"——panelState=4 只是拓扑连通，不一定能点。
  labNodeMarks: _rpcSafe(function () {
    const out = [];
    try {
      const ltd = _findLTD();
      if (!ltd) return { err: "no-ltd", nodes: out };
      const vm = _findVM(ltd);
      if (!vm) return { err: "no-vm", nodes: out };
      const partsMap = vm.add(0xD0).readPointer();
      if (!ptrOk(partsMap)) return { err: "no-partsMap", nodes: out };
      const listObj = partsMap.add(0x70).readPointer();
      if (!ptrOk(listObj)) return { err: "no-list", nodes: out };
      const count = _listCount(listObj);
      for (let i = 0; i < count; i++) {
        const panel = _listItem(listObj, i);
        if (panel.isNull()) continue;
        const pd = panel.add(0x70).readPointer();
        if (!ptrOk(pd)) continue;
        const mi = pd.add(0x10).readPointer();
        if (!ptrOk(mi)) continue;
        const rec = { blockId: decOI(mi.add(0x34)), panelState: panel.add(0x90).readS32() };
        // ★currentAnimationName @0x78（String）：selectable_in = 正在点亮入场，selectable_idle = 稳定可点
        try { const s = panel.add(0x78).readPointer(); rec.anim = ptrOk(s) ? (_str1(s) || "") : null; } catch (e) {}
        // ★button @0x28（CustomUIButton）.isEnabled
        try {
          const b = panel.add(0x28).readPointer();
          if (ptrOk(b)) {
            const k2 = g_il2cpp.object_get_class(b);
            const m = _findMethodNP(k2, "get_isEnabled", 0) || findMethodAny(k2, "get_isEnabled");
            if (m) {
              const ex = Memory.alloc(8); ex.writePointer(ptr(0));
              const r = g_il2cpp.runtime_invoke(m, b, ptr(0), ex);
              if (ex.readPointer().isNull() && r && !r.isNull()) rec.btnEnabled = (r.add(0x10).readU8() !== 0);
            }
          }
        } catch (e) {}
        out.push(rec);
      }
    } catch (e) { return { err: String(e), nodes: out }; }
    return { count: out.length, nodes: out };
  }),
  // ★2026-11-22 调试：dump 最上层对话框子树的**动画组件**（找 3 屏演出的加速开关）
  //   Animator.speed / Animation / UITweener / Spine 等。一次结算采一次，不依赖外部时机。
  labDumpComps: _rpcSafe(function () {
    const out = { top: "", nodes: 0, hits: [], err: null };
    try {
      const t = _topDialogGo(true);
      if (!t || !t.go || t.go.isNull()) return { err: "no-top" };
      out.top = String(t.name || "");
      const names = ["Animator", "Animation", "UIPlayTween", "UITweener", "TweenAlpha",
                     "TweenScale", "CustomUIButton", "UIButton", "UIWidget", "ParticleSystem",
                     "CustomUISpinePlayer", "CustomUIAnimationPlayer", "CustomUIEffect"];
      const classes = {};
      for (const nm of names) { const k = findClass(nm); if (k && !k.isNull()) classes[nm] = k; }
      // ★根只认**壳自己的 Transform**；取不到就**直接放弃**（绝不回退 canvas——实测 canvas 5364 节点、
      //   `_walkForRoot` 3.8s，会与结算重活叠加把游戏线程堵死）
      let rootTr = null;
      try { rootTr = _dlgRootByName(out.top); } catch (e) {}
      if (!ptrOk(rootTr)) { out.err = "no-shell-root:" + out.top; return out; }
      const list = (ptrOk(rootTr) ? _walkForRoot("dumpComps_" + out.top, rootTr) : null) || [];
      out.nodes = list.length;
      // ★限制节点数：4936 个 × 13 类会卡死；只扫前 400 个 active 节点
      for (let i = 0; i < list.length && out.hits.length < 60 && i < 400; i++) {
        const nd = list[i];
        if (!nd || !nd.tr || nd.active !== true) continue;
        let go = null;
        try { go = _inv(nd.tr, "get_gameObject"); } catch (e) { continue; }
        if (!ptrOk(go)) continue;
        for (const nm in classes) {
          // ★用 _compSelfTry（和 labExBtn 同款、实测可用），不用 GetComponent(Type)
          let c = null;
          try { c = _compSelfTry(go, classes[nm]); } catch (e) {}
          if (!ptrOk(c)) continue;
          const rec = { node: nd.name, comp: nm };
          if (nm === "Animator") {
            try { const r = _inv(c, "get_speed"); if (r && !r.isNull()) rec.speed = r.add(0x10).readFloat(); } catch (e) {}
            try { const r = _inv(c, "get_enabled"); if (r && !r.isNull()) rec.enabled = (r.add(0x10).readU8() !== 0); } catch (e) {}
          } else if (nm === "UIWidget") {
            try { const r = _inv(c, "get_alpha"); if (r && !r.isNull()) rec.alpha = r.add(0x10).readFloat(); } catch (e) {}
          } else if (nm === "UITweener" || nm === "UIPlayTween" || nm === "TweenAlpha" || nm === "TweenScale") {
            try { const r = _inv(c, "get_enabled"); if (r && !r.isNull()) rec.enabled = (r.add(0x10).readU8() !== 0); } catch (e) {}
            try { const r = _inv(c, "get_duration"); if (r && !r.isNull()) rec.dur = r.add(0x10).readFloat(); } catch (e) {}
          }
          out.hits.push(rec);
          break;
        }
      }
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★2026-11-22（用户"2/3屏加速做掉"）：把当前顶框子树里所有 **Animator.speed** 设大，
  //   Spine/Animation 瞬间播完 —— 3 屏（演出壳）/2 屏（滚分）实测都是 Animator 驱动（speed=1.0）。
  //   用 runtime_invoke 调 `set_speed(float)`（Animator.speed 是 native 属性、无托管字段可直写）。
  labSpeedupAnim: _rpcSafe(function (speed) {
    const sp = (typeof speed === "number" && speed > 0) ? speed : 50;
    const out = { ok: false, top: "", count: 0, err: null };
    try {
      const t = _topDialogGo(true);
      if (!t || !t.go || t.go.isNull()) { out.err = "no-top"; return out; }
      out.top = String(t.name || "");
      // ★只认壳自己的 Transform（不回退 canvas：全树遍历会卡死游戏线程）
      let rootTr = null;
      try { rootTr = _dlgRootByName(out.top); } catch (e) {}
      if (!ptrOk(rootTr)) { out.err = "no-shell-root:" + out.top; return out; }
      const kA = findClass("Animator");
      if (!kA || kA.isNull()) { out.err = "no-Animator"; return out; }
      const mSet = _findMethodNP(kA, "set_speed", 1);
      if (!mSet) { out.err = "no-set_speed"; return out; }
      const ex = Memory.alloc(8);
      const args = Memory.alloc(8);
      const fbuf = Memory.alloc(8);
      fbuf.writeFloat(sp);
      args.writePointer(fbuf);
      const scan = function (tr, depth) {
        // ★深度/数量都收紧（_compSelfTry 是 GetComponentInChildren，逐节点调很贵）
        if (!ptrOk(tr) || depth > 4 || out.count >= 20) return;
        let go = null;
        try { go = _inv(tr, "get_gameObject"); } catch (e) { return; }
        if (!ptrOk(go)) return;
        let actv = true;
        try { const a = _goActive(go); actv = (a !== false); } catch (e) {}
        if (actv) {
          let c = null;
          try { c = _compSelfTry(go, kA); } catch (e) {}
          if (ptrOk(c)) {
            try {
              ex.writePointer(ptr(0));
              g_il2cpp.runtime_invoke(mSet, c, args, ex);
              if (ex.readPointer().isNull()) out.count++;
            } catch (e) {}
          }
        }
        const cc = _childCountOf(tr);
        for (let i = 0; i < cc && i < 40 && out.count < 20; i++) {
          let ch = null;
          try { ch = _inv1i(tr, "GetChild", i); } catch (e2) { continue; }
          scan(ch, depth + 1);
        }
      };
      scan(rootTr, 0);
      out.ok = out.count > 0;
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★★2026-12-05（用户"三选一/n选一卡片出场提速"）：把**当前**选卡页的出场动画压掉。
  //   ① 壳 + 每张卡的 `Animator.speed` 设大 —— `in`/`choice` 剪辑瞬间播完。**动画事件照常触发**；
  //      绝不能用 `Animator.Play(name, 0, 0.99)` 跳帧（会跳过 animation event ⇒ 回调不触发 ⇒ 状态机断）。
  //   ② `LabyrinthDefineData.EventSelectPartsInDelayTime(+0x28)` 写 0 ⇒ 三张卡不再依次出场。
  //   覆盖 `DialogLabyrinthSelection`（遗物/门票/角色三选一）与 `DialogLabyrinthEvent`（事件 n 选 1）。
  //   只读字段 + 写两个内存位置，不点任何东西；实测 ~10ms。
  //   返回 {ok, top, shell, cards, speeds:[…], ie:[…], execChoice, delay, delayAfter, err, ms}
  //   · speeds = 每个被改的 Animator 改之前的 speed（"?" = 读不到）
  //   · ie     = 每张卡的 `animationIE` 指针是否非空（1 = 出场动画还在跑；只做诊断，不参与判据）
  labSelSpeedup: _rpcSafe(function (speed) {
    const sp = (typeof speed === "number" && speed > 0) ? speed : 50;
    const out = { ok: false, top: "", shell: 0, cards: 0, speeds: [], ie: [],
                  execChoice: null, delay: null, delayAfter: null, err: null, ms: 0 };
    const t0 = Date.now();
    try {
      if (g_il2cpp && g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
      const t = _topDialogGo();
      out.top = _normWindowName(t ? String(t.name || "") : "");
      const isSel = out.top.indexOf("DialogLabyrinthSelection") === 0;
      const isEv = out.top.indexOf("DialogLabyrinthEvent") === 0;
      if (!isSel && !isEv) { out.err = "not-selection-page:" + out.top; out.ms = Date.now() - t0; return out; }
      const d = _dlgBaseComp(t.go) || _dlgCommonComp(t.go);
      if (!ptrOk(d)) { out.err = "no-dialog-comp"; out.ms = Date.now() - t0; return out; }
      const kA = findClass("Animator");
      if (!kA || kA.isNull()) { out.err = "no-Animator"; out.ms = Date.now() - t0; return out; }
      const mSet = _findMethodNP(kA, "set_speed", 1);
      if (!mSet) { out.err = "no-set_speed"; out.ms = Date.now() - t0; return out; }
      const args = Memory.alloc(8), fbuf = Memory.alloc(8), ex = Memory.alloc(8);
      fbuf.writeFloat(sp); args.writePointer(fbuf);
      const setSp = function (an) {
        if (!ptrOk(an)) return false;
        let before = "?";
        try { const r = _inv(an, "get_speed"); if (r && !r.isNull()) before = String(Math.round(r.add(0x10).readFloat() * 100) / 100); } catch (e) {}
        try { ex.writePointer(ptr(0)); g_il2cpp.runtime_invoke(mSet, an, args, ex); } catch (e) { return false; }
        out.speeds.push(before);
        return true;
      };
      // ① 壳自己的 AnimatorFunction(+0x100) → animator(+0x20)
      const shellAf = d.add(0x100).readPointer();
      if (ptrOk(shellAf)) { if (setSp(shellAf.add(0x20).readPointer())) out.shell = 1; }
      // ② 卡：partsItemView / partsEventView(+0x140) → 卡的父节点（sel +0x20 / ev +0x28）
      const view = d.add(0x140).readPointer();
      if (ptrOk(view)) {
        const root = view.add(isSel ? 0x20 : 0x28).readPointer();
        const kAF = findClass("AnimatorFunction");
        const cc = ptrOk(root) ? _childCountOf(root) : 0;
        for (let i = 0; i < cc && i < 6; i++) {
          let ch = null, go = null, an = ptr(0);
          try { ch = _inv1i(root, "GetChild", i); } catch (e) { continue; }
          if (!ptrOk(ch)) continue;
          try { go = _inv(ch, "get_gameObject"); } catch (e) { continue; }
          if (!ptrOk(go)) continue;
          // 卡上挂的是 PartsSelection(Item|Event)Info → 自带 AnimatorFunction(+0x20) → animator(+0x20)
          if (kAF && !kAF.isNull()) {
            let af = null;
            try { af = _compSelfTry(go, kAF); } catch (e) {}
            if (ptrOk(af)) an = af.add(0x20).readPointer();
          }
          if (!ptrOk(an)) { try { an = _compSelfTry(go, kA); } catch (e) {} }
          if (setSp(an)) out.cards++;
        }
        // ③ 诊断：每张卡的 animationIE 是否还在跑（sel +0xE0 / ev +0xB8；列表来自 view)
        const lst = view.add(isSel ? 0x28 : 0x30).readPointer();
        if (ptrOk(lst)) {
          const ln = _listCount(lst) | 0;
          for (let i = 0; i < ln && i < 6; i++) {
            try {
              const it = _listItem(lst, i);
              if (!ptrOk(it)) { out.ie.push(null); continue; }
              out.ie.push(ptrOk(it.add(isSel ? 0xE0 : 0xB8).readPointer()) ? 1 : 0);
            } catch (e) { out.ie.push(null); }
          }
        }
        if (isEv) { try { out.execChoice = d.add(0x198).readU8(); } catch (e) {} }
      }
      // ④ 卡与卡之间的出场间隔（事件页"三张依次出现"的根源）→ 0
      try {
        const kD = findClass("LabyrinthDefineData");
        const mI = (kD && !kD.isNull()) ? findMethodAny(kD, "get_Instance") : null;
        if (mI) {
          const ex2 = Memory.alloc(8); ex2.writePointer(ptr(0));
          const inst = g_il2cpp.runtime_invoke(mI, ptr(0), ptr(0), ex2);
          if (inst && !inst.isNull() && ex2.readPointer().isNull()) {
            out.delay = Math.round(inst.add(0x28).readFloat() * 1000) / 1000;
            inst.add(0x28).writeFloat(0.0);
            out.delayAfter = Math.round(inst.add(0x28).readFloat() * 1000) / 1000;
          }
        }
      } catch (e) { if (!out.err) out.err = String(e); }
      out.ok = (out.shell + out.cards) > 0 || out.delay !== null;
    } catch (e) { out.err = String(e); out.ok = false; }
    out.ms = Date.now() - t0;
    return out;
  }),
  // ★★2026-12-05（用户"战斗倍速"）：改 `UnityEngine.Time.timeScale`。
  //   进战斗时写 x（>1 = 加速），App 侧 **1s 一次回读**、发现被游戏改回就重写，认出结算页后写回改前的值。
  //   等价 pcrtool 的 ub_booster，但**不用 hook**（用户不偏好 hook）：`Time.timeScale` 是 native 静态属性，
  //   读 `get_timeScale` / 写 `set_timeScale(float)`，都走 runtime_invoke（与 Animator.speed 同款写法）。
  //   ★为什么必须"回读+重写"：实测 PCR 进战斗时自身就把 timeScale 设成 **4.0**（自带 4 倍速），
  //   且会**反复写回 4.0**（一场 9s 战斗被改回 5 次）⇒ 只写一次几秒内就失效。
  //   硬性安全阀：
  //     ① 入参非有限数或 <=0 ⇒ 按 1.0 处理（调用方任何情况下都能拿它当"复位"用）；
  //     ② 写之前读到 <=0 / NaN ⇒ **拒绝写**（timeScale=0 会冻住游戏，部分代码还拿它做除数）；
  //     ③ before/after 都回传，调用方据此判断有没有真生效。
  //   ★入参传 **null/不传** ⇒ 只读模式（`ro:true`，after=before，不写）—— 战斗中周期性
  //     查"倍速还在不在"用它（避免我们自己的写把游戏写回的值盖掉、看不到真相）。
  //   返回 {ok, before, after, ro, spd, quad, gs, err, ms}
  //   ★`detail` 非 0 时顺带读**4.0 的来源**：BattleManager 上的
  //     `isSpeedMode(+0x152)` / `isBattleSpeedQuadruple(+0x154)` / `gameState(+0x1DC)`
  //     —— 游戏里 1/2/4 倍速就是这两个 bool（2 倍 / 4 倍）换算出来的，用来验证 timeScale==4 时它们是不是 1/1。
  labTimeScale: _rpcSafe(function (x, detail) {
    const out = { ok: false, before: null, after: null, ro: false, spd: null, quad: null, gs: null, err: null, ms: 0 };
    const t0 = Date.now();
    const bare = function () { out.ms = Date.now() - t0; return out; };
    try {
      const ro = (x === null || x === undefined);
      const want = (typeof x === "number" && isFinite(x) && x > 0) ? x : 1;
      const k = _timeKlass();
      if (!k || k.isNull()) { out.err = "no-Time"; return bare(); }
      if (g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
      const mGet = _findMethodNP(k, "get_timeScale", 0) || findMethodAny(k, "get_timeScale");
      const mSet = _findMethodNP(k, "set_timeScale", 1) || findMethodAny(k, "set_timeScale");
      if (!mGet) { out.err = "no-get_timeScale"; return bare(); }
      if (!mSet && !ro) { out.err = "no-set_timeScale"; return bare(); }
      const ex = Memory.alloc(8);
      ex.writePointer(ptr(0));
      const r = g_il2cpp.runtime_invoke(mGet, ptr(0), ptr(0), ex);
      if (r && !r.isNull() && ex.readPointer().isNull()) out.before = Math.round(r.add(0x10).readFloat() * 1000) / 1000;
      if (out.before === null) { out.err = "read-before-failed"; return bare(); }
      if (detail) {
        // 来源探查（只在 apply 那一发请求）：1 次 ViewManager + 4 次字段读，失败不影响主流程
        try {
          const vm = _viewManagerInst();
          const cv = (vm && !vm.isNull()) ? vm.add(0x110).readPointer() : null;
          if (ptrOk(cv) && String(klassNameOf(cv) || "").indexOf("ViewBattle") >= 0) {
            const bm = cv.add(0x100).readPointer();
            if (ptrOk(bm)) {
              out.spd = bm.add(0x152).readU8() !== 0 ? 1 : 0;
              out.quad = bm.add(0x154).readU8() !== 0 ? 1 : 0;
              out.gs = bm.add(0x1DC).readS32();
            }
          }
        } catch (e) {}
      }
      if (ro) { out.ro = true; out.after = out.before; out.ok = true; return bare(); }
      if (!(out.before > 0)) { out.err = "before<=0:" + out.before; return bare(); }
      const args = Memory.alloc(8), fbuf = Memory.alloc(8);
      fbuf.writeFloat(want); args.writePointer(fbuf);
      ex.writePointer(ptr(0));
      g_il2cpp.runtime_invoke(mSet, ptr(0), args, ex);
      if (!ex.readPointer().isNull()) { out.err = "set_timeScale-threw"; return bare(); }
      ex.writePointer(ptr(0));
      const r2 = g_il2cpp.runtime_invoke(mGet, ptr(0), ptr(0), ex);
      if (r2 && !r2.isNull() && ex.readPointer().isNull()) out.after = Math.round(r2.add(0x10).readFloat() * 1000) / 1000;
      out.ok = (out.after !== null);
      if (!out.ok) out.err = "read-after-failed";
    } catch (e) { out.err = String(e); }
    return bare();
  }),
  // ★cs166 诊断（只读）：一次读全 `UnityEngine.Time` 的"速度相关"静态属性 ——
  //   `{ts, dt, udt, mdt, t, rts, fc}` = timeScale / deltaTime / unscaledDeltaTime /
  //   maximumDeltaTime / Time.time（游戏时间，按 timeScale 走）/ realtimeSinceStartup（真实墙钟）/ frameCount。
  //   **要解决的问题**：timeScale 写 10 与写 60 的战斗时长看着一样（旧结论）。
  //   实测结论（2026-12-06）：**写 60 真生效**（头 1s 实测 ≈62×，`dt ≈ udt × ts`，0.008×60≈0.5）
  //   ⇒ 不存在 `maximumDeltaTime` 上限；同关卡对比 60 比 10 快约 1.8×（6.0s → 3.2s），
  //   剩下的天花板是"按帧推进"（每步动作至少 1 帧），不是 timeScale。
  //   用法：隔一段时间取两次，(Δt / Δrts) = 实测有效倍率；`Δfc / Δrts` = 实际帧率。
  labTimeProbe: _rpcSafe(function () {
    const out = { ok: false, ts: null, dt: null, udt: null, mdt: null, t: null, rts: null, fc: null, err: null, ms: 0 };
    const t0 = Date.now();
    const bare = function () { out.ms = Date.now() - t0; return out; };
    try {
      const k = _timeKlass();
      if (!k || k.isNull()) { out.err = "no-Time"; return bare(); }
      if (g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
      const F = function (name) {
        const m = _findMethodNP(k, name, 0) || findMethodAny(k, name);
        if (!m) return null;
        const ex = Memory.alloc(8); ex.writePointer(ptr(0));
        const r = g_il2cpp.runtime_invoke(m, ptr(0), ptr(0), ex);
        if (!r || r.isNull() || !ex.readPointer().isNull()) return null;
        return r.add(0x10).readFloat();
      };
      out.ts = F("get_timeScale");
      out.dt = F("get_deltaTime");
      out.udt = F("get_unscaledDeltaTime");
      out.mdt = F("get_maximumDeltaTime");
      out.t = F("get_time");
      out.rts = F("get_realtimeSinceStartup");
      const mf = _findMethodNP(k, "get_frameCount", 0) || findMethodAny(k, "get_frameCount");
      if (mf) {
        const ex = Memory.alloc(8); ex.writePointer(ptr(0));
        const r = g_il2cpp.runtime_invoke(mf, ptr(0), ptr(0), ex);
        if (r && !r.isNull() && ex.readPointer().isNull()) out.fc = r.add(0x10).readS32();
      }
      out.ok = (out.ts !== null);
      if (!out.ok) out.err = "read-timeScale-failed";
    } catch (e) { out.err = String(e); }
    return bare();
  }),
  // ★cs167 实验：读写 `BattleManager+0x164 settingBattleMaxSpeed`（int，游戏自带战斗速度 = 4）。
  //   **为什么试它**：游戏在战斗里反复把 `Time.timeScale` 写回 4.0，我们只能 1s 抢写一次、平均有效
  //   倍率只有 10~30×。如果游戏是"读这个字段来决定写回多少"，那把它改成 60 就能让**游戏自己**
  //   维持 60，彻底不用抢写。
  //   **安全性**：这是**每场战斗实例**上的字段（BattleManager 随战斗创建/销毁），不是玩家配置；
  //   若游戏在战斗内按自己的配置把它写回 4，本实验自然失效（回读 before/after + 战斗内 counter 能看出来）。
  //   入参 `null` ⇒ 只读。返回 {ok, before, after, counter, cls, err}
  //   `counter` = `+0x160 ChangeSpeedOverwriteFieldCounter`（游戏自己数的"速度被外部改写"次数）。
  // ★cs174（2026-12-06，用户"用 hook 找到 4.0 的来源"）：**直写 4.0 的源头** ——
  //   `BattleTimeScale`（`BattleManager+0x4C0`）的 `baseTimeScale`(+0x18)。
  //   证据链：cs173 反汇编 `+0x49c2183` 处读到的"常量"是 1.0（不是 4.0），且那一处是
  //   `movss xmm0,[rip-0x3925233]`→存栈→`call get_BaseTimeScale()`→`mulss xmm0,[rsp]`→`call set_timeScale`；
  //   另一个写点 `updateSlowEffect` 的 MoveNext 走同一套。hook 的值分布是 1→3.99 的**渐变**（4/3.6/3.5/3.3/2.4…）
  //   ⇒ 4.0 不是字面常量，而是 `baseTimeScale × 缓动系数` 里的 base。把 base 写成 60，游戏自己每帧就写 60，
  //   不用再靠 hook 抢写（本 RPC 就是"从源头掐掉"的入口，v=null 只读）。
  //   顺带回传 `speedUpRate`(+0x2C)/`speedupFlag`(+0x28)/`isSpeedQuadruple`(+0x30)。
  // ★★cs175（2026-12-06）实测修正：**4.0 是 `speedUpRate`，不是 `baseTimeScale`** ——
  //   cs174 一跑就看清了：`baseTimeScale` 读出来是 **1.0**（写 60 也确实写进去了，但结算时被游戏改回 1.0），
  //   而同一个 `BattleTimeScale` 上 `speedUpRate=4`、`speedupFlag=1`、`isSpeedQuadruple=1`，
  //   hook 抓到的写值仍是 4 / 3.68 / 2.5 / 0.8（= `rate × 缓动系数`）⇒ `get_BaseTimeScale()` 在
  //   `speedupFlag` 为真时返回的是 **`speedUpRate`**（`baseTimeScale` 只在没加速时用）。
  //   所以这里改成可分别写 `base`(+0x18) / `rate`(+0x2C) / `quad`(+0x30)。
  labBaseTs: _rpcSafe(function (v, vRate, vQuad) {
    const out = { ok: false, cls: "", btsCls: "", before: null, after: null, rate: null, rateAfter: null, flag: null, quad: null, quadAfter: null, err: null };
    try {
      if (g_il2cpp && g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
      const vm = _viewManagerInst();
      const cv = (vm && !vm.isNull()) ? vm.add(0x110).readPointer() : null;
      if (!ptrOk(cv) || String(klassNameOf(cv) || "").indexOf("ViewBattle") < 0) { out.err = "no-ViewBattle"; return out; }
      const bm = cv.add(0x100).readPointer();
      if (!ptrOk(bm)) { out.err = "no-BattleManager"; return out; }
      out.cls = String(klassNameOf(bm) || "");
      const bts = bm.add(0x4C0).readPointer();
      if (!ptrOk(bts)) { out.err = "no-BattleTimeScale"; return out; }
      out.btsCls = String(klassNameOf(bts) || "");
      out.before = bts.add(0x18).readFloat();
      out.rate = bts.add(0x2C).readFloat();
      out.flag = bts.add(0x28).readU8();
      out.quad = bts.add(0x30).readU8();
      const num = function (x) { return (typeof x === "number" && isFinite(x)) ? x : null; };
      const wb = num(v), wr = num(vRate), wq = num(vQuad);
      if (wb !== null) bts.add(0x18).writeFloat(wb > 0 ? wb : 1);
      if (wr !== null) bts.add(0x2C).writeFloat(wr > 0 ? wr : 1);
      if (wq !== null) bts.add(0x30).writeU8(wq > 0 ? 1 : 0);
      out.after = bts.add(0x18).readFloat();
      out.rateAfter = bts.add(0x2C).readFloat();
      out.flag = bts.add(0x28).readU8();
      out.quadAfter = bts.add(0x30).readU8();
      out.ok = true;
      if (wb !== null && Math.abs(out.after - (wb > 0 ? wb : 1)) > 0.01) { out.ok = false; out.err = "base-write-mismatch"; }
      if (wr !== null && Math.abs(out.rateAfter - (wr > 0 ? wr : 1)) > 0.01) { out.ok = false; out.err = "rate-write-mismatch"; }
      if (wq !== null && out.quadAfter !== (wq > 0 ? 1 : 0)) { out.ok = false; out.err = "quad-write-mismatch"; }
    } catch (e) { out.err = String(e); }
    return out;
  }),
  labBmSpeed: _rpcSafe(function (v) {
    const out = { ok: false, before: null, after: null, counter: null, cls: "", err: null };
    try {
      if (g_il2cpp && g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
      const vm = _viewManagerInst();
      const cv = (vm && !vm.isNull()) ? vm.add(0x110).readPointer() : null;
      if (!ptrOk(cv) || String(klassNameOf(cv) || "").indexOf("ViewBattle") < 0) { out.err = "no-ViewBattle"; return out; }
      const bm = cv.add(0x100).readPointer();
      if (!ptrOk(bm)) { out.err = "no-BattleManager"; return out; }
      out.cls = String(klassNameOf(bm) || "");
      out.before = bm.add(0x164).readS32();
      out.counter = bm.add(0x160).readS32();
      if (v === null || v === undefined) { out.after = out.before; out.ok = true; return out; }
      const want = (typeof v === "number" && isFinite(v)) ? (v | 0) : 4;
      bm.add(0x164).writeS32(want);
      out.after = bm.add(0x164).readS32();
      out.counter = bm.add(0x160).readS32();
      out.ok = (out.after === want);
      if (!out.ok) out.err = "write-mismatch";
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★★cs168 战斗倍速 **hook**（对齐 pcrtool `worker/js/ub_booster.js` 的做法，用户 2026-12-06 指定）：
  //   pcrtool 的写法值得照抄的关键三点：
  //     ① **不改寄存器**：`onEnter` 只记下游戏这次想写的值，`onLeave` 里用 NativeFunction
  //        **再补一发**目标值（改 xmm0 要赌 Frida 的 xmm 写支持，风险高）；
  //     ② `forcing` **重入保护**：我们补写的那一发会再次进 hook，必须原地放过，否则栈爆；
  //     ③ **只在战斗推进中动手**（pcrtool 读 `BattleManager.gameState == PLAY(0)`），
  //        且入参 <=0/NaN（暂停/冻结）绝不覆盖 —— 这两条是不把游戏写死的关键。
  //   与 pcrtool 的差别：地址不用 RVA 常量，改为 `Time.set_timeScale` 的 `MethodInfo.methodPointer`
  //   过 `_resolveThunk`（跳板）—— 跨版本/跨渠道更稳，跟本项目其它 hook 一致。
  //   失败（无 Time 类 / 找不到方法 / 指针空）只回报 err，**调用方继续用 1s 抢写兜底**，不影响开局。
  //   入参：`on=false` 关（保留已装的 hook，仅置标志，不 detach —— detach 有风险）；
  //        `target` 目标倍率（<=0 按 10）。
  labTsHook: _rpcSafe(function (on, target) {
    const out = { ok: false, on: false, target: null, addr: null, hits: null, err: null };
    try {
      const want = (typeof target === "number" && isFinite(target) && target > 0) ? target : 10;
      if (!on) {
        if (g_tsHook) g_tsHook.on = false;
        out.ok = true; out.on = false;
        out.target = g_tsHook ? g_tsHook.target : null;
        out.hits = g_tsHook ? g_tsHook.n : null;
        return out;
      }
      if (g_tsHook) {
        g_tsHook.on = true; g_tsHook.target = want;
        out.ok = true; out.on = true; out.target = want;
        out.addr = String(g_tsHook.addr); out.hits = g_tsHook.n;
        return out;
      }
      const k = _timeKlass();
      if (!k || k.isNull()) { out.err = "no-Time"; return out; }
      const mm = _findMethodNP(k, "set_timeScale", 1) || findMethodAny(k, "set_timeScale");
      if (!mm) { out.err = "no-set_timeScale"; return out; }
      const raw = (mm && mm.m) ? mm.m : mm;
      let fp;
      try { fp = _resolveThunk(methodPtr(raw)); } catch (e) { out.err = "ptr:" + e; return out; }
      if (!fp || fp.isNull()) { out.err = "null-addr"; return out; }
      // 目标值只走这一个原生函数指针（等价于 pcrtool 的 _setTimeScale NativeFunction）
      const fn = new NativeFunction(fp, "void", ["float"]);
      const st = { on: true, target: want, addr: fp, n: 0, listener: null, calls: 0, nullArg: 0, vals: {} };
      st.listener = Interceptor.attach(fp, {
        onEnter() {
          // x86_64 首个 float 实参在 xmm0：可能是 number / ArrayBuffer / NativePointer，三种都试
          try { this.argF = _tsReadFloatArg(this.context ? this.context.xmm0 : null); }
          catch (e) { this.argF = null; }
          try {
            this.ours = g_tsForcing;               // 我们自己补写的那一发（不计入"游戏写入"统计）
            st.calls++;
            if (this.argF === null) st.nullArg++;
            else if (!this.ours) {
              const kk = String(Math.round(this.argF * 1000) / 1000);
              st.vals[kk] = (st.vals[kk] || 0) + 1;
            }
          } catch (e) {}
        },
        onLeave() {
          if (g_tsForcing || !st.on) return;
          const a = this.argF;
          // ★cs169 诊断：抓"谁在写 4.0"（游戏每次把值压回 4.0 时记一次调用点 + 栈）
          if (g_tsTrace && g_tsTrace.on && a !== null && Math.abs(a - 4.0) < 0.001) {
            try { _tsTraceRecord(this); } catch (e) {}
          }
          // ① 游戏在冻结（0/NaN）时绝不碰；② 已经是目标值就不重复写
          if (a !== null && !(a > 0)) return;
          if (a !== null && Math.abs(a - st.target) < 0.001) return;
          // ③ 只在战斗推进中（gameState==PLAY）动手；读不到 BM / 不在 ViewBattle 就放过
          if (_bmGameState() !== 0) return;
          g_tsForcing = true;
          try { fn(st.target); st.n++; } catch (e) {}
          g_tsForcing = false;
        },
      });
      g_tsHook = st;
      out.ok = true; out.on = true; out.target = want; out.addr = String(fp);
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★cs169 诊断（用户 2026-12-06：hook 的本来目的是"找出 4.0 的来源"）：
  //   打开后，游戏**每次把 timeScale 写成 4.0** 时抓一次调用栈，按"调用点"去重，
  //   每发现一个新调用点就 `console.log("[ts-trace] …")` 一行（最多 `max` 个，默认 12）。
  //   返回的字符串里帧格式是 `libil2cpp.so+0x…` —— 拿去 il2cpp `dump.cs` 的 `// RVA: 0x…`
  //   一查就能对应到方法（pcrtool 的 `0x6d6ef73` 就是这么对上的）。
  //   只抓栈、不改行为；`on=false` 关。
  labTsTrace: _rpcSafe(function (on, max) {
    const out = { ok: false, on: false, max: 0, seen: 0, err: null };
    try {
      if (!g_tsTrace) g_tsTrace = { on: false, max: 12, seen: new Set(), lines: [] };
      if (!on) { g_tsTrace.on = false; out.ok = true; out.on = false; out.max = g_tsTrace.max; out.seen = g_tsTrace.seen.size; return out; }
      const m = (typeof max === "number" && max > 0) ? (max | 0) : 12;
      g_tsTrace.on = true; g_tsTrace.max = m;
      out.ok = true; out.on = true; out.max = m; out.seen = g_tsTrace.seen.size;
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★cs170 诊断：**从方法入口线性反汇编到调用点**（RVA 由调用方给，因为要跟 dump.cs 对齐）。
  //   为什么要这么绕：x86 变长指令没法从调用点往回猜（试过，解出 `mov edi, esp` 这种垃圾）。
  //   返回 {from,to,ins:[末尾 8 条],floats:[本方法内所有 `[rip+…]` 浮点读取及其值],err}
  //   —— `floats` 里出现 4 就说明 4.0 是 **.rodata 里的硬编码常量**；只出现字段读就说明来自字段。
  labTsDis: _rpcSafe(function (startRva, callRva) {
    const out = { from: null, to: null, ins: [], floats: [], err: null };
    try {
      const mod = Process.findModuleByName("libil2cpp.so");
      if (!mod) { out.err = "no-module"; return out; }
      const s = mod.base.add(startRva), e = mod.base.add(callRva);
      out.from = "0x" + startRva.toString(16);
      out.to = "0x" + callRva.toString(16);
      let p = s;
      const list = [];
      while (p.compare(e) < 0 && list.length < 800) {
        const ins = Instruction.parse(p);
        list.push(ins);
        p = ins.next;
      }
      for (let i = Math.max(0, list.length - 8); i < list.length; i++) {
        out.ins.push("+" + list[i].address.sub(mod.base).toString(16) + "  " + list[i].toString());
      }
      for (let i = 0; i < list.length; i++) {
        const ins = list[i];
        try {
          const ops = ins.operands || [];
          for (let j = 0; j < ops.length; j++) {
            const op = ops[j];
            if (op.type !== "mem") continue;
            // 只看浮点加载/存储类指令，`cmp/lea` 那类把任意内存当 float 读会得到 0，只会添乱
            const mn = String(ins.mnemonic || "");
            if (mn.indexOf("mov") !== 0 && mn.indexOf("mul") !== 0 && mn.indexOf("add") !== 0) break;
            // ★Frida 的 x86 mem 操作数是 {type:"mem", value:{base:"rip", disp:…}}（ARM 才是平铺）
            const v2 = op.value || op;
            const base = v2.base;
            const disp = (typeof v2.disp === "number") ? v2.disp : 0;
            if (base !== "rip" && base !== "pc") continue;
            const tgt = ins.next.add(disp);
            let v = null;
            try { v = tgt.readFloat(); } catch (e) {}
            if (v !== null && isFinite(v) && Math.abs(v) < 10000) {
              out.floats.push(
                "+" + ins.address.sub(mod.base).toString(16) + "  " + ins.toString() +
                "  ⇒ " + (Math.round(v * 1000) / 1000) +
                " @" + v2.base + (disp >= 0 ? "+0x" : "-0x") + Math.abs(disp).toString(16),
              );
            }
            break;
          }
        } catch (e) {}
      }
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★cs169 诊断：取 trace 结果 + hook 的"游戏写入值直方图"（证明 xmm0 读得对不对、游戏到底写了哪些值）
  labTsTraceDump: _rpcSafe(function () {
    const out = { n: 0, lines: [], calls: null, nullArg: null, vals: null, ours: null, err: null };
    try {
      if (g_tsTrace) { out.n = g_tsTrace.seen.size; out.lines = g_tsTrace.lines.slice(); }
      if (g_tsHook) {
        out.calls = g_tsHook.calls; out.nullArg = g_tsHook.nullArg; out.vals = g_tsHook.vals;
        out.ours = g_tsHook.n;
      }
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★cs165 调试：**一次性**把 `BattleManager`（ViewBattle+0x100）的字段全打出来（名/偏移/float/int）。
  //   目的：找"进战斗时 timeScale 为什么是 4.0"的来源 —— 游戏里 1/2/4 倍速可调，说明有个字段在变，
  //   而 `+0x152/+0x154` 的两个 bool 实测读出来是 0（不是它）。只读字段、不写、不动游戏。
  //   返回 {cls, n, fields:["[off] name f=… i=…"], err}
  labBmFields: _rpcSafe(function () {
    const out = { cls: "", n: 0, fields: [], err: null };
    try {
      if (g_il2cpp && g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
      const vm = _viewManagerInst();
      const cv = (vm && !vm.isNull()) ? vm.add(0x110).readPointer() : null;
      if (!ptrOk(cv)) { out.err = "no-view"; return out; }
      const bm = cv.add(0x100).readPointer();
      if (!ptrOk(bm)) { out.err = "no-bm"; return out; }
      out.cls = klassNameOf(bm) || "";
      let c = g_il2cpp.object_get_class(bm);
      for (let d = 0; d < 2 && c && !c.isNull(); d++) {
        const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
        while (out.fields.length < 120) {
          const f = g_il2cpp.class_get_fields(c, iter);
          if (f.isNull()) break;
          const fn = g_il2cpp.field_get_name(f);
          if (fn.isNull()) continue;
          const off = g_il2cpp.field_get_offset(f).toNumber();
          if (off <= 0 || off > 0x1000) continue;
          let val = "";
          try {
            const fv = bm.add(off).readFloat();
            if (isFinite(fv) && Math.abs(fv) < 1e6) val = "f=" + (Math.round(fv * 1000) / 1000);
          } catch (e) {}
          try {
            const iv = bm.add(off).readS32();
            if (iv > -1000000 && iv < 1000000) val += " i=" + iv;
          } catch (e) {}
          out.fields.push("[" + off.toString(16) + "] " + fn.readUtf8String() + " " + val);
        }
        c = g_il2cpp.class_get_parent(c);
      }
      out.n = out.fields.length;
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★2026-11-22 调试：**全 canvas** 扫描"当前正在播放"的特效/动画组件 —— 用来定位"通关庆祝动画"
  //   （它没有 Dialog 壳、也不占 mapBusy 句柄，只能从 canvas 下 active 的对象里找）。
  //   只试 4 类（ParticleSystem/Animator/CustomUISpinePlayer/CustomUIAnimationPlayer），限制 800 节点避免卡死。
  labDumpActiveFx: _rpcSafe(function () {
    const out = { root: "", nodes: 0, hits: [], err: null };
    try {
      let rootTr = null;
      try { rootTr = _pathAt("canvas"); } catch (e) {}
      if (!ptrOk(rootTr)) { out.err = "no-canvas"; return out; }
      const names = ["ParticleSystem", "Animator", "CustomUISpinePlayer", "CustomUIAnimationPlayer"];
      const classes = {};
      for (const nm of names) { const k = findClass(nm); if (k && !k.isNull()) classes[nm] = k; }
      // ★★只扫**两层**（canvas 直接子 + 它们的子节点）：全 canvas 约 5000 节点、_rawWalk 每节点 ~5 次
      //   invoke ⇒ 2.5 万次 ≈ 5~10s，远超庆祝 4s 窗口。两层约 100~300 次 ≈ 100~300ms ✓
      const scan = function (tr, depth) {
        if (!ptrOk(tr) || depth > 2 || out.hits.length >= 40) return;
        let go = null;
        try { go = _inv(tr, "get_gameObject"); } catch (e) { return; }
        if (!ptrOk(go)) return;
        let actv = true;
        try { const a = _goActive(go); actv = (a !== false); } catch (e) {}
        if (!actv) return;
        out.nodes++;
        let nm0 = "";
        try { nm0 = _str(_inv(go, "get_name")) || ""; } catch (e) {}
        for (const nm in classes) {
          let c = null;
          try { c = _compSelfTry(go, classes[nm]); } catch (e) {}
          if (!ptrOk(c)) continue;
          const rec = { node: nm0, comp: nm, depth: depth };
          if (nm === "Animator") {
            try { const r = _inv(c, "get_speed"); if (r && !r.isNull()) rec.speed = r.add(0x10).readFloat(); } catch (e) {}
          }
          if (nm === "ParticleSystem") {
            try { const r = _inv(c, "get_isPlaying"); if (r && !r.isNull()) rec.playing = (r.add(0x10).readU8() !== 0); } catch (e) {}
          }
          out.hits.push(rec);
          break;
        }
        const cc = _childCountOf(tr);
        for (let i = 0; i < cc && i < 80; i++) {
          let ch = null;
          try { ch = _inv1i(tr, "GetChild", i); } catch (e2) { continue; }
          scan(ch, depth + 1);
        }
      };
      scan(rootTr, 0);
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★2026-11-22 调试：指定 blockId 面板的**全部字段**（含 private/父类）+ 组件 enabled/alpha
  labNodeFields: _rpcSafe(function (bId) {
    const out = { blockId: bId, cls: null, fields: [], comps: [] };
    try {
      const ltd = _findLTD(); if (!ltd) return { err: "no-ltd" };
      const vm = _findVM(ltd); if (!vm) return { err: "no-vm" };
      const partsMap = vm.add(0xD0).readPointer(); if (!ptrOk(partsMap)) return { err: "no-partsMap" };
      const listObj = partsMap.add(0x70).readPointer(); if (!ptrOk(listObj)) return { err: "no-list" };
      const count = _listCount(listObj);
      let panel = null;
      for (let i = 0; i < count; i++) {
        const p = _listItem(listObj, i);
        if (p.isNull()) continue;
        const pd = p.add(0x70).readPointer(); if (!ptrOk(pd)) continue;
        const mi = pd.add(0x10).readPointer(); if (!ptrOk(mi)) continue;
        if (decOI(mi.add(0x34)) === bId) { panel = p; break; }
      }
      if (!panel) { out.err = "not-found"; return out; }
      out.cls = klassNameOf(panel);
      const k = g_il2cpp.object_get_class(panel);
      let c = k;
      for (let d = 0; d < 3 && c && !c.isNull(); d++) {
        const iter = Memory.alloc(Process.pointerSize); iter.writePointer(ptr(0));
        while (true) {
          const f = g_il2cpp.class_get_fields(c, iter);
          if (f.isNull()) break;
          const fn = g_il2cpp.field_get_name(f);
          if (fn.isNull()) continue;
          const off = g_il2cpp.field_get_offset(f).toNumber();
          let v = "";
          try {
            const pp = panel.add(off);
            try { const r = pp.readPointer(); v = ptrOk(r) ? ("ptr→" + klassNameOf(r)) : "null"; }
            catch (e) { try { v = "i32=" + pp.readS32(); } catch (e2) {} }
          } catch (e) {}
          out.fields.push("[" + off.toString(16) + "] " + fn.readUtf8String() + " = " + v);
        }
        c = g_il2cpp.class_get_parent(c);
      }
      // 组件 enabled / alpha（UIButton.isEnabled / BoxCollider.enabled / UIWidget.alpha）
      const go = _inv(panel, "get_gameObject");
      if (ptrOk(go)) {
        for (const nm of ["CustomUIButton", "UIButton", "BoxCollider", "UIWidget"]) {
          const kk = findClass(nm);
          if (!kk || kk.isNull()) continue;
          const cc = _compSelfTry(go, kk);
          if (!ptrOk(cc)) { out.comps.push(nm + "=缺"); continue; }
          let en = null, aa = null;
          try { const r = _inv(cc, "get_enabled"); if (r && !r.isNull()) en = (r.add(0x10).readU8() !== 0); } catch (e) {}
          if (nm === "UIButton" || nm === "CustomUIButton") {
            try { const r = _inv(cc, "get_isEnabled"); if (r && !r.isNull()) en = (r.add(0x10).readU8() !== 0); } catch (e) {}
          }
          try { const r = _inv(cc, "get_alpha"); if (r && !r.isNull()) aa = r.add(0x10).readFloat(); } catch (e) {}
          out.comps.push(nm + " enabled=" + en + " alpha=" + aa);
        }
      }
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // 当前通用对话框按钮（获得道具/提示/移动确认）：{open, buttons:[{name,x,y}], darkFilters}
  // ★可选参数 `topCls`（2026-10-17）= 调用方看到的 `pageTop`，供"学到的索引路径"额外比对顶框类名。
  //   `learned=true` 表示这次是**走学习路径**（零遍历）得出的结果。
  dialog: _rpcSafe(function (topCls, knownChains) {
    try { return dialogButtonsSnapshot(topCls || null, knownChains || null); } catch (e) { return null; }
  }),
  // ★★通用弹窗「按钮轻读」（2026-11-09）：字段直取，**零遍历**。
  //   返回 {ok, top, buttons:[{name,x,y,id}], ms, src, err}；topCls 对不上 / 按钮一颗都没激活 ⇒ ok=false
  //   ⇒ 调用方退回 `dialog()` 兜底。与 `labExBtn` 同款按需读（30ms 级 vs dialog 冷遍历 0.5~0.6s）。
  labDlgBtn: _rpcSafe(function (topCls) {
    try { return labDlgBtnSnapshot(topCls || null); }
    catch (e) { return { ok: false, top: "", buttons: [], ms: 0, err: String(e), src: "field" }; }
  }),
  // ★★「关闭已启动」轻读（2026-11-09 定案）：退出 tween（mStarted/factor）或整页已消失。
  //   给 tapAndCheck 阶段 1 用 —— 点一下后 +200~300ms 就能确认"生效了"，不必等窗口 800ms 消失。
  labDlgClosing: _rpcSafe(function () {
    try { return labDlgClosingSnapshot(); }
    catch (e) { return { top: "", path: "err", closing: false, ms: 0, err: String(e) }; }
  }),
  // ★★「通用确认框出现」轻读（2026-11-10）：顶层指针 + top + TwoButtonLeft/Right，2~4ms。
  //   ok=true ⇒ 双按钮都在（取消/确认），right 就是可点的确认；ptr 用来区分"同名窗口重开"。
  labDlgPair: _rpcSafe(function () {
    try { return labDlgPairSnapshot(); }
    catch (e) { return { ok: false, top: "", ptr: null, path: "err", ms: 0, err: String(e) }; }
  }),
  // ★★弹窗「箱体」轻读（2026-11-10）：指针 + 关闭/出现 tween + 7 个按钮槽位，一次 ~5~8ms。
  //   商店动画链用（新框出现 → 点确认 → 开始消失 → 下一个框）。
  labDlgBox: _rpcSafe(function () {
    try { return labDlgBoxSnapshot(); }
    catch (e) { return { ok: false, top: "", ptr: null, buttons: [], path: "err", ms: 0, err: String(e) }; }
  }),
  // ★★DialogArea 子节点诊断（2026-11-11）：只给"链里看不见的框"排查用（名字/active）。
  labDlgKids: _rpcSafe(function () {
    try { return labDlgKidsSnapshot(); }
    catch (e) { return { kids: [], ms: 0, err: String(e) }; }
  }),
  // ★★货架字段轻读（2026-11-11）：只读 lineup 的 rewardId/price/isSold/availability，3~5ms。
  labShopItems: _rpcSafe(function () {
    try { return labShopItemsSnapshot(); }
    catch (e) { return { ok: false, items: [], ms: 0, err: String(e) }; }
  }),
  // ★★259「出发」按钮字段直取（2026-11-12）：`ViewLabyrinthTop.challengeButton(+0xE8)` → 坐标，零遍历。
  labStartBtn: _rpcSafe(function () {
    try { return labStartBtnSnapshot(); }
    catch (e) { return { ok: false, x: 0, y: 0, active: false, cls: "", ms: 0, err: String(e) }; }
  }),
  // ★三选一页的阶段 1 探针：顶框名 + 退出 tween 判据 + 顺带诊断（零 hook，8~18ms）。
  labSelState: _rpcSafe(function () {
    try { return labSelStateSnapshot(); }
    catch (e) { return { path: "err", closing: false, ms: 0, err: String(e) }; }
  }),
  // ★公会选择页（263）卡列表轻读（字段直取，~9ms）：给 readCards 用，替代 findList。
  labGuildCards: _rpcSafe(function () {
    try { return labGuildCardsSnapshot(); }
    catch (e) { return { ok: false, cards: [], ms: 0, err: String(e) }; }
  }),
  // ★cs148：公会卡「选择」按钮**按公会名直调**（两段式，结果见 pressNodePoll）——
  //   对象字段 `PartsLabyrinthGuildSettingPlate+0x50` 的 `CustomUIButton`，与卡片是否可见无关。
  labGuildPress: _rpcSafe(function (name) {
    try { return labGuildPress(name || ""); }
    catch (e) { return { ok: false, queued: false, err: String(e) }; }
  }),
  // ★战斗结算页"对象字段"抓取（2026-10-16）：为"从字段读按钮、彻底不扫树"备料，见 battleResultDump
  battleResultDump: _rpcSafe(function () {
    try { return battleResultDump(); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★★战斗结算按钮的**字段读**（2026-10-16 定案）：
  //   实测证据（失败页 dump）：`DialogQuestFailed+0x118 = CustomUIButton(1619,989)` = 「重新挑战」✓
  //   （与树遍历给的坐标**完全一致** ✓）；`+0x120 = CustomUILabel` 是配对标签 ✓。
  //   胜利页的按钮不在对话框自身字段里 ⇒ 再**下探一层 `Parts*` 零件**（`DialogQuestResultWin+0x100=
  //   PartsQuestResultFormer`、`+0x128=PartsQuestResultLater` ✓）。
  //   返回 {ok, cands:[{x,y,label,src}]}：每个候选都带**配对标签文字**（判胜负 ✓）与坐标（判点哪 ✓）。
  //   读不出 ⇒ ok=false ⇒ 调用方回退树遍历（**只慢、不点错** ✓）。
  battleResultMem: _rpcSafe(function () { try { return battleResultMem(); } catch (e) { return { ok: false, err: String(e) }; } }),
  // ★2026-11-18：结算按钮的**固定层级路径**（失败页 + 胜利页，两条都写死）
  //   比字段读省一个数量级：几次 GetChild + 1 次坐标换算，不扫字段、不扫树。
  battleResultPath: _rpcSafe(function (noScan, fixedOnly) {
    const t0 = Date.now();
    try {
      const r = battleResultPathBtn(!!noScan, !!fixedOnly);   // ★noScan=true：只固定路径、不扫子树
      if (r) r.ms = Date.now() - t0;          // ★实测耗时
      return r;
    } catch (e) { return { ok: false, err: String(e), ms: Date.now() - t0 }; }
  }),
  // ★★2026-11-18：结算按钮**直调**（两段式，结果见 `pressNodePoll`）。
  //   定位复用 `battleResultPath` 的那套固定层级路径（4~16ms）；触发不投坐标，
  //   直接走按钮的 `onClick` → `EventDelegate.Execute`。
  battleResultPress: _rpcSafe(function () {
    try { return battleResultPress(); } catch (e) { return { queued: false, err: String(e) }; }
  }),
  // ★结算按钮"学一次、之后只校验"（见 battleResultBtn 注释）：`{ok,hit,name,x,y,label}`
  battleResultBtn: _rpcSafe(function (minY) {
    try { return battleResultBtn(minY == null ? null : minY); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★★"只认页"的便宜探测（2026-10-23，两层化的第 1 层，见 [_resPageKindLite]）：
  //   `{ok, kind}`，kind ∈ "win" | "fail" | "ex" | null。战斗中每 ~300ms 问一次，几毫秒级；
  //   **答 null 就什么都不做**（不找按钮、不扫树）—— 这是把"认页"和"找按钮"拆开的关键。
  resPageKind: _rpcSafe(function () {
    try { return { ok: true, kind: _resPageKindLite() }; } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★通用"读某个指针对象的字段槽"（2026-10-16，门票页取证用）：传指针串 ⇒ {cls, slots:[...]}
  objSlots: _rpcSafe(function (ptrStr, from, to) {
    try {
      const p = ptr(String(ptrStr));
      if (!ptrOk(p)) return { err: "指针不可用" };
      return { cls: _safeKlassOf(p), slots: _slotDump(p, from || 0x10, to || 0x1c0) };
    } catch (e) { return { err: String(e) }; }
  }),
  // 游戏 UI 相机的像素尺寸 —— 这才是我们坐标（WorldToScreenPoint）所在坐标系，比 adb wm size 权威
  screen: _rpcSafe(function () {
    try {
      const cam = _uiCamera();
      if (cam.isNull()) return null;
      let w = 0, h = 0;
      try { const pw = _inv(cam, "get_pixelWidth"); if (!pw.isNull()) w = pw.add(0x10).readS32(); } catch (e) {}
      try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) h = ph.add(0x10).readS32(); } catch (e) {}
      return (w > 0 && h > 0) ? { w: w, h: h } : null;
    } catch (e) { return null; }
  }),
  // EVENT_CHOICE(4)：DialogLabyrinthEvent 的选项卡（eventId + 每张卡的文字与按钮坐标）
  labEvent: _rpcSafe(function () { try { return labEventSnapshot(); } catch (e) { return null; } }),
  // ★★2026-11-20：事件选项卡直调（按卡片 selectButton 指针）+ 事件演出「跳过」直调（dramaSkipButton 字段）。
  //   与 labPathPress 同一套两段式：runtime_invoke 必须在游戏线程 ⇒ 先回 queued、由 g_dispQ 执行、pressNodePoll 取结果。
  labEventPress: _rpcSafe(function (i, probe) {
    try {
      if (probe) return _evPressNow(i, true);
      if (!g_il2cpp) return { queued: false, err: "il2cpp 未就绪" };
      if (!_dispInstall()) return { queued: false, err: "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : "") };
      const id = ++g_pressSeq;
      g_pressRes = null;
      g_dispQ.push(function () {
        let r; try { r = _evPressNow(i, false); } catch (e) { r = { ok: false, err: "执行异常: " + e }; }
        r.id = id; r.at = Date.now(); g_pressRes = r;
      });
      return { queued: true, id: id, hook: g_disp.where, queuedCount: g_dispQ.length };
    } catch (e) { return { ok: false, err: String(e) }; }
  }),
  labEventSkip: _rpcSafe(function (probe) {
    try {
      if (probe) return _evSkipNow(true);
      if (!g_il2cpp) return { queued: false, err: "il2cpp 未就绪" };
      if (!_dispInstall()) return { queued: false, err: "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : "") };
      const id = ++g_pressSeq;
      g_pressRes = null;
      g_dispQ.push(function () {
        let r; try { r = _evSkipNow(false); } catch (e) { r = { ok: false, err: "执行异常: " + e }; }
        r.id = id; r.at = Date.now(); g_pressRes = r;
      });
      return { queued: true, id: id, hook: g_disp.where, queuedCount: g_dispQ.length };
    } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // 战斗胜利后的「选取奖励角色」页：3 张卡的 unitId / unitType / 决定按钮坐标
  //   force=true：绕过 1s 读缓存（卡片滑动动画期间重读用）
  labSelection: _rpcSafe(function (force) { try { return labSelectionSnapshot(false, !!force); } catch (e) { return null; } }),
  // ★选取页读取的**自证**（2026-10-16）：cards 为空时调用，回答"卡在哪一步"——
  //   `diag.scanned`(扫了几个实例) / `diag.picked`(选中哪个实例、几张卡) / `diag.probe[]`(每个实例的
  //   view/list/n/**units=有 unitInfo 的卡数**) / `diag.err`。用来区分：找不到实例 / 列表读不到 /
  //   `+0xB8 unitInfo` 为空（偏移变了）/ UnitId(ObscuredInt) 解不出来。
  labSelectionDiag: _rpcSafe(function (force) {
    try {
      const dg = {};
      const r = labSelectionSnapshot(dg, !!force);
      return { cards: (r.cards || []).length, ticketId: r.ticketId, diag: dg };
    } catch (e) { return { err: "" + e }; }
  }),
  // 整张地图（算路线用）：{curArea, curBlockId, panels:[{area,column,row,blockId,blockType,isVisited,questId,next[]}]}
  labMap: _rpcSafe(function () { try { return labMapSnapshot(); } catch (e) { return null; } }),
  // ★★2026-11-20（用户）：**"真的在地图"判据** —— 地图上至少有一个「可前往」面板（panelState==4，"亮"）。
  //   为什么需要：事件收尾时收益要在地图页结算，中间有段"空窗期"（pageTop 为空）但事件还没结束
  //   ⇒ 只靠 `statusType==0 && pageTop==""` 会误判"已回地图" ⇒ 提前去点下一个节点。
  //   只读 `PartsLabyrinthPanel+0x90` 的枚举值、不算屏幕坐标 ⇒ 几 ms。
  // ★★2026-11-20（用户："你有能力读到换区动画吗？"）：**能** —— `ViewLabyrinthMap` 直接持有协程句柄：
  //   +0x100 unitMoveIE（角色移动中）/ +0x108 areaChangeMapSlideIE（**换区动画中**）/
  //   +0x110 mapModeFinishProcessIE（收尾）/ +0x119 isMoveEventNotFired。
  //   非空 = 该动画正在跑。用途：动画期间**不要点节点、也不要重复点确认**（点了也吞/会排多个确认框）。
  labMapBusy: _rpcSafe(function () {
    try {
      const ltd = _findLTD();
      if (!ltd) return { ok: false, err: "无 LTD" };
      const vm = _findVM(ltd);
      if (!vm) return { ok: false, err: "无地图视图" };
      const unitMove = !vm.add(0x100).readPointer().isNull();
      const areaSlide = !vm.add(0x108).readPointer().isNull();
      const finish = !vm.add(0x110).readPointer().isNull();
      let notFired = false, forceClear = false, viewMode = false;
      try { notFired = vm.add(0x119).readU8() !== 0; } catch (e) {}
      try { forceClear = vm.add(0x11A).readU8() !== 0; } catch (e) {}
      try { viewMode = vm.add(0x118).readU8() !== 0; } catch (e) {}
      // ★★2026-11-20：**换区过渡动画的真实播放标志**
      //   ViewLabyrinthMap+0xF0 PartsLabyrinthMapAnimation
      //     → +0x28 PartsLabyrinthMapTransition
      //       → +0x28 inAnimation (bool)  ← "过渡动画进行中"，这才是换区独有的信号
      let inAnimation = null;
      try {
        const anim = vm.add(0xF0).readPointer();
        if (ptrOk(anim)) {
          const trans = anim.add(0x28).readPointer();
          if (ptrOk(trans)) inAnimation = trans.add(0x28).readU8() !== 0;
        }
      } catch (e) {}
      const activeOf = function (off) {
        try {
          const c = vm.add(off).readPointer();
          if (!ptrOk(c)) return null;
          const go = _inv(c, "get_gameObject");
          if (!go || go.isNull()) return null;
          const a = _inv(go, "get_activeSelf");
          return a && !a.isNull() ? (a.add(0x10).readU8() !== 0) : null;
        } catch (e) { return null; }
      };
      const partsMapActive = activeOf(0xD0);
      const phaseActive = activeOf(0xD8);
      const animActive = activeOf(0xF0);
      return {
        ok: true, unitMove: unitMove, areaSlide: areaSlide, finish: finish,
        moveEventNotFired: notFired, isForcePlayPanelClearAnimation: forceClear,
        isMapViewMode: viewMode, inAnimation: inAnimation,
        partsMapActive: partsMapActive, phaseActive: phaseActive, animActive: animActive,
        busy: areaSlide || unitMove || finish || inAnimation === true,
      };
    } catch (e) { return { ok: false, err: String(e) }; }
  }),
  labMoveReady: _rpcSafe(function () {
    try {
      const ltd = _findLTD();
      if (!ltd) return { ok: false, err: "无 LTD" };
      const vm = _findVM(ltd);
      if (!vm) return { ok: false, err: "无地图视图" };
      const partsMap = vm.add(0xD0).readPointer();
      if (!ptrOk(partsMap)) return { ok: false, err: "无 PartsLabyrinthMap" };
      const listObj = partsMap.add(0x70).readPointer();
      if (!ptrOk(listObj)) return { ok: false, err: "无 visualPanelList" };
      const n = _listCount(listObj);
      if (n <= 0 || n > 256) return { ok: false, err: "面板数异常 " + n, total: n };
      let sel = 0, cur = 0;
      for (let i = 0; i < n; i++) {
        const p = _listItem(listObj, i);
        if (p.isNull()) continue;
        let s = -1;
        try { s = p.add(0x90).readS32(); } catch (e) { continue; }
        if (s === 4) sel++;            // SELECTABLE_FUTURE_SECTOR（可前往）
        else if (s === 0) cur++;       // SELECTED_NOW_SECTOR（当前所在）
      }
      return { ok: true, selectable: sel, current: cur, total: n };
    } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // 遗物/道具选择页：**带缓存**返回（该页候选卡在同一个对话框存活期间不变，而读取含全堆扫描，很贵）。
  // 钥匙 = "最上层对话框名"：换页/换对话框立刻失效；再叠 2s TTL 兜底。无对话框时不缓存。
  labChoices: _rpcSafe(function (force) {
    try {
      const pt = _topDialogName() || "";
      const now = Date.now();
      // force=true：绕过 2s 读缓存 + 1.2s 失败退避（卡片"落位"/滑动动画期间重读用）
      if (!force && pt && g_choiceCache && g_choiceCache.pt === pt && (now - g_choiceCache.at) < CHOICE_TTL_MS)
        return g_choiceCache.val;
      const val = labChoicesSnapshot(!!force);
      // ★只缓存"有内容"的结果：对话框刚出现那一瞬可能读到空（UI 还没铺好），
      //   若把空结果缓存 2s，就会连续多轮都报"读不到候选卡"（实测踩过）。
      if (pt && val && (val.cards || []).length) g_choiceCache = { pt: pt, at: now, val: val };
      return val;
    } catch (e) { return null; }
  }),
  // 商店页：{coin, rerollCost, pages, items[{rewardId,rewardCount,price,isSold,availability}], slots[]}
  labShop: _rpcSafe(function () { try { return labShopSnapshot(); } catch (e) { return null; } }),
  // 商店读不到商品时的现场（候选实例字段 + 运行时字段表）
  labShopDiag: _rpcSafe(function () { try { return labShopDiag(); } catch (e) { return null; } }),
  // ★★2026-11-20（用户，C 方案）：**商店列表滚动条定位** —— `DialogLabyrinthShop+0x100 controller`
  //   （`PartsLabyrinthShopScrollController` 继承 `CustomUIScrollContentController`）的 `SetScrollBarValue(v)`。
  //   比真实 swipe 稳、可复现：传 1.0 = 滚到底 ⇒ 4 层 3×3 的第 3 行进入屏内，随后直调 `Buy2_x`。
  labShopScrollTo: _rpcSafe(function (v) {
    const out = { queued: false, ok: false, v: v, err: null };
    try {
      if (!g_il2cpp) { out.err = "il2cpp 未就绪"; return out; }
      if (!_dispInstall()) { out.err = "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : ""); return out; }
      const id = ++g_pressSeq;
      g_pressRes = null;
      g_dispQ.push(function () {
        const r = { ok: false, v: v, type: "shopScroll", ex: null, err: null, id: id, at: Date.now() };
        try {
          const c = _shopComp();
          if (!ptrOk(c)) { r.err = "没找到商店实例"; }
          else {
            const sc = c.add(0x100).readPointer();
            if (!ptrOk(sc)) { r.err = "controller 为空"; }
            else {
              const m = _findMethodNP(g_il2cpp.object_get_class(sc), "SetScrollBarValue", 1);
              if (!m) { r.err = "没找到 SetScrollBarValue(1)"; }
              else {
                const val = Memory.alloc(16); val.writeFloat(v);
                const args = Memory.alloc(8); args.writePointer(val);
                const ex = Memory.alloc(8); ex.writePointer(ptr(0));
                g_il2cpp.runtime_invoke(m, sc, args, ex);
                r.ex = String(ex.readPointer());
                r.ok = ex.readPointer().isNull();
                if (!r.ok) r.err = "调用抛异常";
              }
            }
          }
        } catch (e) { r.err = "" + e; }
        g_pressRes = r;
      });
      out.queued = true; out.id = id;
      return out;
    } catch (e) { out.err = String(e); return out; }
  }),
  // ★★cs147（2026-12-03，用户）：**公会列表滚动条定位** —— `ViewLabyrinthGuildSetting+0xD0` 控制器
  //   （cs84 同一条字段链）的 `SetScrollBarValue(v)`，v∈[0,1]；用来"拖到显示对应公会"而不做真实 swipe：
  //   每设一次上层重读 `labGuildCards`（~10ms）看目标卡是否露出。失败（没有这个方法/没控制器）⇒ ok=false
  //   由上层回退到真实拖动。★实测（2026-12-04）：返回值恒 ok=true 但卡池一张没动，所以它只是"设了滚动条"，
  //   上层仍必须靠真实拖动兜底。
  labGuildScrollTo: _rpcSafe(function (v) {
    const out = { queued: false, ok: false, v: v, err: null };
    try {
      if (!g_il2cpp) { out.err = "il2cpp 未就绪"; return out; }
      if (!_dispInstall()) { out.err = "常驻钩子装不上" + (g_disp.err ? "：" + g_disp.err : ""); return out; }
      const id = ++g_pressSeq;
      g_pressRes = null;
      g_dispQ.push(function () {
        const r = { ok: false, v: v, type: "guildScroll", ex: null, cls: null, err: null, id: id, at: Date.now() };
        try {
          const vm = _viewManagerInst();
          const cv = (vm && !vm.isNull()) ? vm.add(0x110).readPointer() : ptr(0);
          if (!ptrOk(cv)) { r.err = "no-view"; }
          else if (!/ViewLabyrinthGuildSetting/i.test(klassNameOf(cv))) { r.err = "not-guild:" + klassNameOf(cv); }
          else {
            const sc = cv.add(0xD0).readPointer();
            r.cls = ptrOk(sc) ? klassNameOf(sc) : null;
            if (!ptrOk(sc)) { r.err = "controller 为空"; }
            else {
              const m = _findMethodNP(g_il2cpp.object_get_class(sc), "SetScrollBarValue", 1);
              if (!m) { r.err = "没找到 SetScrollBarValue(1)"; }
              else {
                const val = Memory.alloc(16); val.writeFloat(v);
                const args = Memory.alloc(8); args.writePointer(val);
                const ex = Memory.alloc(8); ex.writePointer(ptr(0));
                g_il2cpp.runtime_invoke(m, sc, args, ex);
                r.ex = String(ex.readPointer());
                r.ok = ex.readPointer().isNull();
                if (!r.ok) r.err = "调用抛异常";
              }
            }
          }
        } catch (e) { r.err = "" + e; }
        g_pressRes = r;
      });
      out.queued = true; out.id = id;
      return out;
    } catch (e) { out.err = String(e); return out; }
  }),
  // ★cs128：结算尾段探针（见 [probeShell] 注释）——只读，app 侧每个新顶框类调一次
  probeShell: _rpcSafe(function () {
    try { return probeShell(); }
    catch (e) { return { ok: false, top: "", err: String(e), ms: 0 }; }
  }),
  // 迷宫结算页（打完最终 Boss 的 RESULT ①②屏）：主按钮坐标（从对象现算）+ 结算数值
  labResult: _rpcSafe(function () { try { return labResultSnapshot(); } catch (e) { return null; } }),
  // ★结算演出加速（2026-11-22）：把 LabyrinthDefineData 单例里的演出时长压到 0.05s（见 labSpeedupSnapshot）
  labSpeedup: _rpcSafe(function () { try { return labSpeedupSnapshot(); } catch (e) { return null; } }),
  // ★结算奖励（LabyrinthTempData 奖励列表，见 labRewardsSnapshot）
  labRewards: _rpcSafe(function () { try { return labRewardsSnapshot(); } catch (e) { return null; } }),
  // 本局已持有遗物 + 公会：{guildId, relics:[{relicId,count}], err}
  labOwnRelics: _rpcSafe(function () { try { return labOwnRelicsSnapshot(); } catch (e) { return null; } }),
  // 本局已持有角色（角色池）：{unitIds:[...], units:[{unitId,unitType}], err} —— NPC 形态也含在内
  labUnits: _rpcSafe(function () { try { return labUnitsSnapshot(); } catch (e) { return null; } }),
  // 编队页（DialogCommonPartyEdit）**只读**：已编成角色（左→右）/ 按钮坐标 / 固定编入 / 本关限定
  // ★第二个参数 `noXY`：跳过"每个 icon 的坐标投影"（那是 labParty 893ms 的大头）。
  //   需要点某个角色时，再用 `labPartyIconPos(uid)` 单点取坐标（~20ms）。
  labParty: _rpcSafe(function (diag, noXY) { try { return labPartySnapshot(diag ? true : null, noXY ? true : null); } catch (e) { return null; } }),
  // 只做"定位"（不读字段）：验证 DialogArea 子树能不能拿到编组页真实例
  labPartyFind: _rpcSafe(function () { try { return labPartyFind(); } catch (e) { return { ok: false, err: String(e) }; } }),
  // ★让编组页的读取缓存立刻失效（点完一下必须读到最新编队 —— 移除会让人右移，
  //   拿 1s TTL 内的旧读数去决定下一步会点错方向）
  labPartyFlush: _rpcSafe(function () { try { g_partyCache = null; g_partyAt = 0; return true; } catch (e) { return false; } }),
  // ★**丢缓存重解析**（2026-10-16，用户问"重启是不是理论上能解决"）：把**所有读取缓存**清掉，
  //   让下一次读取从"活着的视图"重新解析。用途 = 页面读不到时的**中间档**（比重启游戏便宜 30~40s）。
  //   清的东西：实例缓存 `g_instCache`（下标 `labSel/labEvent/labResult…`）+ 各页 TTL 结果缓存
  //   （sel/party/choice）+ 编组页对话框实例 + LTD 指针 `g_lab`（下一次由 `ViewLabyrinthMap+0xF8` 重取）。
  //   ★能治好哪两类：① 缓存里那个实例已经被复用/销毁（`_selPickValid` 这类浅校验仍可能通过）；
  //     ② `g_lab` 指着上一局/旧实例。治不好：页面**自己没建好**（字段就是空）⇒ 那才需要重启重建。
  labResetCaches: _rpcSafe(function () {
    try {
      const n = Object.keys(g_instCache).length;
      for (const k in g_instCache) delete g_instCache[k];
      g_selCache = null; g_selAt = 0;
      g_partyCache = null; g_partyAt = 0;
      g_partyDlg = null; g_partyDlgAt = 0;
      g_partyTabsCache = null;
      g_choiceCache = null; g_choiceFailAt = 0;
      g_lab = null;
      _dropWalkCaches("labResetCaches");   // ★2026-11-23：连 g_dialogArea（对话框扫描根）一起丢 ——
                                           //   上一版只清实例/TTL 缓存，够不着盲读根因（DialogArea 死指针），
                                           //   60s 中间档清完重读照样盲（16:16:11 实测）。walk 缓存一并丢，
                                           //   正合"丢缓存重解析"语义。
      return { ok: true, cleared: n };
    } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // 特别装备三连页（只读快照）：① 特别装备设定 ② 自动特别装备设定 ③ 优先属性值
  //   full=true 时连"该层对话框子树内的按钮坐标"一起算（要点的时候才需要，平时省掉一次子树遍历）
  labExEquip: _rpcSafe(function (full, only) { try { return labExEquipSnapshot(false, !!full, only || null); } catch (e) { return null; } }),
  labExEquipDiag: _rpcSafe(function () { try { return labExEquipSnapshot(true, true); } catch (e) { return null; } }),
  // 最上层是不是这三页之一（给 Python 判断"这页由我们自己驱动、不要自动点通用弹窗"）
  labExEquipTop: _rpcSafe(function () { try { return labExEquipTop(); } catch (e) { return { top: null, err: String(e) }; } }),
  // ★★**极轻**：只读三连页的**签名**（一个字符串）—— 状态机轮询专用
  //   不算坐标、不读按钮、不回传整包 JSON（只要 labels[0] / checked / 选中的那一项）
  labExEquipSig: _rpcSafe(function () { try { return labExEquipSig(); } catch (e) { return { sig: null, err: String(e) }; } }),
  // ★★**按需读按钮**（2026-11-08）：三连页"这一步只点一个按钮" ⇒ 只读那一个 + 当前签名。
  //   返回 {sig, top, btn:{name,x,y,id}} —— **不读**整包（labels/terms/toggles/按钮全家桶）。
  labExBtn: _rpcSafe(function (key, preferId) { try { return labExBtn(key || "", preferId || ""); } catch (e) { return { sig: null, top: null, btn: null, err: String(e) }; } }),
  // ★★cs156（2026-12-05 用户："地图前进的动画可以加速吗"）：**地图前进走路**提速 ——
  //   写的是游戏自己的时长参数（不是 Animator）：
  //     `LabyrinthDefineData+0x18` → `LabyrinthMoveAnimationParam+0x10` = **AnimationTime**（秒）
  //     （同类还有 `+0x18 AnimationCurve = 位移曲线`；执行者 `PartsLabyrinthMap.MoveUnitSpineCoroutine`
  //       的局部 `<moveTimeMax>5__5 @0x64 / <linearPos>5__6 @0x68 / <moveTime>5__7 @0x70`）
  //   ⚠**不要写 0**：`moveTime/moveTimeMax` 归一化会除零、曲线求值 NaN ⇒ 角色位置会飞。用 0.05。
  //   幂等：已经是 <= 目标值就**只读不写**（日志里 before==after），每次前进前调一次即可。
  labMapMoveSpeed: _rpcSafe(function (time) {
    const want = (typeof time === "number" && time > 0) ? time : 0.05;
    const out = { jsBuild: JS_BUILD, ok: false, via: null, before: null, after: null, wrote: false, ms: 0, err: null };
    const t0 = Date.now();
    try {
      // 所有候选 DefineData（Instance / view+0x120）都写：两者可能不是同一个对象
      const list = _labDefineDataAll();
      if (!list.length) { out.err = "no-defineData"; out.ms = Date.now() - t0; return out; }
      const r3 = function (f) { return Math.round(f * 1000) / 1000; };
      const vs = [];
      for (const it of list) {
        const mp = it.dd.add(0x18).readPointer();
        if (!ptrOk(mp)) { vs.push(it.via + ":no-param"); continue; }
        if (out.before === null) out.before = r3(mp.add(0x10).readFloat());
        if (mp.add(0x10).readFloat() > want + 1e-4) {
          mp.add(0x10).writeFloat(want);
          out.wrote = true;
        }
        if (out.after === null) out.after = r3(mp.add(0x10).readFloat());
        vs.push(it.via + ":" + r3(mp.add(0x10).readFloat()));
      }
      out.via = vs.join(",");
      out.ok = true;
    } catch (e) { out.err = String(e); }
    out.ms = Date.now() - t0;
    return out;
  }),
  // ★★cs157（2026-12-05 用户反馈："战后三选一有时候三张卡还是先后出现，像连续亮起的信号灯"）：
  //   **提前**把卡与卡的出场间隔清零 —— 只写 `LabyrinthDefineData.EventSelectPartsInDelayTime(+0x28)`，
  //   不读页面、不碰 Animator（~几 ms）。用途：在**页面被创建之前**投一次（结算页按下一步前 / 地图节点确认前），
  //   否则页面 Setup 时已经把 0.1s 的间隔排进协程，事后写 0 只来得及压入场动画、来不及消掉先后出现。
  labSelDelayZero: _rpcSafe(function () {
    const out = { jsBuild: JS_BUILD, ok: false, via: null, before: null, after: null, wrote: false, ms: 0, err: null };
    const t0 = Date.now();
    try {
      const list = _labDefineDataAll();
      if (!list.length) { out.err = "no-defineData"; out.ms = Date.now() - t0; return out; }
      const r3 = function (f) { return Math.round(f * 1000) / 1000; };
      const vs = [];
      for (const it of list) {
        const b = r3(it.dd.add(0x28).readFloat());
        if (out.before === null) out.before = b;
        if (b > 1e-4) { it.dd.add(0x28).writeFloat(0); out.wrote = true; }
        const a = r3(it.dd.add(0x28).readFloat());
        if (out.after === null) out.after = a;
        vs.push(it.via + ":" + b + "→" + a);
      }
      out.via = vs.join(",");
      out.ok = true;
    } catch (e) { out.err = String(e); }
    out.ms = Date.now() - t0;
    return out;
  }),
  // ★★2026-11-22（用户"能不能优化区域切换动画"）：`PartsLabyrinthMapTransition` 是纯 Animator 动画
  //   （`TRANSITION_IN_ANIMATION_NAME="in"` / `"out"`，`inAnimation@0x28` 是播放标志）。
  //   把它的 `Animator.speed` 设大 ⇒ 换区滑场瞬间结束（`inAnimation` 立刻转 false）。
  //   ★修复（16:0x 实测 no-animator）：dump.cs `AnimatorFunction.animator` 字段就在 **+0x20**，
  //     **直接读字段**，不用 getter（getter 叫 `get_Animator` 大写 A，之前找小写 `get_animator` 必然 miss）。
  labMapTransitionSpeed: _rpcSafe(function (speed) {
    const sp = (typeof speed === "number" && speed > 0) ? speed : 20;
    try {
      const ltd = _findLTD(); if (!ltd) return { ok: false, err: "no-ltd" };
      const vm = _findVM(ltd); if (!vm) return { ok: false, err: "no-vm" };
      // ★★正确定位（同 labMapBusy）：ViewLabyrinthMap+0xF0 PartsLabyrinthMapAnimation
      //   → +0x28 PartsLabyrinthMapTransition
      const anim = vm.add(0xF0).readPointer();
      if (!ptrOk(anim)) return { ok: false, err: "no-mapAnim" };
      // ★★2026-11-22（用户）：换区一共 3 段 Animator（全在 PartsLabyrinthMapAnimation 下、同一结构
      //   AnimatorFunction+0x20 → Animator 字段）：
      //     +0x28 transition（上一区结束 out / 新区入场 in）
      //     +0x30 PartsLabyrinthTextArea（"Area X" 播报，3/5 区带 boss 名+立绘）
      //     +0x38 PartsLabyrinthMapResultAnimation（通关庆祝 Congratulations）
      //   一次全设速，避免反复 RPC。每段独立读 speed 回报，失败不影响其他段。
      const parts = [["trans", 0x28], ["area", 0x30], ["result", 0x38]];
      const out = { ok: false, speed: null, parts: {} };
      const abuf = Memory.alloc(8); abuf.writeFloat(sp);
      const args = Memory.alloc(8); args.writePointer(abuf);
      for (const pp of parts) {
        const comp = anim.add(pp[1]).readPointer();
        if (!ptrOk(comp)) { out.parts[pp[0]] = { ok: false, err: "no-comp" }; continue; }
        const af = comp.add(0x20).readPointer();
        const animator = ptrOk(af) ? af.add(0x20).readPointer() : null;
        if (!ptrOk(animator)) { out.parts[pp[0]] = { ok: false, err: "no-animator" }; continue; }
        // ★指针缓存：同一 Animator 设过一次就不再 invoke（应对"组件动态创建、需轮询直到出现"）。
        //   换区 out 动画在旧区末节点就播完，无法抓单一时机 ⇒ 改为高频轻调 + agent 侧指针去重。
        const key = String(animator) + "|" + sp;
        if (g_mapSpeedCache[pp[0]] === key) {
          out.parts[pp[0]] = { ok: true, speed: sp, cached: true };
          if (pp[0] === "trans") out.speed = sp;
          continue;
        }
        // ★方法指针按 class 缓存：整局只在第一次 findMethod，之后三段/各区复用（性能差设备友好）。
        let mSet = g_animSetSpeed;
        try {
          const kAn = g_il2cpp.object_get_class(animator);
          if (!mSet || kAn !== g_animSetSpeedCls) {
            mSet = _findMethodNP(kAn, "set_speed", 1) || findMethodAny(kAn, "set_speed");
            if (mSet) { g_animSetSpeed = mSet; g_animSetSpeedCls = kAn; }
          }
        } catch (e) {}
        if (!mSet) { out.parts[pp[0]] = { ok: false, err: "no-set_speed" }; continue; }
        try {
          const ex2 = Memory.alloc(8); ex2.writePointer(ptr(0));
          g_il2cpp.runtime_invoke(mSet, animator, args, ex2);
          out.parts[pp[0]] = { ok: true, speed: sp };
          g_mapSpeedCache[pp[0]] = key;                   // invoke 成功即缓存（不再读回，省一次方法查找）
        } catch (e) { out.parts[pp[0]] = { ok: false, err: "" + e }; continue; }
        if (pp[0] === "trans") out.speed = sp;
      }
      out.ok = !!out.parts.trans && out.parts.trans.ok;
      return out;
    } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★★2026-11-22（实测）：EX ②页「选择其他角色装备中的特别装备」复选框**真正的直调** ——
  //   它是 `UIToggle`（GameObject 名 "Toggle"），直调 `CustomUIButton.onClick` **不切 value**；
  //   必须调 `UIToggle.set_value(bool)`（实测一次生效）。复读 value 校验后返回。
  labExCheckSet: _rpcSafe(function (v) {
    try {
      const b = labExBtn("check");
      if (!b || !b.btn) return { ok: false, err: "no-check-btn" };
      const p = ptr(b.btn.btnPtr);
      if (!ptrOk(p)) return { ok: false, err: "bad-ptr" };
      const go = _inv(p, "get_gameObject");
      if (!ptrOk(go)) return { ok: false, err: "no-go" };
      const kk = findClass("UIToggle");
      if (!kk || kk.isNull()) return { ok: false, err: "no-UIToggle" };
      const tg = _compSelfTry(go, kk);
      if (!ptrOk(tg)) return { ok: false, err: "no-toggle-inst" };
      const k2 = g_il2cpp.object_get_class(tg);
      // ★★2026-11-22 探测定案：UIToggle.onChange 是空的；真正把"是否共享"传给游戏的是
      //   按钮 onClick 上的 `PartsDialogPlateObjectCheckBox.onChangeToggleValue`，它读 toggle
      //   当前 value 传给 onChangedCallback(bool)。⇒ 正确顺序：先 set_value(v) 切显示，
      //   **再触发按钮 onClick** 让回调读到新值。之前只 set_value 不触发 ⇒ 显示勾了但游戏没生效、没记住。
      const m = _findMethodNP(k2, "set_value", 1) || findMethodAny(k2, "set_value");
      if (!m) return { ok: false, err: "no-set_value" };
      const abuf = Memory.alloc(8); abuf.writeU8(v ? 1 : 0);
      const args = Memory.alloc(8); args.writePointer(abuf);
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      g_il2cpp.runtime_invoke(m, tg, args, ex);
      if (!ex.readPointer().isNull()) return { ok: false, err: "set_value ex" };
      let now = null;
      try { const r = _inv(tg, "get_value"); if (r && !r.isNull()) now = (r.add(0x10).readU8() !== 0); } catch (e) {}
      // 第二步：触发按钮 onClick → onChangeToggleValue 读新 value → 游戏真正生效
      let cb = null;
      try {
        const fl = _onClickOf(p);
        if (fl && !fl.err) cb = _delegateDump(fl.list, 2);
        const ed = findClass("EventDelegate");
        const em = (ed && !ed.isNull()) ? (_findMethodNP(ed, "Execute", 1) || findMethodAny(ed, "Execute")) : null;
        if (em) {
          const pa = Memory.alloc(8); pa.writePointer(fl.list);
          const ex2 = Memory.alloc(8); ex2.writePointer(ptr(0));
          g_il2cpp.runtime_invoke(em, ptr(0), pa, ex2);
          cb = cb || {}; cb.fired = ex2.readPointer().isNull();
        }
      } catch (e) { cb = { err: String(e) }; }
      return { ok: (now === !!v && cb && cb.fired !== false), value: now, via: "set_value+onClick", cb: cb };
    } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★2026-11-22 调试：探测 EX ②页 check 复选框的真实组件（是否有 UIToggle、能否 set_value 直调）
  labExCheckProbe: _rpcSafe(function (doToggle) {
    const out = { ok: false, comps: [], err: null };
    try {
      const b = labExBtn("check");
      if (!b || !b.btn) { out.err = "no-check-btn:" + (b && b.err); return out; }
      const p = ptr(b.btn.btnPtr);
      if (!ptrOk(p)) { out.err = "bad-ptr"; return out; }
      out.btnPtr = String(p);
      out.btnCls = klassNameOf(p);
      out.x = b.btn.x; out.y = b.btn.y;
      const go = _inv(p, "get_gameObject");
      if (!ptrOk(go)) { out.err = "no-go"; return out; }
      out.goName = _str(_inv(go, "get_name"));
      for (const nm of ["UIToggle", "CustomUIButton", "UIButton", "BoxCollider", "UISprite", "UIWidget", "UITweener"]) {
        const kk = findClass(nm);
        if (!kk || kk.isNull()) continue;
        let cc = null;
        try { cc = _compSelfTry(go, kk); } catch (e) {}
        if (!ptrOk(cc)) continue;
        const rec = { comp: nm, ptr: String(cc) };
        if (nm === "UIToggle") {
          try { const r = _inv(cc, "get_value"); if (r && !r.isNull()) rec.value = (r.add(0x10).readU8() !== 0); } catch (e) {}
          if (doToggle) {
            try {
              const k2 = g_il2cpp.object_get_class(cc);
              const m = _findMethodNP(k2, "set_value", 1) || findMethodAny(k2, "set_value");
              if (m) {
                // ★bool 参数：先分配 1 字节缓冲写 1，参数数组里放**指向它的指针**
                const abuf = Memory.alloc(8); abuf.writeU8(1);
                const args = Memory.alloc(8); args.writePointer(abuf);
                const ex = Memory.alloc(8); ex.writePointer(ptr(0));
                g_il2cpp.runtime_invoke(m, cc, args, ex);
                rec.setValueErr = ex.readPointer().isNull() ? null : "ex";
              } else rec.setValueErr = "no-method";
            } catch (e) { rec.setValueErr = String(e); }
          }
        }
        out.comps.push(rec);
      }
      out.ok = out.comps.length > 0;
    } catch (e) { out.err = String(e); }
    return out;
  }),
  // ★2026-11-22 调试：DialogArea 下同名对话框壳的清单（名字/active/在 DialogArea 的索引）
  labDlgRoots: _rpcSafe(function (cls) {
    try {
      const rs = _dlgRootsByName(cls || "");
      const out = [];
      for (const r of rs) {
        let nm = null;
        try { nm = _str(_inv(_inv(r.tr, "get_gameObject"), "get_name")); } catch (e) {}
        out.push({ name: nm, active: r.active, idx: r.idx });
      }
      return { cls: cls, count: out.length, roots: out };
    } catch (e) { return { err: String(e) }; }
  }),
  // ★2026-11-21 调试：读三连页某按钮的可用状态（探测"暗的按钮"）。
  //   initEnable=CustomUIButton+0x178；isEnabled=UIButton.get_isEnabled()；goActive=GameObject 激活
  labExBtnState: _rpcSafe(function (key, preferId) {
    try {
      const b = labExBtn(key || "", preferId || "");
      const out = { key: key, top: b.top, sig: b.sig, btn: b.btn, err: b.err,
                    initEnable: null, isEnabled: null, isPressed: null, goActive: null };
      if (b.btn && b.btn.btnPtr) {
        const p = ptr(b.btn.btnPtr);
        if (ptrOk(p)) {
          try { out.initEnable = p.add(0x178).readU8() !== 0; } catch (e) {}
          try { out.isPressed = p.add(0x17A).readU8() !== 0; } catch (e) {}
          try {
            const k = g_il2cpp.object_get_class(p);
            const m = _findMethodNP(k, "get_isEnabled", 0) || findMethodAny(k, "get_isEnabled");
            if (m) {
              const ex = Memory.alloc(8); ex.writePointer(ptr(0));
              const r = g_il2cpp.runtime_invoke(m, p, ptr(0), ex);
              if (ex.readPointer().isNull() && r && !r.isNull()) out.isEnabled = (r.add(0x10).readU8() !== 0);
            }
          } catch (e) {}
          try { const g = _inv(p, "get_gameObject"); if (ptrOk(g)) out.goActive = _goActive(g); } catch (e) {}
        }
      }
      return out;
    } catch (e) { return { err: String(e) }; }
  }),
  // ★cs103：特别装备三连页**按 key 直调**（两段式）。key 同 labExBtn：
  //   ThreeButtonLeft/Center/Right、TwoButtonRight、prio0、check、sort:<选项名>
  labExPress: _rpcSafe(function (key, preferId) {
    try { return labExPress(key || "", preferId || ""); }
    catch (e) { return { queued: false, key: key, err: String(e) }; }
  }),
  // ★cs103：编组页三颗按钮直调（decide / cancel / exequip），exequip = 打开特别装备页
  labPartyBtn: _rpcSafe(function (which) {
    try { return labPartyBtn(which || ""); }
    catch (e) { return { queued: false, which: which, err: String(e) }; }
  }),
  // ★cs146：地图 HUD「撤退」轻读取直调（零遍历）——ViewLabyrinthMap 的 PartsLabyrinthMapInformation
  //   → `onClickRetireButton()`；替代按名字直调（会整树遍历 ≈2.2s）。
  labMapRetireBtn: _rpcSafe(function () {
    try { return labMapRetirePress(); }
    catch (e) { return { ok: false, queued: false, err: String(e) }; }
  }),
  // ★cs182（2026-12-07）：地图页金币 + 本局阿尔法强化节点（分数上限用；只读、几 ms）
  labMapCoin: _rpcSafe(function () {
    try { return labMapCoinNow(); } catch (e) { return { ok: false, coin: null, err: String(e) }; }
  }),
  // ★cs184（2026-12-08）：迷宫币权威值（`UserData.LabyrinthCoin`，账号货币 99015）
  labLabyrinthCoin: _rpcSafe(function () {
    try { return labLabyrinthCoinNow(); } catch (e) { return { ok: false, coin: null, err: String(e) }; }
  }),
  labEnhanceNodes: _rpcSafe(function () {
    try { return labEnhanceNodesNow(); } catch (e) { return { ok: false, nodes: [], err: String(e) }; }
  }),
  // ★cs183（2026-12-07，issue IL146I）：宝箱开封结果页「关闭」直调（零遍历）。
  //   closeButton 延迟显示 ⇒ 没 active 时 found=true/pressed=false，由 Kotlin 点中心等下一轮。
  labTreasureBox: _rpcSafe(function (press) {
    try { return labTreasureBoxNow(press !== false); }
    catch (e) { return { ok: false, found: false, pressed: false, err: String(e) }; }
  }),
  // ★cs185（2026-12-08）：通用弹窗壳的单键（OneButtonWhite/Blue）字段直调，绕开 dialog() 整树遍历
  labDlgOneButton: _rpcSafe(function (press, settle, probe) {
    try { return labDlgOneButtonNow(press !== false, settle === true, probe === true); }
    catch (e) { return { ok: false, found: false, pressed: false, err: String(e) }; }
  }),
  // ★cs196a（2026-12-08 临时诊断）：结算后那层 DialogCommonBig「读到 delegate 却调不通（NRE）」——
  //   一次读全「最上层 GO / 自己身上的组件(self) / 子树里第一个组件(child) / button / baseParam」，
  //   可选对指定实例真调一次 onClickCenterButton 并带回托管异常的 Message + StackTrace。
  labDlgDiag: _rpcSafe(function (press, which) {
    try { return labDlgDiagNow(press === true, which); }
    catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs196a：按指针直调一个**无参**方法（诊断用：DialogBase.Hide/QuickHide/Destroy）——
  //   回调坏了（NRE）时用它走游戏自己的关闭入口。
  //   ★注意：仓库里已有同名 `labInvoke(objPtr, clsName, methodName[, params])`（更通用），
  //   这里不再重复定义；诊断时直接用 `labInvoke [ptr,"DialogBase","Hide"]`。
  //   ★`labDlgLayers` 仓库里也已经有（cs187d，输出更全），不要重复定义。
  // ★cs196b（2026-12-08）：**跳过空壳**开关 —— 结算后游戏会留一层没初始化的 DialogCommon*
  //   空壳压在真页上（partsDialog@0x120 为空、baseParam 为空、onClickCenterButton/Hide 都 NRE），
  //   而 `_topDialogGo` 按"最后一个 active Dialog*"会选中它 ⇒ 直调打空、真实点击也被它的 collider 吃掉。
  //   App 只在**结算页之后**打开（前面几页从没出过这个问题）。
  labDlgSkipHollow: _rpcSafe(function (on) {
    try { g_skipHollowDlg = on === true; return { ok: true, on: g_skipHollowDlg }; }
    catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs187e：顶层单键真实回调（明确字段链）
  labTopOneCallback: _rpcSafe(function (press) {
    try { return labTopOneCallbackNow(press !== false); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs187e：从 DialogArea 全局层找宝箱零件（明确字段路径，非扫堆）
  labTreasureBoxGlobal: _rpcSafe(function (press) {
    try { return labTreasureBoxGlobalNow(press !== false); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs187d：读按钮 onClick 委托（纯读）
  labBtnDelegates: _rpcSafe(function (btnPtr) {
    try { return labBtnDelegatesNow(btnPtr); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  labBtnDelegatesRaw: _rpcSafe(function (btnPtr) {
    try { return labBtnDelegatesRawNow(btnPtr); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  labBtnDelegateOf: _rpcSafe(function (btnPtr) {
    try { return labBtnDelegateOfNow(btnPtr); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs187d：按类名 MethodInfo 纯直调（带回异常文本）
  labInvoke: _rpcSafe(function (objPtr, clsName, methodName) {
    try { return labInvokeNow(objPtr, clsName, methodName); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs187d：实例运行时类 vs 按类名取 MethodInfo 的对比（纯读）
  labInvokeDiag: _rpcSafe(function (objPtr, clsName, methodName) {
    try { return labInvokeDiagNow(objPtr, clsName, methodName); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs187d：只读层析（DialogArea 每一层的组件/关键槽）
  labDlgLayers: _rpcSafe(function () {
    try { return labDlgLayersNow(); } catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs187b：壳级关闭试验（DialogBase.Hide / QuickHide）—— baseParam=null 的单键页按钮语义全死时的绕行
  labDlgHide: _rpcSafe(function (mode) {
    try { return labDlgHideNow(String(mode || "hide")); }    catch (e) { return { ok: false, err: String(e) }; }
  }),
  // ★cs186（2026-12-08）：方法指针探针（类名, 方法名）→ MethodInfo / RVA / 首字节，用来离线判断直调可行性
  labMethodProbe: _rpcSafe(function (k, m) {
    try { return labMethodProbeNow(String(k || ""), String(m || "")); }
    catch (e) { return { ok: false, err: String(e) }; }
  }),
  // 诊断版：带"每个对象槽挂的是什么类"的现场 dump（★不再把内部 diag 覆盖成空对象）
  labPartyDiag: _rpcSafe(function () { try { return labPartySnapshot(true); } catch (e) { return null; } }),
  // 选角色页旧读法（PartsDialogLabyrinthSelectableChara + 堆扫描）已在 2026-10-11 退役：
  // 那个类不是本页零件（堆扫描出来的都是"别的对象存着这个类指针的字段槽"），改走 labCharaPageQuick。
  // 游戏主循环心跳（看门狗）：{frame,time,ts,inBattle,resultEnable,gameState,act,dec,rest,srt,dt}
  // frame 不涨=渲染冻住；战斗内 act 不涨=战斗逻辑卡住（见 MazeLoop.pollBattleLogic）
  gameTick: _rpcSafe(function () { try { return gameTickSnapshot(); } catch (e) { return null; } }),
  // ★2026-11-17：游戏窗口是否获得焦点（零 shell 替代 dumpsys 前台判定）{focused, exists, err, ms}
  gameFocused: _rpcSafe(function () { try { return gameFocusedSnapshot(); } catch (e) { return null; } }),
  // 卡死现场：所有线程的调用栈（返回字符串数组）
  stuckDump: _rpcSafe(function () { try { return globalThis.stuckDump(); } catch (e) { return ["stuckDump 失败: " + e]; } }),
  // 遗物页读不到卡时的现场诊断（失败时由 Python 自动调用并打印）
  labChoicesDiag: _rpcSafe(function () { try { return labChoicesDiagSnapshot(); } catch (e) { return null; } }),
  // 选取页读取失败的现场诊断（通道/偏移/卡片列表长度/unitInfo 命中数）
  labSelectionDiag: _rpcSafe(function () {
    const diag = {};
    let cards = [];
    try { const r = labSelectionSnapshot(diag); cards = (r && r.cards) || []; } catch (e) { diag.err = "" + e; }
    return { diag: diag, cardCount: cards.length };
  })
};

// ── "最近一次重操作"标记（卡死现场判读用）──
// 卡住时最想知道的是："我们的线程当时在干什么"。所有重操作（堆扫描 / 全树遍历）都会打标记，
// stuckDump 会把它打在最前面 —— 若现场显示"最近重操作=scanKlass(...)"且我们的线程栈停在扫描里，
// 那就是我们拖住了 GC；若我们线程空闲，则游戏侧的等待与我们无关。
let g_op = { name: "(无)", at: 0 };
function _opBegin(name) { g_op.name = name; g_op.at = 0; }
function _opEnd() { g_op.name = "(无)"; g_op.at = Date.now(); }

// ── 游戏主循环"心跳"（看门狗用）──
// 读 UnityEngine.Time.frameCount / realtimeSinceStartup。
// ★这是区分"谁卡了"的决定性信号：
//   帧计数**不涨** ⇒ 游戏主循环被冻结（frida/adb/GC/游戏自身 bug 都可能）
//   帧计数**在涨** ⇒ 游戏活着 ⇒ 页面"元素不变"是我们点错地方/页面逻辑问题，与卡死无关
// ★UnityEngine.Time 缓存的 Il2CppClass。
//   为什么要缓存：Time 在 UnityEngine.CoreModule.dll 里，而 findClass 的"快路"只查
//   Assembly-CSharp.dll → 每次都会掉到"全程序集逐类扫名字"的慢路（几万次 class_get_name）。
//   gameTick 是**每轮都调**的（看门狗），不缓存就是每轮白烧一遍。类指针在进程内是稳定的。
let g_timeKlass = null;
function _timeKlass() {
  try {
    if (g_timeKlass && !g_timeKlass.isNull()) {
      const nm = g_il2cpp.class_get_name(g_timeKlass);
      if (!nm.isNull() && nm.readUtf8String() === "Time") return g_timeKlass;
    }
    g_timeKlass = findClass("Time");
    return (g_timeKlass && !g_timeKlass.isNull()) ? g_timeKlass : null;
  } catch (e) { return null; }
}

function gameTickSnapshot() {
  const out = { frame: null, time: null, ts: null, inBattle: false, resultEnable: null,
                gameState: null, act: null, dec: null, rest: null, srt: null, dt: null,
                exists: false, err: null };
  try {
    const k = _timeKlass();
    if (!k || k.isNull()) { out.err = "未找到 Time 类（UnityEngine.Time 取不到）"; return out; }
    out.exists = true;
    if (g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
    // ★取不到时要能说出**为什么**：方法没找到 / 抛了异常 / 返回空 —— 三种都写进 err，别再静默给 null
    const mf = _mInfo(k, "get_frameCount");
    if (!mf) out.err = "Time 上没有 get_frameCount";
    else {
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      const r = g_il2cpp.runtime_invoke(mf, ptr(0), ptr(0), ex);
      const ep = ex.readPointer();
      if (!ep.isNull()) out.err = "get_frameCount 抛异常（返回地址 " + r + "）";
      else if (r.isNull()) out.err = "get_frameCount 返回空";
      else out.frame = r.add(0x10).readS32();
    }
    const mt = _mInfo(k, "get_realtimeSinceStartup");
    if (mt) {
      const ex2 = Memory.alloc(8); ex2.writePointer(ptr(0));
      const r2 = g_il2cpp.runtime_invoke(mt, ptr(0), ptr(0), ex2);
      if (!r2.isNull() && ex2.readPointer().isNull()) out.time = r2.add(0x10).readFloat();
    }
    const mts = _mInfo(k, "get_timeScale");
    if (mts) {
      const ex3 = Memory.alloc(8); ex3.writePointer(ptr(0));
      const r3 = g_il2cpp.runtime_invoke(mts, ptr(0), ptr(0), ex3);
      if (!r3.isNull() && ex3.readPointer().isNull()) out.ts = r3.add(0x10).readFloat();
    }
    // ★战斗逻辑进度（轻量、只读、不扫描）：inBattle/resultEnable/act/dec/rest/srt/dt
    try {
      const bp = battleProgressSnapshot();
      out.inBattle = bp.inBattle;
      out.resultEnable = bp.resultEnable;
      out.gameState = bp.gameState;
      out.act = bp.act;
      out.dec = bp.dec;
      out.rest = bp.rest;
      out.srt = bp.srt;
      out.dt = bp.dt;
    } catch (e) {}
  } catch (e) { out.err = "" + e; }
  return out;
}

// ── ★cs168 战斗倍速 hook 的运行时状态（见 rpc.exports.labTsHook）───────────────
//   `on` 随时可翻（战斗开始/结算），hook 本身**只装一次、永不 detach**（detach 有风险）。
let g_tsHook = null;      // {on, target, addr, n, listener}
let g_tsForcing = false;  // 重入保护：我们自己补写的那一发要原地放过

// ★cs169 诊断：抓"谁在写 4.0"。`seen` 按调用点去重，`lines` 留着给 RPC 取。
let g_tsTrace = null;     // {on, max, seen:Set, lines:[]}

/** 记录一次"游戏写 4.0"的调用点与栈（只记新调用点；帧格式 `模块名+0x偏移`，可对 dump.cs 的 RVA） */
function _tsTraceRecord(inv) {
  const ra = inv.returnAddress;
  const mod = ra ? Process.findModuleByAddress(ra) : null;
  const key = (mod && mod.name) ? (mod.name + "+0x" + ra.sub(mod.base).toString(16)) : String(ra);
  if (g_tsTrace.seen.has(key)) return;
  g_tsTrace.seen.add(key);
  const frames = [];
  try {
    const bt = Thread.backtrace(inv.context, Backtracer.ACCURATE);
    for (let i = 0; i < bt.length && frames.length < 8; i++) {
      const f = bt[i];
      if (!f || f.isNull()) continue;
      const m = Process.findModuleByAddress(f);
      if (!m || !m.name) continue;
      if (m.name.indexOf("frida") >= 0) continue;      // 跳过 frida 自己的 trampoline
      frames.push(m.name + "+0x" + f.sub(m.base).toString(16));
    }
  } catch (e) {}
  // ★"4.0 是常量还是字段"：反汇编 call 前 3 条指令（x86 变长，用"能正好对齐到当前指令起点"反向回溯）
  let dis = "";
  try {
    const ins = _tsBackwalk(ra, 3);
    if (ins.length) dis = " ［" + ins.join(" ; ") + "］";
  } catch (e) {}
  const line = key + dis + " ⇐ " + frames.slice(0, 5).join(" ← ");
  g_tsTrace.lines.push(line);
  console.log("[ts-trace] 写 4.0 ← " + line);
}

/**
 * x86_64 反向反汇编：从 `end`（某条指令的结束地址）往回走 `n` 条。
 * 变长指令没法从中间解析，所以每条都试 1~15 字节的起点、只接受"next 恰好等于当前边界"的解。
 * @return 以执行顺序排列的指令文本（最旧在前）
 */
function _tsBackwalk(end, n) {
  const out = [];
  let cur = end;
  for (let k = 0; k < n; k++) {
    let found = null;
    for (let off = 1; off <= 15; off++) {
      const s = cur.sub(off);
      let ins;
      try { ins = Instruction.parse(s); } catch (e) { continue; }
      if (ins.next.equals(cur)) { found = ins; break; }
    }
    if (!found) break;
    out.unshift(found.toString());
    cur = found.address;
  }
  return out;
}

/** 读 hook 入口处的 float 实参（x86_64 在 xmm0）：number / ArrayBuffer / NativePointer 三种都支持 */
function _tsReadFloatArg(v) {
  try {
    if (typeof v === "number") return v;
    if (v && typeof v.readFloat === "function") return v.readFloat();
    if (v && typeof v.byteLength === "number") return new DataView(v).getFloat32(0, true);
    if (v && typeof v.length === "number") {
      const u8 = v instanceof Uint8Array ? v : new Uint8Array(v);
      return new DataView(u8.buffer, u8.byteOffset, 4).getFloat32(0, true);
    }
  } catch (e) {}
  return null;
}

/** 战斗推进中？读 `ViewBattle+0x100` → `BattleManager+0x1DC gameState`（0=PLAY）；读不到返回 null */
function _bmGameState() {
  try {
    const v = _viewManagerInst();
    if (!v || v.isNull()) return null;
    const cv = v.add(0x110).readPointer();
    if (!ptrOk(cv)) return null;
    let nm = "";
    try { nm = String(klassNameOf(cv) || ""); } catch (e) { return null; }
    if (nm.indexOf("ViewBattle") < 0) return null;
    const bm = cv.add(0x100).readPointer();
    if (!ptrOk(bm)) return null;
    return bm.add(0x1DC).readS32();
  } catch (e) { return null; }
}

// ── ★游戏窗口是否获得焦点（2026-11-17）：用于替代 dumpsys 的前台判定 ──────────────
// **为什么需要它**：主循环原来靠 `dumpsys input` / `dumpsys window displays` 判"前台是不是游戏"，
//   而 dumpsys 要 system_server 序列化整个服务状态（几百 ms）。主循环 100ms 一轮 ⇒ 每秒十次 dump
//   ⇒ system_server 被拖到 ANR ⇒ lmkd 以 "device is not responding" 连环杀进程
//   （实测内存 4.2GB 可用、助手 CPU 仅 2.5% 照样被杀，2026-11-17 21:23 / 22:31 两次）。
//   改成这里之后：零 shell、微秒级，也不再需要按 Android 版本分流 dumpsys 的各种段。
// **为什么不用帧计数代替**：帧不涨 = 游戏卡死 / 加载 / 演出暂停，**不等于**用户切走了。
//   `Application.isFocused` 才是"窗口是否获得焦点"的真值（切走=false，卡死/加载=true）。
// 稳定性：与 gameTickSnapshot 完全同款调用（runtime_invoke 静态属性），那条路径已长期验证。
let g_appKlass = null;
let g_appKlassTriedAt = 0;
function _appKlass() {
  try {
    if (g_appKlass && !g_appKlass.isNull()) return g_appKlass;
    // ★★快路（零遍历）：`UnityEngine.Application` 在 UnityEngine.CoreModule.dll ——
    //   直接按程序集取类（微秒级），**绝不能走 `findClassNS`**：它找不到时会全程序集 × 全类
    //   遍历（几万次 il2cpp 调用，实测 1.8~2s/次），而主循环每 0.5s 调一次 ⇒ 直接把流程拖死
    //   （2026-11-17 23:53 实测：日志刷满 `[slow] gameFocused 1928ms`，卡在编组页不动）。
    const img = getImageByName("UnityEngine.CoreModule.dll");
    if (img && !img.isNull()) {
      const k = g_il2cpp.class_from_name(
        img, Memory.allocUtf8String("UnityEngine"), Memory.allocUtf8String("Application"));
      if (!k.isNull()) { g_appKlass = k; return k; }
    }
    // ★慢路兜底（全程序集扫，很贵）：找不到就 30s 内不再试，保证不会把主循环拖住
    if (Date.now() - g_appKlassTriedAt < 30000) return null;
    g_appKlassTriedAt = Date.now();
    g_appKlass = findClassNS("Application", "UnityEngine");
    return (g_appKlass && !g_appKlass.isNull()) ? g_appKlass : null;
  } catch (e) { return null; }
}

// ★★方法指针也缓存（2026-11-17）：`_mInfo` 内部是 `findMethodAny`，它要**遍历这个类的方法表**
//   （几十~几百次 il2cpp 调用）。每次 gameFocused 都重找一遍 → 白烧几毫秒。
//   类指针/方法指针在进程内都稳定 ⇒ 找到后长期缓存，第二次起**零查找**（只剩一次 invoke）。
let g_appFocusMethod = null;
let g_appFocusTriedAt = 0;
function _appFocusMethod() {
  if (g_appFocusMethod && !g_appFocusMethod.isNull()) return g_appFocusMethod;
  if (Date.now() - g_appFocusTriedAt < 30000) return null;   // 失败冷却，别反复扫方法表
  g_appFocusTriedAt = Date.now();
  const k = _appKlass();
  if (!k || k.isNull()) return null;
  g_appFocusMethod = _mInfo(k, "get_isFocused");
  return (g_appFocusMethod && !g_appFocusMethod.isNull()) ? g_appFocusMethod : null;
}

function gameFocusedSnapshot() {
  const out = { focused: null, exists: false, err: null, ms: 0 };
  const t0 = Date.now();
  try {
    if (!g_il2cpp) { out.err = "il2cpp 未就绪"; out.ms = Date.now() - t0; return out; }
    const k = _appKlass();
    if (!k || k.isNull()) { out.err = "未找到 UnityEngine.Application"; out.ms = Date.now() - t0; return out; }
    out.exists = true;
    if (g_il2cpp.thread_attach) { try { g_il2cpp.thread_attach(g_il2cpp.domain_get()); } catch (e) {} }
    const mf = _appFocusMethod();
    if (!mf) { out.err = "Application 上没有 get_isFocused"; }
    else {
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      const r = g_il2cpp.runtime_invoke(mf, ptr(0), ptr(0), ex);
      if (!ex.readPointer().isNull()) out.err = "get_isFocused 抛异常";
      else if (r.isNull()) out.err = "get_isFocused 返回空";
      // boxed bool：值在 +0x10（按 4 字节读，兼容对齐差异）
      else out.focused = r.add(0x10).readS32() !== 0;
    }
  } catch (e) { out.err = "" + e; }
  out.ms = Date.now() - t0;
  return out;
}

// 抓"卡死现场"：所有线程 + 各自调用栈（返回字符串数组，同时打到 console）
function stuckDumpImpl() {
  const lines = [];
  try {
    lines.push("最近重操作: " + g_op.name
      + (g_op.at ? ("（结束于 " + ((Date.now() - g_op.at) / 1000).toFixed(2) + "s 前）") : ""));
    const ts = Process.enumerateThreads();
    lines.push("线程数=" + ts.length);
    const symCache = new Map();
    const symOf = function (a) {
      const k = String(a);
      if (symCache.has(k)) return symCache.get(k);
      let s = k;
      try { const d = DebugSymbol.fromAddress(a); if (d && d.name) s = d.name; } catch (e) {}
      symCache.set(k, s);
      return s;
    };
    const groups = new Map();
    for (const t of ts) {
      let syms = [];
      try {
        const bt = Thread.backtrace(t.context, Backtracer.ACCURATE).slice(0, 10);
        syms = bt.map(symOf);
      } catch (e) { syms = ["(取栈失败: " + e + ")"]; }
      const nm = String(t.name || "");
      const key = nm + "|" + syms.join("\n");
      const g = groups.get(key);
      if (g) { g.n++; g.tids.push(t.id); continue; }
      groups.set(key, {
        n: 1, tids: [t.id], name: nm, syms: syms,
        mine: /frida|gum|gmain|js|agent/i.test(nm),
        core: /UnityMain|GC |Finalizer|libili|priconne|Unity/i.test(nm),
        hit: syms.some(function (s) { return /libil2cpp|libunity|libtersafe/.test(s); }),
      });
    }
    const arr = Array.from(groups.values()).sort(function (a, b) {
      return (b.mine - a.mine) || (b.core - a.core) || (b.hit - a.hit) || (b.n - a.n);
    });
    let skipped = 0;
    for (const g of arr) {
      if (!(g.mine || g.core || g.hit)) { skipped += g.n; continue; }   // 无关线程只计数
      lines.push("── tid=" + g.tids.join(",") + " ×" + g.n + "  name=" + (g.name || "(无名)")
        + (g.mine ? "   ★我们的线程" : ""));
      for (const s of g.syms) lines.push("     " + s);
    }
    lines.push("（另有 " + skipped + " 个完全无关的线程栈已省略：looper/audio/binder 等）");
  } catch (e) { lines.push("stuckDump 失败: " + e); }
  return lines;
}

// 抓"卡死现场"：**按栈分组去重 + 优先打印"我们自己的线程/主线程/命中 il2cpp 的线程"**
// （旧版按 tid 顺序打全量 1409 行，把真正相关的挤到截断之外了）
globalThis.stuckDump = function () {
  const lines = stuckDumpImpl();
  for (const l of lines) console.log("[stuck] " + l);
  return lines;
};

// ── 卡死现场诊断 ──
// 若游戏再次卡死，在 REPL 里跑 stuck()：会列出全部线程 + 各自调用栈。
// 判读：游戏主线程停在 GC_stop_world / pthread_cond_wait / futex 之类 ⇒ 就是我们线程
// 未进 ART 线程表、GC 等不到安全点（本修复要治的病）；停在我们自己的 JS 调用里 ⇒ 另有原因。
globalThis.stuck = function () {
  const ts = Process.enumerateThreads();
  console.log("[stuck] 线程数=" + ts.length);
  for (const t of ts) {
    console.log("[stuck] ── tid=" + t.id + " name=" + t.name + " state=" + t.state);
    try {
      const bt = Thread.backtrace(t.context, Backtracer.ACCURATE).slice(0, 10);
      for (const a of bt) console.log("[stuck]      " + a + "  " + DebugSymbol.fromAddress(a));
    } catch (e) { console.log("[stuck]      取栈失败: " + e); }
  }
  return "若主线程停在 GC/futex/cond_wait，即为跨线程 GC 死等";
};

// ===== 遍历当前界面(currentView)或指定对象，列出节点名+屏幕坐标（找按钮用）=====
function _dumpNodes(rootObj, tag) {
  const rtu = findClass("RectTransformUtility");
  const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
  const cam = _uiCamera();
  if (cam.isNull() || !mW2S) { console.log(tag + " 无相机/换算方法"); return; }
  let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
  const root = _inv(rootObj, "get_transform");
  if (root.isNull()) { console.log(tag + " 无 transform"); return; }
  const queue = [root]; let n = 0;
  while (queue.length && n < 800) {
    const tr = queue.shift(); n++;
    let cc = 0; try { const r = _inv(tr, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
    for (let i = 0; i < cc; i++) { const ch = _inv1i(tr, "GetChild", i); if (!ch.isNull()) queue.push(ch); }
    const gobj = _inv(tr, "get_gameObject");
    if (gobj.isNull()) continue;
    const nm = _str(_inv(gobj, "get_name"));
    const ss = _screenOf(tr, cam, mW2S);
    console.log(tag + "   " + nm + (ss ? "  (" + Math.round(ss.x) + "," + Math.round(ss.y) + ") [y=" + Math.round(H - ss.y) + "]" : ""));
  }
  console.log(tag + "   节点数=" + n);
}

globalThis.viewInfo = function () {
  if (!g_il2cpp) { console.log("[view] il2cpp 未就绪"); return; }
  const vm = _viewManagerInst();
  if (vm.isNull()) { console.log("[view] 未取到 ViewManager"); return; }
  const cv = vm.add(0x110).readPointer();   // currentView (ViewBase)
  if (cv.isNull()) { console.log("[view] currentView 为空"); return; }
  console.log("[view] currentView=" + cv + " 类=" + klassNameOf(cv) + "  ViewId=" + getViewId());
  runOnGameThread(function () { try { _dumpNodes(cv, "[view]"); } catch (e) { console.log("[view] 错误: " + e); } });
};

// 在"顶层 UI 根"下按名字子串查找节点，只打印命中项 + 坐标（比 rootInfo 简洁，找按钮用）
globalThis.findNode = function (namePart) {
  if (!g_il2cpp) { console.log("[find] il2cpp 未就绪"); return; }
  const vm = _viewManagerInst();
  if (vm.isNull()) { console.log("[find] 未取到 ViewManager"); return; }
  const cv = vm.add(0x110).readPointer();
  if (cv.isNull()) { console.log("[find] currentView 为空"); return; }
  const pat = String(namePart || "").toLowerCase();
  runOnGameThread(function () {
    try {
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      const cam = _uiCamera();
      if (cam.isNull() || !mW2S) { console.log("[find] 无相机/换算方法"); return; }
      let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
      let tr = _inv(cv, "get_transform");
      let p = _inv(tr, "get_parent"); let up = 0;
      while (!p.isNull() && up < 8) { tr = p; p = _inv(tr, "get_parent"); up++; }
      const q = [tr]; let n = 0, hits = 0;
      while (q.length && n < 8000) {
        const t = q.shift(); n++;
        let cc = 0; try { const r = _inv(t, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
        for (let i = 0; i < cc; i++) { const ch = _inv1i(t, "GetChild", i); if (!ch.isNull()) q.push(ch); }
        const gobj = _inv(t, "get_gameObject");
        if (gobj.isNull()) continue;
        const nm = _str(_inv(gobj, "get_name"));
        if (nm.toLowerCase().indexOf(pat) >= 0) {
          const ss = _screenOf(t, cam, mW2S);
          console.log("[find] " + nm + (ss ? "  (" + Math.round(ss.x) + "," + Math.round(ss.y) + ") [androidY=" + Math.round(H - ss.y) + "]" : ""));
          hits++;
        }
      }
      console.log("[find] 命中 " + hits + " / 遍历 " + n);
    } catch (e) { console.log("[find] 错误: " + e); }
  });
};

// 全量列出"顶层 UI 根"下的所有节点名+坐标（找按钮用）。findAll() 全列；findAll("btn") 按名子串过滤。
// 名字含按钮关键词的标 ★，便于快速定位弹窗的关闭/确认按钮。
// 查"黎明界顶（259）是否挑战中"：读 ViewLabyrinthTop.challengeButton(+0xE8) 的 ChallengingObject(+0x18)
// 是否激活。字段布局来自 dump.cs：LabyrinthChallengeButton{ Button@0x10, ChallengingObject@0x18, ... }
globalThis.labState = function () {
  if (!g_il2cpp) { console.log("[lab] il2cpp 未就绪"); return; }
  const vm = _viewManagerInst();
  if (vm.isNull()) { console.log("[lab] 未取到 ViewManager"); return; }
  const cv = vm.add(0x110).readPointer();
  if (cv.isNull()) { console.log("[lab] currentView 为空"); return; }
  let nm = "?"; try { nm = klassNameOf(cv); } catch (e) {}
  console.log("[lab] currentView 类=" + nm + "  ViewId=" + getViewId() + "（259=LABYRINTH_TOP）");
  if (nm.indexOf("ViewLabyrinthTop") < 0) { console.log("[lab] 当前不是 ViewLabyrinthTop（“挑战中”标记只在该视图上），跳过。"); return; }
  const cb = cv.add(0xE8).readPointer();
  if (cb.isNull()) { console.log("[lab] challengeButton 为空（当前视图可能不是 ViewLabyrinthTop）"); return; }
  const btn = cb.add(0x10).readPointer();
  const chgGo = cb.add(0x18).readPointer();
  const lbl = cb.add(0x20).readPointer();
  runOnGameThread(function () {
    try {
      const act = chgGo.isNull() ? null : _goActive(chgGo);
      const bAct = btn.isNull() ? null : _goActive(btn);
      const txt = lbl.isNull() ? "null" : _str1(_inv(lbl, "get_text"));
      console.log("[lab] challengeButton=" + cb);
      console.log("[lab]   Button=" + btn + " active=" + bAct);
      console.log("[lab]   ChallengingObject=" + chgGo + " active=" + act + "  ← true 即“挑战中”");
      console.log("[lab]   Label=" + lbl + " text=" + txt);
      console.log("[lab] 判定：" + (chgGo.isNull() ? "ChallengingObject 缺失，无法判断" : (act === true ? "★挑战中（应走 Resume/继续）" : "未挑战（应走 Enter/新开局）")));
    } catch (e) { console.log("[lab] 错误: " + e); }
  });
};

// ===== 迷宫内"节点状态"检测（LabyrinthStatus）=====
// 依据 dump.cs：
//   LabyrinthTempData(+0xE8) = LabyrinthStatus
//     Type(+0x10) = eLabyrinthStatusType（普通枚举，直读）
//     Choices(+0x80) = List<LabyrinthChoiceInfo>（页面上的候选，RewardId 为 ObscuredInt）
//     CurrentChoiceCount(+0x88) / RemainChoiceCount(+0x94)（ObscuredInt）
//   当前节点类型：CurrentPanel(+0xD0) -> mapInfo(+0x10) -> BlockType(+0x40)
const LAB_STATUS_TYPE = {
  0: "NONE", 1: "SUMMON_UNIT", 2: "SUMMON_TICKET_CHOICE", 3: "USE_RELIC", 4: "EVENT_CHOICE",
  5: "QUEST", 6: "BOSS", 7: "SHOP", 8: "EVENT_EFFECT", 9: "RELIC_CHOICE", [-1]: "INVALID",
};

// 定位当前存活的 LabyrinthTempData（复用找图缓存；stale 才重扫，避免每轮全堆扫描）
function _findLTD() {
  const k = findClass("LabyrinthTempData");
  const pk = findClass("LabyrinthPanelData");
  if (!k || k.isNull()) return null;
  const alive = (l) => {
    try {
      if (!ptrOk(l) || !objIsClass(l, k)) return false;
      const cp = l.add(0xD0).readPointer();
      return ptrOk(cp) && (!pk || pk.isNull() || objIsClass(cp, pk));
    } catch (e) { return false; }
  };
  if (typeof g_lab !== "undefined" && g_lab && alive(g_lab)) return g_lab;
  try { const arr = findMap(); if (arr && arr.length) { g_lab = arr[0].o; return g_lab; } } catch (e) {}
  return null;
}

// 采集一次迷宫内完整状态；失败返回 null
function labSnapshot() {
  const ltd = _findLTD();
  if (!ltd || ltd.isNull()) return null;
  const out = {
    area: ltd.add(0x40).readS32(), blockId: ltd.add(0x44).readS32(),
    enterId: ltd.add(0x58).readS32(), difficulty: ltd.add(0x5C).readS32(),
    guildId: ltd.add(0x1C).readS32(),       // ★当前局的初始公会（见 labStatusLite 里的说明）
    panelType: null, panelTypeName: null, next: [],
    statusType: null, statusTypeName: null,
    curChoice: null, remainChoice: null, choices: [],
  };
  // 当前 View（页面判据）：statusType 在页面切换时**可能不变**（实测：点完"挑战"后
  // statusType 仍是 QUEST(5)，界面却已换成选人页/战斗页），所以必须另带页面标识。
  try { out.viewId = getViewId(); } catch (e) { out.viewId = null; }
  try {
    const vm2 = _viewManagerInst();
    const cv2 = vm2.isNull() ? ptr(0) : vm2.add(0x110).readPointer();
    out.viewClass = cv2.isNull() ? null : klassNameOf(cv2);
  } catch (e) { out.viewClass = null; }
  const cp = ltd.add(0xD0).readPointer();
  if (ptrOk(cp)) {
    const mi = cp.add(0x10).readPointer();
    if (ptrOk(mi)) {
      out.panelType = mi.add(0x40).readS32();
      out.panelTypeName = BLOCK_TYPE[out.panelType] || ("?" + out.panelType);
      out.next = safeEnumListOI(mi.add(0x60).readPointer());
    }
  }
  const st = ltd.add(0xE8).readPointer();
  if (ptrOk(st)) {
    out.statusType = st.add(0x10).readS32();
    out.statusTypeName = LAB_STATUS_TYPE[out.statusType] || ("?" + out.statusType);
    // 各流程用的 id（LabyrinthStatus 其它字段）：event=+0x34 quest=+0x28 eventResult=+0x40 relic=+0x58 item=+0x14 effectNum=+0x4C
    out.eventId = decOI(st.add(0x34));
    out.questId = decOI(st.add(0x28));
    out.eventResultId = decOI(st.add(0x40));
    out.relicId = decOI(st.add(0x58));
    out.itemId = decOI(st.add(0x14));
    out.effectNum = decOI(st.add(0x4C));
    out.curChoice = decOI(st.add(0x88));
    out.remainChoice = decOI(st.add(0x94));
    const ch = st.add(0x80).readPointer();
    if (ptrOk(ch)) {
      let items = [];
      try { items = safeEnumListRef(ch); } catch (e) {}
      if (!items.length) {   // 兜底：走 get_Count/get_Item
        const n = _listCount(ch);
        if (n > 0 && n < 32) for (let i = 0; i < n; i++) { const it = _listItem(ch, i); if (ptrOk(it)) items.push(it); }
      }
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!ptrOk(it)) continue;
        out.choices.push({
          i: i, ptr: String(it),
          choiceNum: decOI(it.add(0x10)), rewardType: decOI(it.add(0x1C)),
          rewardId: decOI(it.add(0x28)), rewardCount: decOI(it.add(0x34)),
        });
      }
    }
  }
  return out;
}

// ★★**极简分派读**（2026-11-08）：主循环每轮都要读状态来**分派**。
//   全量 `labSnapshot` 里除了分派字段，还带 choices / curChoice / questId / eventId …
//   —— 那些**只有个别 handler 用得到**（事件页要 eventId、编组页要 questId…），
//   而分派本身一个都用不上 ⇒ 按"需要什么读什么"的原则拆开：
//     · 分派读 = 本函数（纯内存读，实测 ~1ms）
//     · 按需读 = [labExtra]（ids/choices，handler 要时才调）
//   ★实测更正（2026-11-08）：`decOI` **不是**"同步调游戏方法"（它就是 hidden^key 的内存读），
//     所以全量快照本身只有 ~1ms；真正贵的是 `_topDialogName()`（6ms，逐个子节点调游戏方法）。
function labStatusLite() {
  const ltd = _findLTD();
  if (!ltd || ltd.isNull()) return null;
  const out = {
    area: ltd.add(0x40).readS32(), blockId: ltd.add(0x44).readS32(),
    enterId: ltd.add(0x58).readS32(), difficulty: ltd.add(0x5C).readS32(),
    // ★★当前这一局是从**哪个初始公会**开的（`LabyrinthTempData+0x1C`，2026-11-08 加）。
    //   用途：局内刷"已在迷宫里要不要沿用"必须核对公会 —— 否则手动开着 A 公会的局、
    //   配置是 B 公会时会直接沿用，跑完当成 B 公会的成绩（API 刷那条路一直有这个校验）。
    guildId: ltd.add(0x1C).readS32(),
    panelType: null, panelTypeName: null,
    statusType: null, statusTypeName: null,
    next: [],
  };
  try { out.viewId = getViewId(); } catch (e) { out.viewId = null; }
  try {
    const vm2 = _viewManagerInst();
    const cv2 = vm2.isNull() ? ptr(0) : vm2.add(0x110).readPointer();
    out.viewClass = cv2.isNull() ? null : klassNameOf(cv2);
  } catch (e) { out.viewClass = null; }
  const cp = ltd.add(0xD0).readPointer();
  if (ptrOk(cp)) {
    const mi = cp.add(0x10).readPointer();
    if (ptrOk(mi)) {
      out.panelType = mi.add(0x40).readS32();
      out.panelTypeName = BLOCK_TYPE[out.panelType] || ("?" + out.panelType);
      // ★"可前往"（移动分支用；一次内存读，零成本 ⇒ 留在分派读里，省一次往返）
      try { out.next = safeEnumListOI(mi.add(0x60).readPointer()); } catch (e) { out.next = []; }
    }
  }
  const st = ltd.add(0xE8).readPointer();
  if (ptrOk(st)) {
    out.statusType = st.add(0x10).readS32();
    out.statusTypeName = LAB_STATUS_TYPE[out.statusType] || ("?" + out.statusType);
  }
  out.pageTop = _topDialogName();
  const bs = battleStateSnapshot();          // 纯内存读，几乎零成本
  out.inBattle = bs.inBattle;
  out.battleView = bs.viewClass;
  out.battleState = bs.gameStateName;
  out.battleResultEnable = bs.resultEnable;
  return out;
}

// ★★**按需读：非分派字段**（2026-11-08）—— ids + 候选清单。
//   只有个别 handler 用得到：事件页要 eventId/eventResultId、编组页要 questId、
//   遗物三选一要 LTD 的 choices（诊断用）⇒ 不塞进每轮都跑的分派读里。
//   全是**内存读**（decOI / 列表内部数组），实测 ~0ms。
function labExtra() {
  const out = {
    eventId: null, questId: null, eventResultId: null, effectNum: null,
    curChoice: null, remainChoice: null, choices: [],
  };
  try {
    const ltd = _findLTD();
    if (!ltd || ltd.isNull()) return out;
    const st = ltd.add(0xE8).readPointer();
    if (!ptrOk(st)) return out;
    out.eventId = decOI(st.add(0x34));
    out.questId = decOI(st.add(0x28));
    out.eventResultId = decOI(st.add(0x40));
    out.effectNum = decOI(st.add(0x4C));
    out.curChoice = decOI(st.add(0x88));
    out.remainChoice = decOI(st.add(0x94));
    const ch = st.add(0x80).readPointer();
    if (ptrOk(ch)) {
      let items = [];
      try { items = safeEnumListRef(ch); } catch (e) {}
      if (!items.length) {   // 兜底：走 get_Count/get_Item
        const n = _listCount(ch);
        if (n > 0 && n < 32) for (let i = 0; i < n; i++) { const it = _listItem(ch, i); if (ptrOk(it)) items.push(it); }
      }
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!ptrOk(it)) continue;
        out.choices.push({
          i: i, ptr: String(it),
          choiceNum: decOI(it.add(0x10)), rewardType: decOI(it.add(0x1C)),
          rewardId: decOI(it.add(0x28)), rewardCount: decOI(it.add(0x34)),
        });
      }
    }
  } catch (e) {}
  return out;
}

// 诊断打印
globalThis.labStatus = function () {
  if (!g_il2cpp) { console.log("[st] il2cpp 未就绪"); return null; }
  const s = labSnapshot();
  if (!s) { console.log("[st] 未定位 LabyrinthTempData（不在迷宫里？）"); return null; }
  console.log("[st] 区域=" + s.area + " 节点 BlockId=" + s.blockId + " 类型=" + s.panelTypeName + "(" + s.panelType + ")"
    + "  enterId=" + s.enterId + " 难度=" + s.difficulty);
  console.log("[st] 可前往=" + (s.next.length ? "[" + s.next.join(", ") + "]" : "(无)"));
  console.log("[st] 状态 StatusType=" + s.statusTypeName + "(" + s.statusType + ")"
    + "  已选=" + s.curChoice + " 剩余可选=" + s.remainChoice);
  if (s.choices.length) {
    for (const c of s.choices) {
      console.log("[st]   候选#" + c.i + "  ptr=" + c.ptr + "  choiceNum=" + c.choiceNum
        + "  rewardType=" + c.rewardType + "  rewardId=" + c.rewardId + "  rewardCount=" + c.rewardCount);
    }
  } else console.log("[st]   候选=(空)");
  return s;
};

// ── ★实例缓存："只抓需要的内容" ──
// _scanKlass 是 `Process.enumerateRanges` + `Memory.scanSync` 的**全堆扫描**（实测 1~2s/次）。
// 但这类"页面级对象"（选取页 DialogLabyrinthSelection、事件页 DialogLabyrinthEvent）在同一页面
// 存活期间**地址稳定**（il2cpp GC 非移动式），没理由每轮重扫整个堆。
// 做法：首次扫描后记住**选中的那个实例**，以后每轮只做 O(1) 校验 —— object_get_class 读首字段
// + class_get_name 比对类名（2 次调用）→ 通过就直接用；失败（换页/销毁/被复用）才重扫。
// 返回 null 表示"缓存失效且未重扫"，调用方走原扫描路径。
const g_instCache = {};

/** ★`labBtn` 的"学一次指针"缓存：key → {tr, name}（换页/节点重建时校验失败即作废重学） */
const g_labBtn = {};

/**
 * ★★固定路径表（2026-11-16 用户："不用学，直接写到程序里面"）★
 *   key → { dlg?, root?, path, name }。path 是**父子索引链**（GetChild 的索引序列）。
 *   · `dlg` = **对话框页面名**（如 "DialogQuestDetail"）⇒ 运行时按名字取那一层当根（2026-11-18 起推荐）：
 *     名字是稳定指纹，不受"本局弹过几个框 ⇒ DialogArea 绝对索引漂移"影响，也能定位**被叠在下面**的层。
 *   · `root` ∈ view|canvas|top：条目自带的固定根，作 `dlg` 的降级/兼容。
 *     （canvas 链 `[0,4,1,0,X,...]` 里的 X 就是那个会漂的绝对索引 —— 历史条目仍有它。）
 *   · 候选顺序：`dlg:页面名` → `root` → `top`，**命中即止**（每个候选都过 name 校验）。
 *   · 命中即直达（稳态 6~12ms）；**不做 DFS 学习**（canvas 子树太大，学一次 1.8~6.9s）。
 *   · 路径失效（换页面结构）时返回 "path-miss"，调用方再决定：兜底学一次 / 走遍历 / 用点击。
 *   · 新增按钮：先用 `press_test.py --list / findListPath` 探一次，把 root+path 抄到这里。
 *   实测（2026-11-16，1280x720，view 264 迷宫）：
 *     QDStart|UIButton_Unit   预览页「挑战」      （★2026-11-18 改用 top 根，见条目注释）
 *     PartyDecide|ButtonDecide 编组页「战斗开始」
 *     ResultNext|NextButton   结算/奖励页「下一步」（★同一按钮要点**两次**：pose 胜利动画 → 奖励页）
 */
const LAB_PATHS = {
  // ★★2026-11-18 真机修正（区3 30502 EX 战预览页 pageTop=DialogQuestDetail）：
  //   原 canvas 链 [0,4,1,0,**9**,0,2,0,1,0] 已指到 `common_icon_alert`（DialogArea 累积索引从 9 漂到 10）
  //   ⇒ name 校验挡下 ⇒ 白跑一次直调再退坐标兜底（不误点，但没省时间）。
  //   现在按 **dlg 页面名取层** + 相对链，实测命中 UIButton_Unit @ (1090,610)，EventDelegate.Execute
  //   成功切到 DialogCommonPartyEdit。`root:"top"` 留作降级（页面 prefab 改名时还能用）。
  //   canvas 等价链：[0,4,1,0,10,0,2,0,1,0]。
  "QDStart|UIButton_Unit": { dlg: "DialogQuestDetail", root: "top", path: [0, 2, 0, 1, 0], name: "UIButton_Unit" },
  // ★★2026-11-18 真机修正（区3 30502 编组页 pageTop=DialogCommonPartyEdit，与预览页**叠在一起**时：
  //   预览页 dlg[10]、编组页 dlg[11] ⇒ 原 canvas 链 [0,4,1,0,10,0,2,0] 落到 `contents`）。
  //   实测真实链：[0,4,1,0,11,0,3,0]（尾部也变了：预览页是 [0,2,0,1,0]、编组页是 [0,3,0]）。
  //   改用 **top 根相对链** = 最上层对话框（此页即 DialogCommonPartyEdit），实测命中 @ (1134,605)。
  // ★★2026-11-18（截图实测）：BOSS 战是**三队依次确认** —— 同一颗 `ButtonDecide` 的文字会变：
  //   队伍1 时显示「队伍2」、队伍2 时显示「队伍3」、队伍3 时才显示「战斗开始」。
  //   ⇒ 判"是不是最后一队"别靠按钮文字，用 `labPartyIdx.idx == 2`（或 `partyDic` 哪队还空）。
  "PartyDecide|ButtonDecide": { dlg: "DialogCommonPartyEdit", root: "top", path: [0, 3, 0], name: "ButtonDecide" },
  // ── 「队伍1/2/3」预设队伍切换（`DialogCommonPartyEdit`，2026-11-18 实测）──
  //   ★★这是 **BOSS 编组页**与普通战斗的**主要 UI 差异**（用户 2026-11-18 指出）：
  //     普通战斗编组页没有顶部这一排；`ButtonExEquip`/`ButtonCancel`/`ButtonDecide` 两边都有，不算差异。
  //   三颗都挂在 `[0,4,0]` 下、文字在同一节点内（`PartySelectLabel`），坐标 x=130/288/446、y=120。
  //   ★`ButtonDecide` 仍在 `[0,3,0]`（1134,605）不受影响 ⇒ BOSS 战可直接复用编组页逻辑。
  "PartyEdit|Party1": { dlg: "DialogCommonPartyEdit", root: "top", path: [0, 4, 0, 0], name: "PartsPartySelectButton1" },
  "PartyEdit|Party2": { dlg: "DialogCommonPartyEdit", root: "top", path: [0, 4, 0, 1], name: "PartsPartySelectButton2" },
  "PartyEdit|Party3": { dlg: "DialogCommonPartyEdit", root: "top", path: [0, 4, 0, 2], name: "PartsPartySelectButton3" },
  // ── 胜利结算页「下一步」（`DialogQuestResultWin`）──
  //   ★★2026-11-20 翻案：直调**真有效**。2026-11-18 那次"Execute ok 但页面不动"是**没读对实例**
  //     —— 从对话框字段槽（+0x108）拿按钮，命中上一场残留壳的非激活实例；按"只认激活层级"
  //     的扫描链（battleResultPathBtn）拿到的同方法名按钮，直调一次即推进（两页都验证过）。
  //     坐标链保留作 fallback（app 侧直调失败时仍走 battleResultXY → tap）。
  //   实测位置：`DialogArea[6]` = `DialogQuestResultWin`；相对链 = [0,1,4,0,1,0,0,0]（@ y=656）。
  //   同一按钮要点多次（pose 胜利动画 → 奖励页，第二页是 NextButtonLarge）。
  "ResultNext|NextButton": { root: "canvas", path: [0, 4, 1, 0, 6, 0, 1, 4, 0, 1, 0, 0, 0], name: "NextButton" },
  // ── 角色三选一（`DialogLabyrinthSelection`，statusType=1 SUMMON_UNIT）──
  //   三个按钮同名 DecideButton×3，只能靠**索引**区分（0=最左/1=中/2=右）。
  //   角色 id **每局都变** ⇒ 不要在表里写 id，用 `labSelection` 读 cards[i].unitId 与 decideX 对应。
  //   ★★2026-11-18 真机（区3 30502 EX 战后）：**选人页在 dlg[7]**，button y=**591**；
  //     而遗物页在 dlg[5]、y=619 ⇒ 原 canvas 链写的 5 在选人页直接"路径无效"（实测就是这样）。
  //     关键是**相对链三者完全相同**：[0,1,1,{i},0,6]（同一 prefab PartsLabyrinthSelectionItemView）。
  //   ⇒ 一律用 `dlg:DialogLabyrinthSelection` 作根，索引 5/7 的差异自然消失。
  //   ⚠Role/Ticket/Relic 三条 key 的**路径完全一样**，区分只看 `statusType`（1/2/9）与卡内容；
  //     调用方别拿 Relic 的 key 去点选人页 —— 名字校验挡不住（按钮都叫 DecideButton）。
  "SelectRole|Role0": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 0, 0, 6], name: "DecideButton" },
  "SelectRole|Role1": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 1, 0, 6], name: "DecideButton" },
  "SelectRole|Role2": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 2, 0, 6], name: "DecideButton" },
  // ── ★★DialogArea 里的按钮一律用 `top`（最上层对话框）作根，**不要用 dlg 绝对索引** ──
  //   2026-11-18 实测：同一颗 OneButtonWhite 在 DialogArea 下的索引会**漂移**
  //     · 门票结果 DialogCommonBig  → dlg[7,0,2,6]
  //     · 事件结果 DialogCommonBig  → dlg[8,0,2,6]   ← 同 prefab，索引 +1
  //     · DialogCommonMiddle        → dlg[6,0,2,3] / 事件时 dlg[7,0,2,3]
  //   DialogArea 的子节点会随本局弹过的框累积 ⇒ 绝对索引不可用；相对"最上层对话框"的链才稳定：
  //     Middle = [0,2,3]，Big = [0,2,6]。
  // ── 移动确认框（DialogCommonSmall「将移动到…确定吗？」右侧「确认」，2026-11-17 实测）──
  //   事件 = `onClickRightButton`，直调可过；直调后 ~1.4s 才切到目标页（是网络往返，不是慢）。
  "MoveConfirm|TwoButtonRight": { root: "top", path: [0, 2, 3], name: "TwoButtonRight" },
  // ── 三选一之后的确认窗（`DialogCommonMiddle` 里的单按钮，2026-11-16 实测）──
  //   事件 = `onClickCenterButton`，直调可过（ex=0x0），触发后 ~530ms 回地图。
  //   ★★**位置三选一是「两连弹」**（MazeLoop.kt:8341 原实现注释：`印记是 Big→Middle→地图 两连弹`，
  //     遗物只有一弹）⇒ 顺序必须是 ResultBig → SelectConfirm → 地图。
  //     ⚠中间两弹之间 `pageTop` 会**短暂为空**，且顶框名有最长 3.9s 延迟（MazeLoop.kt:8343）
  //       ⇒ 判"已回地图"**不能**只看一次 `pageTop==null`（2026-11-17 我就是这么误判成"点一次就回图"）。
  //       正确判据：连续 3 次空（每次间隔 ≥150ms）**且** `statusType==0`。
  "SelectConfirm|OneButtonWhite": { root: "top", path: [0, 2, 3], name: "OneButtonWhite" },
  // ── 门票页三选一（`DialogLabyrinthSelection`，statusType=2 SUMMON_TICKET_CHOICE）──
  //   卡面内容是「水/光/风属性的随机印记×3」（unitId=null，不是角色）。
  //   ★2026-11-18：与选人/遗物**同一个 prefab、同一条相对链** [0,1,1,{i},0,6]，
  //     区别只在卡内容与 `statusType`（2 / 1 / 9）；根统一用 `dlg:DialogLabyrinthSelection`，
  //     不再依赖"这一页恰好在 DialogArea 的第几个"（实测选人 7、遗物 5）。
  "SelectTicket|Ticket0": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 0, 0, 6], name: "DecideButton" },
  "SelectTicket|Ticket1": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 1, 0, 6], name: "DecideButton" },
  "SelectTicket|Ticket2": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 2, 0, 6], name: "DecideButton" },
  // ── 遗物三选一（`DialogLabyrinthSelection` + statusType=9 RELIC_CHOICE）──
  //   ★★2026-11-18 真机修正（区3 30502 **EX 战胜利后**的遗物页）：实测 DecideButton 在 **dlg[5]**，
  //     不是原记录的 dlg[6]（那条是 11-17 门票页的旧取证；门票后来也修正成 5）。
  //     实测三颗 canvas = [0,4,1,0,**5**,0,1,1,{0,1,2},0,6] @ y=**619**；top 相对 = [0,1,1,{i},0,6]。
  //   ★★与**战后选人**同一个 prefab、同一层、相对链**完全一样** ⇒ 区分"选人/遗物/门票"只能看
  //     **卡内容**（unitId / relicIcon / choiceInfo），不能靠按钮路径 —— 路径只是"第 i 张卡"。
  //   ★EX 战后遗物页的卡走 `relicIcon(+0xA0)`，遗物节点走 `choiceInfo(+0xA8)`（见 _readChoiceCard）。
  //   卡面：topText=遗物名、bottomText=效果（unitId=null）。
  "SelectRelic|Relic0": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 0, 0, 6], name: "DecideButton" },
  "SelectRelic|Relic1": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 1, 0, 6], name: "DecideButton" },
  "SelectRelic|Relic2": { dlg: "DialogLabyrinthSelection", root: "top", path: [0, 1, 1, 2, 0, 6], name: "DecideButton" },
  // ── 门票/道具**结果页**（`DialogCommonBig` 的单按钮，2026-11-17 实测）──
  //   ★又和 Middle 那层不同（dlg[7,...] vs dlg[6,...]）⇒ 同一颗 OneButtonWhite 必须按页面分条。
  //   这是**两连弹的第一弹**：点掉它之后还会再冒一个 `DialogCommonMiddle`（第二弹）。
  "ResultBig|OneButtonWhite": { root: "top", path: [0, 2, 6], name: "OneButtonWhite" },
  // ── 战斗失败页（`DialogQuestFailed`，2026-11-18 真机：区3 30502 空队速败）──
  //   结构很浅（深度 4）⇒ 路径稳；左 =「结束」（会弹三按钮确认框），右 =「重新挑战」。
  //   两条都是 probe 命中 + enabled=true，按名字取层可穿透战斗视图残留。
  "QuestFailedUnitList|UIButton_UnitList": { dlg: "DialogQuestFailed", root: "top", path: [0, 0, 4, 3], name: "UIButton_UnitList" },
  "QuestFailedNext|UIButton_Next": { dlg: "DialogQuestFailed", root: "top", path: [0, 0, 4, 2], name: "UIButton_Next" },
  // ── 「结束冒险」确认框（`DialogCommonSmall` 的**三按钮**版，2026-11-18 实测）──
  //   ★与 `MoveConfirm|TwoButtonRight` **不是同一个布局**（那是两按钮 [0,2,3]）；
  //     本框三颗挂在 ButtonGroup 下、编号 4/5/6 ⇒ 必须按**名字**分条，不能凭"索引长度"猜。
  //   ★★中间 `ThreeButtonCenter` = **无报酬**结束（用户 2026-11-18 点名要记这条）。
  "EndConfirm|ThreeButtonLeft": { dlg: "DialogCommonSmall", root: "top", path: [0, 2, 4], name: "ThreeButtonLeft" },
  "EndConfirm|ThreeButtonCenter": { dlg: "DialogCommonSmall", root: "top", path: [0, 2, 5], name: "ThreeButtonCenter" },  // ★无报酬
  "EndConfirm|ThreeButtonRight": { dlg: "DialogCommonSmall", root: "top", path: [0, 2, 6], name: "ThreeButtonRight" },
  // ── 商店（`DialogLabyrinthShop`）──
  //   ★★2026-11-18 真机**全流程验证**（买了两件）：
  //     · r0c0 `12004 破守帽退散` 1170：金币 9415→8245，`isSold=1` 并移到末位。
  //     · r1c0 `31004000 减益型职能的随机印记` 780：金币 8245→7465，`isSold=1`。
  //   ★★**屏外（被裁剪区挡住）的购买按钮照样能点**（2026-11-18 实测）：r1c0 的按钮 y=604，
  //     而 UIPanel 裁剪区 bottom=579 ⇒ 肉眼看第二排是"看不见"的，直调 `EventDelegate.Execute`
  //     仍然正常弹购买确认框。⇒ **不需要为了买下排先去滑动列表**（决策层照旧，执行层直接调）。
  //   ★**印记类比遗物多一个框**：`DialogCommonMiddle` 的单白按钮（`firstItemNameLabel` = 抽到的角色名），
  //     那个框不点就不结算（实测 `coin`/`isSold` 到那时才变）。三个框各自的 key 见本区块下方。
  //   ★购买按钮按 **(page, idx) 结构定位**，不靠坐标排序/滚动换算：
  //     `items[page][idx]`（labShop 返回的 page/idx）→ 第 page 个 `PartsLabyrinthShopPlates`
  //     → `ShopPlate_{idx+1}` → `PurchaseButton`。滚动只移位置、节点不变 ⇒ 屏外也能定位。
  //   ★同卡另有 InformationButton(`...1`)、RelicMarkInfoButton(`...8,0,1`，仅第一页三张有)。
  //   ★关闭/刷新**不用路径**：`DialogLabyrinthShop+0x110/+0x130` 字段直取（labShop 的 closeBtn/rerollBtn）。
  "ShopBuy|Buy0_0": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 0, 0, 5], name: "PurchaseButton" },
  "ShopBuy|Buy0_1": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 0, 1, 5], name: "PurchaseButton" },
  "ShopBuy|Buy0_2": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 0, 2, 5], name: "PurchaseButton" },
  "ShopBuy|Buy1_0": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 1, 0, 5], name: "PurchaseButton" },
  "ShopBuy|Buy1_1": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 1, 1, 5], name: "PurchaseButton" },
  "ShopBuy|Buy1_2": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 1, 2, 5], name: "PurchaseButton" },
  // ★★2026-11-20（4 层 3×3 商店）：补第 3 行 page=2。`_pathBtnNow` 只按结构索引定位、不查裁剪区，
  //   实测 r1c0 y=604 > 裁剪 bottom=579 仍可直调 ⇒ r2 行（槽 6/7/8）只要 y 在屏内也能不上滑直调。
  //   path 规律同 Buy0/Buy1：path[5]=page, path[6]=idx, 尾 5=PurchaseButton。
  "ShopBuy|Buy2_0": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 2, 0, 5], name: "PurchaseButton" },
  "ShopBuy|Buy2_1": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 2, 1, 5], name: "PurchaseButton" },
  "ShopBuy|Buy2_2": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 1, 0, 0, 0, 2, 2, 5], name: "PurchaseButton" },
  // ── 购买确认框（`DialogCommonMiddle` 的**两按钮**版，2026-11-18 实测）──
  //   ★★和 `SelectConfirm|OneButtonWhite`（同为 Middle 的 `[0,2,3]`）**不是同一颗**：这里按钮在
  //     ButtonGroup[0,2] 下的 **1/2**，而 `[0,2,3]` 是个**隐藏的** OneButtonWhite ——
  //     名字校验能过、`EventDelegate.Execute` 返回 `ex=0x0`，但页面纹丝不动（那次"点了却没买成"就是它）。
  //     ⇒ 这就是 `_pathBtnNow` 新增 **active 校验** 的直接原因。
  "ShopBuyConfirm|TwoButtonRight": { dlg: "DialogCommonMiddle", root: "top", path: [0, 2, 2], name: "TwoButtonRight" },   // 「确认」
  "ShopBuyConfirm|TwoButtonLeft": { dlg: "DialogCommonMiddle", root: "top", path: [0, 2, 1], name: "TwoButtonLeft" },     // 「取消」
  // ★★2026-11-24（用户要求）：购买确认框里"展示要买什么"的**结构路径**（实机 pathTrace 逐条取证，
  //   根 `dlg:DialogCommonMiddle`），用于点确认前做"清单要买 vs 框里展示"一致性校验 ——
  //   只读文本、不点击。`ItemNameLabel`=道具名（"加速玉饰" / "减益型职能的随机印记"），
  //   `TopLabel`=消耗金币文案，`Before/AfterLabyrinthCoinLabel`=扣款前后金额。
  //   ★这些路径只在确认框 `PartsDialogLabyrinthShopConfirm` 内，绝不会读到商店底层的同名 ItemNameLabel。
  "ShopBuyInfo|ItemName": { dlg: "DialogCommonMiddle", root: "dlg:DialogCommonMiddle", path: [0, 1, 0, 1, 0], name: "ItemNameLabel" },
  "ShopBuyInfo|Top": { dlg: "DialogCommonMiddle", root: "dlg:DialogCommonMiddle", path: [0, 1, 0, 0], name: "TopLabel" },
  "ShopBuyInfo|CoinBefore": { dlg: "DialogCommonMiddle", root: "dlg:DialogCommonMiddle", path: [0, 1, 0, 5, 1, 0], name: "BeforeLabyrinthCoinLabel" },
  "ShopBuyInfo|CoinAfter": { dlg: "DialogCommonMiddle", root: "dlg:DialogCommonMiddle", path: [0, 1, 0, 5, 1, 2], name: "AfterLabyrinthCoinLabel" },
  // ── 「购买完毕」到账提示（`DialogCommonSmall`，**蓝色**单按钮，2026-11-18 实测）──
  //   `LeftLabel` = 扣前金币、`RightLabel` = 扣后金币；点掉即回商店（这也是"买到了"的铁证）。
  "ShopBuyDone|OneButtonBlue": { dlg: "DialogCommonSmall", root: "top", path: [0, 2, 0], name: "OneButtonBlue" },
  // ── 「获得同伴」（**印记类**专有，`DialogCommonMiddle` 单白按钮，2026-11-18 实测）──
  //   `firstItemNameLabel` = 抽到的角色名（实测「莫妮卡（咖啡厅）」）、`WhiteBtnLabel` = 「关闭」。
  //   ★这一下不点就不结算（实测 `coin` 与 `isSold` 到这时才变）。
  //   ★`top` 会被 `DialogLabyrinthShop`（索引更大）占住 ⇒ 这类框一律用 `dlg:` 根。
  "ShopSummonDone|OneButtonWhite": { dlg: "DialogCommonMiddle", path: [0, 2, 3], name: "OneButtonWhite" },   // 「关闭」
  // ── 商店刷新（2026-11-18 实测：金币 7465→7165，六格货架**全部换新**）──
  //   `RerollButton` 文本是「用 N 更新」；直调后弹「更新确认」（`DialogCommonSmall` 两按钮框，
  //   里面有 `RerollCostLabel`=所需金币 / `CurrentLabyrinthCoinLabel`=持有金币）。
  //   ★这个确认框的两按钮在 [0,2,2]/[0,2,3]，与 `MoveConfirm` 恰好同路径同坐标（786,496），可复用。
  "ShopReroll|RerollButton": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 3, 4], name: "RerollButton" },
  "ShopRerollConfirm|TwoButtonRight": { dlg: "DialogCommonSmall", root: "top", path: [0, 2, 3], name: "TwoButtonRight" },  // 「确认」
  "ShopRerollConfirm|TwoButtonLeft": { dlg: "DialogCommonSmall", root: "top", path: [0, 2, 2], name: "TwoButtonLeft" },    // 「取消」
  // ── 关闭商店（2026-11-18 实测：直调后 statusType 7→0、pageTop 空、viewId=264、next=[30701]）──
  //   `CloseButton` 是底部按钮组最左那颗；直调后弹 `DialogCommonSmall`「商店确认」（取消/确认）。
  //   ★Small 的**两按钮框**位置固定：`[0,2,2]` 取消 / `[0,2,3]` 确认 —— 移动确认、更新确认、
  //     商店确认都是这一对（坐标也都是 494,496 / 786,496），可共用；单/三按钮版位置不同，别混用。
  "ShopClose|CloseButton": { dlg: "DialogLabyrinthShop", root: "top", path: [0, 3, 0], name: "CloseButton" },
  "ShopCloseConfirm|TwoButtonRight": { dlg: "DialogCommonSmall", root: "top", path: [0, 2, 3], name: "TwoButtonRight" },   // 「确认」
  "ShopCloseConfirm|TwoButtonLeft": { dlg: "DialogCommonSmall", root: "top", path: [0, 2, 2], name: "TwoButtonLeft" },     // 「取消」
};

/** 查固定路径表：给 key（找不到再退 name 匹配）→ { root, path, name } | null */
function _pathFixed(key, name) {
  let v = LAB_PATHS[key];
  if (!v && name) {
    for (const k in LAB_PATHS) if (LAB_PATHS[k].name === name) { v = LAB_PATHS[k]; break; }
  }
  return v || null;
}

/** 路径根集合（2026-11-16 从 `_labBtnCore` 内联块抽出，`_pathAt`/轻读共用）：
 *    · view  = 当前 View（`ViewManager+0x110`）的 Transform 子树（最小）
 *    · canvas= 它往上爬到的最顶祖先（挑战按钮实测挂这里）
 *    · dlg   = DialogArea 子树
 *    · top   = 最上层对话框本身
 *   ★路径是"父子**索引**链"，只有同一个根下才有效 ⇒ 换根必须重新学习。
 *   ★`need`（2026-11-18）：只解析指定的一个 kind。原来**无条件**把四个根全解析一遍
 *     （canvas 要爬 8 级父链、top 要扫 DialogArea 子节点）⇒ 单条轻读白烧一次遍历。
 *     `dlg:<Dialog名>` 不走本函数，见 [_rootTrOf]。 */
function _pathRoots(need) {
  const roots = [];
  const want = need ? String(need) : null;
  const ok = function (k) { return !want || want === k; };
  if (ok("view") || ok("canvas")) {
    try {
      const vm = _viewManagerInst();
      if (!vm.isNull()) {
        const cv = vm.add(0x110).readPointer();
        if (ptrOk(cv)) {
          const tr = _inv(cv, "get_transform");
          if (ptrOk(tr)) {
            roots.push({ kind: "view", tr: tr });
            let top = tr;
            // ⚠GetParent 在剥离版里不存在（qdDiag=not-found ×12 的原因）⇒ get_parent 优先
            for (let i = 0; i < 8; i++) {
              let p2 = null;
              try { p2 = _inv(top, "get_parent"); } catch (e) {}
              if (!p2 || p2.isNull() || !ptrOk(p2)) {
                try { p2 = _inv(top, "GetParent"); } catch (e) {}
              }
              if (!p2 || p2.isNull() || !ptrOk(p2)) break;
              top = p2;
            }
            if ("" + top !== "" + tr) roots.push({ kind: "canvas", tr: top });
          }
        }
      }
    } catch (e) {}
  }
  // ★`top` = 最上层对话框本身（2026-11-18）：DialogArea 的子节点索引会随本局弹过的框累积而**漂移**，
  //   绝对索引（dlg[7,...] / dlg[8,...]）不可复用；相对"最上层对话框"的链才是稳定指纹。
  if (ok("top")) {
    try {
      const td = _topDialogTr();
      if (ptrOk(td)) roots.push({ kind: "top", tr: td });
    } catch (e) {}
  }
  if (ok("dlg")) {
    try { const d = _dialogAreaTr(); if (ptrOk(d)) roots.push({ kind: "dlg", tr: d }); } catch (e) {}
  }
  return roots;
}

/** ★★2026-11-18：按**对话框名**取那一层的 Transform（`DialogArea` 的直接子节点）。
 *
 *  为什么比 `top` 好（用户 2026-11-18 定调"要准"）：
 *    · `top` 只给"最上面那一层"。预览页+编组页这类**叠层**场景（MazeLoop.kt:7036 的事故形态）
 *      想点**被压在下面**那层的按钮，`top` 永远给不到 ⇒ 只能退回 1s 级全树 find。
 *    · 名字是**稳定指纹**：绝对索引 `dlg[10]` 会随"本局弹过几个框"漂移（实测 9→10、10→11），
 *      名字不会。中途注入/助手半路启动也不需要知道累积数。
 *    · 成本与 `top` **同一个循环**（get_childCount + GetChild + get_name + active），只多一次字符串比较。
 *
 *  比较用 [_normWindowName]（容忍 `(Clone)` / `(Instance)`）；同名多个时取索引最大（最新）的 active 实例。
 *  返回 Transform（与 `_pathAt` 的根同类型），找不到返回 null。 */
function _dlgTrByName(want) {
  try {
    const w = _normWindowName(want);
    if (!w) return null;
    const area = _dialogAreaTr();
    if (!area) return null;
    let cc = 0;
    try { const r = _inv(area, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
    let hit = null;
    for (let i = 0; i < cc; i++) {          // 正序：后者覆盖前者 = 更上层
      const ch = _inv1i(area, "GetChild", i);
      if (ch.isNull()) continue;
      const go = _inv(ch, "get_gameObject");
      if (go.isNull()) continue;
      if (_goActive(go) !== true) continue;
      if (_normWindowName(_str(_inv(go, "get_name"))) !== w) continue;
      hit = ch;
    }
    return hit;
  } catch (e) { return null; }
}

/** ★★2026-11-18：解析**一个**根 kind → Transform。
 *    `dlg:<Dialog名>` 按名字取层（[`_dlgTrByName`]）；其余 kind 走 [`_pathRoots`]，只解析要的那一个。 */
function _rootTrOf(kind) {
  if (!kind) return null;
  const k = String(kind);
  try {
    if (k.indexOf("dlg:") === 0) return _dlgTrByName(k.slice(4));
    const rs = _pathRoots(k);
    for (const r of rs) if (r.kind === k) return r.tr;
  } catch (e) {}
  return null;
}

/**
 * ★2026-11-18：**路径回溯诊断** —— 给一个节点，反推它相对某个根的索引链。
 *
 * 为什么需要：`LAB_PATHS` 是"取证时写死"的下标链，页面结构一变就整条失效
 * （实测门票页 `SelectTicket|Ticket*` 现在三条全报"路径无效"，而现场确实有 3 个
 * `DecideButton`）。靠人肉逐层 dump 很慢，且下次变了又得重来。
 * ⇒ 直接拿现场节点回溯：`GetChild` 逐个比对指针，得到 idx 链，用来重建/修正路径表。
 *
 * @returns `{root, hits:[{name, path, x, y}], err}`；`path` 是相对根的索引链
 */
function _idxOfChildP(parent, child) {
  try {
    const n = _childCountOf(parent);
    const want = "" + child;
    for (let i = 0; i < n; i++) {
      const c = _inv1i(parent, "GetChild", i);
      if (c && !c.isNull() && ("" + c) === want) return i;
    }
  } catch (e) {}
  return -1;
}

function _pathOfTr(rootTr, tr) {
  const idx = [];
  let cur = tr, guard = 0;
  while (cur && !cur.isNull() && ("" + cur) !== ("" + rootTr) && guard++ < 40) {
    let p = null;
    try { p = _inv(cur, "get_parent"); } catch (e) {}
    if (!p || p.isNull() || !ptrOk(p)) return null;
    const i = _idxOfChildP(p, cur);
    if (i < 0) return null;
    idx.unshift(i);
    cur = p;
  }
  if (guard >= 40) return null;
  return idx;
}

function pathTrace(re, kind) {
  const out = { root: kind || "canvas", hits: [], err: null };
  try {
    const want = kind || "canvas";
    // ★2026-11-18：支持 `dlg:<Dialog名>`（按名字定位那一层再回溯），便于叠层时反推下层按钮
    const rt = _rootTrOf(want);
    if (!rt) { out.err = "根不存在:" + want; return out; }
    const list = _rootWalkNodes(rt, "trace_" + want);
    if (!list) { out.err = "遍历失败"; return out; }
    const rx = new RegExp(re);
    const env = _camEnv();
    for (const nd of list) {
      if (nd.active !== true) continue;
      if (!rx.test(nd.name || "")) continue;
      let x = null, y = null;
      try { const q = env ? _ndXY(nd, env) : null; if (q) { x = q.x; y = q.y; } } catch (e) {}
      out.hits.push({ name: nd.name, path: _pathOfTr(rt, nd.tr), x: x, y: y });
    }
  } catch (e) { out.err = String(e); }
  return out;
}

/** `EventDelegate.Execute` 的方法指针缓存（全局一次查找；脱离 _pressPanelNow 的每轮 findClass） */
let g_edExec = null;
function _edExecOf() {
  if (g_edExec && !g_edExec.isNull()) return g_edExec;
  try {
    const ed = findClass("EventDelegate");
    if (!ed || ed.isNull()) return null;
    g_edExec = _findMethodNP(ed, "Execute", 1) || findMethodAny(ed, "Execute");
    return g_edExec;
  } catch (e) { return null; }
}

/** 把 `runtime_invoke` 拿到的异常对象转成「类名 | 消息」（诊断直调失败的原因） */
function _exText(ex) {
  try {
    if (!ptrOk(ex)) return null;
    let kn = "?";
    try { kn = g_il2cpp.class_get_name(g_il2cpp.object_get_class(ex)).readUtf8String(); } catch (e) {}
    let msg = null;
    try { msg = _str1(_inv(ex, "get_Message")); } catch (e) {}
    if (!msg) { try { msg = _str1(_inv(ex, "ToString")); } catch (e) {} }
    return kn + (msg ? " | " + msg : "");
  } catch (e) { return null; }
}

/**
 * ★路径轻读（2026-11-16）：沿 `labBtn` 学到的**父子索引链**直达目标节点，一次拿全
 *   「屏幕坐标 + UIButton 组件 + onClick 偏移 + onClick 条数 + Execute 方法指针」，可选立即直调。
 *
 * 为什么要有它：同样的【挑战】按钮，走"最上层对话框子树遍历"（204 节点）实测 **230~480ms**；
 *   沿索引链（深度 10）稳态 **6~12ms**（含坐标、组件、onClick、Execute 查找）。
 *   ⇒ 60ms 级轮询只能用这条；遍历只在"首次学习/路径失效"时跑一次。
 *
 * 返回值：{ok, ms, x, y, name, btnCls, off, cnt, hasExec, via, ex, err}
 *   · probe=true ⇒ 只读到「坐标 + onClick 条数 + Execute 是否可用」，**不执行**；
 *   · root/path 由 `labBtn` 学习得到（hit="学习" 时的 root/path），可落盘跨局回喂。
 */
function _pathBtnNow(rootKind, pathArr, name, probe, deep) {
  const t0 = Date.now();
  const out = { ok: false, ms: 0, x: null, y: null, name: null, btnCls: null, root: null,
                off: null, cnt: null, hasExec: false, via: null, ex: null, err: null };
  try {
    if (!rootKind || !pathArr || !pathArr.length) { out.err = "缺 root/path"; out.ms = Date.now() - t0; return out; }
    const env = _camEnv();
    if (!env) { out.err = "取不到相机环境"; out.ms = Date.now() - t0; return out; }
    // ★★2026-11-18：rootKind 可以是**候选根数组**（按顺序降级，命中即止）。典型：
    //   `["dlg:DialogQuestDetail", "top"]` —— 先按页面名精确取层（不怕叠层/绝对索引漂移），
    //   名字失效再退最上层对话框；每个候选都过同一套 name 校验 ⇒ 只会"晚一点命中"，不会点错层。
    const kinds = Array.isArray(rootKind) ? rootKind : [rootKind];
    const tried = [];
    let tr = null, usedKind = null;
    for (let ki = 0; ki < kinds.length; ki++) {
      const k = kinds[ki];
      const rt = _rootTrOf(k);
      if (!ptrOk(rt)) { tried.push(k + "=根不可用"); continue; }
      const t2 = _pathAt(rt, pathArr);
      if (!t2 || t2.isNull()) { tried.push(k + "=路径无效"); continue; }
      const g2 = _inv(t2, "get_gameObject");
      if (!ptrOk(g2)) { tried.push(k + "=无GameObject"); continue; }
      const n2 = _str(_inv(g2, "get_name"));
      if (name && n2 !== name) { tried.push(k + "=" + n2); continue; }
      // ★★2026-11-18（商店购买实测踩到）：**名字对 ≠ 能点**。同一个 `DialogCommonMiddle` 里
      //   `[0,2,3]` 是个**隐藏的** `OneButtonWhite`（购买确认框真正的按钮是 `TwoButtonRight` [0,2,2]）
      //   ⇒ 名字校验过、`EventDelegate.Execute` 也返回 `ex=0x0`，但页面**纹丝不动**
      //   （表现为"点成功了却没买成"）。⇒ 必须再验 `GameObject.activeSelf`，未激活算这个候选不命中。
      if (_goActive(g2) !== true) { tried.push(k + "=" + n2 + "(未激活)"); continue; }
      tr = t2; usedKind = k; break;
    }
    if (!tr) {
      out.err = "候选根都未命中（期望 " + name + "）：" + tried.join(" / ");
      out.tried = tried; out.ms = Date.now() - t0; return out;
    }
    out.root = usedKind;
    if (tried.length) out.tried = tried;       // 只有降级过才带（诊断"为什么没走第一优先"）
    const go = _inv(tr, "get_gameObject");
    if (!ptrOk(go)) { out.err = "取不到 GameObject"; out.ms = Date.now() - t0; return out; }
    const nm = _str(_inv(go, "get_name"));
    out.name = nm;
    if (name && nm !== name) {
      out.err = "节点名不符（期望 " + name + "，实际 " + nm + "）";
      out.ms = Date.now() - t0; return out;
    }
    // ★★2026-11-20（实测回退）：cs112 曾去掉这里的"不在屏内就拒"——理论上 onClick 与坐标无关，
    //   但**实测**：屏外卡片（decideY=819 > 屏高720）被直调后虽然能触发，却把卡片卡在滑入动画里、
    //   后续页面操作不了 ⇒ 补点 ⇒ 205（session_112948）。⇒ 恢复边界校验：屏外一律不触发。
    //   Kotlin 层也同步恢复 `!onScreen` 等落位闸门——双保险，"屏内被裁剪"仍可直调（按钮 y 在屏内）。
    const ss = _screenOf(tr, env.cam, env.mW2S);
    if (!ss) { out.err = "算不出屏幕坐标"; out.ms = Date.now() - t0; return out; }
    out.x = Math.round(ss.x); out.y = Math.round(env.H - ss.y);
    if (out.x < 0 || out.y < 0 || out.x > env.W || out.y > env.H) {
      out.err = "不在屏内（" + out.x + "," + out.y + "）"; out.ms = Date.now() - t0; return out;
    }
    let comp = ptr(0);
    const ck = findClass("CustomUIButton");
    if (ck && !ck.isNull()) { comp = _compSelfTry(go, ck); if (ptrOk(comp)) out.btnCls = "CustomUIButton"; }
    if (!ptrOk(comp)) {
      const uk = findClass("UIButton");
      if (uk && !uk.isNull()) { comp = _compSelfTry(go, uk); if (ptrOk(comp)) out.btnCls = "UIButton"; }
    }
    if (!ptrOk(comp)) { out.err = "没有 UIButton 组件"; out.ms = Date.now() - t0; return out; }
    // 按钮是否可用（disabled 时直调 onClick 会在游戏内部 NPE，2026-11-16 实测编组页 ButtonDecide）
    // ★2026-12-04：改走 `_btnGate`（同一判据 + 带 collider）；这一版只回传不拦（结算页靠重复点推进，先不动）
    const tg = _btnGate(comp);
    out.enabled = tg.enabled; out.collider = tg.collider;
    const fl = _onClickOf(comp);                       // 偏移走 g_fieldOff 缓存
    if (fl.err) { out.err = fl.err; out.ms = Date.now() - t0; return out; }
    out.off = fl.off;
    if (!fl.list || fl.list.isNull()) { out.err = "onClick 列表为 null"; out.ms = Date.now() - t0; return out; }
    out.cnt = _listCount(fl.list);
    const em = _edExecOf();
    out.hasExec = !!em;
    if (probe) {
      out.ok = out.cnt > 0;
      if (deep) { try { out.dump = _delegateDump(fl.list, 3); } catch (e) {} }   // 诊断：方法名 + 委托目标
      out.ms = Date.now() - t0; return out;
    }
    if (!em) { out.err = "没找到 EventDelegate.Execute"; out.ms = Date.now() - t0; return out; }
    // EventDelegate.Execute 的**静态重载**：this=null，参数是 List<EventDelegate>
    const pa = Memory.alloc(8); pa.writePointer(fl.list);
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(em, ptr(0), pa, ex);
    const exv = ex.readPointer();
    out.ex = String(exv);
    out.via = "EventDelegate.Execute";
    out.ok = exv.isNull();
    if (!out.ok) { out.err = "EventDelegate.Execute 抛异常"; out.exMsg = _exText(exv); }
  } catch (e) { out.err = "异常: " + e; }
  out.ms = Date.now() - t0;
  return out;
}

/**
 * ★`labBtn` 的实现主体（2026-10-20 从 RPC 里抽出来）：`labBtn` 和 `labQuestDetail`（start 提取）
 *   共用。返回 {ok, x, y, hit, root, path, waiting, err}：
 *   · ok=true 时 x/y 是按钮的**屏幕坐标**（现算）；
 *   · hit="学习" 时 root/path 是新学的路径 —— 调用方（Kotlin）要落盘，下次跨局回喂。
 */
function _labBtnCore(key, name, rootKind, pathArr, fresh) {
  const out = { ok: false };
  try {
    if (fresh) delete g_labBtn[key];
    const env = _camEnv();
    if (!env) return out;
    const put = function (tr) {
      const ss = _screenOf(tr, env.cam, env.mW2S);
      if (!ss) return false;
      const x = Math.round(ss.x), y = Math.round(env.H - ss.y);
      if (x < 0 || y < 0 || x > env.W || y > env.H) return false;
      out.x = x; out.y = y; return true;
    };
    // ★canvas 根（2026-10-20）：预览页「挑战」按钮实测**不在 View/DialogArea 子树里**
    //   （QDStart 每次学习都静默失败 ⇒ 每场战斗退回 1.1s 全树 find，16480 09:46 局 11 次共 12.4s），
    //   它挂在 Canvas 下的别的容器 ⇒ 从 currentView 往上爬到最顶，把这个根也纳入学习/回喂。
    //   2026-11-16：三根构造抽到 `_pathRoots()`，与 `_pathBtnNow` 共用。
    const roots = _pathRoots();
    const nameOf = function (tr) {
      try {
        const go = _inv(tr, "get_gameObject");
        return ptrOk(go) ? _str(_inv(go, "get_name")) : "";
      } catch (e) { return ""; }
    };
    // ① 命中缓存：沿**路径**（父子索引链）直达 —— O(深度)≈10 次调用，不遍历
    //    ★rootKind/pathArr 可以由 Kotlin 侧从磁盘"固定路径表"传进来 ⇒ 连进程内的学习都省了
    let slot = g_labBtn[key];
    if (!slot && rootKind && pathArr && pathArr.length != null) {
      slot = { root: rootKind, path: pathArr };
    }
    // ★固定路径表优先于"学习"（2026-11-16 用户）：表里有就直接用，不去 DFS
    if (!slot) {
      const fx = _pathFixed(key, name);
      if (fx) slot = { root: fx.root, path: fx.path };
    }
    if (slot && slot.path) {
      const r = roots.find(function (x) { return x.kind === slot.root; });
      const tr = r ? _pathAt(r.tr, slot.path) : null;
      if (tr && nameOf(tr) === name) {
        if (put(tr)) {
          out.ok = true; out.hit = "路径";
          out.root = slot.root; out.path = slot.path;   // 命中时也回传 ⇒ 调用方也能落盘
          return out;
        }
        out.waiting = true;                 // 位置有效但还没在屏上 ⇒ 保留，稍后重试
        return out;
      }
      delete g_labBtn[key];                 // 路径失效（UI 变了）⇒ 重学
    }
    // ② 学习：在子树里找一次，记下**路径**（下次直达）
    for (const r of roots) {
      const p = _pathFind(r.tr, name);
      if (!p) continue;
      const tr = _pathAt(r.tr, p);
      if (tr && put(tr)) {
        g_labBtn[key] = { path: p, name: name, root: r.kind };
        out.ok = true; out.hit = "学习";
        out.root = r.kind;            // 回给 Kotlin，落盘成"固定路径表"
        out.path = p;
        return out;
      }
    }
    // ③ 兜底（2026-10-20）：三个根的 _pathFind 都找不到（实测 Canvas 子树太大，DFS 找不到/超时
    //    —— qdDiag=not-found ×12），但全树 _walkNodes（`find` 同款）每次都能找到 ⇒
    //    用它找到按钮后反推**满链**（从按钮往上爬到 scene 根），存成 root="canvas" 的索引链。
    //    学习成本 = 一次全树遍历（~1.1s，只此一次），之后沿链 descend + 终点名校验直达。
    const canvasR = roots.find(function (x) { return x.kind === "canvas"; });
    if (canvasR) {
      try {
        for (const nd of _walkNodes()) {
          if (nd.active !== true || nd.name !== name) continue;
          const chain = _trChain(nd.tr, canvasR.tr);
          if (!chain || !chain.length) continue;
          const tr2 = _trByChain(canvasR.tr, chain);       // 链必须可复现才存
          if (!tr2 || !put(tr2)) continue;
          g_labBtn[key] = { path: chain.map(function (c) { return c.i; }), name: name, root: "canvas" };
          out.ok = true; out.hit = "学习";
          out.root = "canvas"; out.path = chain.map(function (c) { return c.i; });
          return out;
        }
        out.err = "walk-not-found";                         // 诊断：全树也没有这个名字
      } catch (e) { out.err = "walk:" + e; }
    } else {
      out.err = "no-canvas-root";
    }
    return out;
  } catch (e) { out.err = String(e); return out; }
}
function _instCacheGet(key, className, validate) {
  const c = g_instCache[key];
  if (!c || !ptrOk(c)) return null;
  try {
    const kk = g_il2cpp.object_get_class(c);
    if (kk.isNull()) { delete g_instCache[key]; return null; }
    const nm = g_il2cpp.class_get_name(kk);
    const nmS = (nm && !nm.isNull()) ? nm.readUtf8String() : "";
    if (nmS.indexOf(className) >= 0 && (!validate || validate(c))) return c;
  } catch (e) {}
  delete g_instCache[key];
  return null;
}
function _instCachePut(key, p) { if (p && ptrOk(p)) g_instCache[key] = p; }
function _instCacheDel(key) { delete g_instCache[key]; }

// ★★统一的"**什么时候才允许全堆扫描**"闸门（2026-10-17，用户："不用 8s 的扫描就能读到吗"）。
//   背景（实机日志证明）：页面**刚切过来**时 DialogArea 里还没有那个对话框 —— 这是**正常过渡**
//   （几百 ms 就建好），不是"需要兜底"✗。旧代码在这种瞬间立刻扫堆（1~9s ✗），既慢又占住
//   单条 RPC 通道 ⇒ `viewId` 超时 ⇒ 被判"agent 掉线" ⇒ 自愈重启（商店那次直接把一局跑废）。
//   现在的规矩：**先快速失败、下一轮再读**；只有同一页**连续 [SCAN_AFTER_MS] 都拿不到**才允许扫一次
//   （扫完计时归零 ⇒ 最多每 10s 一次，绝不会一轮里连扫）。
const SCAN_AFTER_MS = 10000;
const g_scanMiss = {};        // key → 首次 miss 的时刻（0/缺失 = 没在计时）
function _scanGate(key) {
  const now = Date.now();
  if (!g_scanMiss[key]) { g_scanMiss[key] = now; return false; }   // 刚 miss ⇒ 先不扫
  if ((now - g_scanMiss[key]) < SCAN_AFTER_MS) return false;       // 还没等够 ⇒ 继续等
  g_scanMiss[key] = 0;                                             // 放行一次（之后重新计时）
  return true;
}
function _scanGateHit(key) { delete g_scanMiss[key]; }             // 读到了 ⇒ 计时归零

// ★带校验的堆扫描：**上限只对"校验通过"的命中计数**。
// 为什么必须这样：Memory.scanSync 扫的是"类指针字节"，命中的地址里绝大多数只是**别的对象里
// 存着这个类指针的字段槽**，而 objIsClass(a, klass) 读 *(void**)a 恰好就等于那个类指针 →
// 自己验证自己必然通过。于是 `_scanKlass(kls, 256)` 的 256 个名额会被垃圾先占满，
// **真实例根本没机会进列表**（实测踩过多次：商店/选取页/事件页都因此读到空）。
function _scanKlassValid(kls, limit, validate) {
  const out = [];
  if (!kls || kls.isNull()) return out;
  const kb = kls.toString(16).padStart(16, "0").match(/../g).reverse().join(" ");
  const lim = limit || 200;
  _opBegin("scanKlassValid(limit=" + lim + ")");
  try {
    for (const r of Process.enumerateRanges("r--").filter(x => !x.file && x.size >= 0x1000).sort((a, b) => b.size - a.size)) {
      if (r.file || r.size < 0x1000) continue;
      try {
        const ms = Memory.scanSync(r.base, r.size, kb);
        for (const m of ms) {
          try {
            if (!objIsClass(m.address, kls)) continue;
            if (!validate || !validate(m.address)) continue;   // ← 假命中在这里被挡掉，且**不占名额**
            out.push(m.address);
            if (out.length >= lim) return out;
          } catch (e) {}
        }
      } catch (e) {}
    }
  } finally { _opEnd(); }
  return out;
}

// 堆扫描某类的所有实例（与 diagKlass 同一套做法，提成公共函数）
function _scanKlass(kls, limit) {
  const out = [];
  if (!kls || kls.isNull()) return out;
  const kb = kls.toString(16).padStart(16, "0").match(/../g).reverse().join(" ");
  const lim = limit || 200;
  _opBegin("scanKlass(limit=" + lim + ")");
  try {
    for (const r of Process.enumerateRanges("r--").filter(x => !x.file && x.size >= 0x1000).sort((a, b) => b.size - a.size)) {
      if (r.file || r.size < 0x1000) continue;
      try {
        const ms = Memory.scanSync(r.base, r.size, kb);
        for (const m of ms) {
          try { if (objIsClass(m.address, kls)) { out.push(m.address); if (out.length >= lim) return out; } } catch (e) {}
        }
      } catch (e) {}
    }
  } finally { _opEnd(); }
  return out;
}

// 取"当前这个选择对话框"的卡片列表（选角色页 / 遗物页**共用同一个 DialogLabyrinthSelection**）：
//   DialogLabyrinthSelection+0x140 partsItemView(PartsLabyrinthSelectionItemView)
//     -> +0x28 itemSelectionPartsList: List<PartsSelectionItemInfo>
// ★走实例缓存 + 强校验（view 指针 + 表长 1..8）：稳态下零堆扫描。
//  ★`noScan=true`（2026-10-17 用户批准）：**跳过堆扫描兜底**。遗物/门票的读取（[labChoicesSnapshot]）
//  走这条 —— 那次 `_scanKlass(DialogLabyrinthSelection, 512)` 实测 **~3.1s/次** ✗，而且一旦扫描
//  放进来就会顺路把扫堆的假命中一起带出来（正是"垃圾候选 ⇒ 退避第一件"的源头）。选人页仍用默认
//  （`noScan` 缺省 false，行为不变）。
function _selDialogList(noScan) {
  try {
    const k = findClass("DialogLabyrinthSelection");
    if (!k || k.isNull()) return null;
    // ★★候选顺序（2026-10-17 修"读到上一轮旧实例 ⇒ 永远空列表"）：
    //   ① 实例缓存里那个（若还在且形状对）
    //   ② DialogArea 里**所有** `DialogLabyrinthSelection`（[_selDlgCandidates]，新的在上）
    //   ③ 老路 `_compInDialogs`（按组件类找，名字不完全匹配时也能用）
    //   然后**逐个**用 [_selListOfInstance] 校验"列表 1..8"，第一个通过的才是我们要的。
    //   ⚠为什么必须逐个：一轮里会有多次选择（Boss 后：遗物 + 选人 ×2），上一轮那个实例
    //   会留在 DialogArea 里、列表已清空 ⇒ 只取第一个 ⇒ 永远 n=0 ⇒ 卡到丢缓存/自愈重启（实测 40s+）。
    const cands = [];
    const push = function (d) {
      if (!ptrOk(d)) return;
      for (let i = 0; i < cands.length; i++) if (String(cands[i]) === String(d)) return;
      cands.push(d);
    };
    push(_instCacheGet("labSel", "DialogLabyrinthSelection", _selPickValid));
    for (const c of _selDlgCandidates(k, 4)) push(c);
    push(_compInDialogs(k));
    for (const d0 of cands) {
      const hit = _selListOfInstance(d0);
      if (hit) { _instCachePut("labSel", d0); _selScanDone(); return { d: hit.d, list: hit.list, n: hit.n }; }
    }
    if (cands.length && !g_selFastSaid) {
      g_selFastSaid = true;
      console.log("[sel] 候选都不带有效列表（共 " + cands.length + " 个；列表 0 或 >8）⇒ " +
                  (noScan ? "不扫堆（本路径禁用）" : "等扫堆门槛"));
    }
    // ④ 兜底：堆扫描（**10s 门槛**；遗物/门票路径用 `noScan` 关掉，见 [CHOICE_SCAN_FALLBACK]）
    if (!noScan && _selScanDue()) {
      for (const cand of _scanKlass(k, 512)) {
        const hit = _selListOfInstance(cand);
        if (hit) { _instCachePut("labSel", cand); _selScanDone(); return { d: hit.d, list: hit.list, n: hit.n }; }
      }
      _selScanDone();
    }
    return null;
  } catch (e) { return null; }
}

// 读一张候选卡（PartsSelectionItemInfo）。同一张卡 prefab 承载三种内容（dump.cs 偏移）：
//   +0xB8 unitInfo   … 选角色页的卡 → 返回 null（交给 labSelection）
//   +0xA8 choiceInfo … 遗物/道具"选择"（rewardId@0x28 …）
//   +0xA0 relicIcon  … 遗物图标卡（itemId@0x40、button@0x20）★ EX 战斗后的遗物页走这条
// 点击坐标 = 这张卡自己的按钮：selectButton(@0x60) 优先，退 relicIcon.button(@0x20)。
function _readChoiceCard(o, cam, mW2S, H) {
  if (!ptrOk(o)) return null;
  try {
    // ★不再**直接丢弃**"带 +0xB8 unitInfo 的卡"（2026-10-16 修，门票页"固定 3 张却只读到 1 张"的元凶）：
    //   门票页的印记卡**同时带** unitInfo 与 choiceInfo，这一句原来把它们全 return null 掉了
    //   ⇒ `labChoices` 只报出 1 张 ⇒ 我们判"没读全"⇒ 只能留人工/卡住 ✗。
    //   现在照常返回并标 `hasUnit`/`choiceIdx`，由调用方决定用不用。
    //   ⚠真正的"选角色页卡"走的是 `labSelectionSnapshot` 那条路，不受影响；既没有 choiceInfo
    //     也没有 relicIcon 的卡仍会在下面 `return null`（挡掉误命中 ✓）。
    const hasUnit = ptrOk(o.add(0xB8).readPointer());
    const ci = o.add(0xA8).readPointer();
    const ri = o.add(0xA0).readPointer();
    let cNum = null, rType = null, rId = null, rCnt = null, src = null;
    if (ptrOk(ci)) {
      cNum = decOI(ci.add(0x10)); rType = decOI(ci.add(0x1C));
      rId = decOI(ci.add(0x28)); rCnt = decOI(ci.add(0x34)); src = "choiceInfo";
    } else if (ptrOk(ri)) {
      rId = ri.add(0x40).readS32();                          // PartsLabyrinthRelicIcon.itemId
      rCnt = 1; src = "relicIcon";
    } else return null;
    if (!(rId > 0)) return null;                             // id 不合理 → 不是真候选卡（挡掉误命中）
    const ss = _screenOf(o, cam, mW2S);
    let bx = null, by = null;
    const btnPtrs = [o.add(0x60).readPointer()];
    if (ptrOk(ri)) btnPtrs.push(ri.add(0x20).readPointer());
    for (const bp of btnPtrs) {
      if (!ptrOk(bp)) continue;
      const bs = _screenOf(bp, cam, mW2S);
      if (bs) { bx = Math.round(bs.x); by = Math.round(H - bs.y); break; }
    }
    return {
      ptr: String(o), src: src,
      hasUnit: hasUnit, choiceIdx: (function () { try { return decOI(o.add(0x98)); } catch (e) { return null; } })(),
      choiceNum: cNum, rewardType: rType, rewardId: rId, rewardCount: rCnt,
      x: ss ? Math.round(ss.x) : null, y: ss ? Math.round(H - ss.y) : null,
      decideX: bx, decideY: by,
    };
  } catch (e) { return null; }
}

// 读"遗物/道具选择"弹窗上每张候选卡**自己**的 rewardId，并配上它 DecideButton 的点击坐标。
// 硬绑定：PartsSelectionItemInfo.choiceInfo(+0xA8) -> LabyrinthChoiceInfo.rewardId(+0x28)
// 返回 { cards:[{rewardId,choiceNum,rewardType,rewardCount,x,y,decideX,decideY}], decides:[{x,y}] }（cards 按 decideX 升序）
// 遗物/道具选择页的读取缓存（钥匙 = 最上层对话框名 + TTL）
let g_choiceCache = null;
const CHOICE_TTL_MS = 2000;
let g_choiceFailAt = 0;      // 上次"一张卡都没扫到"的时刻（失败退避用）

// ★★遗物/门票候选的**扫堆兜底开关**（2026-10-17 用户批准："1.可以，那就关掉"）—— 默认**关**。
//   为什么关：① 它很贵（`_scanKlass(512)` 实测 ~3.1s ✗，还正好把便宜调用挤超时 ⇒ 看着像"agent 掉线"）；
//   ② 它会**吐垃圾**（同类型对象全捞 ⇒ 60 个假卡、rewardId 读成 1e7~2e9 的垃圾）⇒ 决策层全认不出 ⇒
//      `pickCard` 兜底"取第一张" = **盲选**（10-17 那次就是这么点出去的）✗。
//   关掉之后的处置链（Kotlin 侧）：读不到/读到垃圾 ⇒ ① `labResetCaches` 丢缓存重解析 ⇒
//   ② 仍不行 ⇒ **自愈重启**（≤2 次/页）⇒ ③ 停手留人工。**结构化路径**（对话框自己的卡片列表）不受影响 ✓。
const CHOICE_SCAN_FALLBACK = false;

function labChoicesSnapshot(force) {
  // ★原来的"8s 失败退避"已撤（2026-10-16）：它把**精确读**（结构化路径，几十 ms ✓）也一起挡了 ✗
  //   ⇒ 优化等于没生效。现在改成：**结构化路径每轮都做**，只有它拿不到、且**连续 10s** 都拿不到时
  //   才允许扫堆兜底（见 [SEL_SCAN_AFTER_MS] / `_selScanDue`）。
  const res = { cards: [], decides: [] };
  const k = findClass("PartsSelectionItemInfo");
  if (!k || k.isNull()) return res;
  const rtu = findClass("RectTransformUtility");
  const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
  const cam = _uiCamera();
  if (cam.isNull() || !mW2S) return res;
  let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
  // ① 结构化路径（首选，零堆扫描）：对话框自己的卡片列表
  //    DialogLabyrinthSelection+0x140 partsItemView(PartsLabyrinthSelectionItemView)
  //      -> +0x28 itemSelectionPartsList: List<PartsSelectionItemInfo>
  //    遗物/道具页(SetupItem) 与选角色页(SetupUnit) **共用这一个列表** —— 不必扫堆。
  const sl = _selDialogList(true);                 // ★true = 不扫堆（见 [CHOICE_SCAN_FALLBACK]）
  if (sl) {
    for (let i = 0; i < sl.n; i++) {
      const c = _readChoiceCard(_listItem(sl.list, i), cam, mW2S, H);
      if (c) { c.i = i; res.cards.push(c); }
    }
  }
  // ② 兜底：结构化路径拿不到（列表偏移变了/页面结构特殊）→ 才用堆扫描（旧路径，**10s 门槛** ✓）
  //   ★★收紧（2026-10-17 事故，用户："退避第一件了？"→"说明读取方式有问题？"）：
  //   `_scanKlass(PartsSelectionItemInfo, 64)` 是**同类型对象全捞**，会把别处（角色一览/其它列表）
  //   的同型卡也带进来 ✗ ⇒ 它们的 `choiceInfo(+0xA8)` 根本不是"本次候选" ⇒ rewardId 读成垃圾
  //   （实测一口气给 **60 张**、id 是 `1179648/2084821607/1374371792…`）⇒ 决策层一张都认不出 ⇒
  //   `pickCard` 兜底"取第一张" = **盲选** ✗（那一手就是这么点出去的）。
  //   ⇒ 只对**扫堆兜底**加两道合理性过滤：① id 像个真 id（`1 ≤ id < 1e6`；实测垃圾值都 ≥1e7）
  //     ② 那张卡的「决定」按钮在屏内（真候选一定可点）。**结构化路径不加**（它是权威读法、
  //     本来就只有 3 张，加过滤反而可能误伤）。
  //   ★★2026-10-17 再改：整个兜底**默认关闭**（[CHOICE_SCAN_FALLBACK]=false，用户批准）。理由见该常量：
  //     它 ~3.1s/次且只会吐垃圾；现在"读不到 ⇒ 丢缓存重解析 ⇒ 自愈重启"这条链兜着。下面两道过滤保留，
  //     万一将来要重开（改常量即可）仍在。`_selScanDue()` 也不再在这里被"消费"（`_selDialogList(true)`
  //     已把它绕开），所以不会再出现"扫堆把便宜调用挤超时"那种假掉线。
  if (CHOICE_SCAN_FALLBACK && !res.cards.length && k && !k.isNull() && _selScanDue()) {
    const _sc = _scanKlass(k, 64);
    _selScanDone();
    res.scanned = _sc.length;
    let dropped = 0;
    for (const o of _sc) {
      const c = _readChoiceCard(o, cam, mW2S, H);
      if (!c) continue;
      const rid = c.rewardId;
      const btnOn = (c.decideX != null && c.decideY != null &&
                     c.decideX >= 0 && c.decideX <= 1920 && c.decideY >= 0 && c.decideY <= 1080);
      if (!(rid >= 1 && rid < 1000000) || !btnOn) { dropped++; continue; }
      res.cards.push(c);
    }
    res.scanDropped = dropped;
  }
  // 兜底：一个按钮坐标都没拿到（页面结构特殊）→ 才退回"遍历找 DecideButton 名字，按 x 就近配对"
  if (res.cards.length && res.cards.every(c => c.decideX == null)) {
    try {
      _rawWalk(function (nd) {
        if (nd.active === true && nd.onscreen && nd.name === "DecideButton") res.decides.push({ x: nd.x, y: nd.y });
      }, true, _dialogAreaTr());
      for (const c of res.cards) {
        let best = null, bd = 1e9;
        for (const d of res.decides) { const dd = Math.abs(d.x - c.x); if (dd < bd) { bd = dd; best = d; } }
        c.decideX = best ? best.x : null;
        c.decideY = best ? best.y : null;
      }
    } catch (e) {}
  }
  res.cards.sort((a, b) => (a.decideX == null ? 1e9 : a.decideX) - (b.decideX == null ? 1e9 : b.decideX));
  // 空结果自证：把"卡在哪一步"写进结果（Python 会打出来）——下次遇到空卡不用再猜
  if (!res.cards.length) {
    res.why = "klass=" + (k && !k.isNull() ? "ok" : "缺")
            + " 结构列表=" + (sl ? ("n=" + sl.n) : "没读到(DialogLabyrinthSelection+0x140/+0x28)")
            + " 堆扫描=" + (CHOICE_SCAN_FALLBACK ? (res.scanned == null ? "-" : res.scanned) : "关")
            + " 扫堆丢弃=" + (res.scanDropped == null ? "-" : res.scanDropped)
            + " 兜底DecideButton=" + res.decides.length;
  }
  g_choiceFailAt = res.cards.length ? 0 : Date.now();     // 一张卡都没有 → 记下时刻，1.2s 内不重扫
  return res;
}

// 诊断打印
globalThis.labChoices = function () {
  if (!g_il2cpp) { console.log("[ch] il2cpp 未就绪"); return null; }
  const r = labChoicesSnapshot();
  console.log("[ch] DecideButton 数=" + r.decides.length + "  候选卡数=" + r.cards.length);
  for (const c of r.cards) {
    console.log("[ch]   rewardId=" + c.rewardId + " choiceNum=" + c.choiceNum + " rewardType=" + c.rewardType
      + " rewardCount=" + c.rewardCount + "  卡片@(" + c.x + "," + c.y + ")  点它=(" + c.decideX + "," + c.decideY + ")");
  }
  return r;
};

// 诊断快照（给 Python 自动调用；REPL 的 diagChoices() 另有人类可读版）：
// 回答"这类卡到底有没有 / 每个指针字段是什么类 / 页面里像按钮的节点叫什么"
function labChoicesDiagSnapshot() {
  const out = { top: null, listN: null, cards: [], heapTotal: null, heapGood: null, nodes: [] };
  try { out.top = _topDialogName(); } catch (e) {}
  // ① 结构化路径（现在的读法）：对话框自己的卡片列表 → 每项三个字段的**实际类名**
  const sl = _selDialogList();
  if (sl) {
    out.listN = sl.n;
    for (let i = 0; i < sl.n; i++) {
      const o = _listItem(sl.list, i);
      const row = { i: i, p: String(o) };
      try {
        if (ptrOk(o)) {
          const rp = o.add(0xA0).readPointer(); row.ri = ptrOk(rp) ? klassNameOf(rp) : "null";
          const cp = o.add(0xA8).readPointer(); row.ci = ptrOk(cp) ? klassNameOf(cp) : "null";
          const up = o.add(0xB8).readPointer(); row.ui = ptrOk(up) ? klassNameOf(up) : "null";
        }
      } catch (e) { row.err = "" + e; }
      out.cards.push(row);
    }
  }
  // ② 旧路径（堆扫描）到底能捞到几张"真卡" —— 对比用，解释为什么以前读不到
  try {
    const k = findClass("PartsSelectionItemInfo");
    if (k && !k.isNull()) {
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      const cam = _uiCamera();
      let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
      const insts = _scanKlass(k, 64);
      out.heapTotal = insts.length;
      let good = 0;
      if (!cam.isNull() && mW2S) for (const o of insts) if (_readChoiceCard(o, cam, mW2S, H)) good++;
      out.heapGood = good;
    }
  } catch (e) {}
  // ③ 页面节点名（核对结构用）
  const cnt = {};
  try { _rawWalk(function (nd) { if (nd.active === true) cnt[nd.name] = (cnt[nd.name] || 0) + 1; }, false, _dialogAreaTr()); } catch (e) {}
  out.nodes = Object.keys(cnt)
    .filter(function (n) { return /btn|button|decide|select|choice|ok|confirm|item|card|root/i.test(n); })
    .map(function (n) { return n + "×" + cnt[n]; });
  return out;
}

// 诊断：遗物/道具选择页为什么读不到卡（REPL 里直接跑 diagChoices()）
// 一次性回答三件事：卡类是否存在且激活 / 卡的 +0xA8、+0xB8 到底是什么类 / 「选择」按钮的真名
globalThis.diagChoices = function () {
  const d = labChoicesDiagSnapshot();
  console.log("[dc] 顶框=" + d.top + "  卡片列表长度=" + d.listN
    + "  堆扫描=" + d.heapTotal + "（其中合格=" + d.heapGood + "）");
  for (const r of d.cards) console.log("[dc]   卡#" + r.i + " " + JSON.stringify(r));
  console.log("[dc] DialogArea 内像按钮/卡的节点名：" + (d.nodes.length ? d.nodes.join(", ") : "(无)"));
  return "把 [dc] 开头的行全部发我";
};

// ── 商店页（DialogLabyrinthShop）──
// 一次读全：分组商品列表（**含需要滚动才能看到的那部分**）+ 金币 + 刷新费 + 屏上可点的「购买」槽位。
// 链路（dump.cs 已核对）：
//   DialogLabyrinthShop+0x100 controller(PartsLabyrinthShopScrollController)
//     +0x38 lineupInfos: List<List<LabyrinthShopLineupInfo>>（分组；createSortItemList 说明组内已排序）
//   LabyrinthShopLineupInfo: LineupId@0x10 RewardType@0x1C RewardId@0x20 RewardCount@0x2C
//                            Price@0x38 IsSold@0x44 Availability@0x50（1=PURCHASE 可买）
//   DialogLabyrinthShop: currentCoin@0x118(UILabel) resetCost@0x170(int)
// 商店实例校验：+0x100 必须是个 PartsLabyrinthShopScrollController。
// ★不能只靠"类名对得上"就认（_scanKlass 的假命中也会通过 objIsClass），必须验一个真字段。
function _shopValid(d) {
  try {
    const ctl = d.add(0x100).readPointer();
    if (!ptrOk(ctl)) return false;
    if (klassNameOf(ctl).indexOf("PartsLabyrinthShopScrollController") < 0) return false;
    // ★还必须"真的有商品"：过期的旧商店实例同样能通过类名检查，但它的 lineup 是空的
    //   （实测症状：金币=None、resetCost=0、商品=0 —— 正是抓到了旧实例）
    const outer = ctl.add(0x38).readPointer();
    if (!ptrOk(outer)) return false;
    return _listCount(outer) >= 1;
  } catch (e) { return false; }
}

// 读 UIPanel 的"实际裁剪区"（NGUI finalClipRegion）：Vector4(x,y,z,w) = 矩形 (x,y)~(x+z, y+w)，
// 坐标系是 UI 根（像素、**左下原点**），尺寸=屏幕。用于判断"按钮是不是真的在可视区内"。
// ★为什么需要：屏内(onscreen) ≠ 可视 —— 商店面板比屏幕小，下方印记行的按钮虽在屏幕内，
//   却被 scrollPanel 裁掉（实测 y=906 那一排就是被裁的），点它没用。
function _panelClipRegion(panel) {
  try {
    const m = _mInfo(g_il2cpp.object_get_class(panel), "get_finalClipRegion");
    if (!m) return null;
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    const r = g_il2cpp.runtime_invoke(m, panel, ptr(0), ex);
    if (r.isNull() || !ex.readPointer().isNull()) return null;
    return { x: r.add(0x10).readFloat(), y: r.add(0x14).readFloat(),
             z: r.add(0x18).readFloat(), w: r.add(0x1C).readFloat() };
  } catch (e) { return null; }
}

// TransformPoint(tr, Vector3) → Vector3（把"局部坐标"点转到世界坐标）
function _trPoint(tr, x, y, z) {
  try {
    const m = _mInfo(g_il2cpp.object_get_class(tr), "TransformPoint");
    if (!m) return null;
    const v = Memory.alloc(16);
    v.writeFloat(x); v.add(4).writeFloat(y); v.add(8).writeFloat(z);
    const params = Memory.alloc(8); params.writePointer(v);
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    const r = g_il2cpp.runtime_invoke(m, tr, params, ex);
    if (r.isNull() || !ex.readPointer().isNull()) return null;
    return { x: r.add(0x10).readFloat(), y: r.add(0x14).readFloat(), z: r.add(0x18).readFloat() };
  } catch (e) { return null; }
}

// 世界坐标 → 屏幕（**安卓口径：左上原点**，与 nd.x/nd.y 同一套）
function _worldToScreen(env, w) {
  try {
    if (!w) return null;
    const vec = Memory.alloc(16);
    vec.writeFloat(w.x); vec.add(4).writeFloat(w.y); vec.add(8).writeFloat(w.z);
    const params = Memory.alloc(16); params.writePointer(env.cam); params.add(8).writePointer(vec);
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    const sp = g_il2cpp.runtime_invoke(env.mW2S, ptr(0), params, ex);
    if (sp.isNull()) return null;
    return { x: sp.add(0x10).readFloat(), y: env.H - sp.add(0x14).readFloat() };
  } catch (e) { return null; }
}

// UIPanel 的 finalClipRegion → 屏幕矩形（左上原点）。
// ★坐标空间（2026-10-07 实测反推定案）：finalClipRegion 是**面板局部坐标，但原点是面板
//   rect 的"左下角"**，而 TransformPoint 要的是"相对 transform 位置(=pivot/中心)"——
//   两者差半个 rect。实测（缩放 s=1.5、面板中心屏幕位 948/680）：
//     不校正 → x[942,2670] y[-121,539]  ← 上排第 1 个（x=492）被误判"被裁"
//     减去 (z/2, w/2)=(576,220) → **x[78,1806] y[208,869]** ← 与画面完全吻合 ✓
//       （上排 y=525、x=492/1068/1644 全在带内；下排 y=906 在带外 → 全"被裁"）
function _panelClipScreen(panel, env) {
  const out = { band: null, raw: null };
  try {
    const cr = _panelClipRegion(panel);
    if (!cr) return out;
    out.raw = cr;
    const tr = _inv(panel, "get_transform");
    if (tr.isNull()) return out;
    const rectOf = function (a, b) {
      if (!a || !b) return null;
      return { left: Math.round(Math.min(a.x, b.x)), right: Math.round(Math.max(a.x, b.x)),
               top: Math.round(Math.min(a.y, b.y)), bottom: Math.round(Math.max(a.y, b.y)) };
    };
    out.band = rectOf(_worldToScreen(env, _trPoint(tr, cr.x - cr.z / 2, cr.y - cr.w / 2, 0)),
                      _worldToScreen(env, _trPoint(tr, cr.x + cr.z / 2, cr.y + cr.w / 2, 0)));
  } catch (e) { out.err = "" + e; }
  return out;
}


// ★商店"扫堆兜底"开关（2026-10-17 用户实机日志证明它是**卡死源头**，默认关闭）：
//   关掉后拿不到实例就立刻返回 err，Kotlin 下一轮再读（页面建好后 DialogArea 一定能拿到 ✓）。
const SHOP_SCAN_FALLBACK = false;

function labShopSnapshot(diag) {
  // ★`src`/`ms`/`dlgMiss`（2026-10-17 用户："商店还是在扫描"）：把"这次实例是**从哪拿到的**、
  //   花了多久"直接回给 Kotlin —— 原来"DialogArea 优先未命中"只 `console.log`（frida 侧输出，
  //   应用日志里看不到 ✗）⇒ 用户和我都只能猜"到底扫没扫"。现在：cache / dlg / scan 三档 + 耗时。
  const res = { coin: null, coinLabel: null, coinHow: null, rerollCost: null, pages: [], items: [], slots: [], err: null, src: null, ms: 0, dlgMiss: null };
  const _t0 = Date.now();
  let _src = null;
  try {
    const k = findClass("DialogLabyrinthShop");
    if (!k || k.isNull()) { res.err = "未找到 DialogLabyrinthShop"; return res; }
    // ★★2026-11-10（用户反馈："刷新后读到的是刷新前的货架"）：
    //   **不再用跨轮实例缓存**（原来第一条就是 `_instCacheGet("labShop")`）。刷新时游戏会换实例/lineup，
    //   旧实例还在内存里，而缓存只验"类名 + lineup 非空"照样放行 ⇒ 读到刷新前那份货架。
    //   现在每拍都从**当前最上层对话框**现取：`_topDialogGo()` → `_compSelf/_compInChildren`，
    //   保证读到的就是屏上这一份。顶层是商店但 lineup 还没填 ⇒ 直接回"未就绪"，**绝不回退去读旧实例**。
    let d = null;
    let topIsShop = false;
    try {
      const t = _topDialogGo();
      if (t && t.go && !t.go.isNull()) {
        topIsShop = String(t.name || "").indexOf("DialogLabyrinthShop") >= 0;
        if (topIsShop) {
          let c = _compSelf(t.go, k);
          if (!ptrOk(c)) c = _compInChildren(t.go, k);
          if (ptrOk(c) && _shopValid(c)) { d = c; _src = "top"; }
        }
      }
    } catch (e) {}
    // 顶层不是商店（被别的对话框盖着 / 换页途中）⇒ 再在 DialogArea 里按"最上层优先"找一次
    if (!d && !topIsShop) {
      const _dbg = {};
      const cd = _compInDialogs(k, _dbg);
      if (ptrOk(cd) && _shopValid(cd)) { d = cd; _src = "dlg"; }
      else {
        // ★诊断（2026-10-17）：DialogArea 优先**没命中** ⇒ 把"各子节点名 + 有没有该类组件"打出来，
        //   好区分"名字对不上/组件不在那个子树上"与"DialogArea 本身没定位到"，别再靠猜 ✓
        // ★同时回给 Kotlin（`dlgMiss`）：应用日志里能直接看到原因。
        res.dlgMiss = "dlgArea=" + _dbg.dlgArea +
          " childCount=" + _dbg.childCount + " type=" + _dbg.typePtr +
          " 子节点=" + (_dbg.children
            ? _dbg.children.map(function (x) { return x.name + (x.comp ? "✔" : ""); }).join(",")
            : "-");
        console.log("[shop] DialogArea 优先未命中：" + res.dlgMiss);
      }
    }
    if (!d && topIsShop) {
      // ★顶层就是商店、但 `_shopValid` 没过（lineup 还没填）⇒ 等下一轮；不退回缓存/旧实例
      res.err = "商店在顶层、但货架还没就绪（lineup 未填）→ 下一轮再读";
      return res;
    }
    if (!d) {
      // ★★**不再扫堆**（2026-10-17 实机事故，日志 12:02:24 / 12:10:13 两次"agent 掉线"全是这里）：
      //   刚走进商店节点时对话框还没建好（`pageTop=无`）⇒ 旧代码立刻全堆扫描（实测 8~9s ✗）
      //   ⇒ 单条 RPC 通道被占住 ⇒ `viewId` 超时 ⇒ 判"agent 掉线" ⇒ 自愈重启。
      //   商店对话框**永远在 DialogArea 里** ⇒ 这条兜底不但没用，还是唯一能把 agent 卡死的地方
      //   ⇒ **默认关闭**；拿不到就立刻返回，让 Kotlin 下一轮再读（几百 ms 后页面就建好了）。
      if (SHOP_SCAN_FALLBACK) {
        for (const c of _scanKlassValid(k, 4, _shopValid)) { d = c; _src = "scan"; break; }
      }
    }
    if (diag) diag.inst = d ? String(d) : null;
    if (!d) {
      res.err = "商店对话框还没建好（DialogArea 里没有 DialogLabyrinthShop）→ 下一轮再读";
      return res;
    }
    // ★★cs195（2026-12-08 用户）：金币改读**权威值** `UserData.AlphaRupee`，标签文字只做兜底/交叉校验。
    //   为什么必须换：这个标签是**滚数字动画**（cs184 实测商店关门 200ms 内读到 5 / 真实 7925），
    //   而商店的「到账判据」正是拿它算 `点击前 - 现在 >= 价格` —— 读到旧值 ⇒ 判"没到账"
    //   ⇒ 重投同一件 ⇒ 重复提交（2026-12-08 14:42 那次直接 205 掉线回标题，卡在加载中 2 分钟）。
    //   `UserData.AlphaRupee` 是服务器 `labyrinth/shop_buy` 的 `after_currency_num` 回写，扣钱立刻变。
    let labelCoin = null;
    try {
      const lb = d.add(0x118).readPointer();
      if (ptrOk(lb)) labelCoin = parseInt(String(_str1(_inv(lb, "get_text"))).replace(/[^0-9]/g, ""), 10);
    } catch (e) {}
    res.coinLabel = labelCoin;
    try {
      const uc = labLabyrinthCoinNow();
      if (uc && uc.ok) { res.coin = uc.coin; res.coinHow = uc.how; }
    } catch (e) {}
    if (res.coin == null && labelCoin != null) { res.coin = labelCoin; res.coinHow = "label"; }
    try { res.rerollCost = d.add(0x170).readS32(); } catch (e) {}
    const ctl = d.add(0x100).readPointer();
    if (ptrOk(ctl)) {
      const outer = ctl.add(0x38).readPointer();
      if (ptrOk(outer)) {
        const np = _listCount(outer);
        for (let i = 0; i < np; i++) {
          const inner = _listItem(outer, i);
          if (!ptrOk(inner)) continue;
          const n = _listCount(inner);
          const page = [];
          for (let j = 0; j < n; j++) {
            const it = _listItem(inner, j);
            if (!ptrOk(it)) continue;
            const o = {
              page: i, idx: j, lineupId: decOI(it.add(0x10)),
              rewardType: it.add(0x1C).readS32(), rewardId: decOI(it.add(0x20)),
              rewardCount: decOI(it.add(0x2C)), price: decOI(it.add(0x38)),
              isSold: decOI(it.add(0x44)), availability: it.add(0x50).readS32(),
            };
            page.push(o); res.items.push(o);
          }
          res.pages.push(page);
        }
      }
    }
    // 屏上可点的「购买」按钮：按 上→下、左→右 排序 = 视觉顺序（第 k 个槽 ≈ 列表第 k 项）
    // ★两步解耦：①先拿槽位（裁剪区算不出来也不能把槽位弄丢）②再算可视窗口（失败只影响 vis）
    const _sl0 = [];
    const _tw0 = Date.now();
    try {
      // ★`wantCoords` 必须 false（2026-10-17 修）：原来是 `true` ⇒ 给 DialogArea 里**每个节点**都算
      //   一次屏幕坐标（≈3 次 il2cpp 调用/节点，几百节点 ⇒ 每次读 ~500ms ✗，而商店页每买一次就重读 ✗）。
      //   这里改成"只对名字命中的节点算坐标"（与别处一致 ✓）。
      // ★★走**商店对话框自己的子树**（2026-10-18 用户："商店怎么变成扫描了"）：之前从 DialogArea 根往下走，
      //   而 DialogArea 里同时挂着好几个对话框（含隐藏的），几百节点 × ~5 次 il2cpp 调用 ≈ 300~400ms/次
      //   （实测设备日志 cache 也要 330~430ms）—— 看着就像"在扫描"。PurchaseButton 必然在商店对话框子树内
      //   ⇒ 从 `d.get_transform()` 起走，节点数掉一个量级；裁剪区/按钮坐标仍按需现算。
      let _env = null;
      let _root = null;
      try { const _dt = _inv(d, "get_transform"); if (ptrOk(_dt)) _root = _dt; } catch (e) {}
      _rawWalk(function (nd) {
        if (nd.active !== true) return;
        if (nd.name !== "PurchaseButton") return;
        if (!_env) { _env = _camEnv(); if (!_env) return; }
        const p = _ndXY({ tr: nd.tr, name: nd.name }, _env);
        // ★★2026-11-11（用户："需要上滑为什么反而先点击"的根因）：
        //   以前**只收 onscreen 的按钮**，屏外/半露的槽位被丢掉 ⇒ slots 的序号与商品
        //   全局槽位**错位** ⇒ `shopSlotIndex` 换算到错的槽、`vis` 又是 true，就点出去了。
        //   现在全部收进来，`on` 只作 fallback；`vis` 统一按面板裁剪区算（下面）。
        if (p) _sl0.push({ x: p.x, y: p.y, on: !!p.onscreen });
      }, false, _root || _dialogAreaTr());
    } catch (e) { res.slotErr = "walk: " + e; }
    res.msWalk = Date.now() - _tw0;
    try {
      const rtu2 = findClass("RectTransformUtility");
      const mW2S2 = (rtu2 && !rtu2.isNull()) ? _mInfo(rtu2, "WorldToScreenPoint") : null;
      const cam2 = _uiCamera();
      let H2 = 1080;
      try { const ph = _inv(cam2, "get_pixelHeight"); if (!ph.isNull()) H2 = ph.add(0x10).readS32(); } catch (e) {}
      const panel = d.add(0x108).readPointer();          // scrollPanel(UIPanel)
      if (ptrOk(panel)) {
        const env2 = { cam: cam2, mW2S: mW2S2, H: H2, W: 1920 };   // ★变量名是 mW2S2（上面刚取的）
        // finalClipRegion →（左下角原点校正）→ 世界 → 屏幕。实测 x[78,1806] y[208,869] 与画面吻合。
        const cb = _panelClipScreen(panel, env2);
        res.clip = cb.band; res.clipRaw = cb.raw; res.bandErr = cb.err || null;
        // 底部两个按钮：关闭(@0x110) / 用NNN更新(@0x130)，以及游戏自带的"还剩几次可刷"(get_resettableNum)
        const _btnXY = function (obj) {
          try {
            if (!ptrOk(obj)) return null;
            const s = _screenOf(obj, cam2, mW2S2);
            if (!s) return null;
            return { x: Math.round(s.x), y: Math.round(H2 - s.y) };
          } catch (e) { return null; }
        };
        res.closeBtn = _btnXY(d.add(0x110).readPointer());
        res.rerollBtn = _btnXY(d.add(0x130).readPointer());
        try {
          const rn = _inv(d, "get_resettableNum");
          if (!rn.isNull()) res.resettable = rn.add(0x10).readS32();
        } catch (e) {}
        // ★2026-11-11：`get_resettableNum` 实测**刷新后不递减**（更像"本店可刷新上限"而不是"剩余"）；
        //   真正的"本店已刷几次"在 `LabyrinthTempData.ShopResetCount`：
        //   DialogLabyrinthShop.labyrinthTempData(+0x178) → ShopResetCount(+0x128)
        try {
          const ltd = d.add(0x178).readPointer();
          if (ptrOk(ltd)) res.resetCount = ltd.add(0x128).readS32();
        } catch (e) {}
      }
    } catch (e) { res.clipErr = "clip: " + e; }
    const _band = res.clip || null;
    for (const s of _sl0) {
      // `vis` = 按钮中心是否落在商店面板的可视裁剪区内（不是"屏幕内"）。
      // 读不到裁剪区时退回 onscreen，避免整列都被判成"不可见"而一直上滑。
      let vis = s.on === true;
      if (_band) {
        vis = (s.x >= _band.left + 8 && s.x <= _band.right - 8
               && s.y >= _band.top + 8 && s.y <= _band.bottom - 8);
      }
      res.slots.push({ x: s.x, y: s.y, vis: vis });
    }
    res.slots.sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
  } catch (e) { res.err = "" + e; } finally {
    // ★finally 保证**早退也带**（`return res` 会跳过 finally 之后的语句，所以放这里 ✓）
    res.src = _src;
    res.ms = Date.now() - _t0;
  }
  return res;
}

// ── 迷宫结算页（DialogLabyrinthResult）——打完最终 Boss 后的 RESULT ①②屏 ──
// 链路（dump.cs 已核对）：
//   DialogLabyrinthResult : DialogBase
//     +0x108 resultItemView  (PartsLabyrinthResultItemView)   ← ①「加入的角色」屏
//                +0x48 nextButton (CustomUIButton)  = 「下一步」
//     +0x110 resultScoreView (PartsLabyrinthResultScoreView)  ← ②「CLEAR + 总分」屏
//                +0x68 closeButton (CustomUIButton) = 「关闭」
//                +0x30 scoreLabel(CountUpUILabel) 总分 ／ +0x58 difficultyNumLabel ／
//                +0x60 difficultyScoreRateLabel ／ +0x38 累计点 ／ +0x40 强化点 ／ +0x48 获得迷宫币
//                  （PartsPontInfo：PointLabel@+0x10）
// ★按钮坐标一律**从对象现算**（get_transform → WorldToScreenPoint），不写死坐标；
//   「撤退（无报酬）/返回（有报酬）」不是这两个字段，所以天然不可能误点。
function _labResultValid(d) {
  try {
    const it = d.add(0x108).readPointer();
    if (ptrOk(it) && klassNameOf(it).indexOf("PartsLabyrinthResultItemView") >= 0) return true;
    const sc = d.add(0x110).readPointer();
    if (ptrOk(sc) && klassNameOf(sc).indexOf("PartsLabyrinthResultScoreView") >= 0) return true;
    return false;
  } catch (e) { return false; }
}

// ── 结算演出加速（2026-11-22，替代“结算后点屏幕中央”）：────────────────────────
// 依 dump.cs：LabyrinthDefineData（ScriptableObject 静态单例，get_Instance RVA 0x4F127C9）
//   +0x20 ResultCountupTimeParam：ScoreCountUpWaitTime(0x10) / ScoreCountUpTime(0x14) /
//         ScoreDetailCountUpTime(0x18) / ScoreDetailCountEndWaitTime(0x1C) / DispCloseButtonWaitTime(0x20)
//   +0x38 ResultTreasureBoxParam：FirstDropAnimationStartWaitTime(0x10) / DropIntervalTime(0x14) /
//         DropEndAnimationPlayWaitTime(0x18) / HighSpeedThreshold(int,0x1C) / HighSpeedDropIntervalTime(0x20)
// 全是客户端演出时长 ⇒ 写小值＝②屏滚分/三块逐个显示/关闭按钮等待/宝箱逐个落下全部瞬时完成。
// 只做内存写（不 invoke 任何游戏逻辑），幂等可重复调；游戏重启即恢复默认值。
const LAB_SPEEDUP_TARGET = 0.05;   // 各段演出时长目标（秒）
function labSpeedupSnapshot() {
  const out = { ok: false, params: [], err: null };
  try {
    const k = findClass("LabyrinthDefineData");
    if (!k || k.isNull()) { out.err = "未找到 LabyrinthDefineData 类"; return out; }
    const m = findMethodAny(k, "get_Instance");
    if (!m || m.isNull()) { out.err = "未找到 get_Instance"; return out; }
    if (g_il2cpp.thread_attach) g_il2cpp.thread_attach(g_il2cpp.domain_get());
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    const r = g_il2cpp.runtime_invoke(m, ptr(0), ptr(0), ex);   // 静态无参：obj=0（同 getApiMgr）
    if (!ex.readPointer().isNull()) { out.err = "get_Instance 抛异常"; return out; }
    if (!r || r.isNull()) { out.err = "Instance 未就绪（迷宫资源还没加载）"; return out; }
    const put = (name, base, off, val) => {
      const before = base.add(off).readFloat();
      base.add(off).writeFloat(val);
      out.params.push(name + ": " + before.toFixed(2) + "→" + val);
    };
    const p1 = r.add(0x20).readPointer();                        // ②屏滚分节奏
    if (!ptrOk(p1)) { out.err = "ResultCountupTimeParam 为空"; return out; }
    put("ScoreCountUpWaitTime", p1, 0x10, LAB_SPEEDUP_TARGET);
    put("ScoreCountUpTime", p1, 0x14, LAB_SPEEDUP_TARGET);
    put("ScoreDetailCountUpTime", p1, 0x18, LAB_SPEEDUP_TARGET);
    put("ScoreDetailCountEndWaitTime", p1, 0x1C, LAB_SPEEDUP_TARGET);
    put("DispCloseButtonWaitTime", p1, 0x20, LAB_SPEEDUP_TARGET);
    const p2 = r.add(0x38).readPointer();                        // 宝箱落下演出
    if (ptrOk(p2)) {
      put("FirstDropAnimationStartWaitTime", p2, 0x10, LAB_SPEEDUP_TARGET);
      put("DropIntervalTime", p2, 0x14, LAB_SPEEDUP_TARGET);
      put("DropEndAnimationPlayWaitTime", p2, 0x18, LAB_SPEEDUP_TARGET);
      const th = p2.add(0x1C).readS32();
      p2.add(0x1C).writeS32(0);                                  // 高速阈值→0：恒高速
      out.params.push("HighSpeedThreshold: " + th + "→0");
      put("HighSpeedDropIntervalTime", p2, 0x20, LAB_SPEEDUP_TARGET);
    }
    out.ok = true;
    return out;
  } catch (e) { out.err = String(e); return out; }
}

function labResultSnapshot() {
  const res = { ok: false, which: null, x: null, y: null, cands: {}, text: {}, err: null, src: null, ms: 0 };
  const _t0 = Date.now();
  let _src = null;
  try {
    const k = findClass("DialogLabyrinthResult");
    if (!k || k.isNull()) { res.err = "未找到 DialogLabyrinthResult 类"; return res; }
    let d = _instCacheGet("labResult", "DialogLabyrinthResult", _labResultValid);
    if (d) _src = "cache";
    // ★★DialogArea 优先（2026-10-17，与商店/选择页/事件页同一套）：结算对话框**一定在 DialogArea 里**
    //   （`pageTop=DialogLabyrinthResult` ✓）⇒ 一条 `GetComponentInChildren` 几十 ms ✓。
    //   原来缓存没命中就**直接全堆扫描**（`_scanKlassValid` 实测数秒 ✗）—— 而这页**每局只出现一次**
    //   ⇒ 缓存永远命中不了 ⇒ **每次结算都要扫一遍堆** ✗✗（正是"结算页慢"的一大来源，
    //   而且大范围 invoke 在换页瞬间还有把游戏卡住的风险 ✗）。扫堆只留作最后兜底。
    if (!d) {
      const cd = _compInDialogs(k);
      if (ptrOk(cd) && _labResultValid(cd)) { d = cd; _instCachePut("labResult", cd); _src = "dlg"; }
    }
    if (!d) {
      // ★受 [_scanGate] 约束（2026-10-17）：这页每局只出现一次、实例缓存永远命不中，
      //   页面刚弹出那几百 ms 子树里可能还没有对话框 —— 那时**先快速失败**（Kotlin 下轮再读 ✓），
      //   只有连续 10s 都拿不到才允许扫一次（真出现就是结构/名字变了，日志里有 `src=scan`）。
      if (_scanGate("result")) {
        for (const c of _scanKlassValid(k, 6, _labResultValid)) { d = c; _instCachePut("labResult", c); _src = "scan"; break; }
      }
    }
    if (d) _scanGateHit("result");
    if (!d) { res.err = "未找到结算对话框实例（校验未通过）"; res.src = _src; res.ms = Date.now() - _t0; return res; }
    const cam = _uiCamera();
    const rtu = findClass("RectTransformUtility");
    const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
    let H = 1080;
    try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
    const xy = function (obj) {
      try {
        if (!ptrOk(obj)) return null;
        const s = _screenOf(obj, cam, mW2S);
        if (!s) return null;
        return { x: Math.round(s.x), y: Math.round(H - s.y) };
      } catch (e) { return null; }
    };
    const on = function (obj) {          // 这个子视图的 GameObject 现在激活吗
      try { return ptrOk(obj) ? (_goActive(_inv(obj, "get_gameObject")) === true) : false; } catch (e) { return false; }
    };
    const label = function (obj) {
      try { return ptrOk(obj) ? _str1(_inv(obj, "get_text")) : null; } catch (e) { return null; }
    };
    // ★★两套偏移都读、挑"按钮屏内 + 子视图激活"的那份（2026-10-17 抓取实证）：
    //   `DialogLabyrinthResult` 上同时挂着两组 `PartsLabyrinthResultItemView/ScoreView`：
    //     +0x108/+0x110 ⇒ 屏幕坐标 **(-960,540)** = **屏外/隐藏**那份 ✗（PC 偏移只写了这一套）
    //     +0x248/+0x250 ⇒ 屏幕坐标 **(960,540)**  = **活的**那份 ✓
    //   原来只读前者 ⇒ `cands` 拿不到屏内坐标 ⇒ 白白退到节点树兜底（"不经过扫描"就做不到 ✗）。
    //   按钮字段本身与 PC 完全一致：ItemView+0x48 =「下一步」、ScoreView+0x68 =「关闭」✓。
    const _readSet = function (offIt, offSc) {
      const o = { next: null, close: null, score: null, diffNum: null, scoreRate: null,
                  point: null, enhance: null, coin: null };
      try {
        const it = d.add(offIt).readPointer();
        if (ptrOk(it)) {
          const p = xy(it.add(0x48).readPointer());
          o.next = { x: p ? p.x : null, y: p ? p.y : null, on: on(it) };
        }
        const sc = d.add(offSc).readPointer();
        if (ptrOk(sc)) {
          const p = xy(sc.add(0x68).readPointer());
          o.close = { x: p ? p.x : null, y: p ? p.y : null, on: on(sc) };
          o.score = label(sc.add(0x30).readPointer());
          o.diffNum = label(sc.add(0x58).readPointer());
          o.scoreRate = label(sc.add(0x60).readPointer());
          const _p = function (x) { return ptrOk(x) ? x.add(0x10).readPointer() : ptr(0); };
          o.point = label(_p(sc.add(0x38).readPointer()));    // 累计点（迷宫令牌）
          o.enhance = label(_p(sc.add(0x40).readPointer()));  // 强化点（阿尔法碎片）
          o.coin = label(_p(sc.add(0x48).readPointer()));     // 获得迷宫币
        }
      } catch (e) {}
      return o;
    };
    const _onsc = function (c) {
      return !!(c && c.x !== null && c.y !== null &&
                c.x >= 0 && c.x <= 1920 && c.y >= 0 && c.y <= 1080);
    };
    const _rank = function (o) {
      let s = 0;
      if (_onsc(o.next)) s += 2;
      if (_onsc(o.close)) s += 2;
      if (o.next && o.next.on) s += 1;
      if (o.close && o.close.on) s += 1;
      if (o.score && o.score !== "?" && o.score !== "null") s += 1;
      return s;
    };
    const _A = _readSet(0x108, 0x110);      // PC 那套偏移（实测常是"屏外/隐藏"那份）
    const _B = _readSet(0x248, 0x250);      // 实测"活的"那份 ✓
    const _useB = _rank(_B) > _rank(_A);
    const _use = _useB ? _B : _A;
    res.cands.next = _use.next;
    res.cands.close = _use.close;
    res.text.score = _use.score;
    res.text.diffNum = _use.diffNum;
    res.text.scoreRate = _use.scoreRate;
    res.text.point = _use.point;
    res.text.enhance = _use.enhance;
    res.text.coin = _use.coin;
    res.offsets = _useB ? "0x248/0x250" : "0x108/0x110";     // 证据：这次用的是哪一套
    // 选"当前该点的那颗"：子视图**激活**的优先（①②两屏各一个）；都判不出就按 ①→② 顺序取有坐标的
    const nx = res.cands.next, cl = res.cands.close;
    const has = function (c) { return c && c.x !== null && c.y !== null; };
    let pick = null;
    if (has(nx) && nx.on) pick = "next";
    else if (has(cl) && cl.on) pick = "close";
    else if (has(nx)) pick = "next";
    else if (has(cl)) pick = "close";
    if (pick) { res.which = pick; res.x = res.cands[pick].x; res.y = res.cands[pick].y; res.ok = true; }
    else res.err = res.err || "两个子视图都没读到按钮坐标";
    res.src = _src; res.ms = Date.now() - _t0;      // ★实例来源/耗时（早退也要带上，见 [labShopSnapshot]）
    return res;
  } catch (e) { res.err = "" + e; res.src = _src; res.ms = Date.now() - _t0; return res; }
}

// ── ★结算奖励（2026-10-18，LabyrinthTempData 内存字段；不读奖励页 UI，快且稳）──────
//   LTD（dump.cs TypeDefIndex 21014）:
//     +0xB8  QuestFinishRewardList       : List<InventoryInfo>
//     +0x140 ResultInfo                  : LabyrinthResultInfo（各分项 + 迷宫点/强化点/迷宫币）
//     +0x148 NormalTreasureBoxRewardList : List<LabyrinthTreasureBoxResult>
//     +0x150 RareTreasureBoxRewardList   : List<LabyrinthTreasureBoxResult>
//     +0x158 ResultChallengeRewardList   : List<InventoryInfo>
//     +0x168 RewardInfoList              : List<InventoryInfo>
//   InventoryInfo(2730): Id=ObscuredInt@0x10 / Type=eInventoryType@0x1C / Count=ObscuredInt@0x20
//   LabyrinthTreasureBoxResult(3023): RewardList: List<InventoryInfo>@0x10
//   LabyrinthResultInfo(14220): UnitScore@0x10 RelicScore@0x14 MoveScore@0x18
//     BattleNormal@0x1C BattleHard@0x20 BattleBoss@0x24 ResultScore@0x28
//     LabyrinthPoint@0x2C EnhancePoint@0x34 LabyrinthCoin@0x40(InventoryInfo)
function _invInfo(p) {
  if (!ptrOk(p)) return null;
  try { return { id: decOI(p.add(0x10)), type: p.add(0x1C).readS32(), count: decOI(p.add(0x20)) }; }
  catch (e) { return null; }
}
function _invList(lp) {
  const out = [];
  if (!ptrOk(lp)) return out;
  let n = 0; try { n = _listCount(lp); } catch (e) { n = 0; }
  for (let i = 0; i < n; i++) {
    const v = _invInfo(_listItem(lp, i));
    if (v) out.push(v);
  }
  return out;
}
function _boxList(lp) {
  const out = [];
  if (!ptrOk(lp)) return out;
  let n = 0; try { n = _listCount(lp); } catch (e) { n = 0; }
  for (let i = 0; i < n; i++) {
    const box = _listItem(lp, i);
    if (!ptrOk(box)) continue;
    out.push(_invList(box.add(0x10).readPointer()));
  }
  return out;
}
function labRewardsSnapshot() {
  const res = { ok: false, err: null, result: null,
                questFinish: [], challenge: [], rewardInfo: [], normalBox: [], rareBox: [] };
  try {
    const ltd = _findLTD();
    if (!ltd) { res.err = "未定位 LabyrinthTempData"; return res; }
    const ri = ltd.add(0x140).readPointer();
    if (ptrOk(ri)) {
      const r = {};
      try {
        r.unitScore = ri.add(0x10).readS32();
        r.relicScore = ri.add(0x14).readS32();
        r.moveScore = ri.add(0x18).readS32();
        r.battleNormal = ri.add(0x1C).readS32();
        r.battleHard = ri.add(0x20).readS32();
        r.battleBoss = ri.add(0x24).readS32();
        r.resultScore = ri.add(0x28).readS32();
        r.point = ri.add(0x2C).readS32();
        r.enhance = ri.add(0x34).readS32();
        r.coin = _invInfo(ri.add(0x40).readPointer());
      } catch (e) {}
      res.result = r;
    }
    res.questFinish = _invList(ltd.add(0xB8).readPointer());
    res.challenge = _invList(ltd.add(0x158).readPointer());
    res.rewardInfo = _invList(ltd.add(0x168).readPointer());
    res.normalBox = _boxList(ltd.add(0x148).readPointer());
    res.rareBox = _boxList(ltd.add(0x150).readPointer());
    res.ok = true;
    return res;
  } catch (e) { res.err = "" + e; return res; }
}

// 本局"已持有遗物 + 公会"（动态算商店池/概率用）：
//   LabyrinthTempData+0x1C GuildId
//   LabyrinthTempData+0x38 OwnRelicInfoList: List<LabyrinthRelicInfo>
//     LabyrinthRelicInfo: RelicId@0x10 / EffectedCount@0x1C / Enable@0x28
function labOwnRelicsSnapshot() {
  const res = { guildId: null, relics: [], err: null };
  try {
    const ltd = _findLTD();
    if (!ltd) { res.err = "未定位 LabyrinthTempData"; return res; }
    try { res.guildId = ltd.add(0x1C).readS32(); } catch (e) {}
    const list = ltd.add(0x38).readPointer();
    if (!ptrOk(list)) { res.err = "OwnRelicInfoList 为空"; return res; }
    const n = _listCount(list);
    for (let i = 0; i < n; i++) {
      const it = _listItem(list, i);
      if (!ptrOk(it)) continue;
      res.relics.push({ relicId: decOI(it.add(0x10)), count: decOI(it.add(0x1C)) });
    }
    res.err = null;
  } catch (e) { res.err = "" + e; }
  return res;
}

// 商店读取失败的现场诊断（Python 在读到 0 商品时自动调用一次）：
//   ① 列出所有 DialogLabyrinthShop 候选实例各自的关键字段（哪个是"活的"一眼可见）
//   ② 把**第一个候选的运行时字段表**打出来（inspect）—— dump.cs 的偏移若过期，这里立刻暴露真偏移
function labShopDiag() {
  const out = { scanned: 0, cands: [], err: null };
  try {
    const k = findClass("DialogLabyrinthShop");
    if (!k || k.isNull()) { out.err = "未找到 DialogLabyrinthShop 类"; return out; }
    const insts = _scanKlass(k, 12);
    out.scanned = insts.length;
    for (const d of insts) {
      const row = { p: String(d) };
      try {
        const ctl = d.add(0x100).readPointer();
        row.ctl = ptrOk(ctl) ? klassNameOf(ctl) : "null";
        if (ptrOk(ctl)) {
          const o2 = ctl.add(0x38).readPointer();
          row.groups = ptrOk(o2) ? _listCount(o2) : "list=null";
          if (ptrOk(o2) && row.groups > 0) {
            const g0 = _listItem(o2, 0);
            row.g0n = ptrOk(g0) ? _listCount(g0) : "null";
          }
        }
      } catch (e) { row.err = "" + e; }
      try { const lb = d.add(0x118).readPointer(); row.coin = ptrOk(lb) ? _str1(_inv(lb, "get_text")) : "null"; } catch (e) {}
      try { row.resetCost = d.add(0x170).readS32(); } catch (e) {}
      out.cands.push(row);
    }
    if (insts.length) {                       // ① 字段表（会打到 console）
      try { inspect(insts[0]); } catch (e) {}
      try { const ctl = insts[0].add(0x100).readPointer(); if (ptrOk(ctl)) inspect(ctl); } catch (e) {}
    }
  } catch (e) { out.err = "" + e; }
  return out;
}

// 找到"当前活跃的 ViewLabyrinthMap"（与 LTD 挂接的那个）。缓存 g_vm，失效才重扫。
// ★失败退避（2026-10-12 性能修复）：找不到活跃 VM 时，这里**每次都会把匿名堆全扫一遍**
//   （enumerateRanges "r--" + 每段 scanSync，1~2s 级）；而地图页每轮都会问一次 ⇒ 一旦持续
//   找不到就是每轮白扫。改成：扫失败后 2s 内直接返回 null 不再重扫（扫到就清零）。
var g_vmFailAt = 0;
const VM_SCAN_BACKOFF_MS = 2000;
function _findVM(ltd) {
  try {
    if (g_vm && !g_vm.isNull()) {
      const ld = g_vm.add(0xF8).readPointer();
      const parts = g_vm.add(0xD0).readPointer();
      if (!ld.isNull() && ld.equals(ltd) && !parts.isNull()) return g_vm;
    }
  } catch (e) {}
  // ★★② 先试 ViewManager.currentView（**零扫描**，2026-10-17）：在迷宫地图页时 `currentView` 就是
  //   `ViewLabyrinthMap` ⇒ 一条指针链（`ViewManager.Instance +0x110`）就能拿到，不必扫匿名堆
  //   （那种扫一次 1~2s ✗，是 `[slow] labNodes 980~1790ms` 的主要嫌疑）。校验与老路一致（`+0xF8`==LTD ✓）。
  try {
    const vmgr = _viewManagerInst();
    if (vmgr && !vmgr.isNull()) {
      const cv = vmgr.add(0x110).readPointer();
      if (ptrOk(cv)) {
        const vn = _safeKlassOf(cv);
        if (vn && vn.indexOf("ViewLabyrinthMap") >= 0) {
          const ld2 = cv.add(0xF8).readPointer();
          const parts2 = cv.add(0xD0).readPointer();
          if (!ld2.isNull() && ld2.equals(ltd) && !parts2.isNull()) {
            g_vm = cv; g_vmFailAt = 0;
            return cv;
          }
        }
      }
    }
  } catch (e) {}
  if (Date.now() - g_vmFailAt < VM_SCAN_BACKOFF_MS) return null;   // ★刚扫过没找到 → 别再来
  g_vmScans++;                    // ★真的要扫了 → 记一次（Python 侧靠它出声：1~2s 级的重活）
  const _vmT0 = Date.now();
  const vmk = findClass("ViewLabyrinthMap");
  if (!vmk || vmk.isNull()) return null;
  const kb = vmk.toString(16).padStart(16, "0").match(/../g).reverse().join(" ");
  for (const r of Process.enumerateRanges("r--").filter(x => !x.file && x.size >= 0x1000).sort((a, b) => b.size - a.size)) {
    try {
      const ms = Memory.scanSync(r.base, r.size, kb);
      for (const m of ms) {
        const a = m.address;
        try {
          if (!objIsClass(a, vmk)) continue;
          const ld = a.add(0xF8).readPointer();
          const parts = a.add(0xD0).readPointer();
          if (!ld.isNull() && ld.equals(ltd) && !parts.isNull()) {
            g_vm = a; g_vmFailAt = 0;
            console.log("[nodes] 扫匿名堆找到 ViewLabyrinthMap（第 " + g_vmScans + " 次，耗时 " + (Date.now() - _vmT0) + "ms）");
            return a;
          }
        } catch (e) {}
      }
    } catch (e) {}
  }
  g_vmFailAt = Date.now();          // ★记下"扫过没找到"的时刻 → 2s 内不再重扫
  console.log("[nodes] 扫匿名堆**未命中**（第 " + g_vmScans + " 次，耗时 " + (Date.now() - _vmT0) + "ms）⇒ 2s 内不再扫");
  return null;
}

// 读地图上的"可视节点面板"：走游戏自己的 PartsLabyrinthMap.visualPanelList(+0x70)，不用堆扫描。
// panelState(ePanelState)：0=SELECTED_NOW_SECTOR(当前所在) 1=NOT_SELECTED_NOW 2=SELECTED_OLD
//                         3=NOT_SELECTED_OLD 4=SELECTABLE_FUTURE_SECTOR(可前往!) 5=NOT_SELECTABLE_FUTURE
// 字段：panel.PanelData(+0x70) -> mapInfo(+0x10) -> BlockId(ObscuredInt@0x34) / BlockType(@0x40)；panelState@0x90
// ★地图节点快照的 TTL（2026-10-16 哨兵实锤 `[slow] labNodes 872~880ms`，而地图没动时每轮重读没意义）：
//   1.5s 内复用；**只在读到非空时才缓存**（空结果是"还没读到"，不该被缓存住）。
let g_nodesCache = null, g_nodesAt = 0;
const NODES_TTL_MS = 1500;
function labNodesSnapshot(diag) {
  const res = [];
  const ltd = _findLTD();
  if (!ltd) { if (diag) diag.err = "未定位 LabyrinthTempData（不在迷宫？）"; return res; }
  const vm = _findVM(ltd);
  if (!vm) { if (diag) diag.err = "未找到活跃 ViewLabyrinthMap"; return res; }
  const partsMap = vm.add(0xD0).readPointer();
  if (!ptrOk(partsMap)) { if (diag) diag.err = "PartsLabyrinthMap 为空"; return res; }
  const listObj = partsMap.add(0x70).readPointer();
  if (!ptrOk(listObj)) { if (diag) diag.err = "visualPanelList 为空"; return res; }
  const count = _listCount(listObj);
  if (diag) diag.count = count;
  if (count < 0 || count > 256) { if (diag) diag.err = "visualPanelList 长度异常=" + count; return res; }
  const rtu = findClass("RectTransformUtility");
  const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
  const cam = _uiCamera();
  if (cam.isNull() || !mW2S) { if (diag) diag.err = "无相机/换算方法"; return res; }
  let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
  for (let i = 0; i < count; i++) {
    const panel = _listItem(listObj, i);
    if (panel.isNull()) continue;
    const pd = panel.add(0x70).readPointer();
    if (!ptrOk(pd)) continue;
    const mi = pd.add(0x10).readPointer();
    if (!ptrOk(mi)) continue;
    const st0 = panel.add(0x90).readS32();
    // ★只给"用得到坐标"的面板算屏幕坐标（2026-10-17 性能）：`_screenOf` 是 ~3 次 invoke **每个面板**，
    //   而一张地图 70~80 个面板里绝大多数是"已走过/不可前往"（1/2/3/5）⇒ 全算一遍纯浪费（实测
    //   `[slow] labNodes 980~1790ms` 的一部分）。Kotlin 侧**只用** `panelState==4`（可前往）和
    //   `==0`（当前所在，日志用）这几颗的 x/y，其余状态给 null ✓（`Route.pickNode` 本来就要求 x!=null + state==4 ✓）。
    const needXY = (st0 === 0 || st0 === 4);
    let x = null, y = null;
    if (needXY) {
      const ss = _screenOf(panel, cam, mW2S);
      if (!ss) continue;
      x = Math.round(ss.x); y = Math.round(H - ss.y);
    }
    // ★2026-11-22 实测：`PartsLabyrinthPanel.currentAnimationName @0x78` 是"节点是否点亮"的权威标志。
    //   事件/遗物选择/弹窗**整个期间**可前往节点（panelState=4）的 anim 是空 ⇒ 暗、不可点；
    //   地图真正就绪后变 **`selectable_idle`** ⇒ 亮、可点。（已走=clear / 当前=current_normal_idle）
    let anim = "";
    try { const s = panel.add(0x78).readPointer(); anim = ptrOk(s) ? (_str1(s) || "") : ""; } catch (e) {}
    res.push({
      blockId: decOI(mi.add(0x34)), blockType: mi.add(0x40).readS32(),
      panelState: st0, x: x, y: y, anim: anim,
      // ★直接给"现在能不能点"：可前往 + 已点亮
      selectable: (st0 === 4 && (anim === "selectable_idle" || anim === "selectable_animation_idle")),
    });
  }
  res.sort((a, b) => a.blockId - b.blockId);
  return res;
}

const LAB_PANEL_STATE = { 0: "NOW", 1: "NOW_OFF", 2: "OLD", 3: "OLD_OFF", 4: "GO★", 5: "FUTURE_OFF" };

globalThis.labNodes = function () {
  if (!g_il2cpp) { console.log("[nd] il2cpp 未就绪"); return null; }
  const diag = {};
  const ns = labNodesSnapshot(diag);
  console.log("[nd] ViewId=" + getViewId() + "（264=迷宫地图）"
    + "  visualPanelList 长度=" + (diag.count == null ? "?" : diag.count)
    + "  输出=" + ns.length + (diag.err ? "  错误=" + diag.err : ""));
  for (const n of ns) {
    console.log("[nd]   B" + n.blockId + " " + (BLOCK_TYPE[n.blockType] || ("?" + n.blockType))
      + " 状态=" + (LAB_PANEL_STATE[n.panelState] || ("?" + n.panelState)) + "  点它=(" + n.x + "," + n.y + ")");
  }
  return ns;
};

// ★★通用弹窗按钮"学一次、以后直达"（2026-10-17，用户："通用弹窗「确认」(OneButtonWhite…) 这个也许能学"）──
//   为什么要学：`DialogArea` 子树遍历在小弹窗上几十 ms、在**大弹窗**（`DialogCommonFullSize`/`PartyEdit`）
//   实测 ≈900ms/轮；而 `DialogCommon*` 这类"结果/确认页"**不在 Kotlin 的 ownPage 节流名单里** ⇒ 每轮
//   (100ms) 都查一次 ⇒ 弹窗停留 2s 要遍历十几次，而且"点确认"被卡在遍历返回之后（= 点得慢的成因之一）。
//   学什么：按钮的**索引路径**（`DialogArea → … → OneButtonWhite`，每级记「名字 + GetSiblingIndex」）。
//     · 不记坐标：坐标随分辨率/布局变；
//     · 不记组件指针：对话框每次是 `(Clone)`，关掉后旧指针多半已销毁；
//     · 记索引路径：每次重新 descend，**逐级校验名字**（任一级不符立即放弃 ⇒ 回退遍历）。
//   ⇒ 命中成本 = 每级 2 次调用（`GetChild` + `get_name`），一条链 3~5 级 ≈ 十几次调用
//     （对比遍历几百个节点、上千次调用）。语义与现在**完全等价**：仍要求节点名逐级一致
//     （= 白名单那套"认得出才点"），不会出现"同一位置换了颗「取消」"的误点。
var g_dlgLearn = [];                 // [{key, dlg, name, chain:[{n,i}]}] —— 会话内有效，重挂脚本即清空
const DLG_LEARN_MAX = 8;             // 最多记几条（每种弹窗的按钮集各一条）
// ★是否**使用**学习结果（false = 只记不用，见 _dlgTryLearned 开头的事故说明）
const DLG_LEARN_USE = false;

function _dlgNorm(s) { return String(s || "").replace(/\(Clone\)$/, ""); }

// 从节点往上攒"索引路径"（到 rootTr 为止，不含 rootTr）。返回 null = 信息不全（放弃学习）。
function _trChain(tr, rootTr) {
  const chain = [];
  try {
    let cur = tr;
    for (let i = 0; i < 16; i++) {
      if (!ptrOk(cur)) return null;
      if (rootTr && ptrOk(rootTr) && String(cur) === String(rootTr)) break;
      let idx = -1, nm = "";
      try { const r = _inv(cur, "GetSiblingIndex"); idx = r.isNull() ? -1 : r.add(0x10).readS32(); } catch (e) {}
      try { nm = _str(_inv(_inv(cur, "get_gameObject"), "get_name")); } catch (e) {}
      if (idx < 0 || !nm || nm === "?" || nm === "null") return null;
      chain.unshift({ n: nm, i: idx });
      cur = _inv(cur, "get_parent");
    }
  } catch (e) { return null; }
  return chain.length ? chain : null;
}

// 按学到的路径从 rootTr 逐级 descend，**每级校验名字 + active**；任一不符 ⇒ null（调用方回退遍历，绝不硬点）
// ★active 校验是 2026-10-17 事故后补的：Unity 里**隐藏（inactive）节点照样有 transform、照样能算出
//   "屏内坐标"** ⇒ 只校验名字会拿到"幽灵按钮"（那次连点 40+ 次 (960,666) 就是这么来的）。
function _trByChain(rootTr, chain) {
  let cur = rootTr;
  // ★第 1 级按**名字**在子节点里找（2026-10-20）：DialogArea 下多个弹窗实例的**堆叠顺序会变**
  //   （16480 09:48:20 实测 Small/Big/Middle 三条链同时失效 → 全部重学 3s 级），按索引 descend
  //   顺序一变就整批作废；第 1 级改为按名字定位后不受顺序影响。第 2 级起结构稳定，仍按 {n,i}。
  let start = 0;
  try {
    const c0 = chain[0];
    if (c0) {
      let n = -1;
      try { n = _inv(cur, "get_childCount").add(0x10).readS32(); } catch (e) {}
      for (let i = 0; i < (n > 0 ? n : 0); i++) {
        const ch = _inv1i(cur, "GetChild", i);
        if (ch.isNull()) continue;
        const go2 = _inv(ch, "get_gameObject");
        if (!ptrOk(go2)) continue;
        if (_str(_inv(go2, "get_name")) === c0.n) {
          if (_goActive(go2) !== true) return null;      // 名字对上但隐藏 → 幽灵，回退遍历
          cur = ch; start = 1; break;
        }
      }
      if (start === 0) return null;                      // 第 1 级名字都找不到 → 失效
    }
  } catch (e) { return null; }
  try {
    for (let i = start; i < chain.length; i++) {
      if (!ptrOk(cur)) return null;
      const ch = _inv1i(cur, "GetChild", chain[i].i);
      if (ch.isNull()) return null;
      const go2 = _inv(ch, "get_gameObject");
      if (!ptrOk(go2)) return null;
      if (_str(_inv(go2, "get_name")) !== chain[i].n) return null;
      if (_goActive(go2) !== true) return null;      // ★隐藏节点不算
      cur = ch;
    }
    return ptrOk(cur) ? cur : null;
  } catch (e) { return null; }
}

function _dlgLearnPut(dlg, name, chain) {
  try {
    const key = _dlgNorm(dlg) + "|" + chain.map(function (c) { return c.n + "#" + c.i; }).join("/");
    for (let i = 0; i < g_dlgLearn.length; i++) if (g_dlgLearn[i].key === key) return false;
    g_dlgLearn.unshift({ key: key, dlg: dlg, name: name, chain: chain });
    while (g_dlgLearn.length > DLG_LEARN_MAX) g_dlgLearn.pop();
    return true;
  } catch (e) { return false; }
}

// 试"学到的路径"：命中 ⇒ 直接给坐标（零遍历）；否则 null ⇒ 回退遍历
function _dlgTryLearned(topCls, use) {
  try {
    // ★★使用条件（2026-10-17 事故后收紧，2026-10-20 重开）：
    //   首版只校验了"名字路径"，没校验"节点此刻 active/到底是不是当前那张对话框上的节点"，
    //   于是 `Navigator.dialogConfirmButton()` 那条**不带 topCls** 的 `dialog()` 调用也走了学习
    //   路径，拿到一颗**同名幽灵节点** ⇒ 无限点 (960,666)。
    //   ⇒ 现在 [use] 由调用方传：**只有带 topCls 的调用才允许 true**；且逐级校验 active
    //     （_trByChain）与顶框类名匹配都在。事故两条根因分别被这两条堵死。
    if (!use) return null;
    if (!g_dlgLearn.length) return null;
    const top = _dlgNorm(topCls);
    if (!top) return null;                       // ★不带 topCls（如 Navigator 那条）一律不用学习结果
    const rootTr = _dialogAreaTr();
    if (!rootTr) return null;
    let env = null, group = null, groupKey = null;
    for (let i = 0; i < g_dlgLearn.length; i++) {
      const e = g_dlgLearn[i];
      if (top && _dlgNorm(e.dlg) !== top) continue;          // 顶框类名对不上 ⇒ 不是这类弹窗
      const tr = _trByChain(rootTr, e.chain);
      if (!tr) continue;
      // 只取"同一个对话框节点"那组（同一弹窗的多颗按钮一起返回，语义与遍历一致）
      const gk = _dlgNorm(e.chain[0].n) + "#" + e.chain[0].i;
      if (groupKey === null) { groupKey = gk; group = []; }
      if (gk !== groupKey) continue;
      if (!env) { env = _camEnv(); if (!env) return null; }
      const p = _ndXY({ tr: tr }, env);
      if (!p || !p.onscreen) continue;
      group.push({ name: e.name, x: p.x, y: p.y });
      if (group.length >= 4) break;
    }
    if (!group || !group.length) return null;
    group.sort(function (a, b) { return a.x - b.x; });
    return { open: true, buttons: group, darkFilters: 0, learned: true };
  } catch (e) { return null; }
}

// 弹窗检测：列出当前"屏内+激活"的通用对话框按钮（One/Two/ThreeButton*）及暗色遮罩数量。
// 用途：NONE 状态下若有弹窗，必须先关掉再前进；单按钮直接点，多按钮由调用方按名单挑"确定"。
// ★小 TTL 缓存（2026-10-12 性能修复）：DialogArea 子树遍历也不便宜（编组页那种 ~900ms/轮）。
//   180ms 内的重复询问直接复用 —— 点完按钮后 Python 会 sleep 0.7s 再读，不会拿"点之前"的旧状态。
// ★`topCls` 可选（2026-10-17）：调用方把 `pageTop` 传进来，学习路径会额外比对"顶框类名"。
var g_dlgSnapCache = null, g_dlgSnapAt = 0;
const DLG_SNAP_TTL_MS = 180;
function dialogButtonsSnapshot(topCls, knownChains) {
  const _now = Date.now();
  // ★学习/使用总开关（2026-10-20）：**只有带 topCls 的调用**才允许（2026-10-17 事故保险，
  //   见 _dlgTryLearned 注释）。回喂的持久化链也走这里（Kotlin 从 LabBtnStore 传进来）。
  const canLearn = !!topCls;
  if (canLearn && knownChains && knownChains.length != null) {
    for (let i = 0; i < knownChains.length; i++) {
      const it = knownChains[i];
      if (!it) continue;
      const chain = [];
      const ca = it.chain || [];
      for (let j = 0; j < ca.length; j++) chain.push({ n: ca[j].n, i: ca[j].i });
      if (chain.length) _dlgLearnPut(it.dlg || _dlgNorm(topCls), it.name, chain);
    }
  }
  if (g_dlgSnapCache && (_now - g_dlgSnapAt) < DLG_SNAP_TTL_MS) return g_dlgSnapCache;
  // ① 先试"学到的索引路径"（零遍历，见本节开头）
  const learned = _dlgTryLearned(topCls, canLearn);
  if (learned) { g_dlgSnapCache = learned; g_dlgSnapAt = _now; return learned; }
  // ② 回退：DialogArea 子树遍历（顺手把遇到的按钮路径学下来）
  const buttons = []; let darks = 0;
  const reBtn = /^(One|Two|Three)Button(Left|Right|Center|White|Blue)?$/;
  const reDark = /^PartsDialogDarkFilter/;
  let env = null;
  const freshLearned = [];                 // ★本次遍历新学到的链 → 回传 Kotlin 落盘
  try {
    // ★只走 DialogArea 子树（几十个节点），不再全树遍历（661 节点 ≈ 1.8s）：
    //   可点的通用按钮（One/Two/ThreeButton*）只存在于对话框里，没必要扫整棵树。
    //   万一 DialogArea 定位不到（不在迷宫/异常），退回原来的全树遍历（语义不变）。
    const rootTr = _dialogAreaTr();
    const useRoot = rootTr || null;
    const cb = function (nd) {
      if (nd.active !== true) return;
      if (reDark.test(nd.name)) { darks++; return; }   // 遮罩只要计数，不用算坐标
      if (!reBtn.test(nd.name)) return;
      if (!env) { env = _camEnv(); if (!env) return; }
      const p = _ndXY(nd, env);
      if (p && p.onscreen) buttons.push({ name: nd.name, x: p.x, y: p.y });
      // ★学习：记下这颗按钮的"索引路径"（下次同类弹窗直接 descend，不再遍历）
      //   ⚠只在带 topCls 的调用才记（canLearn）——回传给 Kotlin 落盘后跨局回喂。
      if (canLearn && useRoot) {
        const ch2 = _trChain(nd.tr, useRoot);
        if (ch2 && ch2.length) {
          // ★_dlgLearnPut 返回是否**真的新增**（2026-10-20 修：之前用"数组长度/顶部名字"判断，
          //   已存在的条目被误判成新学 ⇒ "已学成落盘"每轮重复刷，16480 11:04 局 Middle 刷了 18 次）
          if (_dlgLearnPut(ch2[0].n, nd.name, ch2)) {
            freshLearned.push({ dlg: ch2[0].n, name: nd.name, chain: ch2 });
          }
        }
      }
    };
    if (useRoot) _rawWalk(cb, false, useRoot);
    else { for (const nd of _walkNodes()) cb(nd); }     // 退回：复用 find/findList 的共享遍历
  } catch (e) {}
  buttons.sort((a, b) => a.x - b.x);
  g_dlgSnapCache = {
    open: buttons.length > 0, buttons: buttons, darkFilters: darks, learned: false,
    learnedList: canLearn ? freshLearned : [],
  };
  g_dlgSnapAt = _now;
  return g_dlgSnapCache;
}

globalThis.dialogBtns = function () {
  if (!g_il2cpp) { console.log("[dlg] il2cpp 未就绪"); return null; }
  const r = dialogButtonsSnapshot();
  console.log("[dlg] 通用对话框按钮数=" + r.buttons.length + "  暗色遮罩=" + r.darkFilters);
  for (const b of r.buttons) console.log("[dlg]   " + b.name + "  (" + b.x + "," + b.y + ")");
  return r;
};

// EVENT_CHOICE：读 DialogLabyrinthEvent 的选项卡。
// eventId@0x170  currentSelection@0x174  partsEventView@0x140
//   PartsLabyrinthSelectionEventView.eventSelectionPartsList@0x30 = List<PartsSelectionEventInfo>（有序）
//     PartsSelectionEventInfo: commentLabel@0x48 resultLabel@0x50 selectButton(CustomUIButton)@0x80
// 实例缓存校验：这个地址现在还"像个活的"事件对话框吗（eventId>0 且候选表长度合法）
function _evPickValid(d) {
  try {
    if (d.add(0x170).readS32() <= 0) return false;
    const view = d.add(0x140).readPointer();
    if (!ptrOk(view)) return false;
    const list = view.add(0x30).readPointer();
    if (!ptrOk(list)) return false;
    const n = _listCount(list);
    return (n > 0 && n <= 8);
  } catch (e) { return false; }
}

// ★★2026-11-20：事件页**直调**（按组件指针触发 onClick，不投坐标）
//   卡片按钮 = PartsSelectionEventInfo.selectButton @0x80
//   跳过按钮 = DialogLabyrinthEvent.dramaSkipButton @0x160
//   为什么按指针而不是按 UI 路径：3 个槽位只有 2 张卡（空槽 activeSelf 仍 true），
//   且卡片是从屏下**滑入**的（坐标在 571~1193 之间抖）⇒ 坐标/索引链都不可靠。

/** 找到"活的" DialogLabyrinthEvent 实例（DialogArea 优先，与 labEventSnapshot 同一套判据）。
 *  needList=true 时还要求卡片列表长度合法（选项卡直调用）；
 *  needList=false 只要求 eventId>0（**跳过按钮**用 —— 演出页卡片列表可能是空的）。 */
function _evFindLive(needList) {
  try {
    const k = findClass("DialogLabyrinthEvent");
    if (!k || k.isNull()) return null;
    const hit = _instCacheGet("labEvent", "DialogLabyrinthEvent", _evPickValid);
    let cand = [];
    if (hit) cand = [hit];
    const cd = _compInDialogs(k);
    if (ptrOk(cd) && (!hit || String(cd) !== String(hit))) cand.push(cd);
    for (const d of cand) {
      try {
        const eid = d.add(0x170).readS32();
        if (eid <= 0) continue;
        if (!needList) return { d: d, eid: eid, list: null, n: 0 };
        const view = d.add(0x140).readPointer();
        if (!ptrOk(view)) continue;
        const list = view.add(0x30).readPointer();
        if (!ptrOk(list)) continue;
        const n = _listCount(list);
        if (n <= 0 || n > 8) continue;
        return { d: d, eid: eid, list: list, n: n };
      } catch (e) {}
    }
    return null;
  } catch (e) { return null; }
}

/** 组件级触发：isEnabled 检查 → onClick → EventDelegate.Execute（与 _pathBtnNow 尾段同款）。 */
function _btnCompPressNow(comp, probe) {
  const out = { ok: false, probe: !!probe, enabled: null, collider: null, cnt: null, via: null, ex: null, err: null };
  if (!ptrOk(comp)) { out.err = "按钮组件为空"; return out; }
  // ★2026-12-04：与 _pressCompNow 同一套同源判据（这里先只回传，不拦 —— 事件页现由"全部真卡入屏"挡）
  const g = _btnGate(comp);
  out.enabled = g.enabled; out.collider = g.collider;
  const fl = _onClickOf(comp);
  if (fl.err) { out.err = fl.err; return out; }
  if (!fl.list || fl.list.isNull()) { out.err = "onClick 列表为 null"; return out; }
  out.cnt = _listCount(fl.list);
  if (probe) { out.ok = out.cnt > 0; return out; }
  const em = _edExecOf();
  if (!em) { out.err = "没找到 EventDelegate.Execute"; return out; }
  const pa = Memory.alloc(8); pa.writePointer(fl.list);
  const ex = Memory.alloc(8); ex.writePointer(ptr(0));
  g_il2cpp.runtime_invoke(em, ptr(0), pa, ex);
  const exv = ex.readPointer();
  out.ex = String(exv);
  out.via = "EventDelegate.Execute";
  out.ok = exv.isNull();
  if (!out.ok) out.err = "EventDelegate.Execute 抛异常";
  return out;
}

/** 事件选项卡直调。i = 卡片下标（0 起）。屏外一律拒绝（与 cs113 结论一致：屏外直调会把卡片卡在动画里）。 */
function _evPressNow(i, probe) {
  const out = { ok: false, probe: !!probe, i: i, eventId: null, x: null, y: null, offscreen: false, err: null };
  try {
    const f = _evFindLive(true);
    if (!f) { out.err = "没找到活的 DialogLabyrinthEvent"; return out; }
    out.eventId = f.eid;
    // ★★cs126（2026-11-22 实测卡死修复，用户定口径）：闸门 = **全部"真卡"的按钮都在屏内**
    //   （同战后选人"等齐再选"）。背景：22:44 卡片刚入屏 200ms 就直调，游戏收了选择
    //   （eventResultId 都回来了）但对话框状态机被打断（isExecChoiceAnimation 卡死 1、
    //   currentSelection 停 0）⇒ 效果演出不自动结束、dramaSkipButton Execute 连抛异常，
    //   EVENT_EFFECT 卡死 60s+。事件卡是依次滑入的，"全部真卡入屏"意味着最后一张也进来了，
    //   比等 isExecChoiceAnimation 归零更早一步、又比"单卡入屏就点"稳。
    //   "真卡" = selectButton 有效且 commentLabel 有文案（3 槽 2 卡的空槽文案是空、永远不入屏，排除）。
    //   isExecChoiceAnimation(+0x198) 降级为诊断字段照读不拦 —— 若"全部入屏后点"再出卡死，
    //   看 out.execAnim 就知道是不是还要加"停稳"判据。
    const env = _camEnv();
    if (!env) { out.err = "取不到相机环境"; return out; }
    try { out.execAnim = f.d.add(0x198).readU8() !== 0; } catch (e) { out.execAnim = null; }
    let missing = null;
    for (let li = 0; li < f.n; li++) {
      const it2 = _listItem(f.list, li);
      if (!ptrOk(it2)) continue;
      const b2 = it2.add(0x80).readPointer();
      if (!ptrOk(b2)) continue;
      const cl2 = it2.add(0x48).readPointer();
      const txt = ptrOk(cl2) ? (_str1(_inv(cl2, "get_text")) || "") : "";
      if (!txt) continue;                                    // 空槽（无文案）不算
      const ss2 = _screenOf(b2, env.cam, env.mW2S);
      if (!ss2) { missing = "卡" + (li + 1) + " 算不出坐标"; continue; }
      const x2 = Math.round(ss2.x), y2 = Math.round(env.H - ss2.y);
      if (x2 < 0 || y2 < 0 || x2 > env.W || y2 > env.H) {
        missing = "卡" + (li + 1) + " 在 (" + x2 + "," + y2 + ")";
      }
    }
    if (missing) { out.offscreen = true; out.err = "还有卡片没入屏（" + missing + "）→ 等齐再选"; return out; }
    const it = _listItem(f.list, i);
    if (!ptrOk(it)) { out.err = "卡片 " + i + " 不存在（共 " + f.n + "）"; return out; }
    const comp = it.add(0x80).readPointer();
    if (!ptrOk(comp)) { out.err = "卡片 " + i + " 没有 selectButton"; return out; }
    const ss = _screenOf(comp, env.cam, env.mW2S);
    if (!ss) { out.err = "算不出屏幕坐标"; return out; }
    out.x = Math.round(ss.x); out.y = Math.round(env.H - ss.y);
    const r = _btnCompPressNow(comp, probe);
    out.ok = r.ok; out.err = r.err; out.ex = r.ex; out.via = r.via; out.cnt = r.cnt; out.enabled = r.enabled;
  } catch (e) { out.err = String(e); }
  return out;
}

/** 事件演出「跳过」直调（字段直取，不再文本搜索 —— 那会命中屏幕正中的容器）。 */
function _evSkipNow(probe) {
  const out = { ok: false, probe: !!probe, x: null, y: null, offscreen: false, err: null };
  try {
    // ★needList=false：演出页卡片列表可能是空的，但跳过按钮照样能用
    const f = _evFindLive(false);
    if (!f) { out.err = "没找到活的 DialogLabyrinthEvent"; return out; }
    // ★cs126（2026-11-22）：演出未就绪（`eventSpineDrama(+0x120)` 空）时不投 ——
    //   对半初始化的演出按跳过，游戏自己的 onSkipButton 会抛异常（实测 Execute 抛 2 次），
    //   还有把演出协程打进一步卡死的风险 ⇒ 只等。真坏死由 app 的「同一现场」看门狗兜底报。
    const drama = f.d.add(0x120).readPointer();
    if (!ptrOk(drama)) { out.err = "演出未就绪（eventSpineDrama 为空）→ 等下一轮"; return out; }
    const comp = f.d.add(0x160).readPointer();          // dramaSkipButton
    if (!ptrOk(comp)) { out.err = "dramaSkipButton 为空"; return out; }
    const env = _camEnv();
    if (!env) { out.err = "取不到相机环境"; return out; }
    const ss2 = _screenOf(comp, env.cam, env.mW2S);
    if (!ss2) { out.err = "算不出屏幕坐标"; return out; }
    out.x = Math.round(ss2.x); out.y = Math.round(env.H - ss2.y);
    if (out.x < 0 || out.y < 0 || out.x > env.W || out.y > env.H) {
      out.offscreen = true; out.err = "跳过按钮在屏外（" + out.x + "," + out.y + "）"; return out;
    }
    const r = _btnCompPressNow(comp, probe);
    out.ok = r.ok; out.err = r.err; out.ex = r.ex; out.via = r.via; out.cnt = r.cnt; out.enabled = r.enabled;
  } catch (e) { out.err = String(e); }
  return out;
}

function labEventSnapshot(diag) {
  const res = { eventId: null, currentSelection: null, cards: [] };
  const k = findClass("DialogLabyrinthEvent");
  if (!k || k.isNull()) { if (diag) diag.err = "未找到 DialogLabyrinthEvent 类"; return res; }
  if (diag) diag.cls = String(k);
  const rtu = findClass("RectTransformUtility");
  const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
  const cam = _uiCamera();
  if (cam.isNull() || !mW2S) { if (diag) diag.err = "无相机/换算方法"; return res; }
  let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
  // 不依赖 activeInHierarchy（对 MonoBehaviour 不可靠）：
  // 判据 = eventId>0（只有 Setup 过的才是活的）+ partsEventView.eventSelectionPartsList 长度合法
  const _hitEv = diag ? null : _instCacheGet("labEvent", "DialogLabyrinthEvent", _evPickValid);
  // ★★先走 DialogArea（2026-10-17，同商店/选择页那套）：事件对话框**就在 DialogArea 里**
  //   （`pageTop` 就是 `DialogLabyrinthEvent`）⇒ 一条 `GetComponentInChildren` 几十 ms ✓；
  //   而原来第一条路是 `_scanKlass(k, 256)` = **全堆按类名扫描**（实测 2~3s ✗，事件页每 8s 就来一个）
  //   ⇒ 那正是把并发便宜调用（`viewId`/`gameTick`）挤超时的重活之一。
  //   扫堆降级为**兜底**：DialogArea 拿到的不是活实例（`eventId<=0`）时才扫。
  let insts = _hitEv ? [_hitEv] : null;
  let _fromArea = false;
  if (!insts) {
    const cd = _compInDialogs(k);
    if (ptrOk(cd)) { insts = [cd]; _fromArea = true; }
  }
  if (diag) { diag.scanned = insts ? insts.length : 0; diag.cached = !!_hitEv; diag.inited = 0; diag.cands = 0; }
  const _collect = function (list0, cds) {
    for (const d of list0) {
      try {
        const eid = d.add(0x170).readS32();
        if (eid <= 0) continue;
        if (diag) diag.inited++;
        const view = d.add(0x140).readPointer();
        if (!ptrOk(view)) continue;
        const list = view.add(0x30).readPointer();
        if (!ptrOk(list)) continue;
        const n = _listCount(list);
        if (n <= 0 || n > 8) continue;
        cds.push({ d: d, eid: eid, list: list, n: n });
      } catch (e) {}
    }
  };
  const cands = [];
  if (insts) _collect(insts, cands);
  if (!cands.length && _fromArea && _scanGate("event")) {   // ★DialogArea 那份不是活实例 ⇒ 才扫堆（兜底，受闸门约束）
    // ★同 [_scanGate]（2026-10-17）：事件对话框刚弹出时 `eventId<=0` 是**正常**（还没 Setup），
    //   此处原来立刻全堆扫描（2~3s ✗）⇒ 现在等够 10s 才扫一次。
    if (diag) diag.scanFallback = true;
    _collect(_scanKlass(k, 256), cands);
  }
  if (cands.length) _scanGateHit("event");
  if (diag) diag.cands = cands.length;
  if (_hitEv && !cands.length) _instCacheDel("labEvent");    // 缓存实例已失效 → 下轮重扫
  if (!cands.length) return res;
  // 优先与 LabyrinthStatus.eventId 对齐，其次取第一个
  let want = null;
  try {
    const ltd = _findLTD();
    if (ltd) { const st = ltd.add(0xE8).readPointer(); if (ptrOk(st)) want = decOI(st.add(0x34)); }
  } catch (e) {}
  const pickd = cands.find(c => c.eid === want) || cands[0];
  if (!_hitEv) _instCachePut("labEvent", pickd.d);           // 首次扫描选出 → 记下来给后续轮次
  res.eventId = pickd.eid;
  res.currentSelection = pickd.d.add(0x174).readS32();
  for (let i = 0; i < pickd.n && i < 3; i++) {
    const it = _listItem(pickd.list, i);
    if (!ptrOk(it)) continue;
    let bx = null, by = null;
    try {
      const btn = it.add(0x80).readPointer();                 // selectButton(CustomUIButton)
      if (ptrOk(btn)) { const ss = _screenOf(btn, cam, mW2S); if (ss) { bx = Math.round(ss.x); by = Math.round(H - ss.y); } }
    } catch (e) {}
    const cl = it.add(0x48).readPointer();                    // commentLabel
    const rl = it.add(0x50).readPointer();                    // resultLabel
    res.cards.push({
      i: i, btnX: bx, btnY: by,
      comment: ptrOk(cl) ? _str1(_inv(cl, "get_text")) : "",
      result: ptrOk(rl) ? _str1(_inv(rl, "get_text")) : "",
    });
  }
  return res;
}

globalThis.labEvent = function () {
  if (!g_il2cpp) { console.log("[ev] il2cpp 未就绪"); return null; }
  const diag = {};
  const r = labEventSnapshot(diag);
  console.log("[ev] ViewId=" + getViewId() + "  类=" + (diag.cls || "?")
    + "  扫描实例=" + (diag.scanned == null ? "?" : diag.scanned)
    + "  eventId>0 的=" + (diag.inited == null ? "?" : diag.inited)
    + "  有效候选=" + (diag.cands == null ? "?" : diag.cands)
    + (diag.err ? "  错误=" + diag.err : ""));
  console.log("[ev] eventId=" + r.eventId + " currentSelection=" + r.currentSelection + " 选项卡数=" + r.cards.length);
  for (const c of r.cards) {
    console.log("[ev]   #" + (c.i + 1) + " 点它=(" + c.btnX + "," + c.btnY + ")  comment=\"" + c.comment + "\"  result=\"" + c.result + "\"");
  }
  return r;
};

const BtnishRe = /btn|button|close|cancel|confirm|decide|select|choice|tab|关|确|取消|按/i;
function _goActive(gobj) { try { const r = _inv(gobj, "get_activeInHierarchy"); if (r.isNull()) return null; return r.add(0x10).readU8() !== 0; } catch (e) { return null; } }
globalThis.findAll = function (filter, onlyVisible) {
  if (!g_il2cpp) { console.log("[all] il2cpp 未就绪"); return; }
  const vm = _viewManagerInst();
  if (vm.isNull()) { console.log("[all] 未取到 ViewManager"); return; }
  const cv = vm.add(0x110).readPointer();
  if (cv.isNull()) { console.log("[all] currentView 为空"); return; }
  let re = null;
  if (filter) { try { re = new RegExp(String(filter), "i"); } catch (e) { console.log("[all] 正则无效: " + e); return; } }
  runOnGameThread(function () {
    try {
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      const cam = _uiCamera();
      if (cam.isNull() || !mW2S) { console.log("[all] 无相机/换算方法"); return; }
      let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
      let tr = _inv(cv, "get_transform");
      let p = _inv(tr, "get_parent"); let up = 0;
      while (!p.isNull() && up < 8) { tr = p; p = _inv(tr, "get_parent"); up++; }
      let W = Math.round(H * 16 / 9); try { const pw = _inv(cam, "get_pixelWidth"); if (!pw.isNull()) W = pw.add(0x10).readS32(); } catch (e) {}
      const st = [{ t: tr, d: 0 }]; let n = 0, shown = 0, vis = 0; const out = [];
      while (st.length && n < 12000) {
        const it = st.pop(); const t = it.t; const d = it.d; n++;
        let cc = 0; try { const r = _inv(t, "get_childCount"); cc = r.isNull() ? 0 : r.add(0x10).readS32(); } catch (e) {}
        const kids = []; for (let i = 0; i < cc; i++) { const ch = _inv1i(t, "GetChild", i); if (!ch.isNull()) kids.push(ch); }
        for (let i = kids.length - 1; i >= 0; i--) st.push({ t: kids[i], d: d + 1 });   // 逆序入栈 → 先序 DFS，缩进即真实层级
        const gobj = _inv(t, "get_gameObject");
        if (gobj.isNull()) continue;
        const nm = _str(_inv(gobj, "get_name"));
        const act = _goActive(gobj);
        const ss = _screenOf(t, cam, mW2S);
        const ay = ss ? Math.round(H - ss.y) : null;
        const onscr = ss ? (ss.x >= 0 && ss.x <= W && ay >= 0 && ay <= H) : false;
        if (act === true && onscr) vis++;
        if (re && !re.test(nm)) continue;
        if (onlyVisible && (act !== true || !onscr)) continue;
        let flags = "";
        if (act === false) flags += " [inactive]";
        if (ss && !onscr) flags += " [offscreen]";
        out.push("  ".repeat(Math.min(d, 7)) + (BtnishRe.test(nm) ? "★" : " ") + nm + (ss ? "  (" + Math.round(ss.x) + "," + Math.round(ss.y) + ") [androidY=" + ay + "]" : "") + flags);
        shown++;
      }
      console.log("[all] 屏幕 " + W + "x" + H + "；顶层向上 " + up + " 层；遍历 " + n + " 节点；屏内且激活=" + vis + "；输出 " + shown + " 行（★=名字像按钮）");
      for (const l of out) console.log("[all] " + l);
    } catch (e) { console.log("[all] 错误: " + e); }
  });
};

// 只列"屏内 + 激活 + 名字像按钮"的节点 —— 找弹窗按钮首选。
// findBtn() 用默认正则；findBtn("right|close") 可自定义（正则，忽略大小写）。
globalThis.findBtn = function (filter) {
  const re = filter ? String(filter) : "btn|button|close|cancel|confirm|decide|select|choice|tab|关|确|取消|按";
  console.log("[btn] 正则: " + re + "（仅屏内+激活）");
  return findAll(re, true);
};

// 按 android 坐标反查：列出屏幕位置落在 (ax,ay) 半径 r 内的所有节点名。
// 用法：截图上量到"关闭"按钮大致在 (960, 900) → findAt(960, 900) 就能知道那是什么节点。
globalThis.findAt = function (ax, ay, r) {
  if (!g_il2cpp) { console.log("[at] il2cpp 未就绪"); return; }
  const vm = _viewManagerInst();
  if (vm.isNull()) { console.log("[at] 未取到 ViewManager"); return; }
  const cv = vm.add(0x110).readPointer();
  if (cv.isNull()) { console.log("[at] currentView 为空"); return; }
  const R = (r == null) ? 60 : r;
  runOnGameThread(function () {
    try {
      const rtu = findClass("RectTransformUtility");
      const mW2S = (rtu && !rtu.isNull()) ? _mInfo(rtu, "WorldToScreenPoint") : null;
      const cam = _uiCamera();
      if (cam.isNull() || !mW2S) { console.log("[at] 无相机/换算方法"); return; }
      let H = 1080; try { const ph = _inv(cam, "get_pixelHeight"); if (!ph.isNull()) H = ph.add(0x10).readS32(); } catch (e) {}
      const ux = ax, uy = H - ay;   // androidY = H - unityY
      let tr = _inv(cv, "get_transform");
      let p = _inv(tr, "get_parent"); let up = 0;
      while (!p.isNull() && up < 8) { tr = p; p = _inv(tr, "get_parent"); up++; }
      const q = [tr]; let n = 0, hits = 0;
      while (q.length && n < 12000) {
        const t = q.shift(); n++;
        let cc = 0; try { const rr = _inv(t, "get_childCount"); cc = rr.isNull() ? 0 : rr.add(0x10).readS32(); } catch (e) {}
        for (let i = 0; i < cc; i++) { const ch = _inv1i(t, "GetChild", i); if (!ch.isNull()) q.push(ch); }
        const gobj = _inv(t, "get_gameObject");
        if (gobj.isNull()) continue;
        const ss = _screenOf(t, cam, mW2S);
        if (!ss) continue;
        if (Math.abs(ss.x - ux) <= R && Math.abs(ss.y - uy) <= R) {
          const nm = _str(_inv(gobj, "get_name"));
          console.log("[at] ★ " + nm + "  (" + Math.round(ss.x) + "," + Math.round(ss.y) + ") [androidY=" + Math.round(H - ss.y) + "]  Δ=(" + Math.round(ss.x - ux) + "," + Math.round(H - ss.y - ay) + ")");
          hits++;
        }
      }
      console.log("[at] 目标 android(" + ax + "," + ay + ") 半径 " + R + " → 命中 " + hits + " / 遍历 " + n);
    } catch (e) { console.log("[at] 错误: " + e); }
  });
};

// 从 currentView 的 transform 向上走到最顶层 UI 根，再全量遍历（用于找底部导航栏等持久元素）
globalThis.rootInfo = function () {
  if (!g_il2cpp) { console.log("[view] il2cpp 未就绪"); return; }
  const vm = _viewManagerInst();
  if (vm.isNull()) { console.log("[view] 未取到 ViewManager"); return; }
  const cv = vm.add(0x110).readPointer();
  if (cv.isNull()) { console.log("[view] currentView 为空"); return; }
  runOnGameThread(function () {
    try {
      let tr = _inv(cv, "get_transform");
      if (tr.isNull()) { console.log("[view] 无 transform"); return; }
      let p = _inv(tr, "get_parent"); let up = 0;
      while (!p.isNull() && up < 8) { tr = p; p = _inv(tr, "get_parent"); up++; }
      console.log("[view] 顶层根向上 " + up + " 层");
      _dumpNodes(tr, "[root]");
    } catch (e) { console.log("[view] 错误: " + e); }
  });
};

// ══════════════════════════════════════════════════════════════════════════════
// ★RPC 耗时哨兵（2026-10-16 用户："我们从 frida 获取数据的操作，本身就有影响游戏的风险？"）
//   —— **是**。我们的读操作不是"旁观"：每个 RPC 都在**游戏主线程**上同步执行 il2cpp 调用
//   （`runtime_invoke`/`object_get_class`/UTF-16 解码…），我们慢 = 游戏卡；占太久还会让上层
//   "读帧数/读页面号"超时 ⇒ 被误判成 agent 掉线 ⇒ 自愈逻辑可能把游戏杀掉。
//   所以"谁慢"必须**立刻可见**：给每个导出的 RPC 套一层计时，超过 [SLOW_RPC_MS] 就在 logcat
//   打一行 `[slow] <名字> <耗时>ms`，参数原样透传、异常原样抛出（行为不变，只多一行日志）。
(function () {
  const SLOW_RPC_MS = 500;
  let n = 0;
  for (const k of Object.keys(rpc.exports)) {
    const f = rpc.exports[k];
    if (typeof f !== "function") continue;
    rpc.exports[k] = function () {
      const t0 = Date.now();
      try { return f.apply(null, arguments); }
      finally {
        const d = Date.now() - t0;
        if (d >= SLOW_RPC_MS) console.log("[slow] " + k + " " + d + "ms");
      }
    };
    n++;
  }
  console.log("[slow] 耗时哨兵已装：监控 " + n + " 个 RPC，阈值 " + SLOW_RPC_MS + "ms");
})();

  // ★cs183（2026-12-07，issue IL146I「一直卡在宝箱结算画面」）：
//   5 层 Boss 结算后会出现「宝箱开封结果」页：顶框 `DialogCommonFullSize`，但里面那颗「关闭」
//   既不在 `DialogArea` 的节点名白名单里、`findTextIn` 也常读不到 ⇒ 旧逻辑一直不点，
//   最后 findTextIn 占死单通道 ⇒ 判掉线 ⇒ 反复重注入 ⇒ 本局作废。
//   按 dump.cs 的字段直取（零遍历）：
//     零件 = DialogCommonFullSize(DialogCommonAbstract).partsDialog @0x120
//     按钮 = PartsDialogLabyrinthTreasureBoxResult.closeButton @0xA8 (CustomUIButton)
//     状态 = isSkip @0xB0 / isGetRareItem @0xB1 / isExecutedCloseAction @0xB2
//   closeButton 是**延迟显示**的（skipDispCloseButtonDelay / 稀有件更长）⇒ 没 active 就报 found=true、
//   pressed=false，由 Kotlin 点中心等下一轮。
// ★★cs185（2026-12-08，用户："前面翻宝箱那一页，本身也是用 tap 的，它是否也能直调？"）：
//   通用弹窗壳（`DialogCommonBig/Middle/FullSize/Small`）那颗「确认/关闭」= **单键**，
//   按 dump 字段零遍历直取，不需要 `dialog()` 整树遍历、也不需要坐标：
//     DialogCommonAbstract.fundationObject @0x118 (DialogFundationObject)
//       → oneButtonWhite @0x28 (CustomUIButton) / oneButtonBlue @0x38
//   返回 {ok, found, pressed, active, btnCls, which, top, x, y, onscreen, ex, err}
//   · found=true/pressed=false → 按钮还没显示（入场动画中，游戏自己的延迟），调用方等下一轮；
//   · which="white"/"blue" 告诉你落在哪一颗（蓝键在个别提示页才是主键）。
//   ★cs191：settle 参数**不再用于判定点哪个方法**（只回传，供日志看）——
//     改成 delegate 驱动：读按钮自己的 onClick delegate，按它绑的方法直调。
function labDlgOneButtonNow(press, settle, probe) {
  const out = { ok: false, found: false, pressed: false, active: null, btnCls: null,
                which: null, top: null, x: null, y: null, onscreen: null,
                via: null, how: null, ex: null, err: null,
                baseParam: null, paramCls: null, callback: null, settle: settle === true,
                btnPtr: null, delegate: null, delegateErr: null, delegateEx: null, cbErr: null };
  try {
    // ★cs190：恢复 cs187c 的通用路径（用户明确：cs188 之前迷宫里其他单键弹窗都好好的）。
    //   cs188 把"倒序找最上层 + callback.Invoke 优先"做成全局默认，结果把正常弹窗也改坏了
    //   （10:44 获得道具页连 Invoke 60+ 次 ex=0x0 但页面不关）⇒ 全局回退。
    //   ★cs190 修正：普通事件奖励页也带 ParamDialogMissionRewardAccept，单看 paramCls 不够！
    //   只有 Kotlin 明确传 settle=true（labResultSeen + DialogCommonBig）才允许 callback.Invoke；
    //   其余一律沿用 onClickCenterButton → 老路。
    //   ★cs191：上面这套"按名字/类型猜"整体换成 delegate 驱动（见下方 _pressByDelegate）。
    const tp = _topDialogGo(true) || _topDialogGo(false);
    if (!tp) { out.err = "no-top"; out.how = "未投递(无顶层弹窗)"; return out; }
    const topGo = tp.go;
    out.top = tp.name || "";
    let dlg = ptr(0);
    const cands = ["DialogCommonAbstract", "DialogCommonBig", "DialogCommonMiddle",
                   "DialogCommonFullSize", "DialogCommonSmall"];
    for (let i = 0; i < cands.length && !ptrOk(dlg); i++) {
      const k = findClass(cands[i]);
      if (!k || k.isNull()) continue;
      let c = _compSelf(topGo, k);
      if (!ptrOk(c)) c = _compInChildren(topGo, k);
      if (ptrOk(c)) dlg = c;
    }
    if (!ptrOk(dlg)) { out.err = "no-dialog-comp"; out.how = "未投递(拿不到弹窗组件)"; return out; }
    out.dlg = String(dlg);
    const fund = dlg.add(0x118).readPointer();
    if (!ptrOk(fund)) { out.err = "no-fundation"; out.how = "未投递(拿不到按钮槽)"; return out; }
    let btn = fund.add(0x28).readPointer();
    if (ptrOk(btn)) out.which = "white";
    else { btn = fund.add(0x38).readPointer(); if (ptrOk(btn)) out.which = "blue"; }
    if (!ptrOk(btn)) { out.err = "no-oneButton"; out.how = "未投递(没有单键)"; return out; }
    out.btnCls = klassNameOf(btn);
    if (!/CustomUIButton/i.test(out.btnCls)) { out.err = "btnCls=" + out.btnCls; out.how = "未投递(按钮组件不对)"; return out; }
    out.found = true;
    try {
      const tr = _inv(btn, "get_transform");
      const go = (tr && !tr.isNull()) ? _inv(tr, "get_gameObject") : null;
      if (ptrOk(go)) out.active = _goActive(go);
      if (tr && !tr.isNull()) {
        const env = _camEnv();
        const xy = env ? _ndXY({ tr: tr }, env) : null;
        if (xy) { out.x = xy.x; out.y = xy.y; out.onscreen = xy.onscreen; }
      }
    } catch (e) {}
    // 结算屏特例识别：baseParam@0x128 的类型名（结算 3/4 屏实测 = ParamDialogMissionRewardAccept）
    const bp = dlg.add(0x128).readPointer();
    if (ptrOk(bp)) {
      out.baseParam = String(bp);
      try { out.paramCls = klassNameOf(bp); } catch (e) {}
      const cb = bp.add(0x30).readPointer();
      if (ptrOk(cb)) out.callback = String(cb);
    }
    out.ok = true;
    // ★cs191：delegate 信息**总是**读出来（不再要 probe 开关）——
    //   App 侧靠这个字段自动把"这颗按钮绑了哪个方法"记进 run 日志，
    //   以后遇到新弹窗不用再人工探测绑定关系。
    try {
      out.btnPtr = String(btn);
      const fl = _onClickOf(btn);
      if (fl.err) out.delegate = { err: fl.err };
      else if (fl.list && !fl.list.isNull()) out.delegate = _delegateDump(fl.list, 5);
      else out.delegate = { err: "no-list" };
    } catch (e) { out.delegate = { err: "" + e }; }
    if (press === false) return out;
    if (out.active === false) { out.err = "按钮还没显示"; out.how = "未投递(按钮没显示)"; return out; }
    // ★★cs191：**delegate 驱动** —— 不再按"弹窗名字 + baseParam 类型"猜该点哪个方法。
    //   事实来源只有一个：**这颗按钮自己的 onClick delegate**（mTarget + mMethodName）。
    //   读到就按它绑的方法直调（_pressByDelegate），一次都不用猜。
    //
    //   为什么能取代旧的两条特例：
    //     · 普通弹窗/事件奖励页/战后选角确认窗：delegate = onClickCenterButton@DialogCommon* ✔
    //     · 迷宫结算奖励屏：delegate 读到什么就调什么（待实机样本确认，见 docs/dialog_button_delegate.md）
    //   旧的 `settle && paramCls==ParamDialogMissionRewardAccept → CenterButtonCallback.Invoke`
    //   已实测**不可靠**（普通事件奖励页也带这个 paramCls ⇒ cs189 连续 Invoke 120 次不关页）。
    //   ⇒ 保留为**兜底**：delegate 调不通时才用，且不再看 paramCls 类型。
    const pd = _pressByDelegate(btn);
    if (pd.ok) {
      out.pressed = true; out.how = pd.via; out.ex = pd.ex; out.ok = true;
      out.via = pd.via;
      return out;
    }
    out.delegateErr = pd.err;
    // ★cs191：delegate 直调抛的异常也要回传（不然失败原因只剩"走老路"，看不出为什么失败）
    if (pd.ex) out.delegateEx = pd.ex;
    // 兜底 ①：baseParam 上的 CenterButtonCallback（Action）——不再判 paramCls 类型，
    //   只要求 callback 指针非空（读到的就是那个 Action 字段）。
    if (out.callback) {
      const r = _invEx(ptr(out.callback), "Invoke");
      out.ex = r.ex;
      if (r.ok) { out.pressed = true; out.how = "CenterButtonCallback.Invoke"; out.ok = true; return out; }
      out.cbErr = r.err;
    }
    // 兜底 ②：对话框自己的 onClickCenterButton（cs187c 起对所有普通单键弹窗有效）
    const d = _invEx(dlg, "onClickCenterButton");
    if (d.ok) {
      out.pressed = true; out.how = "onClickCenterButton"; out.ex = d.ex; out.ok = true;
      return out;
    }
    // 兜底 ③：component press（只在明确拿到按钮时，绝不扫堆）
    // ★cs191 修正：老路失败时**不要**写 out.via —— App 侧用「via 非空」判"已投递"，
    //   而 `_btnCompPressNow` 失败时 via 仍是 "EventDelegate.Execute"（非空）⇒
    //   抛了异常也会被误判成投递成功、Kotlin 直接 return true 不再走老路（2026-12-08 实机：
    //   delegate 驱动失败 + 老路 ex=0x76378d2c9580 抛异常，却仍记成「已投递」）。
    out.how = "onClick(老路)";
    const pr = _btnCompPressNow(btn, false);
    out.pressed = !!pr.ok;
    if (pr.ok) out.via = pr.via;
    out.ex = pr.ex;
    if (pr.err) out.err = pr.err;
    out.ok = !!pr.ok;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★cs196a（2026-12-08 临时诊断，用户要求）：结算后那层 DialogCommonBig 的「读到 delegate 却调不通」。
//   现象：delegate = onClickCenterButton@DialogCommonBig、target 指针非空，但 runtime_invoke
//   抛 NullReferenceException；兜底②（dlg.onClickCenterButton）是同一个实例同一个方法、必然同错；
//   兜底③ 老路 EventDelegate.Execute 也抛。
//   这条探针把「实例从哪来、内部字段是否为空、真调时异常的 Message/StackTrace」一次带回来，
//   用来判断是"取到了别层/半成品实例"还是"这个对话框本来就不该用 onClickCenterButton"。
function labDlgDiagNow(press, which) {
  const out = { ok: false, top: null, go: null, cls: null,
                self: null, child: null, dlg: null,
                fund: null, btn: null, btnCls: null, btnActive: null,
                baseParam: null, baseParamCls: null,
                invoked: null, msg: null, stack: null, err: null };
  try {
    const tp = _topDialogGo(true) || _topDialogGo(false);
    if (!tp) { out.err = "no-top"; return out; }
    out.top = tp.name || "";
    out.go = String(tp.go);
    const k = findClass("DialogCommonBig");
    if (!k || k.isNull()) { out.err = "no-class"; return out; }
    const cs = _compSelf(tp.go, k);            // 自己身上（GetComponent）
    const cc = _compInChildren(tp.go, k);      // 子树里第一个（GetComponentInChildren）
    out.self = ptrOk(cs) ? String(cs) : null;
    out.child = ptrOk(cc) ? String(cc) : null;
    const dlg = ptrOk(cs) ? cs : cc;
    if (!ptrOk(dlg)) { out.err = "no-dlg-comp"; return out; }
    out.dlg = String(dlg);
    try { out.cls = klassNameOf(dlg); } catch (e) {}
    try {
      const fund = dlg.add(0x118).readPointer();
      out.fund = ptrOk(fund) ? String(fund) : null;
      if (ptrOk(fund)) {
        let b = fund.add(0x28).readPointer();
        if (!ptrOk(b)) b = fund.add(0x38).readPointer();
        if (ptrOk(b)) {
          out.btn = String(b);
          try { out.btnCls = klassNameOf(b); } catch (e) {}
          try {
            const tr = _inv(b, "get_transform");
            const go = (tr && !tr.isNull()) ? _inv(tr, "get_gameObject") : null;
            if (ptrOk(go)) out.btnActive = _goActive(go);
          } catch (e) {}
        }
      }
      const bp = dlg.add(0x128).readPointer();
      out.baseParam = ptrOk(bp) ? String(bp) : null;
      if (ptrOk(bp)) { try { out.baseParamCls = klassNameOf(bp); } catch (e) {} }
    } catch (e) { out.err = "fields:" + e; }
    const want = (which === "self") ? cs : ((which === "child") ? cc : null);
    if (press === true && ptrOk(want)) {
      const m = _mInfo(g_il2cpp.object_get_class(want), "onClickCenterButton");
      if (!m || m.isNull()) { out.err = "no-method"; return out; }
      const ex = Memory.alloc(8); ex.writePointer(ptr(0));
      g_il2cpp.runtime_invoke(m, want, ptr(0), ex);
      const exv = ex.readPointer();
      out.invoked = String(want);
      out.ok = exv.isNull();
      if (!exv.isNull()) {
        out.msg = _exText(exv);
        try { out.stack = _str1(_inv(exv, "get_StackTrace")); } catch (e) { out.stack = "err:" + e; }
      }
    }
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// 值类型参数（bool）经 runtime_invoke 要传**指向值的指针**（03:27 CloseOne(true) 撞
// access violation 0x1 就是把值当指针解引用了）
function _goSetActive(go, on) {
  try {
    const m = _mInfo(g_il2cpp.object_get_class(go), "SetActive");
    if (!m || m.isNull()) return false;
    const pv = Memory.alloc(1); pv.writeS8(on ? 1 : 0);
    const params = Memory.alloc(8); params.writePointer(pv);
    const ex = Memory.alloc(8); ex.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(m, go, params, ex);
    return ex.readPointer().isNull();
  } catch (e) { return false; }
}
// ★cs187e（2026-12-08 10:01 实测）：宝箱开封结果页是 **FullSize(底层) + Big(顶层) 双层 active** ——
//   零件 PartsDialogLabyrinthTreasureBoxResult 挂在 FullSize 层（不是 top），从 top 找必然 no-part。
//   从 DialogArea 全局层里找零件（明确路径：DialogCommonAbstract.partsDialog@0x120 → 零件类），
//   不走重读取/扫堆：只遍历 DialogArea 的 active children，每层只 GetComponentInChildren 一次。
function labTreasureBoxGlobalNow(press) {
  const out = { ok: false, found: false, pressed: false, layer: null, part: null,
                btn: null, active: null, how: null, ex: null, err: null };
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    if (!g_dialogArea || g_dialogArea.isNull()) { out.err = "no-dialogArea"; return out; }
    const k = findClass("PartsDialogLabyrinthTreasureBoxResult");
    if (!k || k.isNull()) { out.err = "no-class"; return out; }
    const cc = _childCountOf(g_dialogArea);
    let part = ptr(0);
    for (let i = 0; i < cc && !ptrOk(part); i++) {
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (ch.isNull()) continue;
      const go = _inv(ch, "get_gameObject");
      if (go.isNull() || _goActive(go) !== true) continue;
      out.layer = _str(_inv(go, "get_name"));
      const p = _compInChildren(go, k);
      if (ptrOk(p)) { part = p; out.how = "DialogArea[" + i + "]=" + out.layer; }
    }
    if (!ptrOk(part)) { out.err = "no-part-in-any-layer"; return out; }
    out.part = String(part);
    out.found = true;
    const btn = part.add(0xA8).readPointer();
    if (!ptrOk(btn)) { out.err = "closeButton=null"; return out; }
    if (!/CustomUIButton/i.test(klassNameOf(btn))) { out.err = "btnCls=" + klassNameOf(btn); return out; }
    out.btn = String(btn);
    const tr = _inv(btn, "get_transform");
    const go = (tr && !tr.isNull()) ? _inv(tr, "get_gameObject") : null;
    if (ptrOk(go)) out.active = _goActive(go);
    out.ok = true;
    if (press === false) return out;
    // ★实测：按装机 agent 的同一调用方式（_invEx → 实例类 MethodInfo → runtime_invoke）
    const d = _invEx(part, "onClickCloseButton");
    out.ex = d.ex;
    if (d.ok) { out.pressed = true; out.how += "|onClickCloseButton"; return out; }
    out.err = "close直调:" + d.err;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★探测用：只读 dump 一段内存为 hex，以及读 il2cpp.String / IFix 字符串的兜底
function _hexAt(p, n) {
  try {
    const a = new Uint8Array(ptr(p).readByteArray(n));
    let s = "";
    for (let i = 0; i < a.length; i++) s += ("0" + a[i].toString(16)).slice(-2);
    return s;
  } catch (e) { return "err:" + e; }
}
function _strRaw(p) {
  if (!ptrOk(p)) return null;
  try { const s = _str(p); if (s) return String(s); } catch (e) {}
  try {
    const len = ptr(p).add(0x10).readU32();
    if (len > 0 && len < 512) return ptr(p).add(0x12).readUtf16String(len);
  } catch (e) {}
  return null;
}
function _klassNameSafe(k) {
  try { return ptrOk(k) ? readName(k) || null : null; } catch (e) { return "err:" + e; }
}

// ★探测用：EventDelegate 原始字段 dump（纯读，不 Execute/不 Invoke）
function labBtnDelegatesRawNow(btnPtr) {
  const out = { ok: false, btn: null, cls: null, list: null, size: null, delegates: [], err: null };
  try {
    const b = ptr(btnPtr);
    out.btn = String(b);
    try { out.cls = klassNameOf(b); } catch (e) {}
    const list = b.add(0xC8).readPointer();
    out.list = String(list);
    if (!ptrOk(list)) { out.err = "no-list"; return out; }
    const size = list.add(0x18).readS32();
    out.size = size;
    const items = list.add(0x10).readPointer();
    if (!ptrOk(items) || size < 0 || size > 20) { out.err = "bad-items"; return out; }
    for (let i = 0; i < size; i++) {
      const d = items.add(i * 8).readPointer();
      if (!ptrOk(d)) continue;
      const r = { i: i, delegate: String(d), raw: _hexAt(d, 0x58) };
      try { r.delegateCls = klassNameOf(d); } catch (e) { r.delegateCls = "err:" + e; }
      try { r.target = String(d.add(0x10).readPointer()); } catch (e) {}
      try { r.targetC = d.add(0x10).readPointer().readUtf8String(); } catch (e) {}
      try { r.methodNameC = d.add(0x18).readPointer().readUtf8String(); } catch (e) {}
      try { r.cachedCallbackC = d.add(0x30).readPointer().readUtf8String(); } catch (e) {}
      try { r.methodInfoC = d.add(0x40).readPointer().readUtf8String(); } catch (e) {}
      try { r.p20 = String(d.add(0x20).readPointer()); r.p20Raw = _hexAt(d.add(0x20).readPointer(), 0x40); r.p20Str = _strRaw(d.add(0x20).readPointer()); } catch (e) {}
      try { r.p30 = String(d.add(0x30).readPointer()); r.p30Raw = _hexAt(d.add(0x30).readPointer(), 0x40); r.p30Str = _strRaw(d.add(0x30).readPointer()); } catch (e) {}
      try { r.p48 = String(d.add(0x48).readPointer()); r.p48Raw = _hexAt(d.add(0x48).readPointer(), 0x40); r.p48Str = _strRaw(d.add(0x48).readPointer()); } catch (e) {}
      try { const mi0 = d.add(0x40).readPointer(); r.miStr0 = _strRaw(mi0.add(0x20).readPointer()); } catch (e) {}
      try { r.targetStr0 = _strRaw(d.add(0x10).readPointer().add(0x10).readPointer()); } catch (e) {}
      try { r.targetRaw = _hexAt(d.add(0x10).readPointer(), 0x40); } catch (e) {}
      try { r.targetCls = _klassNameSafe(g_il2cpp.object_get_class(d.add(0x10).readPointer())); } catch (e) { r.targetCls = "err:" + e; }
      try { r.methodName = _strRaw(d.add(0x18).readPointer()); } catch (e) {}
      try { r.cachedCallback = String(d.add(0x30).readPointer()); } catch (e) {}
      try { r.cachedCallbackCls = _klassNameSafe(g_il2cpp.object_get_class(d.add(0x30).readPointer())); } catch (e) {}
      try { r.rawDelegate = d.add(0x38).readU8(); } catch (e) {}
      try { r.cached = d.add(0x39).readU8(); } catch (e) {}
      try {
        const mi = d.add(0x40).readPointer();
        r.methodInfo = String(mi);
        r.methodInfoRaw = _hexAt(mi, 0x40);
        try { r.methodName2 = g_il2cpp.method_get_name(mi).readUtf8String(); } catch (e) {}
        try { r.declCls = _klassNameSafe(g_il2cpp.method_get_class(mi)); } catch (e) {}
        try { r.methodPtr = String(mi.readPointer()); } catch (e) {}
      } catch (e) {}
      out.delegates.push(r);
    }
    out.ok = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★探测用：按**按钮指针**读它的 onClick delegate（cls/method/target）——
//   比 pressNodeStart 的"按名字找"精确：叠层时同名按钮有多颗，按指针才不会抓错层。
function labBtnDelegateOfNow(btnPtr) {
  const out = { ok: false, btn: null, cls: null, onClickOff: null, count: null, items: [], err: null };
  try {
    const b = ptr(btnPtr);
    out.btn = String(b);
    try { out.cls = klassNameOf(b); } catch (e) {}
    const fl = _onClickOf(b);
    if (fl.err) { out.err = fl.err; return out; }
    out.onClickOff = fl.off;
    if (!fl.list || fl.list.isNull()) { out.err = "no-list"; return out; }
    const dump = _delegateDump(fl.list, 5);
    out.count = dump.count;
    out.items = dump.items;
    out.ok = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★cs187d：读 UIButton.onClick@0xC8 的 List<EventDelegate>：mTarget 类名 + mMethodName
//   （List<T> 布局：0x10 items 指针，0x18 size）——纯读，搞清楚按钮真正绑的方法
function labBtnDelegatesNow(btnPtr) {
  const out = { ok: false, btn: null, cls: null, list: null, size: null, delegates: [], err: null };
  try {
    const b = ptr(btnPtr);
    out.btn = String(b);
    try { out.cls = klassNameOf(b); } catch (e) {}
    const list = b.add(0xC8).readPointer();
    out.list = String(list);
    if (!ptrOk(list)) { out.err = "no-list"; return out; }
    const size = list.add(0x18).readS32();
    out.size = size;
    const items = list.add(0x10).readPointer();
    if (!ptrOk(items) || size < 0 || size > 20) { out.err = "bad-items"; return out; }
    for (let i = 0; i < size; i++) {
      const d = items.add(i * 8).readPointer();
      if (!ptrOk(d)) continue;
      const t = d.add(0x10).readPointer();
      let tn = null;
      try { tn = ptrOk(t) ? klassNameOf(t) : null; } catch (e) {}
      let mn = null;
      try { const mp = d.add(0x18).readPointer(); mn = ptrOk(mp) ? _str(mp) : null; } catch (e) {}
      // IFix 包装下 mTarget 可能不是 il2cpp 对象 ⇒ 再读 mMethod@0x40 的 MethodInfo 与方法指针
      let mi = null, mptr = null, mname2 = null;
      try {
        mi = d.add(0x40).readPointer();
        if (ptrOk(mi)) {
          mptr = String(mi.readPointer());
          try { mname2 = g_il2cpp.method_get_name(mi).readUtf8String(); } catch (e2) {}
          // mMethodName@0x18 是 il2cpp.String ⇒ _str 可用；target 不是 il2cpp 对象时单独诊断
          try { if (!mn) { const raw = d.add(0x18).readPointer(); mn = "raw:" + String(raw); } } catch (e3) {}
        }
      } catch (e) {}
      out.delegates.push({ i: i, targetCls: tn, target: ptrOk(t) ? String(t) : null, methodName: mn,
                           methodInfo: ptrOk(mi) ? String(mi) : null, methodPtr: mptr, methodName2: mname2 });
    }
    out.ok = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★cs187d：对指定对象按类名 MethodInfo 直接 runtime_invoke（带异常文本，不投坐标/不走老路）
function labInvokeNow(objPtr, clsName, methodName, params) {
  const out = { ok: false, cls: clsName, method: methodName, ex: null, err: null };
  try {
    const o = ptr(objPtr);
    const k = findClass(clsName);
    if (!k || k.isNull()) { out.err = "no-class"; return out; }
    const mi = _mInfo(k, methodName);
    if (!mi || mi.isNull()) { out.err = "no-method"; return out; }
    const ep = Memory.alloc(8); ep.writePointer(ptr(0));
    g_il2cpp.runtime_invoke(mi, o, params ? ptr(params) : ptr(0), ep);
    const exv = ep.readPointer();
    out.ex = String(exv);
    if (exv.isNull()) { out.ok = true; return out; }
    out.err = "ex:" + (_exText(exv) || "?");
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★cs187e：顶层 Big「宝箱开封结果」真正回调链 —— DialogArea 找 active 的 DialogCommonBig
//   → baseParam@0x128（ParamDialogMissionRewardAccept）→ CenterButtonCallback@0x30（Action）
//   调它 = 玩家点「确认」的真实语义（明确字段路径，非扫堆/重读取）。
function labTopOneCallbackNow(press) {
  const out = { ok: false, layer: null, dlg: null, baseParam: null, cls: null,
                callback: null, pressed: false, ex: null, err: null };
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    const cc = _childCountOf(g_dialogArea);
    let dlg = ptr(0), k = findClass("DialogCommonAbstract");
    // ★层号从大到小：叠层时最上层才是玩家看到的页（FullSize idx=11 / Big idx=12）
    for (let i = cc - 1; i >= 0 && !ptrOk(dlg); i--) {
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (ch.isNull()) continue;
      const go = _inv(ch, "get_gameObject");
      if (go.isNull() || _goActive(go) !== true) continue;
      const nm = _str(_inv(go, "get_name"));
      if (!/^DialogCommon/.test(nm)) continue;
      const p = _compInChildren(go, k);
      if (ptrOk(p)) { dlg = p; out.layer = nm; }
    }
    if (!ptrOk(dlg)) { out.err = "no-dialog"; return out; }
    out.dlg = String(dlg);
    const bp = dlg.add(0x128).readPointer();
    if (!ptrOk(bp)) { out.err = "no-baseParam"; return out; }
    out.baseParam = String(bp);
    out.cls = klassNameOf(bp);
    const cb = bp.add(0x30).readPointer();
    if (!ptrOk(cb)) { out.err = "no-callback"; return out; }
    out.callback = String(cb);
    out.ok = true;
    if (press === false) return out;
    // Action.Invoke() —— 用装机同款 _invEx（实例类 MethodInfo → runtime_invoke）
    const d = _invEx(cb, "Invoke");
    out.ex = d.ex;
    if (d.ok) { out.pressed = true; return out; }
    out.err = "callback:" + d.err;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★cs187d 诊断：同一对象的"实例运行时类"与"按类名 findClass"取到的方法是否为同一个
function labInvokeDiagNow(objPtr, clsName, methodName) {
  const out = { ok: false, obj: null, runtimeCls: null, namedCls: null,
                runtimeMi: null, namedMi: null, runtimePtr: null, namedPtr: null, err: null };
  try {
    const o = ptr(objPtr);
    out.obj = String(o);
    const rc = g_il2cpp.object_get_class(o);
    out.runtimeCls = String(rc);
    const k = findClass(clsName);
    out.namedCls = String(k);
    const mi1 = _mInfo(rc, methodName), mi2 = _mInfo(k, methodName);
    out.runtimeMi = String(mi1); out.namedMi = String(mi2);
    try { out.runtimePtr = String(mi1.readPointer()); } catch (e) {}
    try { out.namedPtr = String(mi2.readPointer()); } catch (e) {}
    out.ok = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★cs187d（2026-12-08 09:46 只读层析）：列出 DialogArea 每一层（含 inactive）的组件/关键槽——
//   搞清多壳叠层时"玩家点的按钮属于哪一层"。纯读，不改任何状态。
function labDlgLayersNow() {
  const out = { ok: false, layers: [], err: null };
  try {
    if (!g_dialogArea || g_dialogArea.isNull() ||
        _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
      g_dialogArea = _findDialogAreaTr();
    }
    if (!g_dialogArea || g_dialogArea.isNull()) { out.err = "no-dialogArea"; return out; }
    const cands = ["DialogCommonAbstract", "DialogCommonBig", "DialogCommonMiddle",
                   "DialogCommonFullSize", "DialogCommonSmall", "DialogLabyrinthResult",
                   "DialogAnimationViewer", "PartsDialogLabyrinthTreasureBoxResult",
                   "PartsDialogLabyrinthResultScoreView", "PartsDialogLabyrinthResultItemView"];
    const cc = _childCountOf(g_dialogArea);
    for (let i = 0; i < cc; i++) {
      const ch = _inv1i(g_dialogArea, "GetChild", i);
      if (ch.isNull()) continue;
      const go = _inv(ch, "get_gameObject");
      if (go.isNull()) continue;
      const nm = _str(_inv(go, "get_name"));
      if (!/^Dialog/.test(nm)) continue;
      const L = { idx: i, name: nm, active: _goActive(go), comps: [] };
      for (let j = 0; j < cands.length; j++) {
        const k = findClass(cands[j]);
        if (!k || k.isNull()) continue;
        const self = _compSelf(go, k);
        const child = ptrOk(self) ? ptr(0) : _compInChildren(go, k);
        if (!ptrOk(self) && !ptrOk(child)) continue;
        const cp = ptrOk(self) ? self : child;
        const c = { cls: cands[j], self: ptrOk(self), child: ptrOk(child), ptr: String(cp) };
        if (/^DialogCommon/.test(cands[j])) {
          try { c.baseParam = String(cp.add(0x128).readPointer()); } catch (e) {}
          try { c.parts = String(cp.add(0x120).readPointer()); } catch (e) {}
          const fund = cp.add(0x118).readPointer();
          if (ptrOk(fund)) {
            c.fund = String(fund);
            const w = fund.add(0x28).readPointer(), b = fund.add(0x38).readPointer();
            c.white = ptrOk(w) ? String(w) : null;
            c.blue = ptrOk(b) ? String(b) : null;
          }
        }
        L.comps.push(c);
      }
      out.layers.push(L);
    }
    out.ok = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★★cs187b（2026-12-08 08:40 实测定案）：Boss 结算后的奖励单键页（DialogCommonBig）
//   `baseParam@0x128 = null`（实例 dump 实测 0x0）⇒ `onClickCenterButton` 直调真方法体内部
//   抛 `NullReferenceException`（`center直调:ex:NullReferenceException`），反射层又撞字符串反射桩
//   （`breakpoint triggered`）⇒ 这页**按钮语义两条路都死**。绕开：直接调基类 `DialogBase.Hide()`
//   / `QuickHide()`（壳级关闭，不走按钮回调、不读 baseParam）。mode: "hide" | "quick"。
function labDlgHideNow(mode) {
  const out = { ok: false, top: null, dlg: null, method: null, ex: null, err: null };
  try {
    if (mode === "reshow") {
      // ★误操作恢复（不需要 top）：把被 SetActive(false) 藏掉的 Dialog 全部重新显示
      //   （遍历 DialogArea 全部 children 含 inactive，只碰 inactive 的 Dialog* 节点）
      out.method = "reshow";
      const restored = [];
      try {
        if (!g_dialogArea || g_dialogArea.isNull() ||
            _str(_inv(_inv(g_dialogArea, "get_gameObject"), "get_name")) !== "DialogArea") {
          g_dialogArea = _findDialogAreaTr();
        }
        if (g_dialogArea && !g_dialogArea.isNull()) {
          const cc = _childCountOf(g_dialogArea);
          for (let i = 0; i < cc; i++) {
            const ch = _inv1i(g_dialogArea, "GetChild", i);
            if (ch.isNull()) continue;
            const gobj = _inv(ch, "get_gameObject");
            if (gobj.isNull()) continue;
            const n = _str(_inv(gobj, "get_name"));
            if (!/^Dialog/.test(n)) continue;
            if (_goActive(gobj) === true) continue;
            if (_goSetActive(gobj, true)) restored.push(n);
          }
        }
      } catch (e) {}
      out.restored = restored;
      out.ok = restored.length > 0;
      if (!out.ok) out.err = "nothing-restored";
      return out;
    }
    const tp = _topDialogGo(true) || _topDialogGo(false);
    if (!tp) { out.err = "no-top"; return out; }
    out.top = tp.name || "";
    let dlg = ptr(0);
    const cands = ["DialogCommonAbstract", "DialogCommonBig", "DialogCommonMiddle",
                   "DialogCommonFullSize", "DialogCommonSmall"];
    for (let i = 0; i < cands.length && !ptrOk(dlg); i++) {
      const k = findClass(cands[i]);
      if (!k || k.isNull()) continue;
      let c = _compSelf(tp.go, k);
      if (!ptrOk(c)) c = _compInChildren(tp.go, k);
      if (ptrOk(c)) dlg = c;
    }
    if (!ptrOk(dlg)) { out.err = "no-dialog-comp"; return out; }
    out.dlg = String(dlg);
    if (mode === "hideui") {
      // 游离残留对话框（不在 DialogManager 栈里，09:10 实测 CloseAll/CloseBackKey 都无效）
      // ⇒ UI 级物理隐藏：SetActive(false)，主循环立刻读不到它，可继续推进/撤退
      out.method = "SetActive(false)";
      const ok2 = _goSetActive(tp.go, false);
      if (ok2) { out.ok = true; return out; }
      out.err = "setactive-failed";
      return out;
    }
    let target = dlg, name;
    if (mode === "closeback" || mode === "closeone" || mode === "closeall") {
      // DialogManager（<dialogManager>k__BackingField@0x30，dump.cs DialogBase）
      const mgr = dlg.add(0x30).readPointer();
      if (!ptrOk(mgr)) { out.err = "no-dialogManager"; return out; }
      target = mgr;
      name = (mode === "closeback") ? "CloseBackKey" : (mode === "closeall") ? "CloseAll" : "CloseOne";
    } else {
      name = (mode === "quick") ? "QuickHide" : "Hide";
    }
    out.method = name;
    let params = null;
    if (mode === "closeone") {
      // CloseOne(bool _isForceClose) —— runtime_invoke 的 bool 参数占 8 字节 slot
      params = Memory.alloc(8); params.writeS8(1);
    }
    const d = _invEx(target, name, params);
    out.ex = d.ex;
    if (d.ok) { out.ok = true; return out; }
    out.err = d.err || "invoke-failed";
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// ★★cs186（2026-12-08）：**方法指针探针** —— 不跑整局也能判断"直调这条路通不通"。
//   输入类名+方法名，回 MethodInfo / methodPointer / 相对 libil2cpp 的 RVA / 首 8 字节 /
//   jmp 展开后的 RVA —— 与 `dump.cs` 里该方法的 `// RVA:` 对得上，就说明拿到的是**真方法体**
//   （不是 il2cpp 的反射桩；反射桩在 x86 上通常是 `int3`，直调会报 `breakpoint triggered`）。
function labMethodProbeNow(klassName, methodName) {
  const out = { ok: false, cls: klassName, method: methodName, mi: null, ptr: null,
                rva: null, jmpRva: null, first: null, base: null, err: null };
  try {
    const k = findClass(klassName);
    if (!k || k.isNull()) { out.err = "no-class"; return out; }
    const mi = _mInfo(k, methodName);
    if (!mi || mi.isNull()) { out.err = "no-method"; return out; }
    out.mi = String(mi);
    let p = ptr(0);
    try { p = mi.readPointer(); } catch (e) {}
    out.ptr = String(p);
    const mod = Process.findModuleByName("libil2cpp.so");
    const base = mod ? mod.base : null;
    out.base = base ? String(base) : null;
    if (!ptrOk(p) || !base) { out.err = "no-ptr-or-base"; return out; }
    out.first = Array.from(new Uint8Array(p.readByteArray(8)))
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    out.rva = "0x" + p.sub(base).toString(16);
    const b0 = p.readU8();
    if (b0 === 0xE9) {                      // jmp rel32 → 真实现
      try { out.jmpRva = "0x" + p.add(5).add(p.add(1).readS32()).sub(base).toString(16); } catch (e) {}
    } else if (b0 === 0xFF && p.add(1).readU8() === 0x25) {   // jmp [rip+disp32]
      try {
        const slot = p.add(6).add(p.add(2).readS32());
        out.jmpRva = "0x" + slot.readPointer().sub(base).toString(16);
      } catch (e) {}
    }
    out.ok = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

function labTreasureBoxNow(press) {
  const out = { ok: false, found: false, pressed: false, active: null, btnCls: null,
                isSkip: null, executed: null, x: null, y: null, onscreen: null,
                how: null, ex: null, err: null };
  try {
    const tp = _topDialogGo(true) || _topDialogGo(false);
    if (!tp) { out.err = "no-top"; return out; }
    const topGo = tp.go, tn = tp.name || "";
    // 不锁死壳名：IL146I 是 DialogCommonFullSize，但 PartsDialog 可能挂在 Big/Middle 变体上
    if (!/^Dialog/i.test(tn)) { out.err = "top=" + tn; return out; }
    const k = findClass("PartsDialogLabyrinthTreasureBoxResult");
    if (!k || k.isNull()) { out.err = "no-class"; return out; }
    // ① 权威取法：DialogCommonAbstract.partsDialog @0x120（O(1)；不会像 GetComponentInChildren
    //    那样在"同页挂了多个零件"时取到错的那个实例 —— cs124 踩过字段槽 vs 节点扫描不是同一颗）
    let part = ptr(0);
    try {
      // 壳类名不固定（FullSize/Big/Middle 都可能有零件）：按基类→具体类依次 GetComponent
      const cands = ["DialogCommonAbstract", "DialogCommonFullSize", "DialogCommonBig", "DialogCommonMiddle"];
      for (let ci = 0; ci < cands.length && !ptrOk(part); ci++) {
        const dk = findClass(cands[ci]);
        if (!dk || dk.isNull()) continue;
        const dlg = _compSelf(topGo, dk);
        if (!ptrOk(dlg)) continue;
        const p = dlg.add(0x120).readPointer();
        if (ptrOk(p) && /PartsDialogLabyrinthTreasureBoxResult/i.test(klassNameOf(p))) {
          part = p; out.how = "partsDialog@0x120(" + cands[ci] + ")";
        }
      }
    } catch (e) {}
    if (!ptrOk(part)) {
      part = _compInChildren(topGo, k);
      if (ptrOk(part)) out.how = "GetComponentInChildren";
    }
    if (!ptrOk(part)) { out.err = "no-part"; return out; }
    out.found = true;
    try { out.isSkip = part.add(0xB0).readU8() !== 0; } catch (e) {}
    try { out.executed = part.add(0xB2).readU8() !== 0; } catch (e) {}
    const btn = part.add(0xA8).readPointer();
    if (!ptrOk(btn)) { out.err = "closeButton=null"; return out; }
    out.btnCls = klassNameOf(btn);
    // 偏移写错时这里会读到别的东西 ⇒ 类型不对一律不点（宁可卡住也不能乱点）
    if (!/CustomUIButton/i.test(out.btnCls)) { out.err = "btnCls=" + out.btnCls; return out; }
    try {
      const tr = _inv(btn, "get_transform");
      const go = (tr && !tr.isNull()) ? _inv(tr, "get_gameObject") : null;
      if (ptrOk(go)) out.active = _goActive(go);
      // 坐标兜底（Kotlin 侧直调多次无效时用）：按钮在屏上的位置（android 左上原点）
      if (tr && !tr.isNull()) {
        const env = _camEnv();
        const xy = env ? _ndXY({ tr: tr }, env) : null;
        if (xy) { out.x = xy.x; out.y = xy.y; out.onscreen = xy.onscreen; }
      }
    } catch (e) {}
    out.ok = true;
    if (press === false) return out;
    if (out.active === false) { out.err = "closeButton 还没显示"; return out; }
    // ★cs186：先调页面自己的 `onClickCloseButton()`（私有方法，直调真方法体）；
    //   走按钮 onClick 的 EventDelegate 会命中字符串反射桩 ⇒ `Error: breakpoint triggered`（实测）。
    const d = _invEx(part, "onClickCloseButton");
    if (d.ok) { out.pressed = true; out.how = "onClickCloseButton"; out.ex = d.ex; out.ok = true; return out; }
    out.how = "onClick(老路)";
    const pr = _btnCompPressNow(btn, false);
    out.pressed = !!pr.ok;
    out.ex = pr.ex;
    // ★cs187：直调失败原因必须带回去（03:24 实测 how=onClick(老路) 但 onClickCloseButton
    //   为什么失败完全没线索 —— 老路成功时 out.ok=true，Kotlin 只打 how/ex）
    if (!d.ok && d.err) out.err = "close直调:" + d.err;
    else if (pr.err) out.err = pr.err;
    out.ok = !!pr.ok;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}


// ★★cs184（2026-12-08，用户："金币肯定是个迷宫内信息的，虽然不在某个信息组里面"）：
//   迷宫币的**权威值**是 `UserData.LabyrinthCoin`（int getter）——它就是账号货币
//   `eCurrencyId.LabyrinthCoin = 99015`：服务器在 `labyrinth/shop_buy` 的 `after_currency_num`
//   里回写余额，进/退迷宫由 `labyrinth/top`、换局一起刷。**不在** `LabyrinthTempData` /
//   `LabyrinthStatus` 里（所以"信息组"里翻不到），也不随页面变化 ⇒ 地图/战斗/商店页都能读。
//   单例走 `Singleton<UserData>.m_instance`（getSingletonInstance 会沿父类链找 instance 字段）。
function labLabyrinthCoinNow() {
  const out = { ok: false, coin: null, how: null, cls: null, alpha: null, laby: null, err: null };
  try {
    const k = findClass("UserData");
    if (!k || k.isNull()) { out.err = "no-class"; return out; }
    const inst = getSingletonInstance(k);
    if (!inst || inst.isNull()) { out.err = "no-inst"; return out; }
    // ★局内货币 = `alpha_rupee`（UserData.AlphaRupee）；`LabyrinthCoin`(99015) 是**迷宫币商店**的
    //   永久货币（ViewLabyrinthCoinShop 用它），两者数值差一个量级（实测 10000 vs 87 万）。
    const ga = callIntGetter(inst, "get_AlphaRupee");
    const gl = callIntGetter(inst, "get_LabyrinthCoin");
    out.alpha = (ga && ga.ok) ? ga.v : null;
    out.laby = (gl && gl.ok) ? gl.v : null;
    if (out.alpha != null) { out.coin = out.alpha; out.how = "UserData.AlphaRupee"; out.cls = ga.cn; out.ok = true; return out; }
    if (out.laby != null) { out.coin = out.laby; out.how = "UserData.LabyrinthCoin"; out.cls = gl.cn; out.ok = true; return out; }
    out.err = "getter:alpha=" + (ga ? ga.cn : "null") + ",laby=" + (gl ? gl.cn : "null");
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

//   兜底/交叉校验：地理页 HUD 的 coinLabel（`ViewLabyrinthMap+0xE8 → PartsLabyrinthMapMenu+0x38`
//   → get_text()）。★它是**滚数字动画**（商店关门后 200ms 内可能读到半截，实测 5 / 真实 7925），
//   所以只在拿不到 `UserData.LabyrinthCoin` 时使用。
function labMapCoinLabelNow() {
  const out = { ok: false, coin: null, raw: null, view: null, err: null };
  try {
    const vm = _viewManagerInst();
    if (!vm || vm.isNull()) { out.err = "no-vm"; return out; }
    const cv = vm.add(0x110).readPointer();
    if (!ptrOk(cv)) { out.err = "no-view"; return out; }
    out.view = klassNameOf(cv);
    if (!/ViewLabyrinthMap/i.test(out.view)) { out.err = "not-map:" + out.view; return out; }
    const menu = cv.add(0xE8).readPointer();   // ViewLabyrinthMap.menu @0xE8
    if (!ptrOk(menu)) { out.err = "no-menu"; return out; }
    const lb = menu.add(0x38).readPointer();   // PartsLabyrinthMapMenu.coinLabel @0x38
    if (!ptrOk(lb)) { out.err = "no-label"; return out; }
    const txt = String(_str1(_inv(lb, "get_text")));
    out.raw = txt;
    const n = parseInt(txt.replace(/[^0-9]/g, ""), 10);
    if (isFinite(n)) { out.coin = n; out.ok = true; } else out.err = "text=" + txt;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}

// 返回：{ok, coin, how("UserData"|"HUD"), ud, alpha, laby, hud, hudRaw, raw, view, err}
//   `how` 告诉调用方这个数靠不靠谱：UserData = 权威；HUD = 可能是滚动中的半截值。
//   `hud` 是地图页标签的读数 —— 仅当站在地图页才非空，用来自校验（两者差太多说明有一边错）。
function labMapCoinNow() {
  const out = { ok: false, coin: null, how: null, ud: null, alpha: null, laby: null,
                hud: null, hudRaw: null, raw: null, view: null, err: null };
  const u = labLabyrinthCoinNow();
  out.ud = u.ok ? u.coin : null;
  out.alpha = u.alpha;
  out.laby = u.laby;
  const h = labMapCoinLabelNow();
  out.hudRaw = h.raw;
  out.view = h.view;
  if (h.ok) { out.hud = h.coin; out.raw = h.raw; }
  if (u.ok) { out.ok = true; out.coin = u.coin; out.how = "UserData"; out.err = null; return out; }
  if (h.ok) { out.ok = true; out.coin = h.coin; out.how = "HUD"; out.err = u.err; return out; }
  out.err = (u.err ? u.err + " / " : "") + h.err;
  return out;
}

// ★cs182：按 **List 自己的 _size**（list+0x18）读，而不是底层数组的容量（array+0x18）。
//   实机证据（2026-12-07 强化页）：ReinforcementNodeList 用 readListInt 读出 64 个（41 个真值 + 23 个 0），
//   而 master `labyrinth_enhance_node` 只有 41 个节点 ⇒ 必须按 size 截断。
function readListIntSized(listObj) {
  const out = [];
  if (!listObj || listObj.isNull()) return out;
  try {
    const size = listObj.add(0x18).readS32();
    const items = listObj.add(0x10).readPointer();
    if (items.isNull()) return out;
    const cap = items.add(0x18).readS32();
    let n = (size >= 0 && size <= 100000) ? size : cap;
    if (cap >= 0 && n > cap) n = cap;
    for (let i = 0; i < n; i++) out.push(items.add(0x20 + i * 4).readS32());
  } catch (e) {}
  return out;
}

// ★cs182：本局阿尔法强化（账号信息，走服务器 `labyrinth_enhance_node_list`，客户端存在
//   LabyrinthTempData.ReinforcementNodeList@0xC8；旁边 +0xC0 是强化点）。
//   用途：商店折扣（21 → 25%）与战斗金币 +50%（41）都取决于它 —— 不能等进商店再反推价格。
function labEnhanceNodesNow() {
  const out = { ok: false, points: null, nodes: [], how: null, err: null };
  try {
    const r = labLtdFast();
    if (!r || !r.ok || !ptrOk(r.ltd)) { out.err = (r && r.err) || "no-ltd"; return out; }
    out.how = r.how || null;
    try { out.points = r.ltd.add(0xC0).readS32(); } catch (e) {}
    out.nodes = readListIntSized(r.ltd.add(0xC8).readPointer());
    out.ok = true;
    return out;
  } catch (e) { out.err = "" + e; return out; }
}
