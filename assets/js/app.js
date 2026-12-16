/* MWI 生产链耗时可视化 —— 复用 ICTime 计算内核，脱离游戏运行 */
(function () {
  "use strict";

  // file:// 或隐私模式下 localStorage 可能被禁用；ICTime 内核依赖它，这里提供内存兜底
  function ensureStorage() {
    try {
      window.localStorage.setItem("__probe__", "1");
      window.localStorage.removeItem("__probe__");
      return;
    } catch (e) {}
    var mem = {};
    var shim = {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; },
      setItem: function (k, v) { mem[k] = String(v); },
      removeItem: function (k) { delete mem[k]; },
      clear: function () { mem = {}; },
      key: function (i) { var ks = Object.keys(mem); return i < ks.length ? ks[i] : null; },
    };
    Object.defineProperty(shim, "length", { get: function () { return Object.keys(mem).length; } });
    try { Object.defineProperty(window, "localStorage", { configurable: true, value: shim }); } catch (e2) { window.localStorage = shim; }
    try { Object.defineProperty(window, "sessionStorage", { configurable: true, value: shim }); } catch (e3) {}
  }
  ensureStorage();

  var SKILLS = ["milking","foraging","woodcutting","cheesesmithing","crafting","tailoring","cooking","brewing","alchemy","enhancing"];
  var SKILL_ZH = {milking:"挤奶",foraging:"采摘",woodcutting:"伐木",cheesesmithing:"奶酪锻造",crafting:"制作",tailoring:"缝纫",cooking:"烹饪",brewing:"冲泡",alchemy:"炼金",enhancing:"强化"};
  var SLOT_ORDER = ["head","body","legs","feet","hands","neck","ring","earrings","pouch","back","trinket","charm","main_hand","off_hand","two_hand"];
  var SLOT_ZH = {head:"头部",body:"身体",legs:"腿部",feet:"脚部",hands:"手部",neck:"颈部",ring:"戒指",earrings:"耳环",pouch:"背包",back:"披风",trinket:"饰品",charm:"护符",main_hand:"主手",off_hand:"副手",two_hand:"双手"};
  var KIND_ZH = {action:"合成 / 采集",alchemy:"炼金",gem_transmute:"宝石转化",combat_material_transmute:"战斗材料转化",shop_purchase:"商店购买",labyrinth_token:"迷宫兑换",artisan_crate:"工匠箱",loot_container:"开箱期望",protection_shard:"保护碎片",star_fragment:"星光碎片",sunstone:"太阳石",task_shop:"任务商店",dungeon:"地牢 / 战斗产出",enhance:"强化",enhance_part:"强化成本",raw:"基础材料",unknown:"来源未知","depth-limit":"已折叠",cycle:"循环引用"};
  var ROOM_ZH = {archery_range:"射箭场",armory:"军械库",brewery:"酿酒厂",dairy_barn:"奶牛棚",dining_room:"餐厅",dojo:"道场",forge:"锻炉",garden:"花园",gym:"健身房",kitchen:"厨房",laboratory:"实验室",library:"图书馆",log_shed:"木料棚",mystical_study:"神秘学书房",observatory:"天文台",sewing_parlor:"缝纫室",workshop:"工坊"};
  var BUFF_ZH = {production_efficiency:"生产效率",gathering_quantity:"采集数量",combat_drop_quantity:"战斗掉落数量",experience:"经验",force_skilling:"力量（技能）",rarity_skilling:"稀有（技能）",scholar_skilling:"学者（技能）",spirit_skilling:"精神（技能）",tempo_skilling:"节奏（技能）"};

  var CLIENT = null, API = null, CONF = null;
  var unitCache = new Map(), bdCache = new Map();
  var expanded = new Set();
  var idx = { byHrid:{}, list:[], tools:{}, teas:{}, gear:{} };
  var lastRun = null;
  var calcTimer = 0;

  // ---------------- 工具函数 ----------------
  function $(sel, root) { return (root || document).querySelector(sel); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function last(s) { return String(s || "").split("/").pop(); }
  function num(v, d) { var n = Number(v); return Number.isFinite(n) ? n : (d == null ? 0 : d); }
  function fmtNum(v, dec) {
    if (!Number.isFinite(v)) return "—";
    var d = dec == null ? (Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2) : dec;
    return v.toLocaleString("zh-CN", { maximumFractionDigits: d, minimumFractionDigits: 0 });
  }
  function fmtDur(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "0s";
    if (sec < 60) return (sec >= 10 ? sec.toFixed(1) : sec.toFixed(2)) + "s";
    if (sec < 3600) {
      var m = Math.floor(sec / 60), s = Math.round(sec % 60);
      if (s === 60) { m += 1; s = 0; }
      return m + "m" + (s < 10 ? "0" + s : s) + "s";
    }
    if (sec < 86400) {
      var h = Math.floor(sec / 3600), mm = Math.round((sec % 3600) / 60);
      if (mm === 60) { h += 1; mm = 0; }
      return h + "h" + (mm < 10 ? "0" + mm : mm) + "m";
    }
    var d = Math.floor(sec / 86400), hh = Math.round((sec % 86400) / 3600);
    return d + "d" + (hh < 10 ? "0" + hh : hh) + "h";
  }
  function pct(v) { return (v * 100).toFixed(v >= 0.1 ? 0 : 1) + "%"; }
  var ZH = null;
  try {
    var zhBox = document.getElementById("item-zh");
    if (zhBox && zhBox.textContent.trim()) ZH = JSON.parse(zhBox.textContent);
  } catch (e) { ZH = null; }

  function itemName(hrid, fallback) {
    if (ZH && ZH[hrid]) return ZH[hrid];
    try {
      var n = API && API.getLocalizedItemName ? API.getLocalizedItemName(hrid) : "";
      if (n) return n;
    } catch (e) {}
    var it = CLIENT && CLIENT.itemDetailMap && CLIENT.itemDetailMap[hrid];
    return (it && it.name) || fallback || last(hrid);
  }

  // ---------------- 数据装载 ----------------
  function b64ToBytes(b64) {
    var bin = atob(b64), len = bin.length, out = new Uint8Array(len);
    for (var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  async function inflateClient() {
    var plain = document.getElementById("client-json");
    if (plain && plain.textContent.trim()) return JSON.parse(plain.textContent);
    var box = document.getElementById("client-gz");
    if (!box) throw new Error("内置游戏数据缺失");
    var bytes = b64ToBytes(box.textContent.trim());
    if (typeof DecompressionStream === "function") {
      var ds = new DecompressionStream("gzip");
      var writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      var reader = ds.readable.getReader();
      var chunks = [], total = 0;
      for (;;) {
        var step = await reader.read();
        if (step.done) break;
        chunks.push(step.value);
        total += step.value.length;
      }
      var merged = new Uint8Array(total), offset = 0;
      for (var i = 0; i < chunks.length; i++) { merged.set(chunks[i], offset); offset += chunks[i].length; }
      return JSON.parse(new TextDecoder("utf-8").decode(merged));
    }
    throw new Error("当前浏览器不支持 DecompressionStream，请使用 Chrome / Edge 110+ 打开");
  }

  function readHashConf() {
    var h = location.hash || "";
    var m = h.match(/conf=([^&]+)/);
    if (!m) return null;
    try {
      var b = m[1].replace(/-/g, "+").replace(/_/g, "/");
      while (b.length % 4) b += "=";
      var json = decodeURIComponent(escape(atob(b)));
      return JSON.parse(json);
    } catch (e) { return null; }
  }
  function defaultConf() {
    var raw = document.getElementById("default-conf");
    return JSON.parse(raw.textContent);
  }
  function loadConf() {
    var fromHash = readHashConf();
    if (fromHash) return normalizeConf(fromHash);
    try {
      var s = localStorage.getItem("mwi_planner_conf_v2");
      if (s) return normalizeConf(JSON.parse(s));
    } catch (e) {}
    return normalizeConf(defaultConf());
  }
  function normalizeConf(c) {
    c = c || {};
    c.targets = Array.isArray(c.targets) ? c.targets.filter(function (t) { return t && t.item; }) : [];
    if (!c.targets.length) c.targets = [{ item: "/items/expert_beacon", qty: 1, enh: 0 }];
    c.targets.forEach(function (t) {
      t.qty = Math.max(1, num(t.qty, 1));
      t.enh = Math.max(0, Math.min(20, Math.floor(num(t.enh, 0))));
    });
    c.loadouts = c.loadouts || {};
    c.view = c.view === "topo" ? "topo" : "tree";
    c.comm = c.comm || {};
    c.shrine = c.shrine || {};
    c.rooms = c.rooms || {};
    SKILLS.forEach(function (s) {
      var lo = c.loadouts[s] || {};
      lo.level = Math.max(1, Math.floor(num(lo.level, 1)));
      lo.tool = lo.tool || "";
      lo.toolEnh = Math.max(0, Math.min(20, Math.floor(num(lo.toolEnh, 0))));
      lo.gear = lo.gear || {};
      lo.gearEnh = lo.gearEnh || {};
      lo.teas = Array.isArray(lo.teas) ? lo.teas.slice(0, 3) : ["", "", ""];
      while (lo.teas.length < 3) lo.teas.push("");
      c.loadouts[s] = lo;
    });
    return c;
  }
  function saveConf() {
    try { localStorage.setItem("mwi_planner_conf_v2", JSON.stringify(CONF)); } catch (e) {}
  }

  // ---------------- 引擎 ----------------
  function bootEngine() {
    // 两种装载方式：单文件版把源码内嵌在 #ictime-src 里在线 eval；
    // 站点版由 <script src="assets/js/ictime.js"> 直接执行（此时 #ictime-src 为空）。
    var holder = document.getElementById("ictime-src");
    var src = holder ? holder.textContent : "";
    if (src && src.trim()) {
      try { (0, eval)(src); } catch (e) { throw new Error("ICTime 脚本执行失败：" + e.message); }
    }
    API = window.__ICTIME_OFFLINE__;
    if (!API) throw new Error("ICTime 内核未暴露（assets/js/ictime.js 是否加载失败？）");
    try { window.__ICTIME_DEBUG__.setAutoShowTimePanelEnabled(false); } catch (e) {}
  }

  // 等价于游戏把 init_client_data 写进 localStorage 后再被脚本解析：
  // 脚本内部所有 openableLootDropMap / 商人 / 地牢等字典都从 cachedInitClientData 读取
  function primeClientData(data) {
    API.updateClientData(data);
    try {
      API.state.cachedInitClientData = data;
      API.state.cachedInitClientDataRaw = "offline";
      API.state.runtimeCharacterId = "planner";
    } catch (e) {}
  }

  function synthCharacter() {
    var characterSkillMap = {};
    SKILLS.forEach(function (s) {
      characterSkillMap["/skills/" + s] = { skillHrid: "/skills/" + s, level: num(CONF.loadouts[s].level, 1), experience: 0 };
    });
    var characterLoadoutDict = {}, characterItemMap = {}, id = 1;
    SKILLS.forEach(function (s, i) {
      var lo = CONF.loadouts[s], wearableMap = {};
      function add(loc, hrid, enh) {
        if (!hrid) return;
        wearableMap[loc] = id + "::" + loc + "::" + hrid + "::" + num(enh, 0);
        characterItemMap[id] = { id: id, itemHrid: hrid, itemLocationHrid: loc, enhancementLevel: num(enh, 0), count: 1 };
        id += 1;
      }
      if (lo.tool) add("/item_locations/" + s + "_tool", lo.tool, lo.toolEnh);
      SLOT_ORDER.forEach(function (slot) {
        if (lo.gear[slot]) add("/item_locations/" + slot, lo.gear[slot], lo.gearEnh[slot]);
      });
      characterLoadoutDict[i + 1] = {
        id: i + 1,
        name: s,
        actionTypeHrid: "/action_types/" + s,
        isDefault: true,
        useExactEnhancement: true,
        wearableMap: wearableMap,
        drinkItemHrids: lo.teas.filter(Boolean),
      };
    });
    var actionTypeDrinkSlotsMap = {};
    SKILLS.forEach(function (s) {
      actionTypeDrinkSlotsMap["/action_types/" + s] = CONF.loadouts[s].teas.filter(Boolean).map(function (h) { return { itemHrid: h }; });
    });
    var characterHouseRoomMap = {};
    Object.keys(CONF.rooms).forEach(function (k) { characterHouseRoomMap[k] = { hrid: k, level: num(CONF.rooms[k], 0) }; });
    return {
      characterSkillMap: characterSkillMap,
      characterItemMap: characterItemMap,
      characterItemByLocationMap: characterItemMap,
      characterLoadoutDict: characterLoadoutDict,
      actionTypeDrinkSlotsMap: actionTypeDrinkSlotsMap,
      characterHouseRoomMap: characterHouseRoomMap,
      characterInfo: { name: "planner" },
      characterSetting: { name: "planner" },
      currentCharacterName: "planner",
    };
  }

  // 等级 -> buff 数值，与游戏一致：flat + flatLevel*(lv-1) + ratio + ratioLevel*(lv-1)
  function lvBuff(buff, level) {
    if (!(level > 0)) return 0;
    return num(buff.flatBoost) + num(buff.flatBoostLevelBonus) * (level - 1) +
      num(buff.ratioBoost) + num(buff.ratioBoostLevelBonus) * (level - 1);
  }
  function scaled(buff, level) {
    return { uniqueHrid: buff.uniqueHrid, typeHrid: buff.typeHrid, flatBoost: lvBuff(buff, level) };
  }
  function synthBuffs() {
    var ats = SKILLS.map(function (s) { return "/action_types/" + s; });
    var community = {}, house = {}, guild = {};
    ats.forEach(function (at) {
      var cl = [], hl = [], gl = [];
      Object.keys(CLIENT.communityBuffTypeDetailMap || {}).forEach(function (hrid) {
        var def = CLIENT.communityBuffTypeDetailMap[hrid];
        var usable = def.usableInActionTypeMap || {};
        if (Object.keys(usable).length && !usable[at]) return;
        var lv = num(CONF.comm[hrid], 0);
        if (lv > 0) { var b = scaled(def.buff, lv); if (b.flatBoost) cl.push(b); }
      });
      Object.keys(CLIENT.houseRoomDetailMap || {}).forEach(function (hrid) {
        var def = CLIENT.houseRoomDetailMap[hrid];
        var lv = num(CONF.rooms[hrid], 0);
        if (!(lv > 0)) return;
        var usable = def.usableInActionTypeMap || {};
        if (usable[at]) {
          (def.actionBuffs || []).forEach(function (b) { var sb = scaled(b, lv); if (sb.flatBoost) hl.push(sb); });
        }
        (def.globalBuffs || []).forEach(function (b) { var sb = scaled(b, lv); if (sb.flatBoost) hl.push(sb); });
      });
      Object.keys(CLIENT.guildBuffDetailMap || {}).forEach(function (hrid) {
        var def = CLIENT.guildBuffDetailMap[hrid];
        if (def.isCombat) return;
        var lv = num(CONF.shrine[hrid], 0);
        if (!(lv > 0)) return;
        (def.buffs || []).forEach(function (b) { var sb = scaled(b, lv); if (sb.flatBoost) gl.push(sb); });
      });
      community[at] = cl; house[at] = hl; guild[at] = gl;
    });
    return {
      communityActionTypeBuffsDict: community,
      houseActionTypeBuffsDict: house,
      guildActionTypeBuffsDict: guild,
      achievementActionTypeBuffsDict: {},
      mooPassActionTypeBuffsDict: {},
    };
  }

  function applyConf() {
    var data = synthCharacter();
    var buffs = synthBuffs();
    for (var k in buffs) data[k] = buffs[k];
    API.updateCharacterData(data, { refreshTooltips: false });
    applyTimeCalc();
    unitCache.clear(); bdCache.clear();
  }

  // ---------------- 计算 ----------------
  function unitOf(hrid) {
    if (unitCache.has(hrid)) return unitCache.get(hrid);
    var v = 0;
    try { v = Number(API.calculateItemSeconds(hrid)); } catch (e) { v = 0; }
    if (!Number.isFinite(v) || v < 0) v = 0;
    unitCache.set(hrid, v);
    return v;
  }
  function bdOf(hrid) {
    if (bdCache.has(hrid)) return bdCache.get(hrid);
    var bd = null;
    try { bd = API.getStructuredTooltipBreakdown(hrid); } catch (e) { bd = null; }
    bdCache.set(hrid, bd);
    return bd;
  }
  function reasonOf(hrid) {
    try { return API.state.itemFailureReasonCache.get(hrid) || ""; } catch (e) { return ""; }
  }

  function makeNode(hrid, qty, stack, key, depth) {
    var node = {
      key: key, hrid: hrid, name: itemName(hrid), qty: qty, depth: depth,
      unit: unitOf(hrid), bd: bdOf(hrid), stack: stack, children: null,
    };
    node.total = node.unit * qty;
    return node;
  }
  // ---- 强化：直接向 ICTime 要“强化到 +N 的方案”，再把它摊成成本节点 ----
  function enhPlan(hrid, level) {
    if (!(level > 0)) return null;
    try {
      var p = API.getEnhancingRecommendationForItem(hrid, level);
      if (p && Number.isFinite(Number(p.totalSeconds))) return p;
    } catch (e) {}
    return null;
  }

  function makeEnhNode(hrid, qty, level, key, depth, stack) {
    var plan = enhPlan(hrid, level);
    var node = {
      key: key, hrid: hrid, name: itemName(hrid) + " +" + level, qty: qty, depth: depth,
      level: level, bd: { kind: "enhance", level: level, plan: plan }, stack: stack || [],
      children: null, unit: plan ? Math.max(0, num(plan.totalSeconds)) : 0,
    };
    node.total = node.unit * qty;
    return node;
  }

  function ensureChildren(node) {
    if (node.children) return node.children;
    var kids = [];
    var bd = node.bd;

    if (bd && bd.kind === "enhance") {
      var plan = bd.plan, ks = node.key, d = node.depth;
      function part(label, unit, qty, cls) {
        var u = Math.max(0, num(unit)), q = Math.max(0, num(qty));
        kids.push({
          key: ks + "/p" + kids.length, hrid: "", name: label, qty: q, depth: d + 1,
          unit: u, bd: { kind: "enhance_part" }, stack: node.stack, children: [],
          total: u * q, partCls: cls,
        });
      }
      if (plan && plan.mirrorMerge) {
        var mm = plan.mirrorMerge;
        (mm.equipment || []).forEach(function (e, i) {
          part(itemName(e.itemHrid) + " +" + num(e.level, 0), e.seconds, num(e.count), "mat");
        });
        part("哲学家之镜", mm.mirrorSeconds, num(mm.mirrorCount, 1) || 1, "protect");
        if (num(mm.actionSeconds) > 0) part("强化行动", mm.actionSeconds, 1, "action");
        if (num(mm.teaSeconds) > 0) part("茶饮", mm.teaSeconds, 1, "tea");
      } else if (plan && d < 30) {
        var base = makeNode(node.hrid, 1, node.stack.concat([node.hrid]), ks + "/base", d + 1);
        base.unit = Math.max(0, num(plan.baseItemSeconds, base.unit));
        base.total = base.unit * base.qty;
        base.isBaseOfEnhance = true;
        kids.push(base);
        if (num(plan.attempts) > 0) {
          part("强化行动（每次）", plan.attemptSeconds, plan.attempts, "action");
          (plan.enhancementMaterialCounts || []).forEach(function (m) {
            if (!(num(m.countPerAttempt) > 0)) return;
            var totalCount = num(m.countPerAttempt) * num(plan.attempts);
            if (m.itemHrid === "/items/coin") { part("金币（每次）", 0, totalCount, "coin"); return; }
            part(String(m.itemHrid ? itemName(m.itemHrid) : m.itemName) + "（每次）", m.secondsPerItem, totalCount, "mat");
          });
          if (num(plan.teaSecondsPerAttempt) > 0) part("茶饮（每次）", plan.teaSecondsPerAttempt, plan.attempts, "tea");
          if (num(plan.protects) > 0 && num(plan.protectionSecondsPerItem) > 0) {
            var pName = plan.recommendMaterialHrid ? itemName(plan.recommendMaterialHrid) : String(plan.recommendMaterialName || "");
            part("保护材料 · " + pName +
              (num(plan.recommendProtectAt) > 0 ? "（+" + num(plan.recommendProtectAt) + " 起保护）" : ""),
              plan.protectionSecondsPerItem, num(plan.protects), "protect");
          }
        }
      }
      node.children = kids;
      return kids;
    }

    if (bd && bd.kind === "action" && node.depth < 30) {
      var outCount = num(bd.effectiveOutputCount || bd.displayOutputCount, 1) || 1;
      var nextStack = node.stack.concat([node.hrid]);
      (bd.inputs || []).forEach(function (inp, i) {
        if (!inp || !inp.itemHrid) return;
        var perCraft = num(inp.count, 0);
        var childQty = (node.qty * perCraft) / outCount;
        if (!(perCraft > 0)) return;
        var child = makeNode(inp.itemHrid, childQty, nextStack, node.key + "/" + i, node.depth + 1);
        child.perCraft = perCraft;
        child.inputSecondsPerItem = num(inp.secondsPerItem, child.unit);
        child.share = node.unit > 0 ? (perCraft * child.inputSecondsPerItem) / outCount : 0;
        child.sharePercent = node.unit > 0 ? (child.share / node.unit) * 100 : 0;
        child.inCycle = node.stack.indexOf(inp.itemHrid) >= 0;
        kids.push(child);
      });
    }
    node.children = kids;
    return kids;
  }

  function compositionOf(node) {
    var bd = node.bd;
    if (!bd || bd.kind !== "action") return null;
    var outCount = num(bd.effectiveOutputCount || bd.displayOutputCount, 1) || 1;
    return {
      action: num(bd.actionSeconds) / outCount,
      material: num(bd.inputSecondsTotal) / outCount,
      tea: num(bd.teaSecondsTotal) / outCount,
      offset: num(bd.offsetSecondsTotal) / outCount,
      outCount: outCount,
    };
  }

  var seeded = false;
  function seedExpanded(node, depth) {
    if (depth > 1) return;
    var kids = ensureChildren(node);
    if (kids.length) {
      expanded.add(node.key);
      kids.forEach(function (k) { seedExpanded(k, depth + 1); });
    }
  }

  function runAll() {
    var t0 = performance.now();
    applyConf();
    var results = [];
    CONF.targets.forEach(function (t, ti) {
      var hrid = t.item, qty = Math.max(0, num(t.qty, 1));
      var enh = Math.max(0, Math.min(20, Math.floor(num(t.enh, 0))));
      var tree = enh > 0 ? makeEnhNode(hrid, qty, enh, "t" + ti, 0, []) : makeNode(hrid, qty, [], "t" + ti, 0);
      if (!seeded) seedExpanded(tree, 0);
      var share = null;
      try { share = API.getItemTimeShareBreakdown(hrid, enh); } catch (e) { share = null; }
      results.push({ target: t, tree: tree, share: share, reason: reasonOf(hrid), enh: enh });
    });
    seeded = true;
    var ms = performance.now() - t0;
    lastRun = { results: results, ms: ms };
    return lastRun;
  }

  // ---------------- 索引（下拉框用） ----------------
  function buildIndexes() {
    idx.byHrid = CLIENT.itemDetailMap || {};
    idx.list = Object.keys(idx.byHrid).map(function (h) {
      return { hrid: h, name: itemName(h) };
    }).sort(function (a, b) { return a.name.localeCompare(b.name, "zh-CN"); });

    SKILLS.forEach(function (s) {
      idx.tools[s] = Object.keys(idx.byHrid).filter(function (h) {
        var eq = idx.byHrid[h].equipmentDetail;
        return eq && eq.type === "/equipment_types/" + s + "_tool";
      }).sort(function (a, b) {
        return num(idx.byHrid[a].itemLevel) - num(idx.byHrid[b].itemLevel);
      }).map(function (h) {
        var eq = idx.byHrid[h].equipmentDetail || {};
        var st = eq.noncombatStats || {};
        var speed = st[s + "Speed"] || 0, eff = st[s + "Efficiency"] || 0;
        var tag = speed ? "速度 +" + Math.round(speed * 100) + "%" : eff ? "效率 +" + Math.round(eff * 100) + "%" : "";
        return { hrid: h, name: itemName(h), tag: tag };
      });
      idx.teas["/action_types/" + s] = Object.keys(idx.byHrid).filter(function (h) {
        var it = idx.byHrid[h], cd = it.consumableDetail;
        return it.categoryHrid === "/item_categories/drink" && cd && cd.usableInActionTypeMap && cd.usableInActionTypeMap["/action_types/" + s];
      }).sort(function (a, b) { return num(idx.byHrid[a].itemLevel) - num(idx.byHrid[b].itemLevel); })
        .map(function (h) {
          var cd = idx.byHrid[h].consumableDetail || {};
          var buffs = (cd.buffs || []).map(function (b) {
            var t = last(b.typeHrid).replace(/_/g, " ");
            var v = num(b.flatBoost) ? Math.round(num(b.flatBoost) * 100) + "%" : Math.round(num(b.ratioBoost) * 100) + "%";
            return t + " " + v;
          });
          return { hrid: h, name: itemName(h), tag: buffs.join(" · ") };
        });
      idx.gear[s] = {};
      SLOT_ORDER.forEach(function (slot) {
        idx.gear[s][slot] = Object.keys(idx.byHrid).filter(function (h) {
          var eq = idx.byHrid[h].equipmentDetail;
          return eq && eq.type === "/equipment_types/" + slot;
        }).sort(function (a, b) { return num(idx.byHrid[a].itemLevel) - num(idx.byHrid[b].itemLevel); })
          .map(function (h) { return { hrid: h, name: itemName(h) }; });
      });
    });
  }

  // ---------------- 渲染：左栏 ----------------
  function renderTargets() {
    var wrap = $("#targetList");
    wrap.innerHTML = "";
    CONF.targets.forEach(function (t, i) {
      var row = el("div", "tgt-row");
      row.dataset.i = i;
      var combo = el("div", "combo");
      var input = el("input", "item-search");
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.placeholder = "搜索物品名 / hrid…";
      input.value = itemName(t.item);
      var list = el("div", "combo-list");
      list.hidden = true;
      combo.appendChild(input);
      combo.appendChild(list);
      setupCombo(input, list, function (hrid) {
        t.item = hrid;
        input.value = itemName(hrid);
        saveConf();
        scheduleCalc();
      }, function (v) {
        t.item = v;
        saveConf();
        scheduleCalc();
      });
      var qty = el("input", "qty");
      qty.type = "number"; qty.min = "1"; qty.step = "1"; qty.value = t.qty;
      qty.title = "目标数量";
      qty.addEventListener("change", function () { t.qty = Math.max(1, num(qty.value, 1)); saveConf(); scheduleCalc(); });
      var enh = el("input", "enh");
      enh.type = "number"; enh.min = "0"; enh.max = "20"; enh.step = "1";
      enh.value = num(t.enh, 0);
      enh.title = "目标强化等级（0–20）：按 ICTime 强化方案计算期望尝试、材料与保护消耗";
      enh.addEventListener("change", function () {
        t.enh = Math.max(0, Math.min(20, Math.floor(num(enh.value, 0))));
        enh.value = t.enh;
        saveConf(); scheduleCalc();
      });
      var del = el("button", "del", "✕");
      del.title = "移除";
      del.addEventListener("click", function () {
        CONF.targets.splice(i, 1);
        if (!CONF.targets.length) CONF.targets.push({ item: "/items/expert_beacon", qty: 1, enh: 0 });
        saveConf(); renderTargets(); scheduleCalc();
      });
      row.appendChild(combo);
      row.appendChild(el("span", "x", "×"));
      row.appendChild(qty);
      row.appendChild(el("span", "x", "+"));
      row.appendChild(enh);
      row.appendChild(del);
      wrap.appendChild(row);
    });
  }

  function setupCombo(input, list, onPick, onText) {
    var active = -1, options = [];
    function close() { list.hidden = true; list.innerHTML = ""; active = -1; options = []; }
    function open(q) {
      var key = String(q || "").trim().toLowerCase();
      var pool = idx.list;
      var hits = [];
      if (key) {
        for (var i = 0; i < pool.length && hits.length < 60; i++) {
          var it = pool[i];
          if (it.name.toLowerCase().indexOf(key) >= 0 || it.hrid.toLowerCase().indexOf(key) >= 0) hits.push(it);
        }
      } else {
        hits = pool.slice(0, 40);
      }
      list.innerHTML = "";
      if (!hits.length) { list.appendChild(el("div", "combo-empty", "没有匹配的物品")); }
      hits.forEach(function (it) {
        var o = el("div", "combo-opt");
        o.appendChild(el("span", "", it.name));
        o.appendChild(el("small", "", last(it.hrid)));
        o.addEventListener("mousedown", function (ev) {
          ev.preventDefault();
          close();
          onPick(it.hrid);
        });
        list.appendChild(o);
      });
      options = hits;
      var r = input.getBoundingClientRect();
      list.style.left = r.left + "px";
      list.style.top = (r.bottom + 4) + "px";
      list.style.width = Math.max(240, r.width) + "px";
      list.style.maxHeight = "300px";
      list.hidden = false;
    }
    input.addEventListener("focus", function () { open(input.value || ""); });
    input.addEventListener("input", function () { open(input.value); onText && onText(input.value); });
    input.addEventListener("blur", function () { setTimeout(close, 120); });
    input.addEventListener("keydown", function (e) {
      if (list.hidden) return;
      var opts = list.querySelectorAll(".combo-opt");
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length;
        for (var i = 0; i < opts.length; i++) opts[i].style.background = i === active ? "rgba(242,181,68,.16)" : "";
      } else if (e.key === "Enter") {
        e.preventDefault();
        var pick = options[active >= 0 ? active : 0];
        if (pick) { close(); input.value = pick.name; onPick(pick.hrid); }
      } else if (e.key === "Escape") { close(); }
    });
  }

  var uiSkill = "milking";

  function renderSkillTabs() {
    var tabs = $("#skillTabs");
    tabs.innerHTML = "";
    SKILLS.forEach(function (s) {
      var b = el("button", s === uiSkill ? "on" : "", SKILL_ZH[s]);
      b.dataset.skill = s;
      b.addEventListener("click", function () { uiSkill = s; renderSkillTabs(); renderRole(); });
      tabs.appendChild(b);
    });
  }

  function renderRole() {
    var lo = CONF.loadouts[uiSkill];
    $("#loLevel").value = lo.level;
    var toolSel = $("#loTool");
    toolSel.innerHTML = "";
    toolSel.appendChild(new Option("（不用工具）", ""));
    (idx.tools[uiSkill] || []).forEach(function (t) {
      toolSel.appendChild(new Option(t.name + (t.tag ? "  " + t.tag : ""), t.hrid));
    });
    toolSel.value = lo.tool || "";
    $("#loToolEnh").value = lo.toolEnh;

    var grid = $("#gearGrid");
    grid.innerHTML = "";
    SLOT_ORDER.forEach(function (slot) {
      if (slot.indexOf("_hand") >= 0 || slot === "two_hand") return;
      var cur = lo.gear[slot] || "";
      var lab = el("label");
      lab.appendChild(el("span", "gn", SLOT_ZH[slot] || slot));
      var sel = el("select");
      sel.appendChild(new Option("—", ""));
      (idx.gear[uiSkill][slot] || []).forEach(function (g) {
        sel.appendChild(new Option(g.name, g.hrid));
      });
      sel.value = cur;
      sel.addEventListener("change", function () {
        if (sel.value) lo.gear[slot] = sel.value; else delete lo.gear[slot];
        saveConf(); renderRoleSummary(); scheduleCalc();
      });
      var enh = el("input", "enh");
      enh.type = "number"; enh.min = "0"; enh.max = "20"; enh.step = "1";
      enh.title = "强化等级";
      enh.value = num(lo.gearEnh[slot], 0);
      enh.addEventListener("change", function () {
        lo.gearEnh[slot] = Math.max(0, Math.min(20, Math.floor(num(enh.value, 0))));
        saveConf(); renderRoleSummary(); scheduleCalc();
      });
      lab.appendChild(sel);
      lab.appendChild(enh);
      grid.appendChild(lab);
    });

    var teaWrap = $("#teaSlots");
    teaWrap.innerHTML = "";
    for (var i = 0; i < 3; i++) {
      (function (slot) {
        var sel = el("select");
        sel.appendChild(new Option("（空）", ""));
        (idx.teas["/action_types/" + uiSkill] || []).forEach(function (t) {
          sel.appendChild(new Option(t.name + (t.tag ? "  " + t.tag : ""), t.hrid));
        });
        sel.value = lo.teas[slot] || "";
        sel.addEventListener("change", function () {
          lo.teas[slot] = sel.value;
          saveConf(); renderRoleSummary(); scheduleCalc();
        });
        teaWrap.appendChild(sel);
      })(i);
    }

    $("#loLevel").onchange = function () {
      lo.level = Math.max(1, Math.floor(num($("#loLevel").value, 1)));
      $("#loLevel").value = lo.level;
      saveConf(); renderRoleSummary(); scheduleCalc();
    };
    toolSel.onchange = function () {
      lo.tool = toolSel.value;
      saveConf(); renderRoleSummary(); scheduleCalc();
    };
    $("#loToolEnh").onchange = function () {
      lo.toolEnh = Math.max(0, Math.min(20, Math.floor(num($("#loToolEnh").value, 0))));
      $("#loToolEnh").value = lo.toolEnh;
      saveConf(); renderRoleSummary(); scheduleCalc();
    };
    renderRoleSummary();
  }

  function buffSum(at, typeHrid) {
    var total = 0;
    ["communityActionTypeBuffsDict", "houseActionTypeBuffsDict", "guildActionTypeBuffsDict"].forEach(function (k) {
      var list = (API.state[k] || {})[at] || [];
      list.forEach(function (b) { if (b.typeHrid === typeHrid) total += num(b.flatBoost); });
    });
    return total;
  }

  function renderRoleSummary() {
    var box = $("#loSum");
    if (!API) { box.textContent = ""; return; }
    var at = "/action_types/" + uiSkill;
    var totals = {};
    try { totals = (API.getNoncombatLoadoutBonuses(at) || {}).totals || {}; } catch (e) { totals = {}; }
    var eqSpeed = num(totals[uiSkill + "Speed"]);
    var eqEff = num(totals[uiSkill + "Efficiency"]);
    var gSpeed = buffSum(at, "/buff_types/action_speed");
    var gEff = buffSum(at, "/buff_types/efficiency");
    var gQty = buffSum(at, "/buff_types/gathering");
    var parts = [];
    parts.push("装备：速度 +" + Math.round(eqSpeed * 100) + "% · 效率 +" + Math.round(eqEff * 100) + "%");
    parts.push("全局：速度 +" + (gSpeed * 100).toFixed(1) + "% · 效率 +" + (gEff * 100).toFixed(1) + "%" + (gQty ? " · 产量 +" + (gQty * 100).toFixed(1) + "%" : ""));
    box.innerHTML = "";
    parts.forEach(function (p) { box.appendChild(el("div", "", p)); });
  }

  function renderGlobal() {
    var comm = $("#commGrid");
    comm.innerHTML = "";
    Object.keys(CLIENT.communityBuffTypeDetailMap || {}).forEach(function (hrid) {
      var def = CLIENT.communityBuffTypeDetailMap[hrid];
      var label = BUFF_ZH[last(hrid)] || def.name || last(hrid);
      comm.appendChild(levelRow(label, num(CONF.comm[hrid], 0), 20, function (v) {
        CONF.comm[hrid] = v; saveConf(); scheduleCalc();
      }));
    });
    var shrine = $("#shrineGrid");
    shrine.innerHTML = "";
    Object.keys(CLIENT.guildBuffDetailMap || {}).forEach(function (hrid) {
      var def = CLIENT.guildBuffDetailMap[hrid];
      if (def.isCombat) return;
      var label = BUFF_ZH[last(hrid)] || def.name || last(hrid);
      shrine.appendChild(levelRow(label, num(CONF.shrine[hrid], 0), 20, function (v) {
        CONF.shrine[hrid] = v; saveConf(); scheduleCalc();
      }));
    });
    var rooms = $("#roomGrid");
    rooms.innerHTML = "";
    Object.keys(CLIENT.houseRoomDetailMap || {}).forEach(function (hrid) {
      var label = ROOM_ZH[last(hrid)] || last(hrid);
      rooms.appendChild(levelRow(label, num(CONF.rooms[hrid], 0), 8, function (v) {
        CONF.rooms[hrid] = v; saveConf(); scheduleCalc();
      }));
    });
  }
  function levelRow(label, value, max, onChange) {
    var row = el("label", "lvl-row");
    row.appendChild(el("span", "bn", label));
    var inp = el("input");
    inp.type = "number"; inp.min = "0"; inp.max = String(max); inp.step = "1"; inp.value = value;
    inp.addEventListener("change", function () {
      var v = Math.max(0, Math.min(max, Math.floor(num(inp.value, 0))));
      inp.value = v;
      onChange(v);
    });
    row.appendChild(inp);
    return row;
  }

  // ---------------- 地牢与迷宫（ICTime 时间计算的输入） ----------------
  function timeCalcConf() {
    CONF.timeCalc = CONF.timeCalc || {};
    CONF.timeCalc.dungeons = CONF.timeCalc.dungeons || {};
    CONF.timeCalc.fragments = CONF.timeCalc.fragments || {};
    CONF.timeCalc.mirror = CONF.timeCalc.mirror || { hours: 5, floor: 12 };
    return CONF.timeCalc;
  }

  function dungeonCatalog() {
    try { return API.getDungeonTimeCatalog(); } catch (e) { return null; }
  }

  // 把界面上的地牢/迷宫配置翻译成 ICTime 的 timeCalculatorEntries
  function applyTimeCalc() {
    var cat = dungeonCatalog();
    if (!cat || !API.applyTimeCalculator) return;
    var tc = timeCalcConf();
    var entries = [];
    Object.keys(cat.chests).forEach(function (chest) {
      var info = cat.chests[chest];
      var cfg = tc.dungeons[chest] || {};
      var minutes = num(cfg.m, 0), refMinutes = num(cfg.rm, 0), tier = Math.floor(num(cfg.tier, 0));
      if (!(minutes > 0)) return;
      entries.push({ id: "base-" + chest, itemHrid: chest, runMinutes: minutes, quantityPer24h: 0, dungeonTier: 0, partyCount: 1 });
      if (tier > 0 && refMinutes > 0 && info.refinementChestItemHrid) {
        entries.push({
          id: "ref-" + chest, itemHrid: info.refinementChestItemHrid,
          runMinutes: refMinutes, quantityPer24h: 0, dungeonTier: tier, partyCount: 1,
        });
      }
    });
    (cat.combatDrops || new Set()).forEach(function (h) {
      var v = num(tc.fragments[h], 0);
      if (v > 0) entries.push({ id: "frag-" + h, itemHrid: h, runMinutes: 0, quantityPer24h: v, dungeonTier: 0, partyCount: 1 });
    });
    API.applyTimeCalculator({
      entries: entries,
      mirror: { labyrinthHours: num(tc.mirror.hours, 0), labyrinthFloor: Math.floor(num(tc.mirror.floor, 0)) },
    });
  }

  function numBox(label, value, step, onChange) {
    var wrap = el("label", "num-box");
    var inp = el("input");
    inp.type = "number"; inp.min = "0"; inp.step = step || "1"; inp.value = value;
    inp.addEventListener("change", function () {
      var v = num(inp.value, 0);
      if (v < 0) v = 0;
      inp.value = v;
      onChange(v);
    });
    wrap.appendChild(inp);
    wrap.appendChild(el("span", "", label));
    return wrap;
  }

  function renderTimeCalc() {
    var cat = dungeonCatalog();
    if (!cat) return;
    var tc = timeCalcConf();

    var dg = $("#dungeonGrid");
    dg.innerHTML = "";
    Object.keys(cat.chests).forEach(function (chest) {
      var info = cat.chests[chest];
      var cfg = tc.dungeons[chest] = tc.dungeons[chest] || { m: 0, rm: 0, tier: 0 };
      if (cfg.tier == null) cfg.tier = 0;
      if (cfg.rm == null) cfg.rm = 0;
      var item = el("div", "tc-item");
      item.appendChild(el("span", "tc-name", itemName(chest) + (info.dungeonName ? " · " + info.dungeonName : "")));
      var nums = el("div", "tc-nums");
      nums.appendChild(numBox("通关分", cfg.m, "0.5", function (v) { cfg.m = v; saveConf(); scheduleCalc(); }));
      if (info.refinementChestItemHrid) {
        nums.appendChild(numBox("精炼分", cfg.rm, "0.5", function (v) { cfg.rm = v; saveConf(); scheduleCalc(); }));
        nums.appendChild(numBox("层数", cfg.tier, "1", function (v) { cfg.tier = v; saveConf(); scheduleCalc(); }));
      }
      item.appendChild(nums);
      dg.appendChild(item);
    });

    var fg = $("#fragGrid");
    fg.innerHTML = "";
    var frags = [];
    (cat.combatDrops || new Set()).forEach(function (h) { frags.push(h); });
    frags.sort(function (a, b) { return itemName(a).localeCompare(itemName(b), "zh-CN"); });
    frags.forEach(function (h) {
      var v = num(tc.fragments[h], 0);
      tc.fragments[h] = v;
      var box = numBox(itemName(h), v, "1", function (n) { tc.fragments[h] = n; saveConf(); scheduleCalc(); });
      box.className = "num-box frag-box";
      fg.appendChild(box);
    });

    var mg = $("#mirrorGrid");
    mg.innerHTML = "";
    var mitem = el("div", "tc-item");
    mitem.appendChild(el("span", "tc-name", "迷宫（残余碎片 / 精炼宝箱）"));
    var mnums = el("div", "tc-nums");
    mnums.appendChild(numBox("耗时(小时)", num(tc.mirror.hours, 0), "0.5", function (v) { tc.mirror.hours = v; saveConf(); scheduleCalc(); }));
    mnums.appendChild(numBox("到达层数", num(tc.mirror.floor, 0), "1", function (v) { tc.mirror.floor = v; saveConf(); scheduleCalc(); }));
    mitem.appendChild(mnums);
    mg.appendChild(mitem);
  }

  // ---------------- 渲染：结果 ----------------
  var viewMode = "tree";

  function syncViewSeg() {
    var seg = $("#viewSeg");
    if (!seg) return;
    Array.prototype.forEach.call(seg.querySelectorAll("button"), function (b) {
      b.classList.toggle("on", b.dataset.v === viewMode);
    });
  }
  function scheduleCalc() {
    if (calcTimer) clearTimeout(calcTimer);
    calcTimer = setTimeout(function () { calcTimer = 0; recalc(); }, 60);
  }

  function recalc() {
    var box = $("#results");
    try {
      var run = runAll();
      renderResults(box, run);
      $("#statLine").textContent = "内核：ICTime 1.0.43 · 数据 v" + (CLIENT.gameVersion || "?") + " · " + Object.keys(CLIENT.itemDetailMap || {}).length + " 物品 · 计算 " + run.ms.toFixed(0) + " ms";
    } catch (e) {
      box.innerHTML = "";
      var b = el("div", "banner err", "计算失败：" + e.message);
      box.appendChild(b);
      console.error(e);
    }
  }

  function renderResults(box, run) {
    box.innerHTML = "";
    var root = el("div", "summary");
    var totalUnit = 0, totalAll = 0;
    run.results.forEach(function (r) { totalUnit += r.tree.unit; totalAll += r.tree.total; });
    root.appendChild(kpi("单件耗时", fmtDur(run.results[0] ? run.results[0].tree.unit : 0), "", "目标物品（第一个）"));
    root.appendChild(kpi("总耗时", fmtDur(totalAll), "big", "按数量累计"));
    root.appendChild(kpi("目标数", String(run.results.length), "teal", "左侧可添加"));
    root.appendChild(kpi("计算耗时", run.ms.toFixed(0) + " ms", "blue", "内核实算"));
    box.appendChild(root);

    run.results.forEach(function (r) {
      box.appendChild(renderTargetCard(r));
    });
  }

  function kpi(label, value, cls, note) {
    var d = el("div", "kpi" + (cls ? " " + cls : ""));
    d.appendChild(el("small", "", label));
    d.appendChild(el("b", "", value));
    if (note) d.appendChild(el("em", "", note));
    return d;
  }

  function renderTargetCard(r) {
    var card = el("div", "panel");
    var head = el("div", "panel-head");
    var title = el("div", "", "");
    title.appendChild(el("span", "nm", r.tree.name));
    title.appendChild(el("span", "muted", "  ×" + fmtNum(r.tree.qty, 2) + "  ·  " + last(r.tree.hrid)));
    head.appendChild(title);
    var right = el("div", "head-right");
    if (r.enh > 0) right.appendChild(el("span", "chip enh", "强化 +" + r.enh));
    right.appendChild(el("span", "chip", "单件 " + fmtDur(r.tree.unit)));
    right.appendChild(el("span", "chip", "合计 " + fmtDur(r.tree.total)));
    head.appendChild(right);
    card.appendChild(head);

    var body = el("div", "panel-body");
    if (!(r.tree.unit > 0)) {
      var why = r.reason || "";
      var hint = "";
      if (/时间计算|24小时产量|迷宫/.test(why)) hint = "　→ 请在左侧「地牢与迷宫」面板填写对应条目。";
      var msg = r.enh > 0
        ? "ICTime 没有给出「" + r.tree.name + "」的强化方案" + (why ? "：" + why : "（缺少本体或材料的时间路径）")
        : "ICTime 没有给出这件物品的时间路径（可能是战斗掉落 / 精华 / 无配方物品）" + (why ? "：" + why : "");
      if (r.enh > 0) {
        var det = (CLIENT.itemDetailMap || {})[r.tree.hrid] || {};
        if (!(det.enhancementCosts && det.enhancementCosts.length)) {
          msg = "这件物品没有强化配方（不可强化），请把强化等级改成 0。";
          hint = "";
        }
      }
      body.appendChild(el("div", "banner err", msg + hint));
    }

    if (r.share && r.share.entries && r.share.entries.length) {
      body.appendChild(secTitle("技能时间占比"));
      body.appendChild(shareBar(r.share.entries, r.share.totalSeconds));
    }

    if (viewMode === "topo") {
      body.appendChild(secTitle("合成链拓扑（同一物品合并 · 从左到右为加工方向 · 悬停高亮上下游）"));
      body.appendChild(buildTopo(r.tree));
    } else {
      body.appendChild(secTitle("合成链（每一层都是 ICTime 的实际配方）"));
      var treeWrap = el("div", "tree");
      treeWrap.appendChild(renderNode(r.tree, true));
      body.appendChild(treeWrap);
    }

    var bases = collectBaseMaterials(r.tree);
    if (bases.length) {
      body.appendChild(secTitle("基础材料（无配方 / 无时间路径的物品）"));
      var tw = el("div", "tbl-wrap");
      var tb = el("table", "dt");
      tb.innerHTML = "<thead><tr><th>材料</th><th class='num'>需求量</th><th class='num'>小计耗时</th></tr></thead>";
      var tbody = el("tbody");
      bases.slice(0, 15).forEach(function (b) {
        var tr = el("tr");
        tr.appendChild(el("td", "nm", b.name));
        tr.appendChild(el("td", "num", fmtNum(b.qty, 2)));
        tr.appendChild(el("td", "num", b.seconds > 0 ? fmtDur(b.seconds) : "—"));
        tbody.appendChild(tr);
      });
      tb.appendChild(tbody);
      tw.appendChild(tb);
      body.appendChild(tw);
    }
    card.appendChild(body);
    return card;
  }

  function secTitle(text) {
    var d = el("div", "sec-title", text);
    return d;
  }

  function shareBar(entries, totalSeconds) {
    var wrap = el("div", "share");
    var bar = el("div", "share-bar");
    var colors = ["#f2b544", "#2dd4bf", "#5aa7f7", "#c084fc", "#f2737a", "#7ee08a", "#fbbf24", "#38bdf8"];
    entries.forEach(function (e, i) {
      var seg = el("i");
      seg.style.width = Math.max(0.6, (e.percent || 0)) + "%";
      seg.style.background = colors[i % colors.length];
      seg.title = e.name + " " + fmtDur(e.seconds) + "（" + (e.percent || 0).toFixed(1) + "%）";
      bar.appendChild(seg);
    });
    wrap.appendChild(bar);
    var legend = el("div", "share-legend");
    entries.forEach(function (e, i) {
      var item = el("span", "share-item");
      var dot = el("i");
      dot.style.background = colors[i % colors.length];
      item.appendChild(dot);
      item.appendChild(document.createTextNode((e.meta && e.meta.nameZh ? e.meta.nameZh : e.name) + " " + fmtDur(e.seconds) + " · " + (e.percent || 0).toFixed(1) + "%"));
      legend.appendChild(item);
    });
    wrap.appendChild(legend);
    return wrap;
  }

  function renderNode(node) {
    var box = el("div", "tnode");
    var kids = ensureChildren(node);
    var hasKids = kids.length > 0;
    var isOpen = expanded.has(node.key);

    var line = el("div", "tline");
    var caret = el("button", "caret" + (hasKids ? "" : " empty"), hasKids ? (isOpen ? "▾" : "▸") : "·");
    if (hasKids) {
      caret.addEventListener("click", function () {
        if (expanded.has(node.key)) expanded.delete(node.key); else expanded.add(node.key);
        rerenderResults();
      });
    }
    line.appendChild(caret);
    line.appendChild(el("span", "tname", node.name));
    var kind = node.bd ? node.bd.kind : (node.unit > 0 ? "unknown" : "raw");
    if (node.bd && node.bd.kind === "action") {
      line.appendChild(el("span", "sk", SKILL_ZH[String(node.bd.actionHrid).split("/")[2]] || ""));
    } else {
      line.appendChild(el("span", "sk kind", KIND_ZH[kind] || kind));
    }
    line.appendChild(el("span", "tqty", "×" + fmtNum(node.qty, 2)));
    line.appendChild(el("span", "tunit", fmtDur(node.unit) + "/件"));
    line.appendChild(el("span", "ttot", fmtDur(node.total)));
    if (node.sharePercent != null) {
      var sp = el("span", "tpct", (isFinite(node.sharePercent) ? node.sharePercent.toFixed(0) : "0") + "%");
      sp.title = "占上层物品时间";
      line.appendChild(sp);
    }
    box.appendChild(line);

    var comp = compositionOf(node);
    if (comp) {
      var bar = el("div", "tbar");
      var totalCs = Math.max(1e-9, comp.action + comp.material + comp.tea);
      [["action", comp.action, "行动"], ["material", comp.material, "材料"], ["tea", comp.tea, "茶"]].forEach(function (p) {
        if (!(p[1] > 0)) return;
        var seg = el("i", p[0]);
        seg.style.width = (p[1] / totalCs) * 100 + "%";
        seg.title = p[2] + " " + fmtDur(p[1]) + "/件";
        bar.appendChild(seg);
      });
      box.appendChild(bar);
    }
    if (node.bd && node.bd.kind === "enhance" && node.bd.plan && !node.bd.plan.mirrorMerge) {
      var ep = node.bd.plan;
      var b1 = num(ep.baseItemSeconds);
      var b2 = num(ep.perAttemptSeconds) * num(ep.attempts);
      var b3 = num(ep.protectionSecondsPerItem) * num(ep.protects);
      var etot = Math.max(1e-9, b1 + b2 + b3);
      var ebar = el("div", "tbar");
      [["base", b1, "本体"], ["attempt", b2, "强化尝试"], ["protect", b3, "保护"]].forEach(function (p) {
        if (!(p[1] > 0)) return;
        var s2 = el("i", p[0]);
        s2.style.width = (p[1] / etot) * 100 + "%";
        s2.title = p[2] + " " + fmtDur(p[1]);
        ebar.appendChild(s2);
      });
      box.appendChild(ebar);
    }

    if (isOpen) {
      var detail = el("div", "tdetail");
      box.appendChild(detail);
      renderNodeFacts(node, detail);
      if (hasKids) {
        var cl = el("div", "tchildren");
        kids.forEach(function (c) { cl.appendChild(renderNode(c)); });
        box.appendChild(cl);
      }
    }
    return box;
  }

  function renderNodeFacts(node, box) {
    var bd = node.bd;
    if (!bd) {
      box.appendChild(el("div", "tfact", node.unit > 0 ? "ICTime 未提供结构化配方" : "无时间路径（按 0 处理）"));
      return;
    }
    if (bd.kind === "enhance") {
      var p = bd.plan;
      if (!p) {
        box.appendChild(el("div", "tfact",
          "ICTime 没有给出 +" + bd.level + " 的强化方案（本体时间或材料/保护材料时间缺失）。"));
        return;
      }
      var erows = [];
      erows.push(["目标等级", "+" + bd.level]);
      erows.push(["本体（+0）耗时", fmtDur(num(p.baseItemSeconds))]);
      if (p.mirrorMerge) {
        var mm2 = p.mirrorMerge;
        erows.push(["方案", "哲学家之镜替代（用低阶同款装备当材料）"]);
        erows.push(["镜子数量", fmtNum(num(mm2.mirrorCount), 0)]);
        erows.push(["镜子耗时小计", fmtDur(num(mm2.mirrorSeconds) * num(mm2.mirrorCount))]);
        erows.push(["强化行动耗时", fmtDur(num(mm2.actionSeconds))]);
        erows.push(["茶饮耗时", fmtDur(num(mm2.teaSeconds))]);
      } else {
        erows.push(["期望尝试次数", fmtNum(num(p.attempts), 2)]);
        erows.push(["每次尝试耗时", fmtDur(num(p.perAttemptSeconds))]);
        erows.push(["　其中 行动", fmtDur(num(p.attemptSeconds))]);
        erows.push(["　其中 强化材料", fmtDur(num(p.enhancementMaterialSecondsPerAttempt))]);
        erows.push(["　其中 茶饮", fmtDur(num(p.teaSecondsPerAttempt))]);
        erows.push(["开始保护等级", num(p.recommendProtectAt) > 0 ? "+" + num(p.recommendProtectAt) + " 起" : "全程不保护"]);
        if (num(p.protects) > 0) {
          erows.push(["保护材料", ((p.recommendMaterialHrid ? itemName(p.recommendMaterialHrid) : p.recommendMaterialName) || "—") +
            " ×" + fmtNum(num(p.protects), 2) + "（单件 " + fmtDur(num(p.protectionSecondsPerItem)) + "）"]);
        }
      }
      erows.push(["成品单件总耗时", fmtDur(num(p.totalSeconds))]);
      var etb = el("table", "eh-table");
      var etbody = el("tbody");
      erows.forEach(function (r) {
        var tr = el("tr");
        var sub = /^　/.test(r[0]);
        var tdl = el("td", sub ? "sub" : "", r[0].replace(/^　/, ""));
        var tdv = el("td", "v", r[1]);
        tr.appendChild(tdl); tr.appendChild(tdv);
        etbody.appendChild(tr);
      });
      etb.appendChild(etbody);
      box.appendChild(etb);
      if (!p.mirrorMerge && (p.enhancementMaterialCounts || []).length) {
        var chips2 = el("div", "tea-chips");
        chips2.appendChild(el("span", "muted", "每次尝试消耗："));
        p.enhancementMaterialCounts.forEach(function (m) {
          chips2.appendChild(el("span", "chip", String(m.itemHrid ? itemName(m.itemHrid) : m.itemName) + " ×" + fmtNum(num(m.countPerAttempt), 2)));
        });
        box.appendChild(chips2);
      }
      return;
    }
    if (bd.kind === "enhance_part") {
      box.appendChild(el("div", "tfact", "强化成本项（不是独立配方，按 ICTime 强化方案折算）。"));
      return;
    }
    if (bd.kind === "action") {
      var outCount = num(bd.effectiveOutputCount || bd.displayOutputCount, 1) || 1;
      var rows = [];
      rows.push(["行动耗时", fmtDur(num(bd.actionSeconds)) + " / 次"]);
      rows.push(["每次产出", fmtNum(outCount, 3) + " 件"]);
      rows.push(["行动速度加成", "+" + (num(bd.actionSpeedFraction) * 100).toFixed(1) + "%"]);
      rows.push(["效率加成", "+" + (num(bd.efficiencyFraction) * 100).toFixed(1) + "%"]);
      if (num(bd.quantityFraction) > 0) rows.push(["产量加成", "+" + (num(bd.quantityFraction) * 100).toFixed(1) + "%"]);
      if (num(bd.offsetSecondsTotal) > 0) rows.push(["加工抵扣", fmtDur(num(bd.offsetSecondsTotal)) + " / 次"]);
      var g = el("div", "tfact-grid");
      rows.forEach(function (r) {
        g.appendChild(el("span", "", r[0]));
        g.appendChild(el("b", "", r[1]));
      });
      box.appendChild(g);

      if (bd.teas && bd.teas.length) {
        var chips = el("div", "tea-chips");
        chips.appendChild(el("span", "muted", "茶饮消耗："));
        bd.teas.forEach(function (t) {
          var c = el("span", "chip", itemName(t.itemHrid) + " " + fmtDur(num(t.totalSeconds)) + "/次");
          chips.appendChild(c);
        });
        box.appendChild(chips);
      }
      if (bd.outputs && bd.outputs.length > 1) {
        var och = el("div", "tea-chips");
        och.appendChild(el("span", "muted", "副产物："));
        bd.outputs.slice(1).forEach(function (o) {
          och.appendChild(el("span", "chip", itemName(o.itemHrid) + " ×" + fmtNum(num(o.effectiveCount), 2)));
        });
        box.appendChild(och);
      }
      return;
    }
    // 非行动类来源：给出关键数值
    var facts = [];
    function add(label, val) { if (val != null && val !== "" ) facts.push([label, val]); }
    if (bd.kind === "shop_purchase") {
      add("金币价格", fmtNum(num(bd.coinCost), 0));
      add("每秒金币", fmtNum(num(bd.secondsPerCoin), 6));
    } else if (bd.kind === "loot_container") {
      add("开箱总期望", fmtDur(num(bd.directSeconds)));
      (bd.rewards || []).slice(0, 6).forEach(function (r) {
        add(itemName(r.itemHrid), "×" + fmtNum(num(r.expectedCount), 2) + (num(r.totalSeconds) ? " · " + fmtDur(num(r.totalSeconds)) : ""));
      });
    } else if (bd.kind === "alchemy") {
      add("炼金模式", bd.alchemyMode || "");
      add("成功概率", pct(num(bd.successChance)));
      if (bd.sourceItemHrid) add("原料", itemName(bd.sourceItemHrid) + " ×" + fmtNum(num(bd.sourceCount), 2));
      add("行动耗时", fmtDur(num(bd.actionSeconds)) + " / 次");
    } else if (bd.kind === "gem_transmute" || bd.kind === "sunstone") {
      add("成功概率", pct(num(bd.success)));
      add("转化耗时", fmtDur(num(bd.actionSeconds)) + " / 次");
      add("催化剂耗时", fmtDur(num(bd.catalystSeconds)));
      if (bd.sunstoneEquivalent) add("太阳石等值", fmtNum(num(bd.sunstoneEquivalent), 3));
    } else if (bd.kind === "combat_material_transmute") {
      add("来源", bd.sourceHrid ? itemName(bd.sourceHrid) : "");
      add("成功概率", pct(num(bd.success)));
      add("净耗时", fmtDur(num(bd.netSeconds)));
      add("池产出", fmtNum(num(bd.poolOutput), 3));
    } else if (bd.kind === "labyrinth_token") {
      add("加工卷轴耗时", fmtDur(num(bd.scrollSeconds)));
      add("每件令牌", fmtNum(num(bd.tokenCost), 2));
    } else if (bd.kind === "artisan_crate") {
      add("折合镜子", fmtNum(num(bd.mirrorEquivalents), 3));
      add("碎片数", fmtNum(num(bd.shards), 2));
      add("镜子耗时", fmtDur(num(bd.mirrorSeconds)));
    } else if (bd.kind === "protection_shard") {
      add("镜子耗时", fmtDur(num(bd.mirrorSeconds)));
      add("每次合成", fmtNum(num(bd.shardsPerCraft), 3) + " 碎片");
      add("合成耗时", fmtDur(num(bd.craftSeconds)));
    } else if (bd.kind === "star_fragment") {
      add("镜子耗时", fmtDur(num(bd.mirrorSeconds)));
      add("成功概率", pct(num(bd.success)));
      add("转化耗时", fmtDur(num(bd.actionSeconds)) + " / 次");
    } else if (bd.kind === "task_shop") {
      add("任务代币", fmtNum(num(bd.tokenCost), 2));
      add("箱子耗时", fmtDur(num(bd.cacheSeconds)));
    } else if (bd.kind === "dungeon") {
      add("单趟耗时", fmtDur(num(bd.runSeconds)));
      add("每趟期望数量", fmtNum(num(bd.expectedCount), 2));
      if (num(bd.partyCount) > 1) add("队伍人数", fmtNum(num(bd.partyCount), 0));
      if (bd.itemType) add("条目类型", bd.itemType === "chest" ? "地牢宝箱" : bd.itemType === "refinement_chest" ? "精炼宝箱" : "战斗掉落");
      if (bd.entryKey) add("入场钥匙", itemName(bd.entryKey.itemHrid) + " · " + fmtDur(num(bd.entryKey.totalSeconds)));
      if (num(bd.refinementBaseCount) > 0) add("精炼基础箱数", fmtNum(num(bd.refinementBaseCount), 2));
      if (bd.consumables && bd.consumables.length) add("补给消耗", bd.consumables.length + " 种");
    }
    if (facts.length) {
      var grid = el("div", "tfact-grid");
      facts.forEach(function (f) {
        grid.appendChild(el("span", "", f[0]));
        grid.appendChild(el("b", "", f[1]));
      });
      box.appendChild(grid);
    } else {
      box.appendChild(el("div", "tfact", "来源类型：" + (KIND_ZH[bd.kind] || bd.kind)));
    }
  }

  function collectBaseMaterials(root) {
    var agg = {}, visited = 0;
    function walk(node) {
      if (visited++ > 4000) return;
      var kids = ensureChildren(node);
      if (!kids.length) {
        if (!node.hrid) return;
        if (!(node.qty > 0)) return;
        var key = node.hrid;
        if (!agg[key]) agg[key] = { name: node.name, qty: 0, seconds: 0 };
        agg[key].qty += node.qty;
        agg[key].seconds += node.total;
        return;
      }
      kids.forEach(walk);
    }
    walk(root);
    return Object.keys(agg).map(function (k) { return agg[k]; }).sort(function (a, b) { return b.seconds - a.seconds; });
  }

  // ---------------- 合成链拓扑图 ----------------
  // 合并同一物品节点，按加工深度分层，左→右画有向边
  function topoGraph(root) {
    var nodes = [], map = {}, edges = [], edgeMap = {}, MAXN = 170, MAXD = 7, truncated = false;

    function keyOf(n) {
      if (!n.hrid) return n.key;
      if (n.bd && n.bd.kind === "enhance") return n.hrid + "@+" + n.bd.level;
      return n.hrid + "@0";
    }

    (function walk(node, depth, parentKey) {
      var k = keyOf(node);
      var rec = map[k];
      if (!rec) {
        if (nodes.length >= MAXN) { truncated = true; return; }
        rec = {
          key: k, hrid: node.hrid, name: node.name, depth: depth, layer: depth,
          unit: node.unit, qty: node.qty, bd: node.bd, node: node, idx: nodes.length,
        };
        map[k] = rec; nodes.push(rec);
      } else {
        rec.qty += node.qty;
        if (depth > rec.layer) rec.layer = depth;
      }
      if (parentKey) {
        var ek = parentKey + ">" + k;
        var e = edgeMap[ek];
        if (e) e.qty += node.qty;
        else { e = { from: parentKey, to: k, qty: node.qty }; edgeMap[ek] = e; edges.push(e); }
      }
      var kids = ensureChildren(node);
      if (depth >= MAXD) { if (kids.length) truncated = true; return; }
      kids.forEach(function (c) { walk(c, depth + 1, k); });
    })(root, 0, null);

    return { nodes: nodes, edges: edges, truncated: truncated };
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function topoColor(n) {
    if (n.bd && n.bd.kind === "enhance") return "#f2737a";
    if (n.bd && n.bd.kind === "action") return "#2dd4bf";
    if (n.bd && n.bd.kind !== "enhance_part") return "#c084fc";
    if (n.bd && n.bd.kind === "enhance_part") return "#f2b544";
    return "#5b6875";
  }

  function buildTopo(root) {
    var g = topoGraph(root);
    var layers = {};
    g.nodes.forEach(function (n) { (layers[n.layer] = layers[n.layer] || []).push(n); });
    var maxLayer = 0;
    Object.keys(layers).forEach(function (k) { maxLayer = Math.max(maxLayer, num(k)); });
    var BW = 196, BH = 46, GX = 64, GY = 12;
    var layerH = 0;
    Object.keys(layers).forEach(function (k) { layerH = Math.max(layerH, layers[k].length * (BH + GY)); });
    var H = Math.max(170, layerH + 44);
    var W = 24 + (maxLayer + 1) * (BW + GX);
    var color = {};
    g.nodes.forEach(function (n) { color[n.key] = topoColor(n); });
    Object.keys(layers).forEach(function (k) {
      var list = layers[k].slice().sort(function (a, b) { return a.idx - b.idx; });
      var y0 = (H - list.length * (BH + GY)) / 2 + GY / 2;
      list.forEach(function (n, i) {
        n.x = 16 + n.layer * (BW + GX);
        n.y = y0 + i * (BH + GY);
      });
    });

    var svg = [];
    svg.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" font-family="inherit">');
    svg.push('<defs><marker id="ar" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">' +
      '<path d="M0,0 L8,4 L0,8 z" fill="#43536a"/></marker></defs>');
    g.edges.forEach(function (e) {
      var a = null, b = null;
      for (var i = 0; i < g.nodes.length; i++) {
        if (g.nodes[i].key === e.from) a = g.nodes[i];
        if (g.nodes[i].key === e.to) b = g.nodes[i];
      }
      if (!a || !b) return;
      var x1 = a.x + BW, y1 = a.y + BH / 2, x2 = b.x - 6, y2 = b.y + BH / 2;
      var dx = Math.max(30, Math.abs(x2 - x1) * 0.45);
      var d = "M" + x1 + "," + y1 + " C" + (x1 + dx) + "," + y1 + " " + (x2 - dx) + "," + y2 + " " + x2 + "," + y2;
      svg.push('<path class="te" data-a="' + esc(e.from) + '" data-b="' + esc(e.to) +
        '" d="' + d + '" fill="none" stroke="#3a4859" stroke-width="1.2" marker-end="url(#ar)"/>');
    });
    g.nodes.forEach(function (n) {
      var c = color[n.key];
      var nm = n.name.length > 13 ? n.name.slice(0, 12) + "…" : n.name;
      var sub = (n.unit > 0 ? fmtDur(n.unit) + " /件" : "无时间路径") + " · ×" + fmtNum(n.qty, 2);
      var tip = n.name + "\n单件 " + fmtDur(n.unit) + " · 需求 ×" + fmtNum(n.qty, 2) +
        "\n合计 " + fmtDur(n.unit * n.qty) + "\n来源 " + (KIND_ZH[n.bd && n.bd.kind] || "配方");
      svg.push('<g class="tn" data-k="' + esc(n.key) + '">');
      svg.push('<title>' + esc(tip) + '</title>');
      svg.push('<rect x="' + n.x + '" y="' + n.y + '" width="' + BW + '" height="' + BH + '" rx="8" fill="#121a23" stroke="' + c + '" stroke-opacity=".55"/>');
      svg.push('<rect x="' + n.x + '" y="' + (n.y + 6) + '" width="3" height="' + (BH - 12) + '" rx="1.5" fill="' + c + '"/>');
      svg.push('<text x="' + (n.x + 12) + '" y="' + (n.y + 20) + '" fill="#e6edf3" font-size="11.5" font-weight="600">' + esc(nm) + '</text>');
      svg.push('<text x="' + (n.x + 12) + '" y="' + (n.y + 36) + '" fill="#8b98a5" font-size="10.5">' + esc(sub) + '</text>');
      svg.push('</g>');
    });
    svg.push('</svg>');

    var wrap = el("div", "topo-wrap");
    wrap.innerHTML = svg.join("");

    var legend = el("div", "topo-legend");
    [["#f2b544", "强化成本项 / 目标"], ["#2dd4bf", "合成 · 采集"], ["#c084fc", "其它来源（地牢/商店/炼金等）"],
      ["#5b6875", "基础材料"], ["#f2737a", "强化目标"]].forEach(function (p) {
      var s = el("span", "");
      var i2 = el("i");
      i2.style.background = p[0];
      s.appendChild(i2);
      s.appendChild(document.createTextNode(p[1]));
      legend.appendChild(s);
    });
    var note = el("div", "topo-note",
      "节点数 " + g.nodes.length + " · 层数 " + (maxLayer + 1) + " · 悬停节点可高亮它与上下游" +
      (g.truncated ? " · 链路过长，第 " + MAXD_LABEL + " 层之后已省略（切回「合成链树」可逐层展开）" : ""));
    if (g.nodes.length <= 1) {
      note.textContent = "该目标的来源没有可展开的配方层级（来源：" +
        (KIND_ZH[(root.bd && root.bd.kind) || "raw"] || "基础材料") + "），所以拓扑图只有一个节点。";
    }

    var box = el("div", "topo-box");
    box.appendChild(wrap);
    box.appendChild(note);
    box.appendChild(legend);
    bindTopoHover(wrap, g);
    return box;
  }

  var MAXD_LABEL = 7;

  function bindTopoHover(wrap, g) {
    var nodeEls = {}, edgeEls = wrap.querySelectorAll("path.te");
    Array.prototype.forEach.call(wrap.querySelectorAll("g.tn"), function (elm) {
      nodeEls[elm.getAttribute("data-k")] = elm;
    });
    var out = {}, inn = {};
    g.edges.forEach(function (e) {
      (out[e.from] = out[e.from] || []).push(e.to);
      (inn[e.to] = inn[e.to] || []).push(e.from);
    });
    function mark(key) {
      var keep = {}; keep[key] = 1;
      var q = [key];
      while (q.length) {
        var cur = q.shift();
        (out[cur] || []).forEach(function (k) { if (!keep[k]) { keep[k] = 1; q.push(k); } });
      }
      q = [key];
      while (q.length) {
        var cur2 = q.shift();
        (inn[cur2] || []).forEach(function (k) { if (!keep[k]) { keep[k] = 1; q.push(k); } });
      }
      Object.keys(nodeEls).forEach(function (k) {
        var e = nodeEls[k];
        e.style.opacity = keep[k] ? "1" : ".18";
      });
      Array.prototype.forEach.call(edgeEls, function (p) {
        var on = keep[p.getAttribute("data-a")] && keep[p.getAttribute("data-b")];
        p.style.stroke = on ? "#f2b544" : "#3a4859";
        p.style.strokeOpacity = on ? ".9" : ".18";
      });
    }
    function clear() {
      Object.keys(nodeEls).forEach(function (k) { nodeEls[k].style.opacity = "1"; });
      Array.prototype.forEach.call(edgeEls, function (p) { p.style.stroke = "#3a4859"; p.style.strokeOpacity = "1"; });
    }
    Object.keys(nodeEls).forEach(function (k) {
      nodeEls[k].addEventListener("mouseenter", function () { mark(k); });
      nodeEls[k].addEventListener("mouseleave", clear);
    });
  }

  function rerenderResults() {
    if (!lastRun) return;
    // 复用上次的树，只重绘（展开状态变化）
    renderResults($("#results"), lastRun);
  }

  // ---------------- 导入导出 ----------------
  function exportConf() {
    var data = JSON.stringify(CONF, null, 2);
    var blob = new Blob([data], { type: "application/json" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "mwi_生产链配置.json";
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }
  function importConfFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        CONF = normalizeConf(JSON.parse(reader.result));
        saveConf(); renderAll(); recalc();
        toast("配置已导入");
      } catch (e) { toast("配置解析失败：" + e.message, true); }
    };
    reader.readAsText(file, "utf-8");
  }
  function importClientFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var data = JSON.parse(reader.result);
        if (!data.itemDetailMap || !data.actionDetailMap) throw new Error("缺少 itemDetailMap / actionDetailMap");
        CLIENT = data;
        primeClientData(CLIENT);
        buildIndexes();
        renderGlobal(); renderRole(); renderTimeCalc(); recalc();
        toast("游戏数据已更新：" + Object.keys(CLIENT.itemDetailMap).length + " 物品");
      } catch (e) { toast("数据解析失败：" + e.message, true); }
    };
    reader.readAsText(file, "utf-8");
  }
  function toast(msg, isErr) {
    var t = $("#toast");
    t.textContent = msg;
    t.className = "toast on" + (isErr ? " err" : "");
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.className = "toast"; }, 3200);
  }

  // ---------------- 启动 ----------------
  function renderAll() {
    renderTargets();
    renderSkillTabs();
    renderRole();
    renderGlobal();
    renderTimeCalc();
  }

  async function boot() {
    var status = $("#bootStatus");
    try {
      status.textContent = "正在解压内置游戏数据…";
      CLIENT = await inflateClient();
      CONF = loadConf();
      viewMode = CONF.view === "topo" ? "topo" : "tree";
      syncViewSeg();
      localStorage.setItem("i18nextLng", "zh-CN");
      status.textContent = "正在启动 ICTime 计算内核…";
      bootEngine();
      primeClientData(CLIENT);
      buildIndexes();
      renderAll();
      status.textContent = "计算中…";
      recalc();
      status.parentElement.style.display = "none";
    } catch (e) {
      status.parentElement.style.display = "";
      status.textContent = "启动失败：" + e.message;
      status.parentElement.className = "banner err";
      console.error(e);
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    $("#btnAddTarget").addEventListener("click", function () {
      CONF.targets.push({ item: "/items/expert_beacon", qty: 1, enh: 0 });
      saveConf(); renderTargets(); scheduleCalc();
    });
    var seg = $("#viewSeg");
    if (seg) {
      seg.addEventListener("click", function (e) {
        var b = e.target.closest ? e.target.closest("button") : null;
        if (!b || !b.dataset || !b.dataset.v) return;
        viewMode = b.dataset.v;
        CONF.view = viewMode;
        saveConf();
        syncViewSeg();
        rerenderResults();
      });
    }
    $("#btnExport").addEventListener("click", exportConf);
    $("#fileConf").addEventListener("change", function (e) {
      if (e.target.files && e.target.files[0]) importConfFile(e.target.files[0]);
      e.target.value = "";
    });
    $("#fileData").addEventListener("change", function (e) {
      if (e.target.files && e.target.files[0]) importClientFile(e.target.files[0]);
      e.target.value = "";
    });
    $("#btnExpandAll").addEventListener("click", function () { setAllExpanded(true); });
    $("#btnCollapseAll").addEventListener("click", function () { setAllExpanded(false); });
    $("#btnHelp").addEventListener("click", function () { $("#helpModal").classList.add("on"); });
    $("#fillSample").addEventListener("click", function () {
      var tc = timeCalcConf();
      var cat = dungeonCatalog();
      (cat ? Object.keys(cat.chests) : []).forEach(function (k) {
        tc.dungeons[k] = tc.dungeons[k] || { m: 0, rm: 0, tier: 0 };
        tc.dungeons[k].m = 5;
        tc.dungeons[k].rm = 8;
        if (!tc.dungeons[k].tier) tc.dungeons[k].tier = 1;
      });
      if (cat) cat.combatDrops.forEach(function (k) { tc.fragments[k] = 100; });
      saveConf(); renderTimeCalc(); scheduleCalc();
      toast("已填入示例值：地牢 5 分钟、碎片 100/天、迷宫 1 小时 7 层，请按实际修改");
    });
    $("#helpClose").addEventListener("click", function () { $("#helpModal").classList.remove("on"); });
    boot();
  });

  function setAllExpanded(open) {
    if (!lastRun) return;
    if (!open) { expanded.clear(); rerenderResults(); return; }
    var count = 0;
    (function walk(node) {
      if (count++ > 600) return;
      var kids = ensureChildren(node);
      if (kids.length) { expanded.add(node.key); kids.forEach(walk); }
    })(lastRun.results[0] ? lastRun.results[0].tree : { bd: null, stack: [] });
    rerenderResults();
  }

  // 调试出口
  window.__APP__ = {
    get api() { return API; },
    get conf() { return CONF; },
    runAll: runAll,
    recalc: recalc,
    timeCalcConf: timeCalcConf,
    applyTimeCalc: applyTimeCalc,
    applyConf: applyConf,
    unitOf: unitOf,
    bdOf: bdOf,
    itemName: itemName,
    get viewMode() { return viewMode; },
    setViewMode: function (v) { viewMode = v; },
    buildTopo: buildTopo,
    makeEnhNode: makeEnhNode,
    enhPlan: enhPlan,
  };
})();
