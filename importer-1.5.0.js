// ==UserScript==
// @name         MWI 配装导出 → 生产链耗时规划器
// @namespace    mwi-planner-exporter
// @version      1.5.0
// @description  从 Milky Way Idle 读取等级 / 配装 / 茶 / 社区增益 / 公会神龛 / 房屋，导出为生产链耗时规划器配置
// @author       you
// @match        https://www.milkywayidle.com/*
// @match        https://*.milkywayidle.com/*
// @run-at       document-start
// @grant        none
// @grant        GM_xmlhttpRequest
// @connect      raw.githubusercontent.com
// @connect      cdn.jsdelivr.net
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 可改配置 ================= */
  const PLANNER = 'https://4mr76xfpe1nsm.doubao.link/app/app_17m15gh3xpz';
  // 物品字典（与规划器同一份）。游戏里拿不到 itemDetailMap 时从这取
  const CLIENT_URLS = [
    'https://raw.githubusercontent.com/kobayashi7777/MWI-Linear-programming-tools/refs/heads/main/init_client_data.json',
    'https://cdn.jsdelivr.net/gh/kobayashi7777/MWI-Linear-programming-tools@main/init_client_data.json'
  ];
  const CLIENT_CACHE = 'mwi_exporter_client_v1';
  const SKILLS = ['milking', 'foraging', 'woodcutting', 'cheesesmithing', 'crafting',
                  'tailoring', 'cooking', 'brewing', 'alchemy', 'enhancing'];
  const SLOTS = ['head', 'body', 'legs', 'hands', 'feet', 'neck', 'earrings', 'ring', 'back', 'trinket', 'pouch'];
  const SLOT_ALIAS = {
    helmet: 'head', head: 'head', hat: 'head',
    body: 'body', chest: 'body', top: 'body', armor: 'body',
    legs: 'legs', pants: 'legs', feet: 'feet', boots: 'feet',
    hands: 'hands', gloves: 'hands', neck: 'neck', necklace: 'neck',
    earrings: 'earrings', ring: 'ring', back: 'back', cape: 'back',
    trinket: 'trinket', pouch: 'pouch'
  };
  /* ============================================ */

  const store = window.__MWI_EXPORT__ = { character: null, client: null, msgs: 0 };

  /* ---------- 1. 抓角色数据 ---------- */
  function walk(obj, fn, depth) {
    if (!obj || typeof obj !== 'object' || (depth || 0) > 6) return;
    if (fn(obj) === true) return;
    for (const k in obj) walk(obj[k], fn, (depth || 0) + 1);
  }
  function absorb(msg) {
    if (!msg || typeof msg !== 'object') return;
    store.msgs++;
    walk(msg, o => {
      if (!store.character && o.characterSkills && o.characterItems) store.character = o;
      if (!store.client && o.itemDetailMap) store.client = o;
      if (!store.loadouts) {
        const ld = o.characterLoadoutDict || o.characterLoadoutMap;
        if (ld && typeof ld === 'object' && sizeOf(ld) > 0) store.loadouts = ld;
      }
    }, 0);
  }
  (function hookWS() {
    const Native = window.WebSocket;
    if (!Native || Native.__wrapped) return;
    function Wrapped(url, protocols) {
      const ws = protocols ? new Native(url, protocols) : new Native(url);
      try {
        ws.addEventListener('message', ev => {
          try {
            const d = typeof ev.data === 'string' ? JSON.parse(ev.data) : null;
            if (Array.isArray(d)) d.forEach(absorb); else absorb(d);
          } catch (e) {}
        });
      } catch (e) {}
      return ws;
    }
    Wrapped.prototype = Native.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(k => { try { Wrapped[k] = Native[k]; } catch (e) {} });
    Wrapped.__wrapped = true;
    window.WebSocket = Wrapped;
  })();

  /* ---------- 2. 物品字典：游戏内拿不到就拉远程（缓存到 localStorage） ---------- */
  let CLIENT = null;
  function ensureClient() {
    if (CLIENT) return Promise.resolve(CLIENT);
    if (store.client && store.client.itemDetailMap) { CLIENT = store.client; return Promise.resolve(CLIENT); }
    try {
      const c = JSON.parse(localStorage.getItem(CLIENT_CACHE) || 'null');
      if (c && c.itemDetailMap) { CLIENT = c; return Promise.resolve(c); }
    } catch (e) {}
    // 优先用 GM_xmlhttpRequest（不受页面 CSP 限制），没有就退回 fetch
    const get = url => new Promise((res, rej) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({ method: 'GET', url, onload: r => res(r.responseText), onerror: rej, ontimeout: rej });
      } else {
        fetch(url, { cache: 'force-cache' }).then(r => r.text()).then(res, rej);
      }
    });
    const tryNext = i => get(CLIENT_URLS[i]).then(txt => {
      const d = JSON.parse(txt);
      if (!d || !d.itemDetailMap) throw new Error('bad json');
      return d;
    }).catch(e => {
      if (i + 1 < CLIENT_URLS.length) return tryNext(i + 1);
      throw e;
    });
    return tryNext(0).then(d => {
      CLIENT = d;
      try { localStorage.setItem(CLIENT_CACHE, JSON.stringify(d)); } catch (e) {}
      return d;
    });
  }

  /* ---------- 3. 工具函数 ---------- */
  const last = s => String(s || '').split('/').pop();
  function pickLevel(o) {
    for (const k in o) if (/level/i.test(k) && typeof o[k] === 'number') return Math.max(0, Math.round(o[k]));
    return null;
  }
  function collectLevels(roots, prefix, out) {
    roots.forEach(root => walk(root, o => {
      for (const k in o) {
        if (typeof k === 'string' && k.indexOf(prefix) === 0) {
          const v = o[k];
          if (typeof v === 'number') out[k] = Math.max(0, Math.round(v));
          else if (v && typeof v === 'object') { const lv = pickLevel(v); if (lv != null) out[k] = lv; }
        }
      }
      let h = null;
      for (const k in o) {
        const v = o[k];
        if (typeof v === 'string' && v.indexOf(prefix) === 0) { h = v; break; }
      }
      if (h) { const lv = pickLevel(o); if (lv != null) out[h] = lv; }
    }, 0));
  }
  // 位置名 → 技能（/item_locations/milking、milking_tool、milking_loadout 都归挤奶）
  function skillOfLoc(loc) {
    const s = String(loc || '').toLowerCase();
    const seg = s.split('/').pop();
    if (!seg || seg === 'inventory' || seg === 'equipment' || seg === 'market' || seg === 'special') return null;
    for (const sk of SKILLS) {
      if (seg === sk || seg === sk + '_loadout' || seg.indexOf(sk + '_') === 0) return sk;
    }
    return null;
  }

  function entriesOf(v) {
    if (!v) return [];
    if (typeof v.entries === 'function' && typeof v.size === 'number') return Array.from(v.entries());
    return Object.entries(v);
  }
  function sizeOf(v) {
    if (!v) return 0;
    if (typeof v.size === 'number') return v.size;
    return Object.keys(v).length;
  }
  // 兜底：从 React 内部 state 里取配装预设（配装面板打开过才有）
  function fiberLoadouts() {
    const els = document.querySelectorAll('[class*="LoadoutsPanel"], [class*="SkillActionDetail"]');
    for (const el of els) {
      const keys = Object.getOwnPropertyNames(el).filter(k => /^__react(?:Fiber|Container|InternalInstance)\$/.test(k));
      for (const key of keys) {
        let f = el[key];
        for (let d = 0; f && d < 80; f = f.return, d++) {
          for (const src of [f.stateNode && f.stateNode.state, f.stateNode && f.stateNode.props, f.memoizedProps]) {
            const ld = src && (src.characterLoadoutDict || src.characterLoadoutMap);
            if (ld && sizeOf(ld) > 0) return ld;
          }
        }
      }
    }
    return null;
  }
  // 游戏配装预设里的一件：'id::/item_locations/back::/items/chance_cape::2' 或 {itemHrid,...}
  function parseWearable(raw) {
    if (typeof raw === 'string') {
      const p = raw.split('::');
      if (p.length < 4) return null;
      return { loc: p[1], itemHrid: p[2], enh: Math.max(0, Math.floor(Number(p[3]) || 0)) };
    }
    if (raw && raw.itemHrid) {
      return { loc: raw.itemLocationHrid || '', itemHrid: raw.itemHrid,
               enh: Math.max(0, Math.floor(Number(raw.enhancementLevel) || 0)) };
    }
    return null;
  }
  // 把「配装预设」列成统一结构
  function loadoutList() {
    const d = store.loadouts || fiberLoadouts();
    if (!d) return [];
    const out = [];
    for (const [k, v] of entriesOf(d)) {
      if (!v || typeof v !== 'object' || !v.wearableMap) continue;
      const id = Number(v.id != null ? v.id : k) || 0;
      out.push({
        id,
        name: String(v.name || ''),
        action: String(v.actionTypeHrid || ''),
        exact: !!v.useExactEnhancement,
        wearableMap: v.wearableMap,
        drinks: v.drinkItemHrids || null
      });
    }
    out.sort((a, b) => a.id - b.id);
    return out;
  }

  /* ---------- 4. 装备数值：与规划器同口径（基础值 + 强化加成 × 倍率表） ---------- */
  function itemView(it, detail, enhTable) {
    const d = detail[it.itemHrid];
    if (!d || !d.equipmentDetail) return null;
    const ed = d.equipmentDetail;
    const t = last(ed.type || '');
    if (!t) return null;
    const isTool = /_tool$/.test(t);
    const slot = isTool ? '' : (SLOT_ALIAS[t] || null);
    if (!isTool && !slot) return null;
    const enh = it.enhancementLevel || 0;
    const m = enhTable && enhTable[enh] != null ? Number(enhTable[enh]) : enh * 0.01;
    const stats = {};
    for (const k in (ed.noncombatStats || {})) stats[k] = (stats[k] || 0) + Number(ed.noncombatStats[k] || 0);
    for (const k in (ed.noncombatEnhancementBonuses || {})) stats[k] = (stats[k] || 0) + Number(ed.noncombatEnhancementBonuses[k] || 0) * m;
    return { hrid: it.itemHrid, enh, slot, type: t, isTool, stats, level: d.itemLevel || 0 };
  }
  function scoreFor(stats, skill) {
    let s = 0;
    for (const k in stats) {
      const v = stats[k];
      if (!(v > 0)) continue;
      let w = 0;
      if (k === skill + 'Speed' || k === 'skillingSpeed') w = 1;
      else if (k === skill + 'Efficiency' || k === 'skillingEfficiency') w = 1;
      else if (k === 'gatheringQuantity' || k === skill + 'Quantity') w = 0.45;
      else if (k === 'skillingEssenceFind' || k === skill + 'EssenceFind') w = 0.2;
      else if (k === 'skillingRareFind' || k === skill + 'RareFind') w = 0.1;
      else if (k === 'drinkConcentration') w = 0.3;
      s += v * w;
    }
    return s;
  }

  /* ---------- 5. 茶 ---------- */
  const TIER = h => (/ultra_/.test(h) ? 3 : (/super_/.test(h) ? 2 : 1));
  function pickTeas(detail, skill, owned) {
    const all = Object.keys(detail).filter(h => /tea$/.test(h));
    const usable = all.filter(h => {
      const cd = (detail[h] || {}).consumableDetail || {};
      const m = cd.usableInActionTypeMap || (detail[h] || {}).usableInActionTypeMap;
      return !m || m['/action_types/' + skill];
    });
    const pool = usable.length ? usable : all;
    const base = h => last(h).replace(/_tea$/, '');
    const best = re => {
      const cand = pool.filter(h => re.test(base(h))).sort((a, b) => TIER(b) - TIER(a));
      // 自己有的最高档优先，没有再用推荐档
      const mine = (owned && cand.filter(h => owned[h])) || [];
      return mine[0] || cand[0];
    };
    const out = [];
    [best(/(^|_)artisan$/), best(/efficiency$/), best(new RegExp('(^|_)' + skill + '$'))].forEach(h => {
      if (h && out.indexOf(h) < 0) out.push(h);
    });
    ['processing', 'gathering', 'wisdom', 'gourmet'].forEach(n => {
      if (out.length >= 3) return;
      const h = best(new RegExp('(^|_)' + n + '$'));
      if (h && out.indexOf(h) < 0) out.push(h);
    });
    while (out.length < 3) out.push('');
    return out.slice(0, 3);
  }

  /* ---------- 6. 组装配置 ---------- */
  function buildConfig(client) {
    const char = store.character || {};
    const detail = (client && client.itemDetailMap) || {};
    const enhTable = (client && client.enhancementLevelTotalBonusMultiplierTable) || null;
    const items = char.characterItems || [];
    const skills = char.characterSkills || [];

    const lv = {};
    skills.forEach(s => { const k = last(s.skillHrid); if (k) lv[k] = s.level; });

    const out = {
      targets: [{ item: '/items/expert_beacon', qty: 1 }],
      loadouts: {}, comm: {}, shrine: {}, rooms: {}, builds: {},
      overrides: [], orient: 'h', uiSkill: 'milking', lang: 'zh', noCredit: true
    };
    SKILLS.forEach(s => {
      out.loadouts[s] = { level: lv[s] || 1, tool: '', toolEnh: 0, gear: {}, gearEnh: {}, teas: ['', '', ''], comm: {} };
    });

    // 所有物品的数值视图（背包 + 身上的都算）
    const views = [];
    for (const it of items) {
      const v = itemView(it, detail, enhTable);
      if (v) { v.loc = it.itemLocationHrid || ''; views.push(v); }
    }

    // 身上真正穿着的（排除背包/市场/特殊）
    const worn = views.filter(v => v.loc && !/\/item_locations\/(inventory|market|special|equipment)$/.test(v.loc));
    // 防具/首饰：角色只有一套，所有技能共用；每个槽位取身上那一件
    const shared = {};
    const conflicts = [];
    for (const v of worn) {
      if (v.isTool || !v.slot) continue;
      v.exact = (v.loc === '/item_locations/' + v.slot);   // 位置正好是这一槽位，才算真穿着
      const cur = shared[v.slot];
      if (!cur) { shared[v.slot] = v; continue; }
      conflicts.push(v.slot + ': ' + cur.hrid.replace('/items/', '') + '+' + cur.enh +
        ' / ' + v.hrid.replace('/items/', '') + '+' + v.enh);
      // 真穿着优先；同为真穿着时取强化高的
      if ((v.exact && !cur.exact) || (v.exact === cur.exact && v.enh > cur.enh)) shared[v.slot] = v;
    }
    out.__gearConflicts = conflicts;

    // 按「物品所在位置」归组：位置名能对上技能的就是游戏内真实配装（工具槽按技能分）
    const locGroups = {};
    for (const it of items) {
      const sk = skillOfLoc(it.itemLocationHrid);
      if (!sk) continue;
      (locGroups[sk] = locGroups[sk] || []).push(it);
    }
    // 已拥有的茶（用于优先选自己有的那档）
    const ownedTeas = {};
    for (const h of Object.keys(detail)) {
      if (!/tea$/.test(h)) continue;
      const n = items.filter(it => it.itemHrid === h).reduce((a, b) => a + (b.count || 0), 0);
      if (n > 0) ownedTeas[h] = n;
    }

    // 游戏「配装预设」：每个动作类型（= 每个生活技能）一套，直接照抄，不再自己找装备
    const LOS = loadoutList();
    const loBySkill = {};
    LOS.forEach(L => {
      const seg = String(L.action || '').replace('/action_types/', '');
      if (SKILLS.indexOf(seg) < 0) return;
      (loBySkill[seg] = loBySkill[seg] || []).push(L);
    });
    // 自己没有的强化等级：按「已拥有该物品的最高强化」补（与游戏 useExactEnhancement 逻辑一致）
    const maxEnhByItem = {};
    for (const v of views) {
      const h = v.hrid;
      maxEnhByItem[h] = Math.max(maxEnhByItem[h] || 0, v.enh || 0);
    }
    out.__loadouts = LOS.map(L => {
      const parts = [];
      for (const [, rawW] of entriesOf(L.wearableMap)) {
        const w = parseWearable(rawW);
        if (w && w.itemHrid) parts.push(last(w.itemHrid) + '+' + w.enh);
      }
      return L.id + '|' + L.name + '|' + String(L.action).replace('/action_types/', '') + '|' + parts.join(',');
    });

    const report = [];
    for (const skill of SKILLS) {
      const lo = out.loadouts[skill];
      const group = locGroups[skill] || null;
      let usedPreset = false;

      // 1) 首选：游戏里这个技能真正用的那套配装预设
      const cands = loBySkill[skill] || [];
      const P = cands.length ? cands[cands.length - 1] : null;
      if (P) {
        for (const [locKey, rawW] of entriesOf(P.wearableMap)) {
          const w = parseWearable(rawW);
          if (!w || !w.itemHrid) continue;
          const d = detail[w.itemHrid], ed = d && d.equipmentDetail;
          const ty = ed ? last(ed.type || '') : '';
          const tseg = /_tool$/.test(ty) ? ty : last(w.loc);
          const isTool = /_tool$/.test(tseg);
          const enh = P.exact ? w.enh : Math.max(w.enh, maxEnhByItem[w.itemHrid] || 0);
          if (isTool) {
            // 预设里十个技能的工具是同时在身上的，只认本技能那一把
            if (tseg.replace('_tool', '') === skill) { lo.tool = w.itemHrid; lo.toolEnh = enh; }
            continue;
          }
          const slot = SLOT_ALIAS[ty] || SLOT_ALIAS[last(w.loc)] || null;
          if (!slot || SLOTS.indexOf(slot) < 0) continue;
          lo.gear[slot] = w.itemHrid;
          lo.gearEnh[slot] = enh;
        }
        usedPreset = !!(lo.tool || Object.keys(lo.gear).length);
      }

      // 2) 没有预设才退回「身上这套」
      if (!usedPreset) {
        for (const slot of SLOTS) {
          const v = shared[slot];
          if (v) { lo.gear[slot] = v.hrid; lo.gearEnh[slot] = v.enh; }
        }
      }
      // 工具：配装预设里通常不含工具槽，单独取——身上那把优先，否则取已拥有该技能工具里强化最高的
      if (!lo.tool) {
        const same = views.filter(v => v.isTool && v.type === skill + '_tool');
        const onBody = same.filter(v => !/\/item_locations\/(inventory|market|special|equipment)$/.test(v.loc));
        const t = (onBody.length ? onBody : same).sort((a, b) => b.enh - a.enh)[0];
        if (t) { lo.tool = t.hrid; lo.toolEnh = t.enh; }
      }

      // 茶：优先用该技能预设里存的饮品，其次灵活推荐
      const presetDrinks = (P && Array.isArray(P.drinks) ? P.drinks : []).filter(h => /tea$/.test(h));
      const realTeas = (group || []).map(it => it.itemHrid)
        .filter(h => /tea$/.test(h) && (detail[h] || {}).consumableDetail);
      lo.teas = presetDrinks.length ? presetDrinks.slice(0, 3)
        : (realTeas.length ? realTeas.slice(0, 3) : pickTeas(detail, skill, ownedTeas));
      while (lo.teas.length < 3) lo.teas.push('');

      if (lo.tool || Object.keys(lo.gear).length) {
        report.push(skill + ':' + Object.keys(lo.gear).length + '件' + (lo.tool ? '+工具' : ''));
      }
    }

    // 装备属性：以游戏当前版本的物品表为准（规划器那份 GitHub 字典可能比游戏旧）
    const stats = {};
    const need = new Set();
    for (const sk of SKILLS) {
      const lo = out.loadouts[sk];
      if (lo.tool) need.add(lo.tool);
      for (const k in lo.gear) if (lo.gear[k]) need.add(lo.gear[k]);
    }
    need.forEach(h => {
      const d = detail[h], e = d && d.equipmentDetail;
      if (!e) return;
      stats[h] = { s: e.noncombatStats || {}, b: e.noncombatEnhancementBonuses || {} };
    });
    out.__stats = stats;

    // 社区 / 神龛 / 房屋
    const roots = [char];
    collectLevels(roots, '/community_buff_types/', out.comm);
    collectLevels(roots, '/community_buffs/', out.comm);
    collectLevels(roots, '/house_rooms/', out.rooms);

    const norm = (map, dict) => {
      const keys = Object.keys(dict || {});
      if (!keys.length) return;
      for (const k of Object.keys(map)) {
        if (dict[k]) continue;
        const seg = last(k).toLowerCase();
        const hit = keys.find(kk => {
          const ks = last(kk).toLowerCase();
          return ks === seg || ks === seg + '_skilling' || ks.replace(/_skilling$/, '') === seg;
        });
        if (hit) { map[hit] = map[k]; delete map[k]; }
      }
    };
    norm(out.shrine, (client && client.guildBuffDetailMap) || {});
    norm(out.comm, (client && client.communityBuffTypeDetailMap) || {});

    // 神龛：只认角色身上真正生效的等级 —— characterGuildBuffMap[hrid].level
    // guildBuildingLevelMap 是公会建筑等级（例：force=7），个人生效值可能更低（force_skilling=5），拿它当等级会偏高
    const cgb = {};
    let cgbHit = false;
    walk(char, o => {
      if (cgbHit || !o || typeof o !== 'object') return;
      if (o.characterGuildBuffMap) { Object.assign(cgb, o.characterGuildBuffMap); cgbHit = true; }
    }, 0);
    const shrineLv = {}, shrineCand = {};
    for (const bh in cgb) {
      const lv = pickLevel(cgb[bh]);
      if (lv == null) continue;
      shrineLv[bh] = lv;
      shrineCand[bh] = [lv];
    }
    if (Object.keys(shrineLv).length) out.shrine = Object.assign({}, out.shrine, shrineLv);

    // 公会建筑：等级来源未确认（角色数据里只有 /guild_shrines/* 的建筑等级），先不导出，避免把上限当加成
    if (out.builds && !Object.keys(out.builds).length) delete out.builds;

    out.__report = report;
    out.__missing = SKILLS.filter(s => !out.loadouts[s].tool && !Object.keys(out.loadouts[s].gear).length);
    out.__src = { items: items.length, detail: Object.keys(detail).length, enh: enhTable ? Object.keys(enhTable).length : 0 };
    out.__locs = [...new Set(views.map(v => v.loc))];
    out.__shrines = shrineLv;
    out.__shrineRaw = shrineCand;

    // 诊断：把角色数据里所有与神龛/公会增益有关的键值连同路径抓出来，供人工核对
    const dbg = [];
    (function scan(o, path, d) {
      if (!o || typeof o !== 'object' || d > 7) return;
      if (Array.isArray(o)) { o.forEach((v, i) => scan(v, path + '[' + i + ']', d + 1)); return; }
      for (const k in o) {
        const v = o[k], p = path ? path + '.' + k : k;
        const strV = typeof v === 'string' && /guild_shrines|guild_buffs/.test(v);
        if (/guild_shrines|guild_buffs/.test(k) || strV) {
          dbg.push(p + ' = ' + (v && typeof v === 'object' ? JSON.stringify(v).slice(0, 160) : v));
        }
        scan(v, p, d + 1);
      }
    })(char, '', 0);
    out.__shrineDbg = dbg.slice(0, 80);

    // 诊断：把游戏里「各动作类型已结算的加成buff」原样抓出来（这才是面板真正的口径）
    const bd = [];
    walk(char, o => {
      for (const k in o) {
        const v = o[k];
        if (!/ActionTypeBuffsDict/i.test(k) || !v || typeof v !== 'object') continue;
        for (const at in v) {
          (v[at] || []).forEach(b => {
            if (!b || typeof b !== 'object') return;
            bd.push(at.replace('/action_types/', '') + ' | ' + (b.uniqueHrid || '') +
              ' | ' + (b.typeHrid || '').replace('/buff_types/', '') +
              ' | flat=' + (b.flatBoost || 0) + ' ratio=' + (b.ratioBoost || 0));
          });
        }
      }
    }, 0);
    out.__buffDump = bd.slice(0, 300);
    out.__shared = Object.keys(shared).map(s => s + '=' + shared[s].hrid.replace('/items/', '') + '+' + shared[s].enh);
    return out;
  }

  /* ---------- 7. 编码 / 下载 ---------- */
  const toB64Url = str =>
    btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  function download(name, text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  const payloadOf = cfg => {
    const p = JSON.parse(JSON.stringify(cfg));
    delete p.__report; delete p.__missing; delete p.__src; delete p.__locs;
    return p;
  };

  /* ---------- 8. 界面 ---------- */
  const css = `
  #mwi-exp{position:fixed;right:18px;bottom:18px;z-index:2147483000;font:13px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#e6edf3}
  #mwi-exp .btn{background:linear-gradient(180deg,#f2b544,#dd9b25);color:#2a1d05;border:0;border-radius:10px;
    padding:10px 14px;font-weight:600;font-size:13px;cursor:pointer;box-shadow:0 8px 22px rgba(0,0,0,.4)}
  #mwi-exp .panel{position:absolute;right:0;bottom:56px;width:352px;background:#151b23;border:1px solid #26303c;
    border-radius:12px;padding:12px;box-shadow:0 18px 46px rgba(0,0,0,.6);display:none}
  #mwi-exp.open .panel{display:block}
  #mwi-exp h4{margin:0 0 8px;font-size:13px;color:#f2b544}
  #mwi-exp p{margin:0 0 8px;font-size:11.5px;color:#8b98a5;word-break:break-all}
  #mwi-exp .row{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
  #mwi-exp .row button{flex:1;background:#1b232d;border:1px solid #26303c;color:#e6edf3;border-radius:8px;
    padding:7px 8px;font-size:12px;cursor:pointer}
  #mwi-exp .row button:hover{border-color:#f2b544}
  #mwi-exp .warn{color:#f2737a}#mwi-exp .ok{color:#2dd4bf}`;

  function mount() {
    if (document.getElementById('mwi-exp')) return;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    const box = document.createElement('div');
    box.id = 'mwi-exp';
    box.innerHTML = `
      <div class="panel">
        <h4>导出配装 → 耗时规划器</h4>
        <p id="mwi-status">状态：等待数据…</p>
        <div class="row"><button id="mwi-go">在规划器中打开</button></div>
        <div class="row"><button id="mwi-copy">复制 JSON</button><button id="mwi-dl">下载 JSON</button></div>
        <div class="row"><button id="mwi-info">复制诊断</button></div>
      </div>
      <button class="btn" id="mwi-toggle">📤 导出配装</button>`;
    document.body.appendChild(box);

    const status = box.querySelector('#mwi-status');
    let cfg = null;
    const build = () => ensureClient()
      .then(cl => { cfg = buildConfig(cl); return cfg; })
      .catch(e => { status.textContent = '物品字典拉取失败：' + e.message; return null; });

    const refresh = () => build().then(c => {
      if (!c) return;
      if (!c.__src.items) { status.textContent = '状态：还没拿到角色物品（进游戏主界面等几秒）'; return; }
      const cnt = o => Object.keys(o || {}).length;
      status.innerHTML =
        `物品 ${c.__src.items} · 字典 ${c.__src.detail} · 强化表 ${c.__src.enh}<br>` +
        `配装：${c.__report.join('，') || '无'}<br>` +
        `社区 ${cnt(c.comm)} · 神龛 ${cnt(c.shrine)} · 房屋 ${cnt(c.rooms)}<br>` +
        `神龛等级：${((c.__shrines && Object.keys(c.__shrines).map(k => last(k) + '=' + c.__shrines[k] +
            (c.__shrineRaw && c.__shrineRaw[k] && c.__shrineRaw[k].length > 1 ? '(' + c.__shrineRaw[k].join('/') + ')' : '')).join(' ')) || '—')}<br>` +
        (c.__missing.length ? `<span class="warn">未取到：${c.__missing.join(',')}</span>`
                            : '<span class="ok">10 技能全部取到</span>') +
        `<br><button id="mwi-cpShrine" style="margin:6px 6px 0 0;padding:2px 8px;cursor:pointer">复制神龛原始数据</button>` +
        `<button id="mwi-cpBuff" style="margin-top:6px;padding:2px 8px;cursor:pointer">复制炼金加成明细</button>`;
      const btnB = status.querySelector('#mwi-cpBuff');
      if (btnB) btnB.onclick = () => {
        const txt = JSON.stringify(c.__buffDump || [], null, 1);
        const done = () => { btnB.textContent = '已复制'; };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, () => { console.log(txt); done(); });
        else { console.log(txt); done(); }
      };
      const btn = status.querySelector('#mwi-cpShrine');
      if (btn) btn.onclick = () => {
        const txt = JSON.stringify(c.__shrineDbg || [], null, 1);
        const done = () => { btn.textContent = '已复制，粘贴给我即可'; };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(done, () => { console.log(txt); done(); });
        } else { console.log(txt); done(); }
      };
    });

    box.querySelector('#mwi-toggle').onclick = () => { box.classList.toggle('open'); refresh(); };
    setInterval(() => { if (box.classList.contains('open')) refresh(); }, 5000);

    const need = () => new Promise((res, rej) => {
      if (cfg) return res(cfg);
      build().then(c => (c ? res(c) : rej(new Error('no data')))).catch(rej);
    });

    box.querySelector('#mwi-go').onclick = () => need().then(c => {
      if (!c.__src.items) { alert('还没拿到角色数据，进游戏主界面后等几秒'); return; }
      window.open(PLANNER + '#conf=' + toB64Url(JSON.stringify(payloadOf(c))), '_blank');
    }).catch(() => alert('导出失败：数据未就绪'));
    box.querySelector('#mwi-copy').onclick = () => need().then(c => {
      const txt = JSON.stringify(payloadOf(c), null, 2);
      (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject())
        .then(() => alert('已复制。到规划器点「粘贴配置」→ Ctrl+V → 载入'),
              () => download('mwi_planner_config.json', txt));
    }).catch(() => alert('导出失败：数据未就绪'));
    box.querySelector('#mwi-dl').onclick = () => need().then(c =>
      download('mwi_planner_config.json', JSON.stringify(payloadOf(c), null, 2))
    ).catch(() => alert('导出失败：数据未就绪'));

    box.querySelector('#mwi-info').onclick = () => {
      const char = store.character || {};
      const lines = [
        'characterItems ' + (char.characterItems || []).length + ' 条',
        'characterSkills ' + (char.characterSkills || []).length + ' 条',
        '字典 ' + (cfg ? cfg.__src.detail : 0) + ' 条 / 强化表 ' + (cfg ? cfg.__src.enh : 0) + ' 条',
        '配装预设 ' + ((cfg && cfg.__loadouts || []).join('  ;  ') || '（没读到：请先在游戏里打开「配装」面板再导出）'),
        '神龛等级 ' + JSON.stringify(cfg && cfg.__shrines || {}),
        '共用装备 ' + JSON.stringify(cfg && cfg.__shared || []),
        '槽位冲突 ' + JSON.stringify(cfg && cfg.__gearConflicts || []),
        '物品位置 → 技能：',
        ((cfg && cfg.__locs) || []).map(l => '  ' + l + ' → ' + (skillOfLoc(l) || '-')).join('\n')
      ].join('\n');
      (navigator.clipboard ? navigator.clipboard.writeText(lines) : Promise.reject())
        .then(() => alert('已复制。内容：\n\n' + lines.slice(0, 900)), () => alert(lines.slice(0, 1800)));
    };
    refresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
  setTimeout(mount, 1500);
})();
