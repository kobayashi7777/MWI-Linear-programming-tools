/* ICTime 1.0.43（用户脚本）原样装载：仅在 IIFE 内注入 window.__ICTIME_OFFLINE__ 离线出口，计算逻辑零改动。
   脚本版权归 ICTime 原作者所有；这里只是把它跑在浏览器里做离线计算与可视化。 */
// ==UserScript==
// @name         ICTime
// @name:en      ICTime
// @name:zh-CN   ICTime 时间计算
// @namespace    http://tampermonkey.net/
// @version      1.0.43
// @description  Show item time cost and related helper info in Milky Way Idle.
// @description:en  Show item time cost and related helper info in Milky Way Idle.
// @description:zh-CN  在 Milky Way Idle 中显示物品时间成本及相关辅助信息。
// @author       dakonglong
// @license      MIT
// @match        https://www.milkywayidle.com/*
// @match        https://test.milkywayidle.com/*
// @match        https://www.milkywayidlecn.com/*
// @match        https://test.milkywayidlecn.com/*
// @match        https://shykai.github.io/MWICombatSimulatorTest/dist/*
// @match        https://aiwwb.github.io/milkywayidle_battle/dist/*
// @match        https://c12597259.github.io/MWICombatSimulatorTest/dist/*
// @match        https://isosky.github.io/MWICombatSimulatorTest/*
// @require      https://cdn.jsdelivr.net/npm/lz-string@1.5.0/libs/lz-string.min.js
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-start
// @downloadURL https://update.greasyfork.org/scripts/573779/ICTime.user.js
// @updateURL https://update.greasyfork.org/scripts/573779/ICTime.meta.js
// ==/UserScript==

(function () {
    "use strict";

    const SIMULATOR_IMPORT_STORAGE_KEY = "ICTime_SimulatorImport_v1";
    const SIMULATOR_IMPORT_REQUEST_KEY = "ICTime_SimulatorImport_Request_v1";
    const SIMULATOR_IMPORT_RESPONSE_KEY = "ICTime_SimulatorImport_Response_v1";
    const SIMULATOR_FRAGMENT_TIME_KEY = "ICTime_SimulatorFragmentTime_v1";
    const SIMULATOR_EXCLUDED_LOOT_KEY = "ICTime_SimulatorExcludedLoot_v1";
    const SIMULATOR_RUN_INVALIDATED_AT_KEY = "ICTime_SimulatorRunInvalidatedAt_v1";
    const SIMULATOR_SNAPSHOT_EVENT = "__ICTIME_SIMULATOR_SNAPSHOT__";
    let simulatorRunContext = null;
    let pendingSimulatorRunContext = null;
    const getSimulatorCharacterTimeKey = (name) =>
        `${SIMULATOR_FRAGMENT_TIME_KEY}:${encodeURIComponent(String(name || "").trim())}`;
    const getSimulatorSignatureTimeKey = (signature) => {
        let hash = 2166136261;
        for (let index = 0; index < signature.length; index += 1) {
            hash = Math.imul(hash ^ signature.charCodeAt(index), 16777619);
        }
        return `${SIMULATOR_FRAGMENT_TIME_KEY}:signature:${(hash >>> 0).toString(36)}:${signature.length}`;
    };
    const SIMULATOR_KEY_FRAGMENT_HRIDS = [
        "blue", "white", "green", "orange", "brown", "purple", "burning", "dark", "stone", "dragon",
    ].map((color) => `/items/${color}_key_fragment`);
    const SIMULATOR_KEY_FRAGMENT_NAME_PREFIXES = {
        blue: "蓝", white: "白", green: "绿", orange: "橙", brown: "棕",
        purple: "紫", burning: "燃烧", dark: "暗", stone: "石", dragon: "巨龙",
    };

    function getSimulatorFragmentHrid(drop) {
        const slug = String(drop?.itemHrid || "").split("/").pop();
        if (/^[a-z_]+_key_fragment$/.test(slug)) return `/items/${slug}`;
        const name = String(drop?.name || "").trim();
        return SIMULATOR_KEY_FRAGMENT_HRIDS.find((itemHrid) => {
            const color = itemHrid.slice(7).replace("_key_fragment", "");
            return name.toLowerCase() === `${color} key fragment` ||
                (name.includes("钥匙碎片") && name.startsWith(SIMULATOR_KEY_FRAGMENT_NAME_PREFIXES[color]));
        }) || "";
    }

    function getSimulatorFragmentSignature(snapshot) {
        if (!snapshot?.characters?.length) return "";
        const name = String(snapshot.selectedCharacterName || snapshot.characters[0]?.name || "").trim();
        const character = snapshot.characters.find((entry) => String(entry.name || "").trim() === name) || snapshot.characters[0];
        return JSON.stringify({
            name: character.name,
            // Only item identities affect game-side unit costs. Counts and run settings stay local to each simulator tab.
            consumables: (character.consumables || []).map((item) => item.itemHrid || item.name).sort(),
            drops: (character.nonRandomDrops || []).map((item) => item.itemHrid || item.name).sort(),
        });
    }

    async function sharedGetValue(key, fallbackValue) {
        try {
            if (typeof GM_getValue === "function") {
                const value = GM_getValue(key, fallbackValue);
                return value instanceof Promise ? await value : value;
            }
        } catch (_error) {
            // Fall back to localStorage.
        }
        try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : fallbackValue;
        } catch (_error) {
            return fallbackValue;
        }
    }

    async function sharedSetValue(key, value) {
        try {
            if (typeof GM_setValue === "function") {
                const result = GM_setValue(key, value);
                if (result instanceof Promise) {
                    await result;
                }
                return;
            }
        } catch (_error) {
            // Fall back to localStorage.
        }
        localStorage.setItem(key, JSON.stringify(value));
    }

    async function invalidateSimulatorRunResults() {
        const invalidatedAt = Date.now();
        await sharedSetValue(SIMULATOR_RUN_INVALIDATED_AT_KEY, invalidatedAt);
        await sharedSetValue(SIMULATOR_IMPORT_STORAGE_KEY, null);
        await sharedSetValue(SIMULATOR_FRAGMENT_TIME_KEY, null);
        return invalidatedAt;
    }

    function dispatchNativeChange(element) {
        if (!element) {
            return;
        }
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
    }

    function isAiwwbBattleSimulatorPage() {
        return location.hostname === "aiwwb.github.io" && location.pathname.startsWith("/milkywayidle_battle/dist/");
    }

    function isShykaiBattleSimulatorPage() {
        return location.hostname === "shykai.github.io" && location.pathname.startsWith("/MWICombatSimulatorTest/dist/");
    }

    function isInventoryBattleSimulatorPage() {
        return (location.hostname === "c12597259.github.io" && location.pathname.startsWith("/MWICombatSimulatorTest/dist/")) ||
            (location.hostname === "isosky.github.io" && location.pathname.startsWith("/MWICombatSimulatorTest/"));
    }

    function usesSimulatorResultRows() {
        return isAiwwbBattleSimulatorPage() || isInventoryBattleSimulatorPage();
    }

    function findSimulatorResultRoot() {
        if (usesSimulatorResultRows() && document.querySelector("#simulationResultKills") && document.querySelector("#simulationResultConsumablesUsed")) {
            return document.body;
        }
        const heading = Array.from(document.querySelectorAll("div,span,b,h1,h2,h3,h4,h5,h6,button"))
            .find((node) => (node.textContent || "").trim() === "模拟结果");
        let node = heading instanceof HTMLElement ? heading.parentElement : null;
        let depth = 0;
        while (node && depth < 6) {
            const text = (node.textContent || "").replace(/\s+/g, " ");
            if (text.includes("每小时使用的消耗品") && (text.includes("非随机掉落物") || text.includes("掉落物合计"))) {
                return node;
            }
            node = node.parentElement;
            depth += 1;
        }
        return Array.from(document.querySelectorAll("div")).find((candidate) => {
            const text = (candidate.textContent || "").replace(/\s+/g, " ");
            return text.includes("模拟结果") && text.includes("每小时使用的消耗品") && (text.includes("非随机掉落物") || text.includes("掉落物合计"));
        }) || null;
    }

    function findSimulatorSelectByOptions(expectedOptions) {
        if (usesSimulatorResultRows() && expectedOptions?.includes("奇幻洞穴")) {
            const newSimulatorDungeonSelect = document.querySelector("#selectDungeon");
            if (newSimulatorDungeonSelect) {
                return newSimulatorDungeonSelect;
            }
        }
        return Array.from(document.querySelectorAll("select")).find((select) => {
            const texts = Array.from(select.options).map((option) => (option.textContent || "").trim());
            return expectedOptions.every((optionText) => texts.includes(optionText));
        }) || null;
    }

    function findLabeledValue(root, labelText) {
        const labelNode = Array.from(root?.querySelectorAll("div") || []).find((node) => (node.textContent || "").trim() === labelText);
        if (!labelNode?.parentElement) {
            return "";
        }
        const siblings = Array.from(labelNode.parentElement.children).filter((node) => node instanceof HTMLElement);
        const valueNode = siblings[siblings.length - 1];
        return valueNode && valueNode !== labelNode ? (valueNode.textContent || "").trim() : "";
    }

    function parseSimulatorDisplayedNumber(value) {
        const text = String(value ?? "").trim();
        if (/^[-+]?\d{1,3}(?:,\d{3})+$/.test(text)) {
            return parseNonNegativeDecimal(text.replace(/,/g, ""));
        }
        return parseNonNegativeDecimal(text);
    }

    function getSimulatorDropName(nameNode) {
        const nodes = Array.from(nameNode?.childNodes || []);
        return nodes
            .filter((node) => node.nodeType === Node.TEXT_NODE)
            .map((node) => node.textContent || "")
            .join("").trim() || nodes
            .filter((node) => !(node instanceof Element && node.matches(".ictime-simulator-loot-time, .ictime-simulator-loot-toggle")))
            .map((node) => node.textContent || "")
            .join("").trim();
    }

    function parseSimulatorConsumables(root) {
        const newSimulatorSection = (usesSimulatorResultRows() || isShykaiBattleSimulatorPage())
            ? document.querySelector("#simulationResultConsumablesUsed") : null;
        if (newSimulatorSection) {
            return Array.from(newSimulatorSection.querySelectorAll(":scope > .row"))
                .map((row) => {
                    const nameNode = row.children[0];
                    const name = getSimulatorDropName(nameNode);
                    const perHour = parseSimulatorDisplayedNumber(row.children[1]?.textContent || 0);
                    const itemHrid = String(nameNode?.getAttribute("data-i18n") || "").replace(/^itemNames[.:]/, "");
                    return name ? { name, itemHrid, perHour } : null;
                })
                .filter(Boolean);
        }
        const labelNode = Array.from(root?.querySelectorAll("div") || []).find((node) => (node.textContent || "").trim() === "每小时使用的消耗品");
        const section = labelNode?.nextElementSibling;
        if (!section) {
            return [];
        }
        return Array.from(section.children || [])
            .map((row) => {
                const children = Array.from(row.children || []);
                const name = (children[0]?.textContent || "").trim();
                const perHour = Number((children[1]?.textContent || "").trim() || 0);
                return name ? { name, itemHrid: "", perHour } : null;
            })
            .filter(Boolean);
    }

    function findSimulatorDurationHours() {
        const newSimulatorInput = (usesSimulatorResultRows() || isShykaiBattleSimulatorPage())
            ? document.querySelector("#inputSimulationTime") : null;
        if (newSimulatorInput) {
            return parseNonNegativeDecimal(newSimulatorInput.value || 24) || 24;
        }
        const input = Array.from(document.querySelectorAll('input[type="number"]')).find((element) => {
            const nearby = ((element.parentElement?.textContent || "") + " " + (element.closest("div")?.textContent || ""))
                .replace(/\s+/g, " ")
                .trim();
            return nearby === "小时" || nearby.startsWith("小时 ");
        });
        return parseNonNegativeDecimal(input?.value || 24) || 24;
    }

    function readSimulatorRunContext() {
        const difficultySelect = document.querySelector("#selectDifficulty");
        const dungeonSelect = document.querySelector("#selectDungeon") ||
            findSimulatorSelectByOptions(["奇幻洞穴", "阴森马戏团", "秘法要塞", "海盗基地"]);
        const zoneSelect = document.querySelector("#selectZone");
        const selectedActivity = (usesSimulatorResultRows() || isShykaiBattleSimulatorPage()) &&
            !document.querySelector("#simDungeonToggle")?.checked
            ? zoneSelect?.selectedOptions?.[0]?.textContent
            : dungeonSelect?.selectedOptions?.[0]?.textContent;
        return {
            dungeonName: String(selectedActivity || "").trim(),
            dungeonTier: parseSimulatorDungeonTierValue(
                difficultySelect?.value,
                difficultySelect?.selectedOptions?.[0]?.textContent || difficultySelect?.value || "",
                dungeonSelect?.selectedOptions?.[0]?.textContent
            ),
            durationHours: findSimulatorDurationHours(),
        };
    }

    function parseSimulatorNonRandomDrops(root) {
        if (isInventoryBattleSimulatorPage()) {
            // Both modes use these tiles. Read exact quantities rather than rounded labels
            // such as "<0.001", and read only one view so the text list isn't counted twice.
            return Array.from(document.querySelectorAll("#simulationResultDrops .drop-inventory-tile[data-item-hrid][data-quantity]"))
                .map((tile) => ({
                    itemHrid: tile.dataset.itemHrid,
                    name: tile.title.split(" × ")[0].trim() || tile.dataset.itemHrid,
                    count: parseSimulatorDisplayedNumber(tile.dataset.quantity),
                }));
        }
        const newSimulatorSection = isAiwwbBattleSimulatorPage() ? document.querySelector("#dropDetailRows") : null;
        if (newSimulatorSection) {
            return Array.from(newSimulatorSection.querySelectorAll(":scope > .row"))
                .map((row) => {
                    const nameNode = row.children[0];
                    const name = getSimulatorDropName(nameNode);
                    const count = parseSimulatorDisplayedNumber(row.children[1]?.getAttribute("title") || row.children[1]?.textContent || 0);
                    const droppedCount = parseSimulatorDisplayedNumber(row.children[2]?.getAttribute("title") || row.children[2]?.textContent || 0);
                    const itemHrid = String(nameNode?.getAttribute("data-i18n") || "").replace(/^itemNames[.:]/, "");
                    return name ? { name, itemHrid, count, droppedCount } : null;
                })
                .filter(Boolean);
        }
        if (isShykaiBattleSimulatorPage()) {
            const legacyRows = document.querySelectorAll("#noRngDrops > .row, #noRngDrops .row");
            if (legacyRows.length) {
                return Array.from(legacyRows)
                    .map((row) => {
                        const children = Array.from(row.children || []).filter((node) => node instanceof HTMLElement);
                        const nameNode = children[0];
                        const name = getSimulatorDropName(nameNode);
                        const count = parseSimulatorDisplayedNumber(children[1]?.getAttribute("title") || children[1]?.textContent || 0);
                        const itemHrid = String(nameNode?.getAttribute("data-i18n") || "").replace(/^itemNames[.:]/, "");
                        return name ? { name, itemHrid, count } : null;
                    })
                    .filter(Boolean);
            }
        }
        const heading = Array.from(root?.querySelectorAll("h1, h2, h3, h4, h5, h6, button, div, span, b") || [])
            .find((node) => (node.textContent || "").trim() === "非随机掉落物");
        const accordionItem = heading?.closest(".accordion-item");
        const body = accordionItem?.querySelector(".accordion-body");
        if (!body) {
            return [];
        }
        const rows = body.querySelectorAll("#noRngDrops > .row, #noRngDrops .row");
        return Array.from(rows || [])
            .map((row) => {
                const children = Array.from(row.children || []).filter((node) => node instanceof HTMLElement);
                const name = (children[0]?.textContent || "").trim();
                const count = parseNonNegativeDecimal(children[1]?.textContent || 0);
                return name ? { name, count } : null;
            })
            .filter(Boolean);
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function installSimulatorPageBridge() {
        if (document.getElementById("ictime-simulator-page-bridge")) {
            return;
        }
        const script = document.createElement("script");
        script.id = "ictime-simulator-page-bridge";
        script.textContent = `
            (function () {
                if (window.__ICTIME_SIMULATOR_PAGE_BRIDGE__) {
                    return;
                }
                window.__ICTIME_SIMULATOR_PAGE_BRIDGE__ = true;

                const EVENT_NAME = ${JSON.stringify(SIMULATOR_SNAPSHOT_EVENT)};

                function parseNumber(value) {
                    const text = String(value == null ? "" : value).trim();
                    if (!text) {
                        return 0;
                    }
                    let normalized = text.replace(/\\s+/g, "");
                    if (normalized.includes(",") && normalized.includes(".")) {
                        normalized = normalized.replace(/,/g, "");
                    } else if (normalized.includes(",")) {
                        normalized = /^[-+]?\d{1,3}(,\d{3})+$/.test(normalized)
                            ? normalized.replace(/,/g, "")
                            : normalized.replace(/,/g, ".");
                    }
                    const number = Number(normalized);
                    return Number.isFinite(number) ? number : 0;
                }

                function parseNoRngDropsFromDom() {
                    const detailRows = document.querySelectorAll("#dropDetailRows > .row");
                    if (detailRows.length) {
                        return Array.from(detailRows).map((row) => {
                            const nameNode = row.children[0];
                            const name = Array.from(nameNode?.childNodes || [])
                                .filter((node) => node.nodeType === Node.TEXT_NODE)
                                .map((node) => node.textContent || "").join("").trim() || (nameNode?.textContent || "").trim();
                            const countNode = row.children[1];
                            const count = parseNumber(countNode?.getAttribute("title") || countNode?.textContent || 0);
                            const droppedNode = row.children[2];
                            const droppedCount = parseNumber(droppedNode?.getAttribute("title") || droppedNode?.textContent || 0);
                            const itemHrid = String(nameNode?.getAttribute("data-i18n") || "").replace(/^itemNames[.:]/, "");
                            return name ? { name, itemHrid, count, droppedCount } : null;
                        }).filter(Boolean);
                    }
                    const rows = document.querySelectorAll("#noRngDrops > .row, #noRngDrops .row");
                    return Array.from(rows || []).map((row) => {
                        const cells = Array.from(row.children || []).filter((node) => node instanceof HTMLElement);
                        const name = (cells[0]?.textContent || "").trim();
                        const count = parseNumber(cells[1]?.textContent || 0);
                        return name ? { name, count } : null;
                    }).filter(Boolean);
                }

                function computeAverageMinutes(simResult) {
                    try {
                        if (simResult?.isDungeon) {
                            const completed = parseNumber(simResult.dungeonsCompleted || 0);
                            if (completed <= 0) {
                                return 0;
                            }
                            const totalTime = parseNumber(simResult.lastDungeonFinishTime || 0) > 0
                                ? parseNumber(simResult.lastDungeonFinishTime)
                                : parseNumber(simResult.simulatedTime || 0);
                            return (totalTime / ONE_HOUR) * 60 / completed;
                        }
                        const encounters = parseNumber(simResult?.encounters || 0);
                        if (encounters <= 0) {
                            return 0;
                        }
                        const totalTime = parseNumber(simResult.lastEncounterFinishTime || 0) > 0
                            ? parseNumber(simResult.lastEncounterFinishTime)
                            : parseNumber(simResult.simulatedTime || 0);
                        return (totalTime / ONE_HOUR) * 60 / encounters;
                    } catch (_error) {
                        return 0;
                    }
                }

                function normalizeSimulatorDungeonTier(value) {
                    const numeric = Math.floor(Number(value));
                    if (numeric >= 2) {
                        return 2;
                    }
                    if (numeric >= 1) {
                        return 1;
                    }
                    return 0;
                }

                function parseDungeonTierFromControls() {
                    const tierSelect = Array.from(document.querySelectorAll("select")).find((select) => {
                        const optionTexts = Array.from(select.options || []).map((option) => (option.textContent || "").trim());
                        return ["T0", "T1", "T2"].every((tierLabel) => optionTexts.includes(tierLabel));
                    });
                    if (tierSelect) {
                        const selectedText = tierSelect.selectedOptions?.[0]?.textContent || tierSelect.value;
                        const selectedMatch = String(selectedText || "").match(/T?\s*([0-9]+)/i);
                        if (selectedMatch) {
                            return normalizeSimulatorDungeonTier(selectedMatch[1]);
                        }
                    }
                    return null;
                }

                function parseDungeonTier(simResult, dungeonName) {
                    const controlTier = parseDungeonTierFromControls();
                    if (controlTier !== null) {
                        return controlTier;
                    }
                    const numericCandidates = [
                        simResult?.dungeonTier,
                        simResult?.tier,
                        simResult?.rewardTier,
                        simResult?.zoneTier,
                        simResult?.difficultyTier,
                    ];
                    for (const candidate of numericCandidates) {
                        const numeric = Number(candidate);
                        if (Number.isFinite(numeric)) {
                            return normalizeSimulatorDungeonTier(numeric);
                        }
                    }
                    const textCandidates = [
                        simResult?.tierName,
                        simResult?.difficultyName,
                        simResult?.zoneName,
                        dungeonName,
                    ];
                    for (const textCandidate of textCandidates) {
                        const match = String(textCandidate || "").match(/T\\s*([012])/i);
                        if (match) {
                            const numeric = Number(match[1]);
                            return normalizeSimulatorDungeonTier(numeric);
                        }
                    }
                    return 0;
                }

                window.__ICTIME_SIMULATOR_DEBUG__ = {
                    getDungeonTierFromControls: parseDungeonTierFromControls,
                };

                function buildSnapshot() {
                    try {
                        if (typeof currentSimResults === "undefined" || !currentSimResults || !Object.keys(currentSimResults).length) {
                            return null;
                        }
                        const simResult = currentSimResults;
                        const itemMap = typeof itemDetailMap !== "undefined" ? itemDetailMap : {};
                        const tabEntries = Array.from(document.querySelectorAll("#playerTab .nav-link")).map((tab, index) => ({
                            playerKey: "player" + (index + 1),
                            name: (tab.textContent || "").trim(),
                        })).filter((entry) => entry.name);
                        const durationHours = Math.max(0, parseNumber(simResult.simulatedTime || 0) / ONE_HOUR);
                        const averageMinutes = computeAverageMinutes(simResult);
                        const nonRandomDrops = parseNoRngDropsFromDom();
                        const selectedCharacterName = (document.querySelector("#playerTab .nav-link.active")?.textContent || "").trim();
                        const dungeonName = String(simResult.zoneName || document.querySelector("#selectZone")?.selectedOptions?.[0]?.textContent || "").trim();
                        const dungeonTier = parseDungeonTier(simResult, dungeonName);
                        const characters = tabEntries.map((entry) => {
                            const consumablesUsed = simResult.consumablesUsed?.[entry.playerKey] || {};
                            const consumables = Object.entries(consumablesUsed).map(([itemHrid, amount]) => ({
                                itemHrid,
                                name: itemMap[itemHrid]?.name || itemHrid,
                                perHour: durationHours > 0 ? parseNumber(amount) / durationHours : 0,
                            })).sort((left, right) => right.perHour - left.perHour);
                            return {
                                id: entry.playerKey,
                                name: entry.name,
                                averageMinutes,
                                durationHours: durationHours || 24,
                                consumables,
                                nonRandomDrops,
                            };
                        });
                        return {
                            dungeonName,
                            dungeonTier,
                            selectedCharacterName,
                            characters,
                            capturedAt: Date.now(),
                        };
                    } catch (_error) {
                        return null;
                    }
                }

                function dispatchSnapshot() {
                    const snapshot = buildSnapshot();
                    if (!snapshot?.characters?.length) {
                        return;
                    }
                    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: snapshot }));
                }

                function wrapFunction(name) {
                    const original = window[name];
                    if (typeof original !== "function" || original.__ictimeWrapped) {
                        return;
                    }
                    const wrapped = function (...args) {
                        const result = original.apply(this, args);
                        setTimeout(dispatchSnapshot, 0);
                        return result;
                    };
                    wrapped.__ictimeWrapped = true;
                    window[name] = wrapped;
                }

                function start() {
                    wrapFunction("showSimulationResult");
                    wrapFunction("showAllSimulationResults");
                    wrapFunction("onTabChange");
                    setTimeout(dispatchSnapshot, 0);
                    setInterval(dispatchSnapshot, 2000);
                }

                if (document.readyState === "loading") {
                    document.addEventListener("DOMContentLoaded", start, { once: true });
                } else {
                    start();
                }
            })();
        `;
        (document.documentElement || document.head || document.body).appendChild(script);
        script.remove();
    }

    function getSimulatorPlayerTabs() {
        return Array.from(document.querySelectorAll("#playerTab .nav-link"))
            .map((tab, index) => {
                const playerId = tab.id.match(/^player(\d+)-tab$/)?.[1] || String(index + 1);
                return {
                    tab,
                    playerId,
                    name: (tab.textContent || "").trim(),
                    active: tab.classList.contains("active"),
                    enabled: !!document.getElementById(`player${playerId}`)?.checked,
                };
            })
            .filter((entry) => entry.name);
    }

    function getCurrentSimulatorCharacterName() {
        const activeTab = document.querySelector("#playerTab .nav-link.active");
        const activeText = (activeTab?.textContent || "").trim();
        if (activeText) {
            return activeText;
        }
        const fallback = Array.from(document.querySelectorAll("#playerTab .nav-link"))
            .map((node) => (node.textContent || "").trim())
            .find(Boolean);
        return fallback || "";
    }

    function readSimulatorRenderedResult() {
        const resultRoot = findSimulatorResultRoot();
        if (!resultRoot) {
            return null;
        }
        const newSimulatorKills = usesSimulatorResultRows() ? document.querySelector("#simulationResultKills") : null;
        if (newSimulatorKills) {
            const rows = Array.from(newSimulatorKills.querySelectorAll(":scope > .row"));
            if (!rows.length) {
                return null;
            }
            const rowValue = (predicate) => {
                const row = rows.find((candidate) => predicate(candidate.children[0]));
                return row ? (row.children[row.children.length - 1]?.textContent || "").trim() : "";
            };
            const averageTime = parseNonNegativeDecimal(rowValue((label) => /averageTime|平均完成时间|平均用时/i.test(String(label?.getAttribute("data-i18n") || ""))));
            const encountersPerHour = parseNonNegativeDecimal(rowValue((label) => /encounters|战斗次数|dungeonsCompleted|完成地下城/i.test(`${label?.getAttribute("data-i18n") || ""} ${label?.textContent || ""}`)));
            return {
                averageMinutes: averageTime > 0 ? averageTime : (encountersPerHour > 0 ? 60 / encountersPerHour : 0),
                durationHours: findSimulatorDurationHours(),
                consumables: parseSimulatorConsumables(resultRoot),
                nonRandomDrops: parseSimulatorNonRandomDrops(resultRoot),
            };
        }
        return {
            averageMinutes: parseNonNegativeDecimal(findLabeledValue(resultRoot, "平均完成时间") || 0),
            durationHours: findSimulatorDurationHours(),
            consumables: parseSimulatorConsumables(resultRoot),
            nonRandomDrops: parseSimulatorNonRandomDrops(resultRoot),
        };
    }

    function captureCurrentSimulatorSnapshot() {
        if (isInventoryBattleSimulatorPage() && pendingSimulatorRunContext) {
            return null;
        }
        if (usesSimulatorResultRows() && !getSimulatorPlayerTabs().some((entry) => entry.active && entry.enabled)) {
            return null;
        }
        const dungeonSelect = findSimulatorSelectByOptions(["奇幻洞穴", "阴森马戏团", "秘法要塞", "海盗基地"]);
        if (!dungeonSelect) {
            return null;
        }
        const rendered = readSimulatorRenderedResult();
        if (!rendered) {
            return null;
        }
        const runContext = usesSimulatorResultRows()
            ? (simulatorRunContext ||= readSimulatorRunContext()) : readSimulatorRunContext();
        const selectedCharacterName = getCurrentSimulatorCharacterName();
        const snapshot = {
            dungeonName: runContext.dungeonName,
            dungeonTier: runContext.dungeonTier,
            dungeonTierSource: document.querySelector("#selectDifficulty") ? "#selectDifficulty" : "fallback",
            selectedCharacterName,
            characters: [{
                id: selectedCharacterName || "player1",
                name: selectedCharacterName || "player1",
                averageMinutes: rendered.averageMinutes,
                durationHours: runContext.durationHours,
                consumables: rendered.consumables,
                nonRandomDrops: rendered.nonRandomDrops,
            }],
            capturedAt: Date.now(),
        };
        return snapshot;
    }

    async function captureAllSimulatorCharactersSnapshot() {
        if (isInventoryBattleSimulatorPage() && pendingSimulatorRunContext) {
            return null;
        }
        const dungeonSelect = findSimulatorSelectByOptions(["奇幻洞穴", "阴森马戏团", "秘法要塞", "海盗基地"]);
        if (!dungeonSelect) {
            return null;
        }
        const tabs = getSimulatorPlayerTabs();
        if (!tabs.length) {
            return captureCurrentSimulatorSnapshot();
        }
        const originalActive = tabs.find((entry) => entry.active) || tabs[0];
        const resultTabs = usesSimulatorResultRows() ? tabs.filter((entry) => entry.enabled) : tabs;
        const runContext = usesSimulatorResultRows()
            ? (simulatorRunContext ||= readSimulatorRunContext()) : readSimulatorRunContext();
        const characters = [];
        try {
            for (const entry of resultTabs) {
                const currentActiveName = getCurrentSimulatorCharacterName();
                if (currentActiveName !== entry.name) {
                    entry.tab.click();
                    await sleep(180);
                }
                const rendered = readSimulatorRenderedResult();
                if (!rendered) {
                    continue;
                }
                characters.push({
                    id: `player${entry.playerId}`,
                    name: entry.name,
                    averageMinutes: rendered.averageMinutes,
                    durationHours: runContext.durationHours,
                    consumables: rendered.consumables,
                    nonRandomDrops: rendered.nonRandomDrops,
                });
            }
        } finally {
            if (originalActive && getCurrentSimulatorCharacterName() !== originalActive.name) {
                originalActive.tab.click();
                await sleep(180);
            }
        }
        if (!characters.length) {
            return null;
        }
        return {
            dungeonName: runContext.dungeonName,
            dungeonTier: runContext.dungeonTier,
            dungeonTierSource: document.querySelector("#selectDifficulty") ? "#selectDifficulty" : "fallback",
            selectedCharacterName: characters.find((entry) => entry.name === originalActive?.name)?.name || characters[0].name,
            characters,
            capturedAt: Date.now(),
        };
    }

    async function captureSimulatorSnapshot(requestedAt = 0) {
        const snapshot = await captureAllSimulatorCharactersSnapshot();
        if (!snapshot) {
            return null;
        }
        if (requestedAt) {
            snapshot.importRequestedAt = requestedAt;
            await sharedSetValue(SIMULATOR_IMPORT_RESPONSE_KEY, snapshot);
        }
        await sharedSetValue(SIMULATOR_IMPORT_STORAGE_KEY, snapshot);
        return snapshot;
    }

    async function startSimulatorBridge() {
        const savedExcludedLoot = await sharedGetValue(SIMULATOR_EXCLUDED_LOOT_KEY, []);
        let isCapturing = false;
        let lastHandledRequestAt = 0;
        let lastPublishedSignature = "";
        let lastPublishedAt = 0;
        let publishQueued = false;
        let lastBridgeSnapshot = null;
        let requestBaselineInitialized = false;
        let latestRenderRequest = 0;
        let captureHoldUntil = 0;
        const excludedLootHrids = new Set(Array.isArray(savedExcludedLoot)
            ? savedExcludedLoot.filter((hrid) => typeof hrid === "string" && hrid.startsWith("/items/")) : []);
        let excludedLootSave = Promise.resolve();
        const saveExcludedLoot = () => {
            const values = [...excludedLootHrids];
            excludedLootSave = excludedLootSave.then(() => sharedSetValue(SIMULATOR_EXCLUDED_LOOT_KEY, values))
                .catch((error) => console.error("[ICTime] Failed to save excluded simulator loot.", error));
        };
        const renderSimulatorLootControls = (lootItems) => {
            if (!usesSimulatorResultRows() && !isShykaiBattleSimulatorPage()) return;
            const rowSelectors = [];
            if (isAiwwbBattleSimulatorPage()) {
                rowSelectors.push("#dropDetailRows > .row");
            } else if (isInventoryBattleSimulatorPage()) {
                rowSelectors.push("#simulationResultDrops .drop-inventory-text-row");
            } else {
                // The legacy simulator exposes the same loot in both the
                // non-random section and the overall "掉落物合计" section.
                // Keep one exclusion set so either view updates the other.
                rowSelectors.push("#noRngDrops > .row", "#simulationResultDrops > .row");
            }
            const rows = document.querySelectorAll(rowSelectors.join(","));
            if (!rows.length) return;
            const byHrid = new Map((lootItems || []).map((item) => [item.itemHrid, item]));
            const byName = new Map((lootItems || []).map((item) => [item.name, item]));
            rows.forEach((dropRow) => {
                const nameNode = dropRow.children[0];
                if (!nameNode || dropRow.children.length < 2) return;
                const name = getSimulatorDropName(nameNode);
                const itemHrid = dropRow.dataset.itemHrid || String(nameNode?.getAttribute("data-i18n") || "").replace(/^itemNames[.:]/, "");
                const item = byHrid.get(itemHrid) || byName.get(name);
                let time = nameNode.querySelector(":scope > .ictime-simulator-loot-time");
                let button = nameNode.querySelector(":scope > .ictime-simulator-loot-toggle");
                if (!item || !(item.secondsPerItem > 0)) {
                    time?.remove();
                    button?.remove();
                    return;
                }
                if (!time) {
                    time = document.createElement("span");
                    time.className = "ictime-simulator-loot-time";
                    time.style.cssText = "margin-left:5px;font-size:10px;white-space:nowrap";
                    time.title = "单件物资时间";
                    nameNode.insertBefore(time, button);
                }
                const timeText = `${formatSimulatorDuration(item.secondsPerItem)}/个`;
                if (time.textContent !== timeText) time.textContent = timeText;
                if (!button) {
                    button = document.createElement("button");
                    button.type = "button";
                    button.className = "ictime-simulator-loot-toggle";
                    button.style.cssText = "display:inline-flex;align-items:center;vertical-align:middle;margin-left:5px;font-size:10px;line-height:1;padding:2px 4px;white-space:nowrap";
                    nameNode.appendChild(button);
                }
                const excluded = excludedLootHrids.has(item.itemHrid);
                const label = excluded ? "已排除" : "排除";
                button.className = `ictime-simulator-loot-toggle btn btn-sm ${excluded ? "btn-outline-secondary" : "btn-outline-primary"}`;
                if (button.textContent !== label) button.textContent = label;
                button.setAttribute("aria-pressed", String(excluded));
                button.setAttribute("aria-label", excluded ? `重新计入${name}的物资时间` : `排除${name}的物资时间`);
                button.title = excluded ? "点击重新计入物资时间" : "点击从物资时间排除";
                button.onclick = (event) => {
                    event.stopPropagation();
                    if (excludedLootHrids.has(item.itemHrid)) excludedLootHrids.delete(item.itemHrid);
                    else excludedLootHrids.add(item.itemHrid);
                    saveExcludedLoot();
                    void renderFragmentTime();
                };
            });
        };

        const renderFragmentTime = async () => {
            const renderRequest = ++latestRenderRequest;
            const heading = document.querySelector('[data-i18n="common:dropDetails"]') ||
                (isShykaiBattleSimulatorPage() ? document.querySelector('[data-i18n="common:dropTotal"]') : null);
            const headerRow = isInventoryBattleSimulatorPage()
                ? document.querySelector("#simulationResultDrops")?.previousElementSibling
                : heading?.closest(".row");
            if (!headerRow) return;
            if (usesSimulatorResultRows() && !getSimulatorPlayerTabs().some((entry) => entry.active && entry.enabled)) {
                document.getElementById("ictime-simulator-fragment-time")?.remove();
                return;
            }
            // Always read the visible tab first. The legacy simulator keeps one DOM result area
            // and rewrites it when switching players, so a cached bridge snapshot can belong to
            // the previous player and make the card disappear after a tab switch.
            const snapshot = captureCurrentSimulatorSnapshot() || lastBridgeSnapshot;
            const characterName = String(snapshot?.selectedCharacterName || snapshot?.characters?.[0]?.name || "").trim();
            const character = snapshot?.characters?.find((entry) => String(entry.name || "").trim() === characterName);
            const fragments = (character?.nonRandomDrops || []).filter((drop) =>
                getSimulatorFragmentHrid(drop) && parseSimulatorDisplayedNumber(drop.count) > 0);
            let row = document.getElementById("ictime-simulator-fragment-time");
            if (!character?.nonRandomDrops?.length) {
                row?.remove();
                return;
            }
            if (!row) {
                row = document.createElement("div");
                row.id = "ictime-simulator-fragment-time";
                row.className = "pt-2";
                const card = document.createElement("div");
                card.setAttribute("role", "group");
                card.setAttribute("aria-label", "ICTime 模拟耗时");
                card.style.cssText = "box-sizing:border-box;width:100%;min-width:0;padding:8px 10px;border:1px solid rgba(13,110,253,.36);border-left:3px solid #0d6efd;border-radius:6px;background:rgba(13,110,253,.055)";
                const title = document.createElement("div");
                title.textContent = "ICTime";
                title.style.cssText = "color:#0a58ca;font-size:12px;font-weight:700;letter-spacing:.03em;margin-bottom:4px";
                card.appendChild(title);
                for (const [key, label] of [["fragment", "碎片耗时"], ["consumable", "消耗品耗时"], ["loot", "物资时间"], ["earned", "赚取时间"]]) {
                    const line = document.createElement("div");
                    line.dataset.ictimeSimulatorLine = key;
                    line.style.cssText = "display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 10px;line-height:1.5";
                    const caption = document.createElement("span");
                    caption.textContent = label;
                    const value = document.createElement("strong");
                    value.dataset.ictimeSimulatorValue = key;
                    value.style.cssText = "min-width:0;text-align:right;overflow-wrap:anywhere";
                    line.append(caption, value);
                    card.appendChild(line);
                }
                const status = document.createElement("div");
                status.dataset.ictimeSimulatorStatus = "";
                status.style.cssText = "font-size:12px;margin-top:4px;overflow-wrap:anywhere";
                card.appendChild(status);
                row.appendChild(card);
                headerRow.before(row);
            }
            const signature = getSimulatorFragmentSignature(snapshot);
            const result = await sharedGetValue(getSimulatorSignatureTimeKey(signature), null);
            const invalidatedAt = Number(await sharedGetValue(SIMULATOR_RUN_INVALIDATED_AT_KEY, 0)) || 0;
            const currentSnapshot = captureCurrentSimulatorSnapshot() || lastBridgeSnapshot;
            if (renderRequest !== latestRenderRequest || getCurrentSimulatorCharacterName() !== characterName ||
                getSimulatorFragmentSignature(currentSnapshot) !== signature) return;
            const isMatched = result?.status === "matched" && result.signature === signature &&
                result.characterName === characterName && result.gameCharacterName === characterName &&
                (!invalidatedAt || Number(result.sourceCapturedAt || 0) >= invalidatedAt);
            const currentResult = isMatched ? result : null;
            renderSimulatorLootControls(isMatched ? currentResult.lootItems : []);
            const durationSeconds = parseSimulatorDisplayedNumber(character.durationHours) * 3600;
            const costByHrid = new Map((currentResult?.consumables || []).map((item) => [item.itemHrid, item.secondsPerItem]));
            const costByName = new Map((currentResult?.consumables || []).map((item) => [item.name, item.secondsPerItem]));
            const consumableSeconds = (character.consumables || []).reduce((total, item) => {
                const seconds = Number(costByHrid.get(item.itemHrid) ?? costByName.get(item.name) ?? 0);
                return total + (Number.isFinite(seconds) && seconds > 0
                    ? seconds * parseSimulatorDisplayedNumber(item.perHour) * durationSeconds / 3600 : 0);
            }, 0);
            const parts = isMatched
                ? fragments.map((drop) => {
                    const count = parseSimulatorDisplayedNumber(drop.count);
                    return `${drop.name} ${formatSimulatorDuration((durationSeconds + consumableSeconds) / count)}/个`;
                })
                : [];
            const lootByHrid = new Map((currentResult?.lootItems || []).map((item) => [item.itemHrid, item.secondsPerItem]));
            const lootByName = new Map((currentResult?.lootItems || []).map((item) => [item.name, item.secondsPerItem]));
            const lootSeconds = isMatched ? character.nonRandomDrops.reduce((total, drop) => {
                const itemHrid = drop.itemHrid || "";
                if (excludedLootHrids.has(itemHrid)) return total;
                const seconds = Number(lootByHrid.get(itemHrid) ?? lootByName.get(drop.name) ?? 0);
                const count = parseSimulatorDisplayedNumber(drop.count);
                return total + (Number.isFinite(seconds) && seconds > 0 ? seconds * count : 0);
            }, 0) : 0;
            const fragmentValue = row.querySelector('[data-ictime-simulator-value="fragment"]');
            const consumableValue = row.querySelector('[data-ictime-simulator-value="consumable"]');
            const lootValue = row.querySelector('[data-ictime-simulator-value="loot"]');
            const earnedValue = row.querySelector('[data-ictime-simulator-value="earned"]');
            const status = row.querySelector("[data-ictime-simulator-status]");
            const fragmentText = isMatched ? parts.join(" · ") : "—";
            const consumableText = isMatched ? formatSimulatorDuration(consumableSeconds) : "—";
            const lootText = isMatched ? formatSimulatorDuration(lootSeconds) : "—";
            const earnedSeconds = lootSeconds - durationSeconds - consumableSeconds;
            const showEarned = isMatched && earnedSeconds > 0;
            const statusText = isMatched ? ""
                : `等待 ${characterName} 的游戏端数据。请保持该角色的游戏页面打开；若久未更新，切过去停留片刻。`;
            if (fragmentValue.textContent !== fragmentText) fragmentValue.textContent = fragmentText;
            if (consumableValue.textContent !== consumableText) consumableValue.textContent = consumableText;
            if (lootValue.textContent !== lootText) lootValue.textContent = lootText;
            if (showEarned) earnedValue.textContent = formatSimulatorDuration(earnedSeconds);
            row.querySelector('[data-ictime-simulator-line="fragment"]').style.display = fragments.length ? "flex" : "none";
            row.querySelector('[data-ictime-simulator-line="earned"]').style.display = showEarned ? "flex" : "none";
            if (status.textContent !== statusText) status.textContent = statusText;
            status.style.display = statusText ? "block" : "none";
            status.style.color = "#755a15";
            row.hidden = false;
        };

        function formatSimulatorDuration(seconds) {
            const value = Number(seconds || 0);
            const format = (number) => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(number);
            if (value >= 86400) return `${format(value / 86400)}天`;
            if (value >= 3600) return `${format(value / 3600)}时`;
            if (value >= 60) return `${format(value / 60)}分`;
            return `${format(value)}秒`;
        }

        const handleBridgeSnapshot = async (event) => {
            const snapshot = event?.detail || null;
            if (!snapshot?.characters?.length) {
                return;
            }
            if (pendingSimulatorRunContext) {
                return;
            }
            lastBridgeSnapshot = snapshot;
            void renderFragmentTime();
            if (isCapturing || Date.now() < captureHoldUntil) return;
            const signature = JSON.stringify({
                dungeonName: snapshot.dungeonName,
                dungeonTier: snapshot.dungeonTier,
                selectedCharacterName: snapshot.selectedCharacterName,
                characters: snapshot.characters.map((entry) => ({
                    name: entry.name,
                    averageMinutes: entry.averageMinutes,
                    durationHours: entry.durationHours,
                    consumables: entry.consumables,
                    nonRandomDrops: entry.nonRandomDrops,
                })),
            });
            const selectedSignature = getSimulatorFragmentSignature(snapshot);
            const cached = selectedSignature ? await sharedGetValue(getSimulatorSignatureTimeKey(selectedSignature), null) : null;
            if (signature === lastPublishedSignature && cached?.signature === selectedSignature &&
                Date.now() - Number(cached.computedAt || 0) < 10000) {
                return;
            }
            if (signature === lastPublishedSignature && Date.now() - lastPublishedAt < 1500) return;
            lastPublishedSignature = signature;
            lastPublishedAt = Date.now();
            await sharedSetValue(SIMULATOR_IMPORT_STORAGE_KEY, snapshot);
        };

        const publishVisibleSnapshot = async () => {
            if (isCapturing || pendingSimulatorRunContext || Date.now() < captureHoldUntil) {
                return;
            }
            const snapshot = captureCurrentSimulatorSnapshot();
            if (!snapshot?.characters?.length) {
                return;
            }
            lastBridgeSnapshot = snapshot;
            void renderFragmentTime();
            const signature = JSON.stringify({
                dungeonName: snapshot.dungeonName,
                dungeonTier: snapshot.dungeonTier,
                selectedCharacterName: snapshot.selectedCharacterName,
                averageMinutes: snapshot.characters[0]?.averageMinutes || 0,
                durationHours: snapshot.characters[0]?.durationHours || 0,
                consumables: snapshot.characters[0]?.consumables || [],
                nonRandomDrops: snapshot.characters[0]?.nonRandomDrops || [],
            });
            const selectedSignature = getSimulatorFragmentSignature(snapshot);
            const cached = selectedSignature ? await sharedGetValue(getSimulatorSignatureTimeKey(selectedSignature), null) : null;
            if (signature === lastPublishedSignature && cached?.signature === selectedSignature &&
                Date.now() - Number(cached.computedAt || 0) < 10000) {
                return;
            }
            if (signature === lastPublishedSignature && Date.now() - lastPublishedAt < 1500) return;
            lastPublishedSignature = signature;
            lastPublishedAt = Date.now();
            await sharedSetValue(SIMULATOR_IMPORT_STORAGE_KEY, snapshot);
        };

        const queuePublish = () => {
            if (publishQueued) {
                return;
            }
            publishQueued = true;
            setTimeout(async () => {
                publishQueued = false;
                try {
                    await publishVisibleSnapshot();
                } catch (error) {
                    console.error("[ICTime] Failed to publish visible simulator snapshot.", error);
                }
            }, 150);
        };

        const tick = async () => {
            if (isCapturing) {
                return;
            }
            const request = await sharedGetValue(SIMULATOR_IMPORT_REQUEST_KEY, null);
            const requestedAt = Number(request?.requestedAt || 0);
            if (!requestBaselineInitialized) {
                lastHandledRequestAt = requestedAt;
                requestBaselineInitialized = true;
                return;
            }
            if (!requestedAt || requestedAt <= lastHandledRequestAt) {
                return;
            }
            isCapturing = true;
            captureHoldUntil = Date.now() + 3000;
            try {
                const captured = await captureSimulatorSnapshot(requestedAt);
                if (!captured) captureHoldUntil = 0;
                lastHandledRequestAt = requestedAt;
            } catch (error) {
                captureHoldUntil = 0;
                console.error("[ICTime] Failed to capture simulator snapshot.", error);
            } finally {
                isCapturing = false;
            }
        };
        if (!isInventoryBattleSimulatorPage()) {
            installSimulatorPageBridge();
            window.addEventListener(SIMULATOR_SNAPSHOT_EVENT, handleBridgeSnapshot);
        }
        setInterval(tick, 500);
        setInterval(() => {
            queuePublish();
        }, 2000);
        setInterval(() => {
            void renderFragmentTime();
        }, 1500);
        document.addEventListener("change", queuePublish, true);
        document.addEventListener("click", queuePublish, true);
        document.addEventListener("click", (event) => {
            if ((usesSimulatorResultRows() || isShykaiBattleSimulatorPage()) &&
                event.target instanceof Element && event.target.closest("#buttonStartSimulation")) {
                pendingSimulatorRunContext = readSimulatorRunContext();
                lastBridgeSnapshot = null;
                latestRenderRequest += 1;
                document.getElementById("ictime-simulator-fragment-time")?.remove();
                void invalidateSimulatorRunResults().catch((error) =>
                    console.error("[ICTime] Failed to invalidate simulator results.", error));
            }
            if (!(event.target instanceof Element) || !event.target.closest("#playerTab .nav-link")) return;
            latestRenderRequest += 1;
            const row = document.getElementById("ictime-simulator-fragment-time");
            if (row) row.hidden = true;
        }, true);
        const observer = new MutationObserver((records) => {
            const resultUpdated = records.some((record) => {
                if (record.type !== "childList" || !(record.target instanceof Element)) return false;
                if (isInventoryBattleSimulatorPage() && record.target.id === "simulationResultKills") {
                    return record.target.querySelector(":scope > .row") !== null;
                }
                if (!["dropDetailRows", "noRngDrops", "simulationResultDrops"].includes(record.target.id)) return false;
                return record.target.querySelector(":scope > .row, .drop-inventory-tile[data-quantity]") !== null;
            });
            if (pendingSimulatorRunContext && resultUpdated) {
                simulatorRunContext = pendingSimulatorRunContext;
                pendingSimulatorRunContext = null;
            }
            queuePublish();
        });
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        queuePublish();
    }

    if (usesSimulatorResultRows() || isShykaiBattleSimulatorPage()) {
        startSimulatorBridge();
        return;
    }

    window.__ICTIME_VERSION__ = "1.0.40";
    const previousController = window.__ICTIME_CONTROLLER__;
    if (previousController && typeof previousController.shutdown === "function") {
        previousController.shutdown();
    }
    const instanceId = `ictime-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    console.info(`[ICTime] version ${window.__ICTIME_VERSION__} loaded`, { instanceId });

    const SUPPORTED_ACTION_TYPES = new Set([
        "/action_types/milking",
        "/action_types/foraging",
        "/action_types/woodcutting",
        "/action_types/cheesesmithing",
        "/action_types/crafting",
        "/action_types/tailoring",
        "/action_types/cooking",
        "/action_types/brewing",
        "/action_types/alchemy",
        "/action_types/enhancing",
    ]);

    const ACTION_TO_TOOL_STAT = {
        "/action_types/alchemy": "alchemySpeed",
        "/action_types/brewing": "brewingSpeed",
        "/action_types/cheesesmithing": "cheesesmithingSpeed",
        "/action_types/cooking": "cookingSpeed",
        "/action_types/crafting": "craftingSpeed",
        "/action_types/enhancing": "enhancingSpeed",
        "/action_types/foraging": "foragingSpeed",
        "/action_types/milking": "milkingSpeed",
        "/action_types/tailoring": "tailoringSpeed",
        "/action_types/woodcutting": "woodcuttingSpeed",
    };

    const ACTION_TO_HOUSE = {
        "/action_types/alchemy": "/house_rooms/laboratory",
        "/action_types/brewing": "/house_rooms/brewery",
        "/action_types/cheesesmithing": "/house_rooms/forge",
        "/action_types/cooking": "/house_rooms/kitchen",
        "/action_types/crafting": "/house_rooms/workshop",
        "/action_types/enhancing": "/house_rooms/observatory",
        "/action_types/foraging": "/house_rooms/garden",
        "/action_types/milking": "/house_rooms/dairy_barn",
        "/action_types/tailoring": "/house_rooms/sewing_parlor",
        "/action_types/woodcutting": "/house_rooms/log_shed",
    };

    const ENHANCEMENT_BONUS = {
        0: 0, 1: 2, 2: 4.2, 3: 6.6, 4: 9.2, 5: 12, 6: 15, 7: 18.2, 8: 21.6, 9: 25.2,
        10: 29, 11: 33.4, 12: 38.4, 13: 44, 14: 50.2, 15: 57, 16: 64.4, 17: 72.4, 18: 81, 19: 90.2, 20: 100,
    };

    const PROCESSABLE_ITEM_MAP = new Map([
        ["/items/milk", "/items/cheese"],
        ["/items/verdant_milk", "/items/verdant_cheese"],
        ["/items/azure_milk", "/items/azure_cheese"],
        ["/items/burble_milk", "/items/burble_cheese"],
        ["/items/crimson_milk", "/items/crimson_cheese"],
        ["/items/rainbow_milk", "/items/rainbow_cheese"],
        ["/items/holy_milk", "/items/holy_cheese"],
        ["/items/eternal_milk", "/items/eternal_cheese"],
        ["/items/log", "/items/lumber"],
        ["/items/birch_log", "/items/birch_lumber"],
        ["/items/cedar_log", "/items/cedar_lumber"],
        ["/items/purpleheart_log", "/items/purpleheart_lumber"],
        ["/items/ginkgo_log", "/items/ginkgo_lumber"],
        ["/items/redwood_log", "/items/redwood_lumber"],
        ["/items/arcane_log", "/items/arcane_lumber"],
        ["/items/ancient_log", "/items/ancient_lumber"],
        ["/items/cotton", "/items/cotton_fabric"],
        ["/items/flax", "/items/linen_fabric"],
        ["/items/bamboo_branch", "/items/bamboo_fabric"],
        ["/items/cocoon", "/items/silk_fabric"],
        ["/items/radiant_fiber", "/items/radiant_fabric"],
        ["/items/rough_hide", "/items/rough_leather"],
        ["/items/reptile_hide", "/items/reptile_leather"],
        ["/items/gobo_hide", "/items/gobo_leather"],
        ["/items/beast_hide", "/items/beast_leather"],
        ["/items/umbral_hide", "/items/umbral_leather"],
    ]);
    const PROCESSING_SOURCE_ITEM_MAP = new Map(Array.from(PROCESSABLE_ITEM_MAP, ([source, product]) => [product, source]));

    const SPECIAL_GATHERING_BYPRODUCTS = {
        "/items/eternal_milk": "/items/holy_milk",
        "/items/ancient_log": "/items/arcane_log",
    };
    const COVERED_GATHERING_ACTION_HRIDS = new Set([
        "/actions/milking/eternal_holy_cow",
        "/actions/woodcutting/ancient_arcane_tree",
    ]);

    const ESSENCE_DECOMPOSE_RULES = {
        "/items/alchemy_essence": { type: "fixed_source", sourceItemHrid: "/items/catalyst_of_decomposition" },
        "/items/milking_essence": { type: "fixed_source", sourceItemHrid: "/items/holy_milk" },
        "/items/foraging_essence": { type: "fixed_source", sourceItemHrid: "/items/star_fruit" },
        "/items/woodcutting_essence": { type: "fixed_source", sourceItemHrid: "/items/arcane_log" },
        "/items/cheesesmithing_essence": { type: "fixed_source", sourceItemHrid: "/items/holy_cheese" },
        "/items/crafting_essence": { type: "fixed_source", sourceItemHrid: "/items/arcane_lumber" },
        "/items/tailoring_essence": { type: "fixed_source", sourceItemHrid: "/items/umbral_hide" },
        "/items/cooking_essence": { type: "fixed_source", sourceItemHrid: "/items/star_fruit_yogurt" },
        "/items/brewing_essence": { type: "fixed_source", sourceItemHrid: "/items/emp_tea_leaf" },
    };
    const TIME_CALCULATOR_DEFAULT_ESSENCE_SOURCE_ITEM_HRIDS = {
        "/items/brewing_essence": "/items/emp_tea_leaf",
        "/items/tailoring_essence": "/items/umbral_hide",
    };

    const ENHANCING_ESSENCE_HRID = "/items/enhancing_essence";
    const FIXED_DECOMPOSE_SOURCE_RULES = {
        "/items/cheese": "/items/cheese_sword",
        "/items/lumber": "/items/wooden_bow",
        [ENHANCING_ESSENCE_HRID]: "/items/mirror_of_protection",
    };

    const FIXED_TRANSMUTE_SOURCE_RULES = {
        "/items/prime_catalyst": {
            sourceItemHrid: "/items/catalyst_of_coinification",
            actionHrid: "/actions/alchemy/transmute",
        },
        "/items/philosophers_stone": {
            sourceItemHrid: "/items/gatherer_cape_refined",
            actionHrid: "/actions/alchemy/transmute",
            catalystItemHrid: "/items/prime_catalyst",
        },
        "/items/mirror_of_protection": {
            sourceItemHrid: "/items/crushed_philosophers_stone",
            actionHrid: "/actions/alchemy/transmute",
            catalystItemHrid: "/items/catalyst_of_transmutation",
        },
    };

    const FIXED_ATTACHED_RARE_TOOLTIP_SOURCE_RULES = {
        "/items/butter_of_proficiency": {
            sourceItemHrid: "/items/holy_sword",
            fallbackSourceItemHrids: ["/items/holy_bulwark"],
            catalystItemHrid: "/items/catalyst_of_transmutation",
            catalystSuccessBonus: 0.075,
        },
        "/items/thread_of_expertise": {
            sourceItemHrid: "/items/umbral_tunic",
            fallbackSourceItemHrids: ["/items/radiant_robe_top"],
            catalystItemHrid: "/items/catalyst_of_transmutation",
            catalystSuccessBonus: 0.075,
        },
        "/items/branch_of_insight": {
            sourceItemHrid: "/items/arcane_crossbow",
            fallbackSourceItemHrids: ["/items/arcane_bow"],
            catalystItemHrid: "/items/catalyst_of_transmutation",
            catalystSuccessBonus: 0.075,
        },
    };

    const TRANSMUTE_CATALYST_SUCCESS_BONUSES = {
        "/items/catalyst_of_transmutation": 0.075,
        "/items/prime_catalyst": 0.125,
    };
    const MIRROR_TIME_SOURCE_ITEM_HRIDS = new Set([
        "/items/labyrinth_refinement_chest",
        "/items/labyrinth_refinement_shard",
    ]);
    const CRATE_MIRROR_SOURCE_HRIDS = new Set([
        "/items/small_artisans_crate",
        "/items/medium_artisans_crate",
        "/items/large_artisans_crate",
    ]);
    const METEORITE_CACHE_HRIDS = new Set([
        "/items/small_meteorite_cache",
        "/items/medium_meteorite_cache",
        "/items/large_meteorite_cache",
    ]);
    const TASK_SHOP_VALUE_ITEM_HRIDS = new Set(["/items/task_token", "/items/task_crystal"]);
    const STAR_FRAGMENT_HRID = "/items/star_fragment";
    const MIRROR_OF_PROTECTION_HRID = "/items/mirror_of_protection";
    const PHILOSOPHERS_MIRROR_HRID = "/items/philosophers_mirror";
    const PROTECTION_SHARD_HRID = "/items/shard_of_protection";
    const SUNSTONE_HRID = "/items/sunstone";
    const EQUIVALENT_COMBAT_MATERIAL_HRIDS = new Map([
        ["/items/living_granite", "/items/stalactite_shard"],
        ["/items/werewolf_claw", "/items/vampire_fang"],
    ]);
    const PURPLES_GIFT_HRID = "/items/purples_gift";
    const SKILLING_PURDORAS_BOX_HRID = "/items/purdoras_box_skilling";
    const LOOT_CONTAINER_HRIDS = new Set([
        PURPLES_GIFT_HRID,
        SKILLING_PURDORAS_BOX_HRID,
        ...METEORITE_CACHE_HRIDS,
        "/items/small_treasure_chest",
        "/items/medium_treasure_chest",
        "/items/large_treasure_chest",
    ]);
    const LABYRINTH_TOKEN_HRID = "/items/labyrinth_token";
    const TASK_BADGE_ITEM_HRIDS = new Set([
        "/items/basic_task_badge",
        "/items/advanced_task_badge",
        "/items/expert_task_badge",
    ]);
    const MIRROR_REFINED_CAPE_ITEM_HRIDS = new Set(["/items/gatherer_cape_refined", "/items/artificer_cape_refined", "/items/culinary_cape_refined", "/items/chance_cape_refined"]);
    const UNIQUE_LIFE_EQUIPMENT_ITEM_HRIDS = new Set([
        "/items/collectors_boots",
        "/items/eye_watch",
        "/items/red_culinary_hat",
        "/items/enchanted_gloves",
    ]);
    const MIRROR_TIME_DEFAULT_SETTINGS = { labyrinthHours: 5, labyrinthFloor: 12 };
    const LABYRINTH_SETTING_CONSUMABLE_FIELDS = [
        ["labyrinthTorchHrid", "torch"],
        ["labyrinthShroudHrid", "shroud"],
        ["labyrinthBeaconHrid", "beacon"],
        ["labyrinthTeaCrateHrid", "tea_crate"],
        ["labyrinthCoffeeCrateHrid", "coffee_crate"],
        ["labyrinthFoodCrateHrid", "food_crate"],
    ];

    const ATTACHED_RARE_TARGET_ITEM_HRIDS = [
        "/items/butter_of_proficiency",
        "/items/thread_of_expertise",
        "/items/branch_of_insight",
    ];
    const CONSUMABLE_VALUE_ATTACHED_RARE_ITEM_HRIDS = [
        "/items/butter_of_proficiency",
        "/items/thread_of_expertise",
    ];
    const ATTACHED_RARE_TARGET_ITEM_HRID_SET = new Set(ATTACHED_RARE_TARGET_ITEM_HRIDS);
    const ATTACHED_RARE_LABEL_ZH = {
        "/items/butter_of_proficiency": "油",
        "/items/thread_of_expertise": "线",
        "/items/branch_of_insight": "树枝",
    };
    const ATTACHED_RARE_LABEL_EN = {
        "/items/butter_of_proficiency": "oil",
        "/items/thread_of_expertise": "thread",
        "/items/branch_of_insight": "branch",
    };

    const ESSENCE_SOURCE_NAME_ZH = {
        "/items/alchemy_tea": "炼金茶",
        "/items/apple": "苹果",
        "/items/apple_gummy": "苹果软糖",
        "/items/apple_yogurt": "苹果酸奶",
        "/items/arabica_coffee_bean": "低级咖啡豆",
        "/items/arcane_log": "神秘原木",
        "/items/arcane_lumber": "神秘木板",
        "/items/artisan_tea": "工匠茶",
        "/items/attack_coffee": "攻击咖啡",
        "/items/azure_cheese": "蔚蓝奶酪",
        "/items/azure_milk": "蔚蓝牛奶",
        "/items/bamboo_branch": "竹子",
        "/items/bamboo_fabric": "竹子布料",
        "/items/basic_brewing_charm": "基础冲泡护符",
        "/items/basic_cheesesmithing_charm": "基础奶酪锻造护符",
        "/items/basic_cooking_charm": "基础烹饪护符",
        "/items/basic_crafting_charm": "基础制作护符",
        "/items/basic_foraging_charm": "基础采摘护符",
        "/items/basic_milking_charm": "基础挤奶护符",
        "/items/basic_tailoring_charm": "基础缝纫护符",
        "/items/basic_woodcutting_charm": "基础伐木护符",
        "/items/beast_hide": "野兽皮",
        "/items/beast_leather": "野兽皮革",
        "/items/birch_log": "白桦原木",
        "/items/birch_lumber": "白桦木板",
        "/items/black_tea_leaf": "黑茶叶",
        "/items/blackberry": "黑莓",
        "/items/blackberry_cake": "黑莓蛋糕",
        "/items/blackberry_donut": "黑莓甜甜圈",
        "/items/blessed_tea": "福气茶",
        "/items/blueberry": "蓝莓",
        "/items/blueberry_cake": "蓝莓蛋糕",
        "/items/blueberry_donut": "蓝莓甜甜圈",
        "/items/brewers_bottoms": "饮品师下装",
        "/items/brewers_top": "饮品师上衣",
        "/items/brewing_tea": "冲泡茶",
        "/items/burble_cheese": "深紫奶酪",
        "/items/burble_milk": "深紫牛奶",
        "/items/burble_tea_leaf": "紫茶叶",
        "/items/catalytic_tea": "催化茶",
        "/items/cedar_log": "雪松原木",
        "/items/cedar_lumber": "雪松木板",
        "/items/celestial_brush": "星空刷子",
        "/items/celestial_chisel": "星空凿子",
        "/items/celestial_hammer": "星空锤子",
        "/items/celestial_hatchet": "星空斧头",
        "/items/celestial_needle": "星空针",
        "/items/celestial_pot": "星空壶",
        "/items/celestial_shears": "星空剪刀",
        "/items/celestial_spatula": "星空锅铲",
        "/items/channeling_coffee": "吟唱咖啡",
        "/items/cheese": "奶酪",
        "/items/chimerical_chest": "奇幻宝箱",
        "/items/chimerical_chest_key": "奇幻宝箱钥匙",
        "/items/cheesemakers_bottoms": "奶酪师下装",
        "/items/cheesemakers_top": "奶酪师上衣",
        "/items/cheesesmithing_tea": "奶酪锻造茶",
        "/items/chefs_bottoms": "厨师下装",
        "/items/chefs_top": "厨师上衣",
        "/items/cocoon": "蚕茧",
        "/items/cooking_tea": "烹饪茶",
        "/items/cotton": "棉花",
        "/items/cotton_fabric": "棉花布料",
        "/items/crafters_bottoms": "工匠下装",
        "/items/crafters_top": "工匠上衣",
        "/items/crafting_tea": "制作茶",
        "/items/crimson_cheese": "绛红奶酪",
        "/items/crimson_milk": "绛红牛奶",
        "/items/critical_coffee": "暴击咖啡",
        "/items/cupcake": "纸杯蛋糕",
        "/items/dairyhands_bottoms": "挤奶工下装",
        "/items/dairyhands_top": "挤奶工上衣",
        "/items/defense_coffee": "防御咖啡",
        "/items/donut": "甜甜圈",
        "/items/dragon_fruit": "火龙果",
        "/items/dragon_fruit_gummy": "火龙果软糖",
        "/items/dragon_fruit_yogurt": "火龙果酸奶",
        "/items/efficiency_tea": "效率茶",
        "/items/egg": "鸡蛋",
        "/items/emp_tea_leaf": "虚空茶叶",
        "/items/enhancing_tea": "强化茶",
        "/items/enchanted_chest": "秘法宝箱",
        "/items/enchanted_chest_key": "秘法宝箱钥匙",
        "/items/blue_key_fragment": "蓝钥匙碎片",
        "/items/white_key_fragment": "白钥匙碎片",
        "/items/green_key_fragment": "绿钥匙碎片",
        "/items/orange_key_fragment": "橙钥匙碎片",
        "/items/brown_key_fragment": "棕钥匙碎片",
        "/items/purple_key_fragment": "紫钥匙碎片",
        "/items/burning_key_fragment": "燃烧钥匙碎片",
        "/items/dark_key_fragment": "暗钥匙碎片",
        "/items/stone_key_fragment": "石钥匙碎片",
        "/items/excelsa_coffee_bean": "特级咖啡豆",
        "/items/fieriosa_coffee_bean": "火山咖啡豆",
        "/items/flax": "亚麻",
        "/items/foragers_bottoms": "采摘者下装",
        "/items/foragers_top": "采摘者上衣",
        "/items/foraging_tea": "采摘茶",
        "/items/gathering_tea": "采集茶",
        "/items/ginkgo_log": "银杏原木",
        "/items/ginkgo_lumber": "银杏木板",
        "/items/gobo_hide": "哥布林皮",
        "/items/gobo_leather": "哥布林皮革",
        "/items/gourmet_tea": "美食茶",
        "/items/green_tea_leaf": "绿茶叶",
        "/items/gummy": "软糖",
        "/items/holy_cheese": "神圣奶酪",
        "/items/holy_milk": "神圣牛奶",
        "/items/intelligence_coffee": "智力咖啡",
        "/items/liberica_coffee_bean": "高级咖啡豆",
        "/items/linen_fabric": "亚麻布料",
        "/items/log": "原木",
        "/items/lucky_coffee": "幸运咖啡",
        "/items/lumber": "木板",
        "/items/lumberjacks_bottoms": "伐木工下装",
        "/items/lumberjacks_top": "伐木工上衣",
        "/items/magic_coffee": "魔法咖啡",
        "/items/marsberry": "火星莓",
        "/items/marsberry_cake": "火星莓蛋糕",
        "/items/marsberry_donut": "火星莓甜甜圈",
        "/items/melee_coffee": "近战咖啡",
        "/items/milk": "牛奶",
        "/items/milking_tea": "挤奶茶",
        "/items/mooberry": "哞莓",
        "/items/mooberry_cake": "哞莓蛋糕",
        "/items/mooberry_donut": "哞莓甜甜圈",
        "/items/moolong_tea_leaf": "哞龙茶叶",
        "/items/orange": "橙子",
        "/items/orange_gummy": "橙子软糖",
        "/items/orange_yogurt": "橙子酸奶",
        "/items/peach": "桃子",
        "/items/peach_gummy": "桃子软糖",
        "/items/peach_yogurt": "桃子酸奶",
        "/items/plum": "李子",
        "/items/plum_gummy": "李子软糖",
        "/items/plum_yogurt": "李子酸奶",
        "/items/pirate_chest": "海盗宝箱",
        "/items/pirate_chest_key": "海盗宝箱钥匙",
        "/items/processing_tea": "加工茶",
        "/items/purpleheart_log": "紫心原木",
        "/items/purpleheart_lumber": "紫心木板",
        "/items/radiant_fabric": "光辉布料",
        "/items/radiant_fiber": "光辉纤维",
        "/items/rainbow_cheese": "彩虹奶酪",
        "/items/rainbow_milk": "彩虹牛奶",
        "/items/ranged_coffee": "远程咖啡",
        "/items/red_tea_leaf": "红茶叶",
        "/items/redwood_log": "红杉原木",
        "/items/redwood_lumber": "红杉木板",
        "/items/reptile_hide": "爬行动物皮",
        "/items/reptile_leather": "爬行动物皮革",
        "/items/robusta_coffee_bean": "中级咖啡豆",
        "/items/rough_hide": "粗糙兽皮",
        "/items/rough_leather": "粗糙皮革",
        "/items/silk_fabric": "丝绸",
        "/items/sinister_chest": "阴森宝箱",
        "/items/sinister_chest_key": "阴森宝箱钥匙",
        "/items/spaceberry": "太空莓",
        "/items/spaceberry_cake": "太空莓蛋糕",
        "/items/spaceberry_donut": "太空莓甜甜圈",
        "/items/spacia_coffee_bean": "太空咖啡豆",
        "/items/stamina_coffee": "耐力咖啡",
        "/items/star_fruit": "杨桃",
        "/items/star_fruit_gummy": "杨桃软糖",
        "/items/star_fruit_yogurt": "杨桃酸奶",
        "/items/strawberry": "草莓",
        "/items/strawberry_cake": "草莓蛋糕",
        "/items/strawberry_donut": "草莓甜甜圈",
        "/items/sugar": "糖",
        "/items/super_alchemy_tea": "超级炼金茶",
        "/items/super_attack_coffee": "超级攻击咖啡",
        "/items/super_brewing_tea": "超级冲泡茶",
        "/items/super_cheesesmithing_tea": "超级奶酪锻造茶",
        "/items/super_cooking_tea": "超级烹饪茶",
        "/items/super_crafting_tea": "超级制作茶",
        "/items/super_defense_coffee": "超级防御咖啡",
        "/items/super_enhancing_tea": "超级强化茶",
        "/items/super_foraging_tea": "超级采摘茶",
        "/items/super_intelligence_coffee": "超级智力咖啡",
        "/items/super_magic_coffee": "超级魔法咖啡",
        "/items/super_melee_coffee": "超级近战咖啡",
        "/items/super_milking_tea": "超级挤奶茶",
        "/items/super_ranged_coffee": "超级远程咖啡",
        "/items/super_stamina_coffee": "超级耐力咖啡",
        "/items/super_tailoring_tea": "超级缝纫茶",
        "/items/super_woodcutting_tea": "超级伐木茶",
        "/items/swiftness_coffee": "迅捷咖啡",
        "/items/tailoring_tea": "缝纫茶",
        "/items/tailors_bottoms": "裁缝下装",
        "/items/tailors_top": "裁缝上衣",
        "/items/ultra_alchemy_tea": "究极炼金茶",
        "/items/ultra_attack_coffee": "究极攻击咖啡",
        "/items/ultra_brewing_tea": "究极冲泡茶",
        "/items/ultra_cheesesmithing_tea": "究极奶酪锻造茶",
        "/items/ultra_cooking_tea": "究极烹饪茶",
        "/items/ultra_crafting_tea": "究极制作茶",
        "/items/ultra_defense_coffee": "究极防御咖啡",
        "/items/ultra_enhancing_tea": "究极强化茶",
        "/items/ultra_foraging_tea": "究极采摘茶",
        "/items/ultra_intelligence_coffee": "究极智力咖啡",
        "/items/ultra_magic_coffee": "究极魔法咖啡",
        "/items/ultra_melee_coffee": "究极近战咖啡",
        "/items/ultra_milking_tea": "究极挤奶茶",
        "/items/ultra_ranged_coffee": "究极远程咖啡",
        "/items/ultra_stamina_coffee": "究极耐力咖啡",
        "/items/ultra_tailoring_tea": "究极缝纫茶",
        "/items/ultra_woodcutting_tea": "究极伐木茶",
        "/items/umbral_hide": "暗影皮",
        "/items/umbral_leather": "暗影皮革",
        "/items/verdant_cheese": "翠绿奶酪",
        "/items/verdant_milk": "翠绿牛奶",
        "/items/wheat": "小麦",
        "/items/wisdom_coffee": "经验咖啡",
        "/items/wisdom_tea": "经验茶",
        "/items/woodcutting_tea": "伐木茶",
        "/items/yogurt": "酸奶",
    };

    const state = {
        actionDetailMap: null,
        itemDetailMap: null,
        runtimeCharacterId: null,
        characterSkills: null,
        characterSkillMap: null,
        characterItems: null,
        characterItemMap: null,
        characterItemByLocationMap: null,
        characterHouseRoomMap: null,
        actionTypeDrinkSlotsMap: null,
        characterLoadoutDict: null,
        characterTalismanMap: null,
        talismanModifierDetailMap: null,
        characterSetting: null,
        characterLabyrinth: null,
        characterInfo: null,
        currentCharacterName: "",
        communityActionTypeBuffsDict: null,
        houseActionTypeBuffsDict: null,
        achievementActionTypeBuffsDict: null,
        personalActionTypeBuffsDict: null,
        consumableActionTypeBuffsDict: null,
        equipmentActionTypeBuffsDict: null,
        mooPassActionTypeBuffsDict: null,
        guildActionTypeBuffsDict: null,
        skillingActionTypeBuffsDict: null,
        skillingActionHridBuffsDict: null,
        enhancementLevelTotalBonusMultiplierTable: null,
        shopItemDetailMap: null,
        itemNameToHrid: new Map(),
        itemTimeCache: new Map(),
        gemTransmuteBuffCache: new Map(),
        temporaryActionBuffKey: "",
        actionLoadoutBonusScope: null,
        processingOffsetsCache: new Map(),
        processingPairCostsCache: new Map(),
        computingDungeonLootConversion: false,
        itemTimeShareCache: new Map(),
        essencePlanCache: new Map(),
        fixedDecomposePlanCache: new Map(),
        fixedTransmutePlanCache: new Map(),
        fixedAttachedRareTooltipPlanCache: new Map(),
        attachedRareYieldCache: new Map(),
        itemTargetRelationCache: new Map(),
        recipeDependencyCache: new Map(),
        teaBuffCache: new Map(),
        calculationRequestCache: new Map(),
        calculationScopeDepth: 0,
        calculationRevision: 0,
        labyrinthRefinementInfoCache: undefined,
        computingLabyrinthRefinementInfo: false,
        computingGemTransmuteTimePlans: false,
        assumedMaterialSeconds: null,
        combatMaterialTransmuteIndex: null,
        computingCombatMaterialTimes: new Set(),
        decomposeSourceIndex: null,
        decomposeSourceIndexItemMap: null,
        characterIdSearch: null,
        characterIdFromUrl: 0,
        skillingScrollTimeSavingsCache: new Map(),
        actionSummaryCache: new Map(),
        generalShopPurchaseInfoCache: new Map(),
        generalShopPurchaseInfoMap: null,
        coinificationTimeCache: null,
        configuredTimeCalculatorEntryMap: null,
        outputActionCache: null,
        lastRuntimeHydrationAt: 0,
        cachedInitClientData: null,
        cachedInitClientDataRaw: "",
        dungeonTimeCatalog: null,
        maxEnhancementByItem: null,
        localizedItemNameMap: new Map(),
        translationLoadStarted: false,
        isRefreshingTooltips: false,
        tooltipObserver: null,
        timeCalculatorUiObserver: null,
        battleLootObserver: null,
        taskTimeObserver: null,
        taskTimeRefreshQueued: false,
        battleLootRefreshTimer: 0,
        battleLootTimeExcludedHrids: new Set(),
        simulatorFragmentTimeTimer: 0,
        simulatorFragmentTimeSignature: "",
        simulatorFragmentTimeComputedAt: 0,
        simulatorFragmentTimeInvalidatedAt: 0,
        lastHoveredBattleLootItemHrid: "",
        lastHoveredBattleLootItemAt: 0,
        activeBattleLootItemHrid: "",
        tooltipRefreshTimer: 0,
        isShutDown: false,
        lastTooltipRender: null,
        enhancingRefreshQueued: false,
        alchemyInferenceRefreshQueued: false,
        alchemyInferenceObserver: null,
        alchemyObservedPanel: null,
        alchemyInferenceDelayTimers: [],
        eventAbortController: null,
        timeCalculatorRefreshQueued: false,
        timeCalculatorRefreshPending: false,
        timeCalculatorTabButton: null,
        timeCalculatorTabPanel: null,
        timeCalculatorContainer: null,
        timeCalculatorEntries: [],
        timeCalculatorLoadedCharacterId: null,
        autoShowTimePanel: false,
        gourmetScrollPermanent: false,
        radiantFabricThreadSource: false,
        newGatheringRareScrollCoverage: true,
        newGatheringTaskCoverage: true,

        detailPanelScalePercent: 100,
        timeCalculatorSettingsOpen: false,
        timeCalculatorJsonPanelOpen: false,
        timeCalculatorEssenceSourceItemHrids: { ...TIME_CALCULATOR_DEFAULT_ESSENCE_SOURCE_ITEM_HRIDS },
        mirrorTimeSettings: { ...MIRROR_TIME_DEFAULT_SETTINGS },
        timeCalculatorDrafts: {
            addItemQuery: "",
            consumableQueryByEntryId: {},
        },
        lastHoveredItemHrid: "",
        lastHoveredItemAt: 0,
        detailShortcutHeld: false,
        activeDetailTooltip: null,
        detailPanel: null,
        detailPanelRequestId: 0,
        detailVisibilityFrame: 0,
        enhancingPanelRef: null,
        itemTooltipDataCache: new Map(),
        cyclicSolveDepth: 0,
        activeItemSolveSet: new Set(),
        itemFailureReasonCache: new Map(),
    };

    const ENHANCING_ACTION_TYPE = "/action_types/enhancing";
    const ENHANCING_ACTION_HRID = "/actions/enhancing/enhance";
    const SKILLING_SCROLL_DEFAULT_DURATION_SECONDS = 1800;
    const GATHERING_ACTION_TYPE_HRIDS = new Set([
        "/action_types/milking",
        "/action_types/foraging",
        "/action_types/woodcutting",
    ]);
    const PROCESSING_ACTION_TYPE_HRIDS = new Set([
        "/action_types/cheesesmithing",
        "/action_types/crafting",
        "/action_types/tailoring",
    ]);
    const GOURMET_ACTION_TYPE_HRIDS = new Set([
        "/action_types/cooking",
        "/action_types/brewing",
    ]);
    const BASIC_PROCESSED_ITEM_HRIDS = new Set(Array.from(PROCESSABLE_ITEM_MAP.values()));
    const SKILLING_SCROLL_VALUE_CONFIGS = {
        // Reuse the seal effect mapping already maintained in the labyrinth reference plugin.
        "/items/seal_of_gathering": {
            mode: "rate",
            baseItemHrid: "/items/holy_milk",
            baseActionTypeHrid: "/action_types/milking",
            buff: {
                uniqueHrid: "/buff_uniques/ictime_seal_of_gathering",
                typeHrid: "/buff_types/gathering",
                flatBoost: 0.18,
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoostLevelBonus: 0,
            },
        },
        "/items/seal_of_efficiency": {
            mode: "rate",
            baseItemHrid: "/items/holy_milk",
            baseActionTypeHrid: "/action_types/milking",
            buff: {
                uniqueHrid: "/buff_uniques/ictime_seal_of_efficiency",
                typeHrid: "/buff_types/efficiency",
                flatBoost: 0.14,
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoostLevelBonus: 0,
            },
        },
        "/items/seal_of_action_speed": {
            mode: "rate",
            baseItemHrid: "/items/holy_milk",
            baseActionTypeHrid: "/action_types/milking",
            buff: {
                uniqueHrid: "/buff_uniques/ictime_seal_of_action_speed",
                typeHrid: "/buff_types/action_speed",
                flatBoost: 0.15,
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoostLevelBonus: 0,
            },
        },
        "/items/seal_of_gourmet": {
            mode: "rate",
            baseItemHrid: "/items/dragon_fruit_yogurt",
            baseActionTypeHrid: "/action_types/cooking",
            buff: {
                uniqueHrid: "/buff_uniques/ictime_seal_of_gourmet",
                typeHrid: "/buff_types/gourmet",
                flatBoost: 0.1,
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoostLevelBonus: 0,
            },
        },
        "/items/seal_of_processing": {
            mode: "processing",
            baseItemHrid: "/items/holy_cheese",
            sourceItemHrid: "/items/holy_milk",
            sourceActionHrid: "/actions/milking/holy_cow",
            baseActionTypeHrid: "/action_types/milking",
            buff: {
                uniqueHrid: "/buff_uniques/ictime_seal_of_processing",
                typeHrid: "/buff_types/processing",
                flatBoost: 0.2,
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoostLevelBonus: 0,
            },
        },
        "/items/seal_of_rare_find": {
            mode: "rare_find",
            buff: {
                uniqueHrid: "/buff_uniques/ictime_seal_of_rare_find",
                typeHrid: "/buff_types/rare_find",
                flatBoost: 0.6,
                ratioBoost: 0,
                ratioBoostLevelBonus: 0,
                flatBoostLevelBonus: 0,
            },
        },
    };
    const ENHANCING_SUCCESS_RATES = [
        0.5, 0.45, 0.45, 0.4, 0.4, 0.4, 0.35, 0.35, 0.35, 0.35,
        0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3,
    ];
    const DUNGEON_CHEST_ITEM_HRIDS = [
        "/items/enchanted_chest",
        "/items/chimerical_chest",
        "/items/sinister_chest",
        "/items/pirate_chest",
    ];
    const KEY_FRAGMENT_ITEM_HRIDS = [
        "/items/blue_key_fragment",
        "/items/white_key_fragment",
        "/items/green_key_fragment",
        "/items/orange_key_fragment",
        "/items/brown_key_fragment",
        "/items/purple_key_fragment",
        "/items/burning_key_fragment",
        "/items/dark_key_fragment",
        "/items/stone_key_fragment",
    ];

    const MWITOOLS_ZH_ITEM_NAME_OVERRIDES = {
        "/items/chimerical_chest": "奇幻宝箱",
        "/items/sinister_chest": "阴森宝箱",
        "/items/enchanted_chest": "秘法宝箱",
        "/items/pirate_chest": "海盗宝箱",
        "/items/blue_key_fragment": "蓝色钥匙碎片",
        "/items/green_key_fragment": "绿色钥匙碎片",
        "/items/purple_key_fragment": "紫色钥匙碎片",
        "/items/white_key_fragment": "白色钥匙碎片",
        "/items/orange_key_fragment": "橙色钥匙碎片",
        "/items/brown_key_fragment": "棕色钥匙碎片",
        "/items/stone_key_fragment": "石头钥匙碎片",
        "/items/dark_key_fragment": "黑暗钥匙碎片",
        "/items/burning_key_fragment": "燃烧钥匙碎片",
    };

    const TIME_CALCULATOR_ITEM_NAME_OVERRIDES_ZH = {
        "/items/chimerical_chest": "\u5947\u5e7b\u5b9d\u7bb1",
        "/items/sinister_chest": "\u9634\u68ee\u5b9d\u7bb1",
        "/items/enchanted_chest": "\u79d8\u6cd5\u5b9d\u7bb1",
        "/items/pirate_chest": "\u6d77\u76d7\u5b9d\u7bb1",
        "/items/chimerical_refinement_chest": "\u5947\u5e7b\u7cbe\u70bc\u7bb1\u5b50",
        "/items/sinister_refinement_chest": "\u9634\u68ee\u7cbe\u70bc\u7bb1\u5b50",
        "/items/enchanted_refinement_chest": "\u79d8\u6cd5\u7cbe\u70bc\u7bb1\u5b50",
        "/items/pirate_refinement_chest": "\u6d77\u76d7\u7cbe\u70bc\u7bb1\u5b50",
        "/items/blue_key_fragment": "\u84dd\u8272\u94a5\u5319\u788e\u7247",
        "/items/white_key_fragment": "\u767d\u8272\u94a5\u5319\u788e\u7247",
        "/items/green_key_fragment": "\u7eff\u8272\u94a5\u5319\u788e\u7247",
        "/items/orange_key_fragment": "\u6a59\u8272\u94a5\u5319\u788e\u7247",
        "/items/brown_key_fragment": "\u68d5\u8272\u94a5\u5319\u788e\u7247",
        "/items/purple_key_fragment": "\u7d2b\u8272\u94a5\u5319\u788e\u7247",
        "/items/burning_key_fragment": "\u71c3\u70e7\u94a5\u5319\u788e\u7247",
        "/items/dark_key_fragment": "\u9ed1\u6697\u94a5\u5319\u788e\u7247",
        "/items/stone_key_fragment": "\u77f3\u5934\u94a5\u5319\u788e\u7247",
    };

    const SIMULATOR_ITEM_NAME_ALIASES = Object.fromEntries(
        Object.entries(MWITOOLS_ZH_ITEM_NAME_OVERRIDES).map(([hrid, name]) => [name, hrid])
    );

    const REFINEMENT_SHARD_EXPECTED_COUNT_PER_CHEST = 1.875;

    const DUNGEON_CHEST_CONFIG = {
        "/items/chimerical_chest": {
            entryKeyItemHrid: "/items/chimerical_entry_key",
            keyItemHrid: "/items/chimerical_chest_key",
            tokenItemHrid: "/items/chimerical_token",
            refinementChestItemHrid: "/items/chimerical_refinement_chest",
            refinementShardItemHrid: "/items/chimerical_refinement_shard",
            refinementShardCountPerChest: REFINEMENT_SHARD_EXPECTED_COUNT_PER_CHEST,
            drops: [
                { itemHrid: "/items/chimerical_essence", dropRate: 1, minCount: 400, maxCount: 800 },
                { itemHrid: "/items/chimerical_essence", dropRate: 0.05, minCount: 2000, maxCount: 4000 },
                { itemHrid: "/items/chimerical_token", dropRate: 1, minCount: 250, maxCount: 500 },
                { itemHrid: "/items/chimerical_token", dropRate: 0.05, minCount: 1500, maxCount: 3000 },
                { itemHrid: "/items/griffin_leather", dropRate: 0.1, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/manticore_sting", dropRate: 0.06, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/jackalope_antler", dropRate: 0.05, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/dodocamel_plume", dropRate: 0.02, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/griffin_talon", dropRate: 0.02, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/chimerical_quiver", dropRate: 0.03, minCount: 1, maxCount: 1 },
            ],
        },
        "/items/sinister_chest": {
            entryKeyItemHrid: "/items/sinister_entry_key",
            keyItemHrid: "/items/sinister_chest_key",
            tokenItemHrid: "/items/sinister_token",
            refinementChestItemHrid: "/items/sinister_refinement_chest",
            refinementShardItemHrid: "/items/sinister_refinement_shard",
            refinementShardCountPerChest: REFINEMENT_SHARD_EXPECTED_COUNT_PER_CHEST,
            drops: [
                { itemHrid: "/items/sinister_essence", dropRate: 1, minCount: 400, maxCount: 800 },
                { itemHrid: "/items/sinister_essence", dropRate: 0.05, minCount: 2000, maxCount: 4000 },
                { itemHrid: "/items/sinister_token", dropRate: 1, minCount: 250, maxCount: 500 },
                { itemHrid: "/items/sinister_token", dropRate: 0.05, minCount: 1500, maxCount: 3000 },
                { itemHrid: "/items/acrobats_ribbon", dropRate: 0.04, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/magicians_cloth", dropRate: 0.04, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/chaotic_chain", dropRate: 0.02, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/cursed_ball", dropRate: 0.02, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/sinister_cape", dropRate: 0.04, minCount: 1, maxCount: 1 },
            ],
        },
        "/items/enchanted_chest": {
            entryKeyItemHrid: "/items/enchanted_entry_key",
            keyItemHrid: "/items/enchanted_chest_key",
            tokenItemHrid: "/items/enchanted_token",
            refinementChestItemHrid: "/items/enchanted_refinement_chest",
            refinementShardItemHrid: "/items/enchanted_refinement_shard",
            refinementShardCountPerChest: REFINEMENT_SHARD_EXPECTED_COUNT_PER_CHEST,
            drops: [
                { itemHrid: "/items/enchanted_essence", dropRate: 1, minCount: 400, maxCount: 800 },
                { itemHrid: "/items/enchanted_essence", dropRate: 0.05, minCount: 2000, maxCount: 4000 },
                { itemHrid: "/items/enchanted_token", dropRate: 1, minCount: 250, maxCount: 500 },
                { itemHrid: "/items/enchanted_token", dropRate: 0.05, minCount: 1500, maxCount: 3000 },
                { itemHrid: "/items/knights_ingot", dropRate: 0.04, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/bishops_scroll", dropRate: 0.04, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/royal_cloth", dropRate: 0.04, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/regal_jewel", dropRate: 0.02, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/sundering_jewel", dropRate: 0.02, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/enchanted_cloak", dropRate: 0.04, minCount: 1, maxCount: 1 },
            ],
        },
        "/items/pirate_chest": {
            entryKeyItemHrid: "/items/pirate_entry_key",
            keyItemHrid: "/items/pirate_chest_key",
            tokenItemHrid: "/items/pirate_token",
            refinementChestItemHrid: "/items/pirate_refinement_chest",
            refinementShardItemHrid: "/items/pirate_refinement_shard",
            refinementShardCountPerChest: REFINEMENT_SHARD_EXPECTED_COUNT_PER_CHEST,
            drops: [
                { itemHrid: "/items/pirate_essence", dropRate: 1, minCount: 400, maxCount: 800 },
                { itemHrid: "/items/pirate_essence", dropRate: 0.05, minCount: 2000, maxCount: 4000 },
                { itemHrid: "/items/pirate_token", dropRate: 1, minCount: 250, maxCount: 500 },
                { itemHrid: "/items/pirate_token", dropRate: 0.05, minCount: 1500, maxCount: 3000 },
                { itemHrid: "/items/marksman_brooch", dropRate: 0.03, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/corsair_crest", dropRate: 0.03, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/damaged_anchor", dropRate: 0.03, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/maelstrom_plating", dropRate: 0.03, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/kraken_leather", dropRate: 0.03, minCount: 1, maxCount: 1 },
                { itemHrid: "/items/kraken_fang", dropRate: 0.03, minCount: 1, maxCount: 1 },
            ],
        },
    };

    const DUNGEON_TOKEN_SHOP_COSTS = {
        "/items/chimerical_token": {
            "/items/chimerical_essence": 1,
            "/items/griffin_leather": 600,
            "/items/manticore_sting": 1000,
            "/items/jackalope_antler": 1200,
            "/items/dodocamel_plume": 3000,
            "/items/griffin_talon": 3000,
            "/items/chimerical_quiver": 35000,
        },
        "/items/sinister_token": {
            "/items/sinister_essence": 1,
            "/items/acrobats_ribbon": 2000,
            "/items/magicians_cloth": 2000,
            "/items/chaotic_chain": 3000,
            "/items/cursed_ball": 3000,
            "/items/sinister_cape": 27000,
        },
        "/items/enchanted_token": {
            "/items/enchanted_essence": 1,
            "/items/royal_cloth": 2000,
            "/items/knights_ingot": 2000,
            "/items/bishops_scroll": 2000,
            "/items/regal_jewel": 3000,
            "/items/sundering_jewel": 3000,
            "/items/enchanted_cloak": 27000,
        },
        "/items/pirate_token": {
            "/items/pirate_essence": 1,
            "/items/marksman_brooch": 2000,
            "/items/corsair_crest": 2000,
            "/items/damaged_anchor": 2000,
            "/items/maelstrom_plating": 2000,
            "/items/kraken_leather": 2000,
            "/items/kraken_fang": 3000,
        },
    };
    const REFINEMENT_TIER_EXPECTED_COUNTS = {
        0: 0,
        1: 0.33,
        2: 1,
    };
    const REFINEMENT_CHEST_ITEM_HRIDS = Object.values(DUNGEON_CHEST_CONFIG)
        .map((config) => config.refinementChestItemHrid)
        .filter(Boolean);
    const REFINEMENT_SHARD_ITEM_HRIDS = Object.values(DUNGEON_CHEST_CONFIG)
        .map((config) => config.refinementShardItemHrid)
        .filter(Boolean);
    const REFINEMENT_CHEST_TO_BASE_CHEST_HRID = Object.fromEntries(
        Object.entries(DUNGEON_CHEST_CONFIG)
            .filter(([, config]) => config?.refinementChestItemHrid)
            .map(([chestItemHrid, config]) => [config.refinementChestItemHrid, chestItemHrid])
    );
    const REFINEMENT_SHARD_TO_BASE_CHEST_HRID = Object.fromEntries(
        Object.entries(DUNGEON_CHEST_CONFIG)
            .filter(([, config]) => config?.refinementShardItemHrid)
            .map(([chestItemHrid, config]) => [config.refinementShardItemHrid, chestItemHrid])
    );
    const ZERO_TIME_COMBAT_ESSENCE_HRIDS = new Set([
        "/items/chimerical_essence",
        "/items/sinister_essence",
        "/items/enchanted_essence",
        "/items/pirate_essence",
        "/items/abyssal_essence",
        "/items/aqua_essence",
        "/items/bear_essence",
        "/items/eyessence",
        "/items/gobo_essence",
        "/items/golem_essence",
        "/items/jungle_essence",
        "/items/sorcerer_essence",
        "/items/swamp_essence",
        "/items/twilight_essence",
    ]);

    const DUNGEON_MATERIAL_ITEM_HRIDS = new Set(
        [
            ...Object.values(DUNGEON_TOKEN_SHOP_COSTS).flatMap((shopMap) => Object.keys(shopMap)),
            ...Object.keys(DUNGEON_TOKEN_SHOP_COSTS),
            ...REFINEMENT_SHARD_ITEM_HRIDS,
        ]
    );
    const DUNGEON_RELATED_ITEM_HRIDS = new Set([
        ...Object.values(DUNGEON_CHEST_CONFIG).flatMap((config) => [
            config.entryKeyItemHrid,
            config.keyItemHrid,
            config.tokenItemHrid,
            config.refinementChestItemHrid,
            config.refinementShardItemHrid,
            ...(config.drops || []).map((drop) => drop.itemHrid),
        ]),
        "/items/chimerical_quiver",
        "/items/sinister_cape",
        "/items/enchanted_cloak",
    ].filter(Boolean));

    function getDungeonTimeCatalog() {
        const data = state.cachedInitClientData;
        if (state.dungeonTimeCatalog?.data === data) return state.dungeonTimeCatalog;

        const catalog = {
            data,
            chests: { ...DUNGEON_CHEST_CONFIG },
            normalChests: new Set(DUNGEON_CHEST_ITEM_HRIDS),
            refinementChests: new Set(REFINEMENT_CHEST_ITEM_HRIDS),
            combatDrops: new Set(KEY_FRAGMENT_ITEM_HRIDS),
            baseByRefinementChest: { ...REFINEMENT_CHEST_TO_BASE_CHEST_HRID },
            baseByShard: { ...REFINEMENT_SHARD_TO_BASE_CHEST_HRID },
            tokenShopCosts: { ...DUNGEON_TOKEN_SHOP_COSTS },
            materials: new Set(DUNGEON_MATERIAL_ITEM_HRIDS),
            relatedItems: new Set(DUNGEON_RELATED_ITEM_HRIDS),
        };
        const items = data?.itemDetailMap || {};
        const loot = data?.openableLootDropMap || {};
        const actions = Object.values(data?.actionDetailMap || {});
        const shop = Object.values(data?.shopItemDetailMap || {});
        for (const action of actions) {
            const dungeon = action.combatZoneInfo?.dungeonInfo;
            if (!dungeon?.keyItemHrid || !dungeon.rewardDropTable?.length) continue;
            const normalReward = dungeon.rewardDropTable.find(({ itemHrid }) =>
                itemHrid.endsWith("_chest") && !itemHrid.endsWith("_refinement_chest") && loot[itemHrid]?.length);
            const chestHrid = normalReward?.itemHrid;
            if (!chestHrid || catalog.chests[chestHrid]) continue;
            const keyHrid = items[chestHrid]?.openKeyItemHrid || chestHrid + "_key";
            if (!items[keyHrid]) continue;
            const refinementReward = dungeon.rewardDropTable.find(({ itemHrid }) =>
                itemHrid.endsWith("_refinement_chest") && loot[itemHrid]?.length);
            const refinementChest = refinementReward?.itemHrid;
            const shardDrops = (loot[refinementChest] || []).filter(({ itemHrid }) => itemHrid.endsWith("_refinement_shard"));
            const shardHrid = shardDrops[0]?.itemHrid;
            const tokenHrid = loot[chestHrid].find(({ itemHrid }) =>
                items[itemHrid]?.categoryHrid === "/item_categories/currency" && itemHrid.endsWith("_token"))?.itemHrid || "";
            const drops = loot[chestHrid].filter(({ itemHrid }) => itemHrid === tokenHrid ||
                (items[itemHrid]?.categoryHrid === "/item_categories/resource" &&
                    itemHrid !== SUNSTONE_HRID && !SUNSTONE_EQUIVALENT_GEM_HRIDS.has(itemHrid)));
            catalog.chests[chestHrid] = {
                dungeonName: action.name,
                entryKeyItemHrid: dungeon.keyItemHrid,
                keyItemHrid: keyHrid,
                tokenItemHrid: tokenHrid,
                normalReward,
                refinementReward,
                refinementChestItemHrid: refinementChest || "",
                refinementShardItemHrid: shardHrid || "",
                refinementShardCountPerChest: shardDrops.filter((drop) => drop.itemHrid === shardHrid)
                    .reduce((total, drop) => total + getExpectedDropCount(drop), 0),
                drops,
            };
            catalog.normalChests.add(chestHrid);
            if (refinementChest) {
                catalog.refinementChests.add(refinementChest);
                catalog.baseByRefinementChest[refinementChest] = chestHrid;
            }
            if (shardHrid) {
                catalog.baseByShard[shardHrid] = chestHrid;
                catalog.materials.add(shardHrid);
            }
            for (const { itemHrid } of drops) catalog.materials.add(itemHrid);
            for (const itemHrid of [dungeon.keyItemHrid, keyHrid, refinementChest, shardHrid, ...drops.map((drop) => drop.itemHrid)].filter(Boolean)) {
                catalog.relatedItems.add(itemHrid);
            }
            if (tokenHrid) {
                const costs = shop.filter((entry) => entry.itemHrid && entry.costs?.length === 1 &&
                    entry.costs[0].itemHrid === tokenHrid && entry.costs[0].count > 0);
                catalog.tokenShopCosts[tokenHrid] = Object.fromEntries(costs.map((entry) => [entry.itemHrid, entry.costs[0].count]));
                for (const entry of costs) catalog.materials.add(entry.itemHrid);
            }
        }
        const keyHrids = new Set(Object.values(catalog.chests).flatMap((config) => [config.keyItemHrid, config.entryKeyItemHrid]));
        for (const action of actions) {
            if (!action.outputItems?.some(({ itemHrid }) => keyHrids.has(itemHrid))) continue;
            for (const { itemHrid } of action.inputItems || []) {
                if (items[itemHrid]?.categoryHrid === "/item_categories/dungeon_key" && itemHrid.endsWith("_key_fragment")) {
                    catalog.combatDrops.add(itemHrid);
                }
            }
        }
        state.dungeonTimeCatalog = catalog;
        return catalog;
    }

    const isZh = String(localStorage.getItem("i18nextLng") || "").toLowerCase().startsWith("zh");
    const GUILD_CREDIT_ITEM_HRIDS = new Set([
        "/items/green_guild_credit",
        "/items/brown_guild_credit",
        "/items/white_guild_credit",
        "/items/blue_guild_credit",
        "/items/purple_guild_credit",
        "/items/red_guild_credit",
        "/items/silver_guild_credit",
        "/items/gold_guild_credit",
    ]);
    const GUILD_TOKEN_ITEM_HRID = "/items/guild_token";
    const GUILD_TOKEN_REFERENCE_CREDIT_SOURCES = [
        {
            creditItemHrid: "/items/white_guild_credit",
            sourceItemHrid: "/items/artisan_tea",
            labelZh: "\u767d\u8272",
            labelEn: "white",
        },
        {
            creditItemHrid: "/items/red_guild_credit",
            sourceItemHrid: "/items/wooden_bow",
            labelZh: "\u7ea2\u8272",
            labelEn: "red",
        },
        {
            creditItemHrid: "/items/purple_guild_credit",
            sourceItemHrid: "/items/cheese_brush",
            labelZh: "\u7d2b\u8272",
            labelEn: "purple",
        },
    ];
    const LIFESKILL_CAPE_ITEM_HRIDS = new Set([
        "/items/gatherer_cape",
        "/items/artificer_cape",
        "/items/culinary_cape",
        "/items/chance_cape",
    ]);
    const LABYRINTH_SHOE_ITEM_HRIDS = new Set([
        "/items/pathbreaker_boots",
        "/items/pathfinder_boots",
        "/items/pathseeker_boots",
    ]);
    const LABYRINTH_SHOE_CRAFT_STONE_ITEM_HRIDS = new Set([
        "/items/pathbreaker_lodestone",
        "/items/pathfinder_lodestone",
        "/items/pathseeker_lodestone",
    ]);
    const LABYRINTH_SHOE_ZERO_ENHANCEMENT_MATERIAL_ITEM_HRIDS = new Set([
        "/items/labyrinth_essence",
    ]);
    const SUNSTONE_EQUIVALENT_GEM_HRIDS = new Set([
        "/items/pearl",
        "/items/amber",
        "/items/garnet",
        "/items/jade",
        "/items/amethyst",
        "/items/moonstone",
    ]);
    const GEM_FRAGMENT_ITEM_HRIDS = new Set(
        Array.from([...SUNSTONE_EQUIVALENT_GEM_HRIDS, SUNSTONE_HRID], (hrid) => hrid.replace("/items/", "/items/crushed_"))
    );

    function clearCaches() {
        state.calculationRevision += 1;
        state.calculationRequestCache.clear();
        state.labyrinthRefinementInfoCache = undefined;
        state.recipeDependencyCache.clear();
        state.teaBuffCache.clear();
        state.itemTimeCache.clear();
        state.gemTransmuteBuffCache.clear();
        state.actionLoadoutBonusScope?.clear();
        state.processingOffsetsCache.clear();
        state.processingPairCostsCache.clear();
        state.itemTimeShareCache.clear();
        state.itemTooltipDataCache.clear();
        state.essencePlanCache.clear();
        state.fixedDecomposePlanCache.clear();
        state.fixedTransmutePlanCache.clear();
        state.fixedAttachedRareTooltipPlanCache.clear();
        state.attachedRareYieldCache.clear();
        state.itemTargetRelationCache.clear();
        state.skillingScrollTimeSavingsCache.clear();
        state.actionSummaryCache.clear();
        state.generalShopPurchaseInfoCache.clear();
        state.generalShopPurchaseInfoMap = null;
        state.coinificationTimeCache = null;
        state.configuredTimeCalculatorEntryMap = null;
        state.itemFailureReasonCache.clear();
        state.activeItemSolveSet.clear();
        state.cyclicSolveDepth = 0;
        state.outputActionCache = null;
        state.maxEnhancementByItem = null;
        if (state.taskTimeObserver) queueTaskTimeRefresh();
    }

    function createCalculationCacheSnapshot() {
        return {
            itemTimeCache: state.itemTimeCache,
            processingOffsetsCache: state.processingOffsetsCache,
            processingPairCostsCache: state.processingPairCostsCache,
            itemTimeShareCache: state.itemTimeShareCache,
            itemTooltipDataCache: state.itemTooltipDataCache,
            essencePlanCache: state.essencePlanCache,
            fixedDecomposePlanCache: state.fixedDecomposePlanCache,
            fixedTransmutePlanCache: state.fixedTransmutePlanCache,
            fixedAttachedRareTooltipPlanCache: state.fixedAttachedRareTooltipPlanCache,
            attachedRareYieldCache: state.attachedRareYieldCache,
            itemTargetRelationCache: state.itemTargetRelationCache,
            skillingScrollTimeSavingsCache: state.skillingScrollTimeSavingsCache,
            actionSummaryCache: state.actionSummaryCache,
            itemFailureReasonCache: state.itemFailureReasonCache,
            activeItemSolveSet: state.activeItemSolveSet,
            cyclicSolveDepth: state.cyclicSolveDepth,
            maxEnhancementByItem: state.maxEnhancementByItem,
            coinificationTimeCache: state.coinificationTimeCache,
            labyrinthRefinementInfoCache: state.labyrinthRefinementInfoCache,
        };
    }

    function useIsolatedCalculationCaches(computeFn, { isolateRequests = false } = {}) {
        const snapshot = createCalculationCacheSnapshot();
        const revision = state.calculationRevision;
        const previousRequestCache = state.calculationRequestCache;
        const outermost = !state.calculationScopeDepth;
        if (outermost) state.actionLoadoutBonusScope = new Map();
        if (isolateRequests) state.calculationRequestCache = new Map();
        state.calculationScopeDepth += 1;
        state.coinificationTimeCache = null;
        state.labyrinthRefinementInfoCache = undefined;
        state.itemTimeCache = new Map();
        state.processingOffsetsCache = new Map();
        state.processingPairCostsCache = new Map();
        state.itemTimeShareCache = new Map();
        state.itemTooltipDataCache = new Map();
        state.essencePlanCache = new Map();
        state.fixedDecomposePlanCache = new Map();
        state.fixedTransmutePlanCache = new Map();
        state.fixedAttachedRareTooltipPlanCache = new Map();
        state.attachedRareYieldCache = new Map();
        state.itemTargetRelationCache = new Map();
        state.skillingScrollTimeSavingsCache = new Map();
        state.actionSummaryCache = new Map();
        state.itemFailureReasonCache = new Map();
        state.activeItemSolveSet = new Set();
        state.cyclicSolveDepth = 0;
        state.maxEnhancementByItem = null;
        try {
            return computeFn();
        } finally {
            state.itemTimeCache = snapshot.itemTimeCache;
            state.processingOffsetsCache = snapshot.processingOffsetsCache;
            state.processingPairCostsCache = snapshot.processingPairCostsCache;
            state.itemTimeShareCache = snapshot.itemTimeShareCache;
            state.itemTooltipDataCache = snapshot.itemTooltipDataCache;
            state.essencePlanCache = snapshot.essencePlanCache;
            state.fixedDecomposePlanCache = snapshot.fixedDecomposePlanCache;
            state.fixedTransmutePlanCache = snapshot.fixedTransmutePlanCache;
            state.fixedAttachedRareTooltipPlanCache = snapshot.fixedAttachedRareTooltipPlanCache;
            state.attachedRareYieldCache = snapshot.attachedRareYieldCache;
            state.itemTargetRelationCache = snapshot.itemTargetRelationCache;
            state.skillingScrollTimeSavingsCache = snapshot.skillingScrollTimeSavingsCache;
            state.actionSummaryCache = snapshot.actionSummaryCache;
            state.itemFailureReasonCache = snapshot.itemFailureReasonCache;
            state.activeItemSolveSet = snapshot.activeItemSolveSet;
            state.cyclicSolveDepth = snapshot.cyclicSolveDepth;
            state.maxEnhancementByItem = snapshot.maxEnhancementByItem;
            state.coinificationTimeCache = snapshot.coinificationTimeCache;
            state.labyrinthRefinementInfoCache = snapshot.labyrinthRefinementInfoCache;
            if (isolateRequests) state.calculationRequestCache = previousRequestCache;
            state.calculationScopeDepth -= 1;
            if (outermost) state.actionLoadoutBonusScope = null;
            if (revision !== state.calculationRevision) clearCaches();
        }
    }

    // Only completed requests are shared across UI interactions. Their recursive
    // intermediates and failures can depend on which materials are already on the stack.
    function runCalculationRequest(cacheKey, compute, itemHrid) {
        if (state.assumedMaterialSeconds) cacheKey = null;
        if (cacheKey && state.calculationRequestCache.has(cacheKey)) {
            const { result, failureReason } = state.calculationRequestCache.get(cacheKey);
            if (itemHrid) {
                if (failureReason) state.itemFailureReasonCache.set(itemHrid, failureReason);
                else state.itemFailureReasonCache.delete(itemHrid);
            }
            return result;
        }
        const revision = state.calculationRevision;
        const completed = useIsolatedCalculationCaches(() => {
            const result = compute();
            return { result, failureReason: itemHrid ? state.itemFailureReasonCache.get(itemHrid) : "" };
        });
        if (revision === state.calculationRevision) {
            if (cacheKey) state.calculationRequestCache.set(cacheKey, completed);
            if (itemHrid) {
                if (completed.failureReason) state.itemFailureReasonCache.set(itemHrid, completed.failureReason);
                else state.itemFailureReasonCache.delete(itemHrid);
            }
        }
        return completed.result;
    }

    function clearStructuralCaches() {
        state.outputActionCache = null;
    }

    function decodeEscapedJsonString(value) {
        if (typeof value !== "string") {
            return "";
        }
        try {
            return JSON.parse(`"${value.replace(/"/g, '\\"')}"`);
        } catch (_error) {
            return value;
        }
    }

    const LZ_BASE64_KEY_STRING = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
    const LZ_BASE64_REVERSE_DICT = Object.create(null);
    for (let i = 0; i < LZ_BASE64_KEY_STRING.length; i += 1) {
        LZ_BASE64_REVERSE_DICT[LZ_BASE64_KEY_STRING.charAt(i)] = i;
    }

    function lzDecompress(length, resetValue, getNextValue) {
        const dictionary = [];
        let enlargeIn = 4;
        let dictSize = 4;
        let numBits = 3;
        let entry = "";
        const result = [];
        const data = {
            val: getNextValue(0),
            position: resetValue,
            index: 1,
        };
        for (let i = 0; i < 3; i += 1) {
            dictionary[i] = i;
        }

        let bits = 0;
        let maxPower = Math.pow(2, 2);
        let power = 1;
        while (power !== maxPower) {
            const resb = data.val & data.position;
            data.position >>= 1;
            if (data.position === 0) {
                data.position = resetValue;
                data.val = getNextValue(data.index++);
            }
            bits |= (resb > 0 ? 1 : 0) * power;
            power <<= 1;
        }

        let c = bits;
        if (c === 0) {
            bits = 0;
            maxPower = Math.pow(2, 8);
            power = 1;
            while (power !== maxPower) {
                const resb = data.val & data.position;
                data.position >>= 1;
                if (data.position === 0) {
                    data.position = resetValue;
                    data.val = getNextValue(data.index++);
                }
                bits |= (resb > 0 ? 1 : 0) * power;
                power <<= 1;
            }
            c = String.fromCharCode(bits);
        } else if (c === 1) {
            bits = 0;
            maxPower = Math.pow(2, 16);
            power = 1;
            while (power !== maxPower) {
                const resb = data.val & data.position;
                data.position >>= 1;
                if (data.position === 0) {
                    data.position = resetValue;
                    data.val = getNextValue(data.index++);
                }
                bits |= (resb > 0 ? 1 : 0) * power;
                power <<= 1;
            }
            c = String.fromCharCode(bits);
        } else if (c === 2) {
            return "";
        } else {
            c = "";
        }

        dictionary[3] = c;
        let w = c;
        result.push(c);

        while (true) {
            if (data.index > length) {
                return "";
            }

            bits = 0;
            maxPower = Math.pow(2, numBits);
            power = 1;
            while (power !== maxPower) {
                const resb = data.val & data.position;
                data.position >>= 1;
                if (data.position === 0) {
                    data.position = resetValue;
                    data.val = getNextValue(data.index++);
                }
                bits |= (resb > 0 ? 1 : 0) * power;
                power <<= 1;
            }

            c = bits;
            if (c === 0) {
                bits = 0;
                maxPower = Math.pow(2, 8);
                power = 1;
                while (power !== maxPower) {
                    const resb = data.val & data.position;
                    data.position >>= 1;
                    if (data.position === 0) {
                        data.position = resetValue;
                        data.val = getNextValue(data.index++);
                    }
                    bits |= (resb > 0 ? 1 : 0) * power;
                    power <<= 1;
                }
                dictionary[dictSize++] = String.fromCharCode(bits);
                c = dictSize - 1;
                enlargeIn -= 1;
            } else if (c === 1) {
                bits = 0;
                maxPower = Math.pow(2, 16);
                power = 1;
                while (power !== maxPower) {
                    const resb = data.val & data.position;
                    data.position >>= 1;
                    if (data.position === 0) {
                        data.position = resetValue;
                        data.val = getNextValue(data.index++);
                    }
                    bits |= (resb > 0 ? 1 : 0) * power;
                    power <<= 1;
                }
                dictionary[dictSize++] = String.fromCharCode(bits);
                c = dictSize - 1;
                enlargeIn -= 1;
            } else if (c === 2) {
                return result.join("");
            }

            if (enlargeIn === 0) {
                enlargeIn = Math.pow(2, numBits);
                numBits += 1;
            }

            if (dictionary[c]) {
                entry = dictionary[c];
            } else if (c === dictSize) {
                entry = w + w.charAt(0);
            } else {
                return null;
            }
            result.push(entry);

            dictionary[dictSize++] = w + entry.charAt(0);
            enlargeIn -= 1;
            w = entry;

            if (enlargeIn === 0) {
                enlargeIn = Math.pow(2, numBits);
                numBits += 1;
            }
        }
    }

    function getLzStringHelper() {
        const runtimeLz = typeof LZString !== "undefined" ? LZString : window.LZString;
        if (runtimeLz && typeof runtimeLz.decompressFromUTF16 === "function") {
            return runtimeLz;
        }
        return {
            decompressFromUTF16(compressed) {
                if (compressed == null) {
                    return "";
                }
                if (compressed === "") {
                    return null;
                }
                return lzDecompress(compressed.length, 16384, (index) => compressed.charCodeAt(index) - 32);
            },
            decompressFromBase64(compressed) {
                if (compressed == null) {
                    return "";
                }
                const normalized = String(compressed || "").replace(/[^A-Za-z0-9+/=]/g, "");
                if (!normalized) {
                    return null;
                }
                return lzDecompress(normalized.length, 32, (index) => LZ_BASE64_REVERSE_DICT[normalized.charAt(index)] || 0);
            },
        };
    }

    function parseLocalizedItemNamesFromScript(scriptText) {
        if (typeof scriptText !== "string" || !scriptText.includes('"/items/')) {
            return 0;
        }
        let added = 0;
        const regex = /"((?:\\\/|\/)items\/[^"]+)":\s*"((?:\\.|[^"\\])*)"/g;
        let match;
        while ((match = regex.exec(scriptText))) {
            const rawKey = match[1].replace(/\\\//g, "/");
            const decodedValue = decodeEscapedJsonString(match[2]);
            if (!rawKey.startsWith("/items/") || !decodedValue) {
                continue;
            }
            if (/^[\x00-\x7F]+$/.test(decodedValue)) {
                continue;
            }
            // The client lists item names before descriptions under the same keys.
            if (state.localizedItemNameMap.has(rawKey)) continue;
            state.localizedItemNameMap.set(rawKey, decodedValue);
            added += 1;
        }
        return added;
    }

    async function loadLocalizedItemNames() {
        if (!isZh || state.translationLoadStarted || state.localizedItemNameMap.size > 0) {
            return;
        }
        state.translationLoadStarted = true;
        try {
            const scriptUrls = Array.from(document.querySelectorAll("script[src]"))
                .map((node) => node.src)
                .filter((src) => src && src.startsWith(location.origin) && src.endsWith(".js"));
            let added = 0;
            for (const src of scriptUrls) {
                if (state.localizedItemNameMap.size > 500) {
                    break;
                }
                try {
                    const response = await fetch(src, { credentials: "same-origin", cache: "force-cache" });
                    if (!response.ok) {
                        continue;
                    }
                    const text = await response.text();
                    added += parseLocalizedItemNamesFromScript(text);
                } catch (_error) {
                    continue;
                }
            }
            if (added > 0) {
                refreshOpenTooltips();
            }
        } finally {
            state.translationLoadStarted = false;
        }
    }

    function getLocalizedItemName(itemHrid, fallbackName = "") {
        if (!itemHrid) {
            return fallbackName || "";
        }
        if (isZh) {
            const localNameOverrides = {
                "/items/eternal_milk": "永恒牛奶",
                "/items/ancient_log": "远古原木",
                "/items/ancient_lumber": "远古木板",
                "/items/eternal_cheese": "永恒奶酪",
                "/items/alchemy_essence": "\u70bc\u91d1\u7cbe\u534e",
                "/items/milking_essence": "\u6324\u5976\u7cbe\u534e",
                "/items/crafting_essence": "\u5236\u4f5c\u7cbe\u534e",
                "/items/tailoring_essence": "\u7f1d\u7eab\u7cbe\u534e",
                "/items/cooking_essence": "\u70f9\u996a\u7cbe\u534e",
                "/items/brewing_essence": "\u51b2\u6ce1\u7cbe\u534e",
                "/items/chimerical_essence": "\u5947\u5e7b\u7cbe\u534e",
                "/items/crushed_philosophers_stone": "\u8d24\u8005\u4e4b\u77f3\u788e\u7247",
                "/items/mirror_of_protection": "\u4fdd\u62a4\u4e4b\u955c",
                "/items/labyrinth_refinement_chest": "\u8ff7\u5bab\u7cbe\u70bc\u5b9d\u7bb1",
                "/items/labyrinth_refinement_shard": "\u8ff7\u5bab\u7cbe\u70bc\u788e\u7247",
            };
            if (localNameOverrides[itemHrid]) {
                return localNameOverrides[itemHrid];
            }
        }
        if (isZh && MWITOOLS_ZH_ITEM_NAME_OVERRIDES[itemHrid]) {
            return MWITOOLS_ZH_ITEM_NAME_OVERRIDES[itemHrid];
        }
        if (isZh && ESSENCE_SOURCE_NAME_ZH[itemHrid]) {
            return ESSENCE_SOURCE_NAME_ZH[itemHrid];
        }
        if (isZh && itemHrid === "/items/catalyst_of_coinification") {
            return "点金催化剂";
        }
        if (isZh && itemHrid === "/items/catalyst_of_decomposition") {
            return "分解催化剂";
        }
        if (isZh && itemHrid === "/items/catalyst_of_transmutation") {
            return "转化催化剂";
        }
        if (isZh && itemHrid === "/items/prime_catalyst") {
            return "至高催化剂";
        }
        const localized = state.localizedItemNameMap.get(itemHrid);
        if (localized) {
            return localized;
        }
        const detailName = state.itemDetailMap?.[itemHrid]?.name || "";
        if (detailName && (!isZh || /[^\x00-\x7F]/.test(detailName))) {
            return detailName;
        }
        if (isZh) {
            loadLocalizedItemNames();
        }
        return fallbackName || detailName || itemHrid;
    }

    function isMissingDerivedRuntimeState() {
        return state.runtimeCharacterId !== getCurrentCharacterId();
    }

    function getContainerValues(container) {
        if (!container) {
            return [];
        }
        if (container instanceof Map) {
            return Array.from(container.values());
        }
        if (Array.isArray(container)) {
            return container.slice();
        }
        if (typeof container === "object") {
            return Object.values(container);
        }
        return [];
    }

    function getContainerValue(container, key) {
        if (!container || !key) {
            return null;
        }
        if (container instanceof Map) {
            return container.get(key) || null;
        }
        if (typeof container === "object") {
            return container[key] || null;
        }
        return null;
    }

    function isLikelyGameState(candidate) {
        return Boolean(
            candidate &&
            typeof candidate === "object" &&
            candidate.character &&
            (candidate.actionDetailMaps || candidate.itemDetailDict || candidate.characterItemMap) &&
            (Object.prototype.hasOwnProperty.call(candidate, "gameConn") ||
                Object.prototype.hasOwnProperty.call(candidate, "combatUnit") ||
                Object.prototype.hasOwnProperty.call(candidate, "characterActions"))
        );
    }

    function findGameStateFromFiber(rootFiber) {
        if (!rootFiber || typeof rootFiber !== "object") {
            return null;
        }
        const queue = [rootFiber];
        const visited = new Set();
        let steps = 0;
        while (queue.length > 0 && steps < 20000) {
            const fiber = queue.shift();
            if (!fiber || typeof fiber !== "object" || visited.has(fiber)) {
                continue;
            }
            visited.add(fiber);
            steps += 1;

            const candidate = fiber.stateNode?.state;
            if (isLikelyGameState(candidate)) {
                return candidate;
            }

            if (fiber.child) {
                queue.push(fiber.child);
            }
            if (fiber.sibling) {
                queue.push(fiber.sibling);
            }
        }
        return null;
    }

    function getGameState() {
        const gamePage = document.querySelector('[class^="GamePage"]');
        if (gamePage) {
            const reactKey = Object.keys(gamePage).find((key) => key.startsWith("__reactFiber$"));
            if (reactKey) {
                const fiberNode = gamePage[reactKey];
                const directState = fiberNode?.return?.stateNode?.state || null;
                if (isLikelyGameState(directState)) {
                    return directState;
                }
            }
        }

        const rootElement = document.getElementById("root");
        let rootContainer = rootElement?._reactRootContainer || null;
        if (!rootContainer) {
            const fallbackRoot = Array.from(document.querySelectorAll("div")).find((el) =>
                Object.prototype.hasOwnProperty.call(el, "_reactRootContainer")
            );
            rootContainer = fallbackRoot?._reactRootContainer || null;
        }
        return findGameStateFromFiber(rootContainer?.current || null);
    }

    function normalizeActionDetailMap(obj) {
        if (!obj || typeof obj !== "object") {
            return null;
        }
        if (obj.actionDetailMap && typeof obj.actionDetailMap === "object") {
            return obj.actionDetailMap;
        }
        if (!obj.actionDetailMaps || typeof obj.actionDetailMaps !== "object") {
            return null;
        }
        const flattened = {};
        for (const actionMap of Object.values(obj.actionDetailMaps)) {
            if (actionMap && typeof actionMap === "object") {
                Object.assign(flattened, actionMap);
            }
        }
        return Object.keys(flattened).length > 0 ? flattened : null;
    }

    function normalizeItemDetailMap(obj) {
        if (!obj || typeof obj !== "object") {
            return null;
        }
        if (obj.itemDetailMap && typeof obj.itemDetailMap === "object") {
            return obj.itemDetailMap;
        }
        if (obj.itemDetailDict && typeof obj.itemDetailDict === "object") {
            return obj.itemDetailDict;
        }
        return null;
    }

    function normalizeShopItemDetailMap(obj) {
        if (!obj || typeof obj !== "object") {
            return null;
        }
        if (obj.shopItemDetailMap && typeof obj.shopItemDetailMap === "object") {
            return obj.shopItemDetailMap;
        }
        return null;
    }

    function updateClientData(obj) {
        if (!obj || typeof obj !== "object") {
            return;
        }
        const actionDetailMap = normalizeActionDetailMap(obj);
        const itemDetailMap = normalizeItemDetailMap(obj);
        const shopItemDetailMap = normalizeShopItemDetailMap(obj);
        if (actionDetailMap) {
            state.actionDetailMap = actionDetailMap;
        }
        if (itemDetailMap) {
            state.itemDetailMap = itemDetailMap;
            state.itemNameToHrid.clear();
            for (const [itemHrid, item] of Object.entries(itemDetailMap)) {
                if (item?.name) {
                    state.itemNameToHrid.set(item.name, itemHrid);
                }
            }
        }
        if (shopItemDetailMap) {
            state.shopItemDetailMap = shopItemDetailMap;
        }
        if (obj.enhancementLevelTotalBonusMultiplierTable) {
            state.enhancementLevelTotalBonusMultiplierTable = obj.enhancementLevelTotalBonusMultiplierTable;
        }
        if (obj.talismanModifierDetailMap) {
            state.talismanModifierDetailMap = obj.talismanModifierDetailMap;
        }
        if (isZh) {
            loadLocalizedItemNames();
        }
    }

    function updateCharacterData(obj, { refreshTooltips = true } = {}) {
        Object.assign(state, obj);
        state.characterSkills = getContainerValues(obj.characterSkillMap);
        state.characterItems = getContainerValues(obj.characterItemMap);
        clearCaches();
        if (state.timeCalculatorContainer?.isConnected &&
            state.timeCalculatorLoadedCharacterId !== null &&
            state.timeCalculatorLoadedCharacterId !== getCurrentCharacterId()) {
            rerenderTimeCalculatorPanel();
        }
        if (refreshTooltips) refreshOpenTooltips();
    }

    function hydrateFromReactState(options = {}) {
        const { refreshTooltips = true } = options;
        try {
            const appState = getGameState();
            if (!appState?.characterSkillMap || !appState.characterItemMap || !appState.characterItemByLocationMap) {
                return false;
            }
            if (!state.cachedInitClientData ||
                localStorage.getItem("initClientData") !== state.cachedInitClientDataRaw) {
                loadCachedClientData();
            }
            updateClientData(appState);
            state.runtimeCharacterId = getCurrentCharacterId();
            updateCharacterData({
                characterSkillMap: appState.characterSkillMap,
                characterItemMap: appState.characterItemMap,
                characterItemByLocationMap: appState.characterItemByLocationMap,
                characterHouseRoomMap: appState.characterHouseRoomDict,
                actionTypeDrinkSlotsMap: appState.actionTypeDrinkSlotsDict,
                characterLoadoutDict: appState.characterLoadoutDict,
                characterTalismanMap: appState.characterTalismanMap,
                characterSetting: appState.characterSetting,
                characterLabyrinth: appState.characterLabyrinth,
                characterInfo: appState.characterInfo || appState.character,
                currentCharacterName: appState.character?.name
                    || appState.characterDTO?.name
                    || appState.selectedCharacter?.name
                    || appState.characterSetting?.name
                    || appState.characterSetting?.characterName
                    || "",
                communityActionTypeBuffsDict: appState.communityActionTypeBuffsDict,
                houseActionTypeBuffsDict: appState.houseActionTypeBuffsDict,
                achievementActionTypeBuffsDict: appState.achievementActionTypeBuffsDict,
                personalActionTypeBuffsDict: appState.personalActionTypeBuffsDict,
                consumableActionTypeBuffsDict: appState.consumableActionTypeBuffsDict,
                equipmentActionTypeBuffsDict: appState.equipmentActionTypeBuffsDict,
                mooPassActionTypeBuffsDict: appState.mooPassActionTypeBuffsDict,
                guildActionTypeBuffsDict: appState.guildActionTypeBuffsDict,
                skillingActionTypeBuffsDict: appState.skillingActionTypeBuffsDict,
                skillingActionHridBuffsDict: appState.skillingActionHridBuffsDict,
            }, { refreshTooltips });
            return true;
        } catch (error) {
            console.error("[ICTime] Failed to hydrate runtime state from React.", error);
            return false;
        }
    }

    function ensureRuntimeStateFresh(force = false, options = {}) {
        const now = Date.now();
        if (!force && now - state.lastRuntimeHydrationAt < 1000) {
            return false;
        }
        state.lastRuntimeHydrationAt = now;
        return hydrateFromReactState(options);
    }

    function loadCachedClientData() {
        const raw = localStorage.getItem("initClientData");
        if (!raw) {
            return false;
        }

        if (state.cachedInitClientData && state.cachedInitClientDataRaw === raw) {
            updateClientData(state.cachedInitClientData);
            return true;
        }

        const lz = getLzStringHelper();
        const parsers = [
            () => JSON.parse(raw),
            () => {
                if (!lz || typeof lz.decompressFromUTF16 !== "function") {
                    return null;
                }
                const decompressed = lz.decompressFromUTF16(raw);
                return decompressed ? JSON.parse(decompressed) : null;
            },
            () => {
                if (!lz || typeof lz.decompressFromBase64 !== "function") {
                    return null;
                }
                const decompressed = lz.decompressFromBase64(raw);
                return decompressed ? JSON.parse(decompressed) : null;
            },
        ];

        for (const parser of parsers) {
            try {
                const parsed = parser();
                if (parsed && typeof parsed === "object") {
                    state.cachedInitClientData = parsed;
                    state.cachedInitClientDataRaw = raw;
                    updateClientData(parsed);
                    return true;
                }
            } catch (_error) {
                // Try next parser.
            }
        }

        console.error("[ICTime] Failed to parse initClientData with all parsers.");
        return false;
    }

    function getItemHridFromTooltip(tooltip) {
        const nameNode = tooltip.querySelector('[class*="ItemTooltipText_name__"]');
        const nameSpans = nameNode?.querySelectorAll("span") || [];
        const anchor = tooltip.querySelector('a[href*="#"]');
        if (anchor) {
            const href = anchor.getAttribute("href") || "";
            const hashIndex = href.indexOf("#");
            if (hashIndex >= 0) {
                const itemHrid = `/items/${href.slice(hashIndex + 1)}`;
                if (state.itemDetailMap?.[itemHrid]) return itemHrid;
            }
        }

        for (const span of nameSpans) {
            const text = (span.textContent || "").trim();
            if (state.itemNameToHrid.has(text)) {
                return state.itemNameToHrid.get(text);
            }
        }
        const namedItemHrid = findItemHridByDisplayName(nameNode?.textContent);
        if (state.itemDetailMap?.[namedItemHrid]) return namedItemHrid;

        const firstLine = (tooltip.innerText || "").split(/\n/u)[0]?.trim() || "";
        if (firstLine === "\u91d1\u5e01" || firstLine === "Coin") {
            return "/items/coin";
        }
        if (firstLine === "\u516c\u4f1a\u4ee3\u5e01" || firstLine === "Guild Token") {
            return GUILD_TOKEN_ITEM_HRID;
        }

        const hoveredHrid = getRecentHoveredItemHrid();
        if (hoveredHrid) {
            return hoveredHrid;
        }
        return null;
    }

    function getItemEnhancementLevelFromTooltip(tooltip) {
        if (!tooltip) {
            return 0;
        }
        const nameContainer = tooltip.querySelector("div.ItemTooltipText_name__2JAHA") || tooltip;
        const text = (nameContainer.textContent || "").replace(/\s+/g, " ").trim();
        const match = text.match(/\+(\d+)\b/);
        return match ? Math.max(0, Number(match[1] || 0)) : 0;
    }

    function getTooltipDisplayedQuantity(tooltip) {
        const text = String(tooltip?.innerText || "");
        const match = text.match(/(?:数量|quantity)\s*[:：]\s*([+-]?\d[\d,]*(?:\.\d+)?\s*[KkMmBb]?)/i);
        if (!match) return 0;
        let raw = String(match[1] || "").replace(/\s+/g, "");
        const suffix = raw.slice(-1).toUpperCase();
        const multiplier = suffix === "K" ? 1e3 : suffix === "M" ? 1e6 : suffix === "B" ? 1e9 : 1;
        if (multiplier !== 1) raw = raw.slice(0, -1);
        if (/^[-+]?\d{1,3}(,\d{3})+$/.test(raw) || (raw.includes(",") && raw.includes("."))) {
            raw = raw.replace(/,/g, "");
        } else if (raw.includes(",")) {
            raw = raw.replace(/,/g, ".");
        }
        const quantity = Number(raw) * multiplier;
        return Number.isFinite(quantity) && quantity > 0 ? quantity : 0;
    }

    function extractItemHridFromElement(element) {
        if (!element) {
            return null;
        }
        const isSvgUseElement = typeof SVGUseElement !== "undefined" && element instanceof SVGUseElement;
        if (isSvgUseElement) {
            const href = element.getAttribute("href") || element.getAttribute("xlink:href") || "";
            const hashIndex = href.indexOf("#");
            if (hashIndex >= 0 && href.includes("items_sprite")) {
                return `/items/${href.slice(hashIndex + 1).trim()}`;
            }
        }
        const uses = element.querySelectorAll("use");
        for (const use of uses) {
            const href = use.getAttribute("href") || use.getAttribute("xlink:href") || "";
            const hashIndex = href.indexOf("#");
            if (hashIndex < 0) {
                continue;
            }
            const iconId = href.slice(hashIndex + 1).trim();
            if (!iconId) {
                continue;
            }
            if (href.includes("items_sprite")) {
                return `/items/${iconId}`;
            }
        }
        return null;
    }

    function runUiGuarded(label, fn) {
        try {
            return fn();
        } catch (error) {
            console.error(`[ICTime] ${label} failed.`, error);
            return null;
        }
    }

    function getRecentHoveredItemHrid(maxAge = 2000) {
        if (state.lastHoveredItemHrid && Date.now() - state.lastHoveredItemAt < maxAge) {
            return state.lastHoveredItemHrid;
        }
        return null;
    }

    function trackHoveredItem(target) {
        if (!(target instanceof Element)) {
            return false;
        }
        const battleLootContainer = target.closest('[class^="BattlePanel_lootedItems"]');
        const battleLootItemContainer = target.closest('[class*="Item_itemContainer"]');
        if (battleLootContainer && battleLootItemContainer && battleLootContainer.contains(battleLootItemContainer)) {
            const battleLootItemHrid = extractItemHridFromElement(battleLootItemContainer.querySelector('[class*="Item_item"]') || battleLootItemContainer);
            if (battleLootItemHrid) {
                state.lastHoveredBattleLootItemHrid = battleLootItemHrid;
                state.lastHoveredBattleLootItemAt = Date.now();
            }
        } else if (!target.closest(".MuiTooltip-popper")) {
            state.lastHoveredBattleLootItemHrid = "";
            state.lastHoveredBattleLootItemAt = 0;
        }
        const item = target.closest('[class*="Item_item__"]');
        const recipe = item ? null : target.closest('[class*="SkillAction_skillAction__"]');
        const source = item || recipe;
        if (source) {
            const itemHrid = extractItemHridFromElement(source);
            const nameSelector = item ? '[class*="Item_name__"]' : '[class*="SkillAction_name__"]';
            const resolvedHrid = state.itemDetailMap?.[itemHrid] ? itemHrid
                : findItemHridByDisplayName(source.querySelector(nameSelector)?.textContent);
            if (!state.itemDetailMap?.[resolvedHrid]) {
                state.lastHoveredItemHrid = "";
                state.lastHoveredItemAt = 0;
                return false;
            }
            state.lastHoveredItemHrid = resolvedHrid;
            state.lastHoveredItemAt = Date.now();
            return true;
        }
        let node = target;
        let depth = 0;
        while (node && depth < 6) {
            const ariaLabel = (node.getAttribute("aria-label") || "").trim();
            if (ariaLabel === "\u91d1\u5e01" || ariaLabel === "Coin") {
                state.lastHoveredItemHrid = "/items/coin";
                state.lastHoveredItemAt = Date.now();
                return true;
            }
            if (ariaLabel === "\u516c\u4f1a\u4ee3\u5e01" || ariaLabel === "Guild Token") {
                state.lastHoveredItemHrid = GUILD_TOKEN_ITEM_HRID;
                state.lastHoveredItemAt = Date.now();
                return true;
            }
            const itemHrid = extractItemHridFromElement(node);
            if (state.itemDetailMap?.[itemHrid]) {
                state.lastHoveredItemHrid = itemHrid;
                state.lastHoveredItemAt = Date.now();
                return true;
            }
            node = node.parentElement;
            depth += 1;
        }
        return false;
    }

    function getHoveredBattleLootItemHrid() {
        if (state.activeBattleLootItemHrid && state.detailPanel?.isConnected) {
            return state.activeBattleLootItemHrid;
        }
        const itemHrid = state.lastHoveredBattleLootItemHrid;
        return itemHrid && Date.now() - Number(state.lastHoveredBattleLootItemAt || 0) < 60000 ? itemHrid : "";
    }

    function isBattleLootTimeExcluded(itemHrid) {
        return Boolean(itemHrid) && state.battleLootTimeExcludedHrids.has(itemHrid);
    }

    function isBattleLootTimeAutomaticallyExcluded(itemHrid) {
        return Boolean(itemHrid) && isTimeCalculatorSupportedItem(itemHrid);
    }

    function toggleBattleLootTimeExclusion() {
        const itemHrid = getHoveredBattleLootItemHrid();
        if (!itemHrid || isBattleLootTimeAutomaticallyExcluded(itemHrid)) return false;
        if (isBattleLootTimeExcluded(itemHrid)) {
            state.battleLootTimeExcludedHrids.delete(itemHrid);
        } else {
            state.battleLootTimeExcludedHrids.add(itemHrid);
        }
        updateBattleLootTimePanels();
        updateBattleLootPanelStatus(state.detailPanel, itemHrid);
        refreshOpenTooltips();
        return true;
    }

    function invalidateDetailPanelForHoveredItem(itemHrid) {
        if (!itemHrid || !state.detailPanel) return;
        const activeItemHrid = String(state.detailPanel.dataset.ictimePanelKey || "").split("#", 1)[0];
        if (activeItemHrid && activeItemHrid !== itemHrid) hideIctimeDetailPanel();
    }

    function queueTooltipRefresh(delay = 180) {
        if (state.isShutDown) {
            return;
        }
        if (state.tooltipRefreshTimer) {
            clearTimeout(state.tooltipRefreshTimer);
        }
        state.tooltipRefreshTimer = setTimeout(() => {
            state.tooltipRefreshTimer = 0;
            refreshOpenTooltips();
        }, delay);
    }

    function getTooltipContentContainer(tooltip) {
        return (
            tooltip.querySelector(".ItemTooltipText_itemTooltipText__zFq3A") ||
            tooltip.querySelector('[class*="ItemTooltipText_itemTooltipText"]') ||
            tooltip.querySelector('[class*="ItemTooltipText_text"]')
        );
    }

    // Enhancement actions consume the selected base item through
    // upgradeItemHrid rather than inputItems. Treat that as a production
    // input everywhere so enhanced life equipment can resolve its source
    // action and time-share chain just like ordinary recipes.
    function isProductionAction(action) {
        return Boolean(action && (
            (Array.isArray(action.inputItems) && action.inputItems.length > 0) ||
            action.upgradeItemHrid
        ));
    }

    function buildOutputActionCache() {
        const cache = new Map();
        if (!state.actionDetailMap) {
            return cache;
        }

        const gatheringCandidates = new Map();

        for (const action of Object.values(state.actionDetailMap)) {
            if (!action || !SUPPORTED_ACTION_TYPES.has(action.type)) {
                continue;
            }
            const isProduction = isProductionAction(action);
            if (!isProduction) {
                continue;
            }
            for (const output of action.outputItems || []) {
                if (output?.itemHrid && !cache.has(output.itemHrid)) {
                    cache.set(output.itemHrid, action.hrid);
                }
            }
        }

        for (const action of Object.values(state.actionDetailMap)) {
            if (!action || !SUPPORTED_ACTION_TYPES.has(action.type)) {
                continue;
            }
            const isGathering = !isProductionAction(action);
            if (!isGathering) {
                continue;
            }
            for (const drop of action.dropTable || []) {
                if (drop?.itemHrid) {
                    const current = gatheringCandidates.get(drop.itemHrid);
                    if (isBetterGatheringSource(action, drop.itemHrid, current)) {
                        gatheringCandidates.set(drop.itemHrid, action.hrid);
                    }
                }
                const processed = PROCESSABLE_ITEM_MAP.get(drop?.itemHrid);
                if (processed) {
                    const currentProcessed = gatheringCandidates.get(processed);
                    if (isBetterGatheringSource(action, processed, currentProcessed)) {
                        gatheringCandidates.set(processed, action.hrid);
                    }
                }
            }
        }

        for (const [itemHrid, actionHrid] of gatheringCandidates.entries()) {
            if (!cache.has(itemHrid)) {
                cache.set(itemHrid, actionHrid);
            }
        }

        return cache;
    }

    function getBaseGatheringOutputCount(action, targetItemHrid) {
        let count = 0;
        for (const drop of action?.dropTable || []) {
            const average = (drop.dropRate || 0) * (((drop.minCount || 0) + (drop.maxCount || 0)) / 2);
            if (drop.itemHrid === targetItemHrid) {
                count += average;
            }
            if (PROCESSABLE_ITEM_MAP.get(drop.itemHrid) === targetItemHrid) {
                count += average / 2;
            }
        }
        return count;
    }

    function isDedicatedGatheringAction(action, targetItemHrid) {
        const drops = action?.dropTable || [];
        if (drops.length !== 1) {
            return false;
        }
        const onlyDrop = drops[0];
        return onlyDrop?.itemHrid === targetItemHrid && Number(onlyDrop.dropRate || 0) >= 1;
    }

    function isBetterGatheringSource(candidateAction, targetItemHrid, currentActionHrid) {
        if (!currentActionHrid) {
            return true;
        }
        const currentAction = state.actionDetailMap?.[currentActionHrid];
        if (!currentAction) {
            return true;
        }

        const candidateDedicated = isDedicatedGatheringAction(candidateAction, targetItemHrid);
        const currentDedicated = isDedicatedGatheringAction(currentAction, targetItemHrid);
        if (candidateDedicated !== currentDedicated) {
            return candidateDedicated;
        }

        const candidateBaseCount = getBaseGatheringOutputCount(candidateAction, targetItemHrid);
        const currentBaseCount = getBaseGatheringOutputCount(currentAction, targetItemHrid);
        if (candidateBaseCount !== currentBaseCount) {
            return candidateBaseCount > currentBaseCount;
        }

        const candidateBaseSeconds = Number(candidateAction.baseTimeCost || 0);
        const currentBaseSeconds = Number(currentAction.baseTimeCost || 0);
        if (candidateBaseSeconds !== currentBaseSeconds) {
            return candidateBaseSeconds < currentBaseSeconds;
        }

        return false;
    }

    function findActionForItem(itemHrid) {
        if (!state.outputActionCache) {
            state.outputActionCache = buildOutputActionCache();
        }
        const actionHrid = state.outputActionCache.get(itemHrid);
        return actionHrid ? state.actionDetailMap?.[actionHrid] || null : null;
    }

    function getEnhancementBonusMultiplier(level) {
        if (state.enhancementLevelTotalBonusMultiplierTable && state.enhancementLevelTotalBonusMultiplierTable[level] != null) {
            return state.enhancementLevelTotalBonusMultiplierTable[level];
        }
        return (ENHANCEMENT_BONUS[level] || 0) / 100;
    }

    function getBuffAmount(buff) {
        if (!buff) {
            return 0;
        }
        return (
            Number(buff.flatBoost || 0) +
            Number(buff.flatBoostLevelBonus || 0) +
            Number(buff.ratioBoost || 0) +
            Number(buff.ratioBoostLevelBonus || 0)
        );
    }

    function clamp01(value) {
        if (!Number.isFinite(value)) {
            return 0;
        }
        return Math.max(0, Math.min(1, value));
    }

    function getActionTypeBuffs(sourceKey, actionTypeHrid) {
        const dict = state[sourceKey];
        const buffs = dict?.[actionTypeHrid];
        return Array.isArray(buffs) ? buffs : [];
    }

    function sumBuffsByType(buffs, typeHrid) {
        let total = 0;
        for (const buff of buffs) {
            if (buff?.typeHrid !== typeHrid) {
                continue;
            }
            total += getBuffAmount(buff);
        }
        return total;
    }

    function getToolSlotForActionType(actionTypeHrid) {
        const skillId = actionTypeHrid?.split("/").pop() || "";
        return skillId ? `/item_locations/${skillId}_tool` : "";
    }

    function parseWearableReference(rawValue) {
        if (!rawValue) {
            return null;
        }
        const parts = String(rawValue).split("::");
        if (parts.length < 4) {
            return null;
        }
        return {
            itemHrid: parts[2] || "",
            enhancementLevel: Number(parts[3] || 0) || 0,
        };
    }

    function buildMaxEnhancementByItem() {
        if (state.maxEnhancementByItem) {
            return state.maxEnhancementByItem;
        }
        const maxByItem = new Map();
        for (const item of getContainerValues(state.characterItemMap)) {
            if (!item?.itemHrid) {
                continue;
            }
            if (!Number.isFinite(Number(item.count)) || Number(item.count) <= 0) {
                continue;
            }
            const enhancement = Math.max(0, Number(item.enhancementLevel || 0));
            const current = maxByItem.get(item.itemHrid);
            if (!Number.isFinite(current) || enhancement > current) {
                maxByItem.set(item.itemHrid, enhancement);
            }
        }
        state.maxEnhancementByItem = maxByItem;
        return maxByItem;
    }

    function listLoadouts() {
        return Object.values(state.characterLoadoutDict || {}).filter(Boolean);
    }

    function resolveSkillingLoadout(actionTypeHrid) {
        const loadouts = listLoadouts()
            .filter((loadout) => loadout?.isDefault)
            .sort((a, b) => Number(a?.id || 0) - Number(b?.id || 0));
        const direct = loadouts.find((loadout) => loadout.actionTypeHrid === actionTypeHrid);
        if (direct) {
            return {
                source: "action",
                loadout: direct,
            };
        }
        const fallback = loadouts.find((loadout) => !loadout.actionTypeHrid);
        if (fallback) {
            return {
                source: "global",
                loadout: fallback,
            };
        }
        return {
            source: "current",
            loadout: null,
        };
    }

    function resolveWearableEnhancement(entry, loadout) {
        if (!entry) {
            return 0;
        }
        if (loadout?.useExactEnhancement) {
            return Math.max(0, Number(entry.enhancementLevel || 0));
        }
        const highest = buildMaxEnhancementByItem().get(entry.itemHrid);
        if (Number.isFinite(highest)) {
            return Math.max(0, highest);
        }
        return Math.max(0, Number(entry.enhancementLevel || 0));
    }

    function getEquippedItems(actionTypeHrid = "") {
        const loadoutInfo = actionTypeHrid ? resolveSkillingLoadout(actionTypeHrid) : { loadout: null };
        const loadout = loadoutInfo.loadout;
        if (loadout?.wearableMap) {
            const items = [];
            for (const [slotKey, rawRef] of Object.entries(loadout.wearableMap || {})) {
                const entry = parseWearableReference(rawRef);
                if (!entry?.itemHrid) {
                    continue;
                }
                items.push({
                    itemHrid: entry.itemHrid,
                    enhancementLevel: resolveWearableEnhancement(entry, loadout),
                    itemLocationHrid: slotKey,
                    count: 1,
                });
            }
            return items;
        }
        const byLocation = state.characterItemByLocationMap;
        if (byLocation instanceof Map) {
            return Array.from(byLocation.values()).filter((item) => item && item.itemLocationHrid !== "/item_locations/inventory");
        }
        if (byLocation && typeof byLocation === "object") {
            return Object.values(byLocation).filter((item) => item && item.itemLocationHrid !== "/item_locations/inventory");
        }
        return (state.characterItems || []).filter((item) => item && item.itemLocationHrid !== "/item_locations/inventory");
    }

    function getSkillLevel(skillHrid) {
        const fromMap = getContainerValue(state.characterSkillMap, skillHrid);
        if (fromMap?.level != null) {
            return Number(fromMap.level) || 0;
        }
        const fromArray = (state.characterSkills || []).find((entry) => entry.skillHrid === skillHrid);
        return Number(fromArray?.level || 0);
    }

    function getDrinkConcentration(actionTypeHrid) {
        const pouch = getEquippedItems(actionTypeHrid).find((item) => item.itemHrid === "/items/guzzling_pouch");
        if (!pouch || !state.itemDetailMap?.["/items/guzzling_pouch"]?.equipmentDetail) {
            return 1;
        }
        const detail = state.itemDetailMap["/items/guzzling_pouch"].equipmentDetail;
        const base = detail.noncombatStats?.drinkConcentration || 0;
        const bonus = detail.noncombatEnhancementBonuses?.drinkConcentration || 0;
        return 1 + base + bonus * getEnhancementBonusMultiplier(pouch.enhancementLevel || 0);
    }

    function getTeaBuffs(actionTypeHrid, excludedTeaHrid = "", selection = null) {
        const useCache = !excludedTeaHrid && !selection;
        const cached = useCache && state.teaBuffCache.get(actionTypeHrid);
        if (cached) return cached;
        const skillId = actionTypeHrid.replace("/action_types/", "");
        const loadoutInfo = selection?.loadoutInfo ?? resolveSkillingLoadout(actionTypeHrid);
        const concentration = selection?.concentrationMultiplier ?? getDrinkConcentration(actionTypeHrid);
        const buffs = {
            efficiencyFraction: 0,
            quantityFraction: 0,
            lessResourceFraction: 0,
            processingFraction: 0,
            rareFindFraction: 0,
            successRateFraction: 0,
            alchemySuccessFraction: 0,
            skillLevelBonus: 0,
            actionLevelPenalty: 0,
            activeTeas: [],
            concentrationMultiplier: concentration,
            durationSeconds: 300 / concentration,
            loadoutInfo,
        };

        const loadoutDrinks = loadoutInfo.loadout?.drinkItemHrids;
        const loadoutTeaList = Array.isArray(loadoutDrinks) ? loadoutDrinks.filter(Boolean) : [];
        const teaList = selection?.itemHrids ?? (loadoutTeaList.length > 0 ? loadoutTeaList
            : (state.actionTypeDrinkSlotsMap?.[actionTypeHrid] || []).map((tea) => tea?.itemHrid));
        for (const tea of teaList) {
            if (!tea || tea === excludedTeaHrid) {
                continue;
            }
            buffs.activeTeas.push(tea);
            const teaDetail = state.itemDetailMap?.[tea];
            for (const buff of teaDetail?.consumableDetail?.buffs || []) {
                if (buff.typeHrid === "/buff_types/artisan") {
                    buffs.lessResourceFraction += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/gathering" || buff.typeHrid === "/buff_types/gourmet") {
                    buffs.quantityFraction += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/processing") {
                    buffs.processingFraction += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/rare_find") {
                    buffs.rareFindFraction += getBuffAmount(buff);
                } else if (buff.typeHrid === "/buff_types/efficiency") {
                    buffs.efficiencyFraction += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/success_rate") {
                    buffs.successRateFraction += getBuffAmount(buff);
                } else if (buff.typeHrid === "/buff_types/alchemy_success") {
                    buffs.alchemySuccessFraction += getBuffAmount(buff);
                } else if (buff.typeHrid === `/buff_types/${skillId}_level`) {
                    buffs.skillLevelBonus += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/action_level") {
                    buffs.actionLevelPenalty += buff.flatBoost;
                }
            }
        }

        buffs.quantityFraction *= concentration;
        buffs.lessResourceFraction *= concentration;
        buffs.processingFraction *= concentration;
        buffs.rareFindFraction *= concentration;
        buffs.efficiencyFraction *= concentration;
        buffs.successRateFraction *= concentration;
        buffs.alchemySuccessFraction *= concentration;
        buffs.skillLevelBonus *= concentration;
        buffs.actionLevelPenalty *= concentration;
        if (useCache) state.teaBuffCache.set(actionTypeHrid, buffs);
        return buffs;
    }

    function getEquippedItem(itemHrid) {
        let best = null;
        for (const item of getEquippedItems()) {
            if (item.itemHrid !== itemHrid) {
                continue;
            }
            if (!best || (item.enhancementLevel || 0) > (best.enhancementLevel || 0)) {
                best = item;
            }
        }
        return best;
    }

    function getGlobalActionBuffs(actionTypeHrid, talismanBuffs) {
        return [
            ...getActionTypeBuffs("communityActionTypeBuffsDict", actionTypeHrid),
            ...getActionTypeBuffs("houseActionTypeBuffsDict", actionTypeHrid),
            ...getActionTypeBuffs("achievementActionTypeBuffsDict", actionTypeHrid),
            ...getActionTypeBuffs("mooPassActionTypeBuffsDict", actionTypeHrid),
            ...getActionTypeBuffs("guildActionTypeBuffsDict", actionTypeHrid),
            ...talismanBuffs,
        ];
    }

    function getNewGatheringCoverage(action, totals) {
        if (!COVERED_GATHERING_ACTION_HRIDS.has(action.hrid)) {
            return { rareScrollFraction: 0, taskSpeedFraction: 0 };
        }
        loadTimeCalculatorData();
        return {
            rareScrollFraction: state.newGatheringRareScrollCoverage
                ? SKILLING_SCROLL_VALUE_CONFIGS["/items/seal_of_rare_find"].buff.flatBoost : 0,
            taskSpeedFraction: state.newGatheringTaskCoverage ? Number(totals.taskSpeed || 0) : 0,
        };
    }

    function getActionSummary(action, excludedTeaHrid = "", teaSelection = null) {
        const cacheKey = excludedTeaHrid || teaSelection ? "" : action?.hrid || "";
        if (cacheKey && state.actionSummaryCache.has(cacheKey)) {
            return state.actionSummaryCache.get(cacheKey);
        }
        const skillId = action.type.replace("/action_types/", "");
        // Temporary scroll buffs change the action summary, but not its equipped stats.
        const loadoutBonuses = state.actionLoadoutBonusScope;
        let bonuses = loadoutBonuses?.get(action.type);
        if (!bonuses) {
            bonuses = getNoncombatLoadoutBonuses(action.type);
            loadoutBonuses?.set(action.type, bonuses);
        }
        const { totals, talismanBuffs } = bonuses;
        const { rareScrollFraction, taskSpeedFraction } = getNewGatheringCoverage(action, totals);
        const globalBuffs = getGlobalActionBuffs(action.type, talismanBuffs);
        const teaBuffs = getTeaBuffs(action.type, excludedTeaHrid, teaSelection);
        const actionSpeedFraction =
            Number(totals[`${skillId}Speed`] || 0) +
            Number(totals.skillingSpeed || 0) +
            sumBuffsByType(globalBuffs, "/buff_types/action_speed");
        const equipmentEfficiencyFraction =
            Number(totals[`${skillId}Efficiency`] || 0) +
            Number(totals.skillingEfficiency || 0);
        const equipmentRareFindFraction =
            Number(totals[`${skillId}RareFind`] || 0) +
            Number(totals.skillingRareFind || 0);
        const buffEfficiencyFraction =
            sumBuffsByType(globalBuffs, "/buff_types/efficiency") +
            teaBuffs.efficiencyFraction;
        const buffRareFindFraction =
            sumBuffsByType(globalBuffs, "/buff_types/rare_find") +
            teaBuffs.rareFindFraction + rareScrollFraction;
        const processingFraction =
            sumBuffsByType(globalBuffs, "/buff_types/processing") +
            teaBuffs.processingFraction;
        const baseLevel = Math.max(getSkillLevel(action.levelRequirement?.skillHrid), Number(action.levelRequirement?.level || 0));
        const levelBonus =
            sumBuffsByType(globalBuffs, `/buff_types/${skillId}_level`) +
            teaBuffs.skillLevelBonus -
            sumBuffsByType(globalBuffs, "/buff_types/action_level") -
            teaBuffs.actionLevelPenalty;
        const effectiveLevel = baseLevel + levelBonus;
        const levelEfficiencyFraction = Math.max(effectiveLevel - Number(action.levelRequirement?.level || 0), 0) / 100;
        const efficiencyFraction = equipmentEfficiencyFraction + buffEfficiencyFraction + levelEfficiencyFraction;
        const rareFindFraction = equipmentRareFindFraction + buffRareFindFraction;
        const buffQuantityFraction =
            sumBuffsByType(globalBuffs, "/buff_types/gathering") +
            sumBuffsByType(globalBuffs, "/buff_types/gourmet");
        const permanentGourmetFraction = state.gourmetScrollPermanent && GOURMET_ACTION_TYPE_HRIDS.has(action.type)
            ? Number(SKILLING_SCROLL_VALUE_CONFIGS["/items/seal_of_gourmet"]?.buff?.flatBoost || 0) * getDrinkConcentration(action.type)
            : 0;
        const gatheringQuantityFraction =
            (SUPPORTED_ACTION_TYPES.has(action.type) && !isProductionAction(action))
                ? Number(totals.gatheringQuantity || 0) + buffQuantityFraction + permanentGourmetFraction + teaBuffs.quantityFraction
                : buffQuantityFraction + permanentGourmetFraction + teaBuffs.quantityFraction;
        const baseSeconds = (action.baseTimeCost || 0) / 1000000000;
        const speedSeconds = Math.max(baseSeconds / (1 + actionSpeedFraction) / (1 + taskSpeedFraction), 3);
        const successRateFraction =
            sumBuffsByType(globalBuffs, "/buff_types/success_rate") +
            teaBuffs.successRateFraction;
        const alchemySuccessFraction =
            sumBuffsByType(globalBuffs, "/buff_types/alchemy_success") +
            teaBuffs.alchemySuccessFraction;
        const summary = applySkillingTalismanEffects(action, totals, {
            seconds: speedSeconds,
            baseSeconds,
            actionSpeedFraction,
            taskSpeedFraction,
            equipmentEfficiencyFraction,
            buffEfficiencyFraction,
            efficiencyFraction,
            equipmentRareFindFraction,
            buffRareFindFraction,
            rareFindFraction,
            processingFraction,
            gatheringQuantityFraction,
            permanentGourmetFraction,
            effectiveLevel,
            successRateFraction,
            alchemySuccessFraction,
            teaBuffs,
        });
        if (cacheKey) {
            state.actionSummaryCache.set(cacheKey, summary);
        }
        return summary;
    }

    function getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, actionSummary) {
        const sourceItem = state.itemDetailMap?.[sourceItemHrid];
        if (!sourceItem || !actionSummary) {
            return 0;
        }
        const itemLevel = Math.max(1, Number(sourceItem.itemLevel || 0));
        const levelEfficiencyFraction = Math.max(Number(actionSummary.effectiveLevel || 0) - itemLevel, 0) / 100;
        return Math.max(
            0,
            Number(actionSummary.equipmentEfficiencyFraction || 0) +
                Number(actionSummary.buffEfficiencyFraction || 0) +
                levelEfficiencyFraction
        );
    }

    function getAlchemyDecomposeSuccessChance(sourceItemHrid, actionSummary) {
        const sourceItem = state.itemDetailMap?.[sourceItemHrid];
        if (!sourceItem || !actionSummary) {
            return 0;
        }
        const itemLevel = Math.max(1, Number(sourceItem.itemLevel || 0));
        const effectiveLevel = Math.max(0, Number(actionSummary.effectiveLevel || getSkillLevel("/skills/alchemy")));
        const levelMultiplier = effectiveLevel >= itemLevel
            ? 1
            : Math.max(0, 1 - 0.5 * (1 - effectiveLevel / itemLevel));
        const baseChance = 0.6 * levelMultiplier;
        const multipliedChance = baseChance * (1 + Number(actionSummary.alchemySuccessFraction || 0));
        return clamp01(multipliedChance + Number(actionSummary.successRateFraction || 0));
    }

    function getAlchemyTransmuteSuccessChance(sourceItemHrid, actionSummary) {
        const sourceItem = state.itemDetailMap?.[sourceItemHrid];
        if (!sourceItem || !actionSummary) {
            return 0;
        }
        const itemLevel = Math.max(1, Number(sourceItem.itemLevel || 0));
        const effectiveLevel = Math.max(0, Number(actionSummary.effectiveLevel || getSkillLevel("/skills/alchemy")));
        const levelMultiplier = effectiveLevel >= itemLevel
            ? 1
            : Math.max(0, 1 - 0.5 * (1 - effectiveLevel / itemLevel));
        const baseChance = Number(sourceItem.alchemyDetail?.transmuteSuccessRate || 0) * levelMultiplier;
        const multipliedChance = baseChance * (1 + Number(actionSummary.alchemySuccessFraction || 0));
        return clamp01(multipliedChance + Number(actionSummary.successRateFraction || 0));
    }

    function getAlchemyCoinifySuccessChance(sourceItemHrid, actionSummary) {
        const sourceItem = state.itemDetailMap?.[sourceItemHrid];
        if (!sourceItem || !actionSummary) {
            return 0;
        }
        const baseChance = 0.7;
        const multipliedChance = baseChance * (1 + Number(actionSummary.alchemySuccessFraction || 0));
        return clamp01(multipliedChance + Number(actionSummary.successRateFraction || 0));
    }

    function getAlchemyTransmuteCatalystSuccessBonus(catalystItemHrid, fallback = 0) {
        if (!catalystItemHrid) {
            return 0;
        }
        const configured = TRANSMUTE_CATALYST_SUCCESS_BONUSES[catalystItemHrid];
        if (Number.isFinite(configured)) {
            return Math.max(0, Number(configured || 0));
        }
        return Math.max(0, Number(fallback || 0));
    }

    function getAlchemyDecomposeEnhancingEssenceOutput(itemLevel, enhancementLevel) {
        const safeLevel = Math.max(0, Number(itemLevel || 0));
        const safeEnhancementLevel = Math.max(0, Number(enhancementLevel || 0));
        if (safeEnhancementLevel <= 0) {
            return 0;
        }
        return Math.round(2 * (0.5 + 0.1 * Math.pow(1.05, safeLevel)) * Math.pow(2, safeEnhancementLevel));
    }

    function getEnhancedEquipmentEssenceInfo(itemHrid, enhancementLevel, recommendation, catalystItemHrid = "") {
        const safeEnhancementLevel = Math.max(0, Number(enhancementLevel || 0));
        if (safeEnhancementLevel <= 0) {
            return null;
        }
        const itemDetail = state.itemDetailMap?.[itemHrid];
        const decomposeAction = state.actionDetailMap?.["/actions/alchemy/decompose"];
        if (!itemDetail || !decomposeAction || !recommendation) {
            return null;
        }

        const actionSummary = getActionSummary(decomposeAction);
        const catalystMultiplier = catalystItemHrid === "/items/catalyst_of_decomposition"
            ? 1.15
            : catalystItemHrid === "/items/prime_catalyst"
                ? 1.25
                : 1;
        const successChance = clamp01(getAlchemyDecomposeSuccessChance(itemHrid, actionSummary) * catalystMultiplier);
        const efficiencyFraction = getAlchemyDecomposeEfficiencyFraction(itemHrid, actionSummary);
        const efficiencyMultiplier = 1 + efficiencyFraction;
        const essenceOutputCount = getAlchemyDecomposeEnhancingEssenceOutput(itemDetail.itemLevel, safeEnhancementLevel);
        const expectedEssenceCount = essenceOutputCount * successChance * efficiencyMultiplier;
        if (!Number.isFinite(expectedEssenceCount) || expectedEssenceCount <= 0) {
            return null;
        }

        const teaPerAction = actionSummary.seconds / Math.max(actionSummary.teaBuffs.durationSeconds || 300, 1);
        let teaSecondsTotal = 0;
        for (const teaItemHrid of actionSummary.teaBuffs.activeTeas) {
            const teaSeconds = calculateItemSeconds(teaItemHrid, new Set([itemHrid]));
            if (teaSeconds == null || !Number.isFinite(teaSeconds) || teaSeconds <= 0) {
                continue;
            }
            teaSecondsTotal += teaPerAction * teaSeconds;
        }

        let sideOutputSeconds = 0;
        for (const output of itemDetail.alchemyDetail?.decomposeItems || []) {
            if (!output?.itemHrid || output.itemHrid === "/items/enhancing_essence") {
                continue;
            }
            const outputDetail = state.itemDetailMap?.[output.itemHrid];
            if (outputDetail?.categoryHrid === "/item_categories/equipment") {
                continue;
            }
            const outputSeconds = calculateItemSeconds(output.itemHrid, new Set([itemHrid]));
            if (outputSeconds == null || !Number.isFinite(outputSeconds) || outputSeconds <= 0) {
                continue;
            }
            sideOutputSeconds += Number(output.count || 0) * outputSeconds * successChance * efficiencyMultiplier;
        }

        let catalystSecondsTotal = 0;
        if (catalystItemHrid) {
            const catalystSeconds = calculateItemSeconds(catalystItemHrid, new Set([itemHrid]));
            if (catalystSeconds != null && Number.isFinite(catalystSeconds) && catalystSeconds > 0) {
                catalystSecondsTotal = catalystSeconds * successChance * (1 - actionSummary.conservationFraction);
            }
        }

        const sourceSeconds = Math.max(0, Number(recommendation.totalSeconds || 0)) * efficiencyMultiplier;
        const netSeconds = Math.max(0, actionSummary.seconds + teaSecondsTotal + catalystSecondsTotal + sourceSeconds - sideOutputSeconds);
        return {
            secondsPerEssence: netSeconds / expectedEssenceCount,
            expectedEssenceCount,
            essenceOutputCount,
            successChance,
            efficiencyFraction,
            teaSecondsTotal,
            catalystSecondsTotal,
            sourceSeconds,
            sideOutputSeconds,
            netSeconds,
            actionSeconds: actionSummary.seconds,
            catalystItemHrid,
        };
    }

    function getCountExpectationAtScaledValue(scaledCount, processingChance) {
        const safeScaledCount = Math.max(0, Number(scaledCount || 0));
        if (!safeScaledCount) {
            return {
                totalExpectedCount: 0,
                baseItemExpectedCount: 0,
                processedItemExpectedCount: 0,
            };
        }

        const lowerCount = Math.floor(safeScaledCount);
        const upperCount = Math.ceil(safeScaledCount);
        const upperProbability = safeScaledCount - lowerCount;
        const lowerProbability = 1 - upperProbability;
        const processedExpectedCount =
            processingChance *
            (lowerProbability * Math.floor(lowerCount / 2) + upperProbability * Math.floor(upperCount / 2));
        const baseExpectedCount =
            (1 - processingChance) * safeScaledCount +
            processingChance * (lowerProbability * (lowerCount % 2) + upperProbability * (upperCount % 2));

        return {
            totalExpectedCount: safeScaledCount,
            baseItemExpectedCount: baseExpectedCount,
            processedItemExpectedCount: processedExpectedCount,
        };
    }

    function getDropExpectedCounts(drop, quantityMultiplier, processingFraction, abundance = 0) {
        if (abundance > 0) {
            const regular = getDropExpectedCounts(drop, quantityMultiplier, processingFraction);
            const tripled = getDropExpectedCounts(drop, quantityMultiplier * 3, processingFraction);
            return {
                totalExpectedCount: regular.totalExpectedCount * (1 - abundance) + tripled.totalExpectedCount * abundance,
                baseItemExpectedCount: regular.baseItemExpectedCount * (1 - abundance) + tripled.baseItemExpectedCount * abundance,
                processedItemExpectedCount: regular.processedItemExpectedCount * (1 - abundance) + tripled.processedItemExpectedCount * abundance,
            };
        }
        const dropRate = clamp01(Number(drop?.dropRate || 0));
        const minCount = Math.max(0, Number(drop?.minCount || 0));
        const maxCount = Math.max(minCount, Number(drop?.maxCount || 0));
        const processingChance = clamp01(Number(processingFraction || 0));

        if (!dropRate || !maxCount || !quantityMultiplier) {
            return {
                totalExpectedCount: 0,
                baseItemExpectedCount: 0,
                processedItemExpectedCount: 0,
            };
        }

        const scaledMinCount = minCount * quantityMultiplier;
        const scaledMaxCount = maxCount * quantityMultiplier;
        if (scaledMaxCount <= scaledMinCount) {
            const pointExpectation = getCountExpectationAtScaledValue(scaledMinCount, processingChance);
            return {
                totalExpectedCount: pointExpectation.totalExpectedCount * dropRate,
                baseItemExpectedCount: pointExpectation.baseItemExpectedCount * dropRate,
                processedItemExpectedCount: pointExpectation.processedItemExpectedCount * dropRate,
            };
        }

        let totalExpectedCount = 0;
        let baseItemExpectedCount = 0;
        let processedItemExpectedCount = 0;
        const intervalWidth = scaledMaxCount - scaledMinCount;
        const startSegment = Math.floor(scaledMinCount);
        const endSegment = Math.ceil(scaledMaxCount);

        for (let segment = startSegment; segment < endSegment; segment += 1) {
            const segmentStart = Math.max(scaledMinCount, segment);
            const segmentEnd = Math.min(scaledMaxCount, segment + 1);
            const segmentWidth = segmentEnd - segmentStart;
            if (segmentWidth <= 0) {
                continue;
            }

            // Within a unit interval, expected outputs are linear in x, so the midpoint average is exact.
            const midpoint = segmentStart + segmentWidth / 2;
            const segmentExpectation = getCountExpectationAtScaledValue(midpoint, processingChance);
            const weight = (segmentWidth / intervalWidth) * dropRate;
            totalExpectedCount += segmentExpectation.totalExpectedCount * weight;
            baseItemExpectedCount += segmentExpectation.baseItemExpectedCount * weight;
            processedItemExpectedCount += segmentExpectation.processedItemExpectedCount * weight;
        }

        return {
            totalExpectedCount,
            baseItemExpectedCount,
            processedItemExpectedCount,
        };
    }

    function getDirectDisplayOutputCountPerAction(action, targetItemHrid, summary) {
        const isProduction = isProductionAction(action);

        if (isProduction) {
            const directOutput = (action.outputItems || []).find((output) => output.itemHrid === targetItemHrid);
            if (!directOutput) {
                return 0;
            }
            return (directOutput.count || 0) * (1 + summary.gatheringQuantityFraction);
        }

        let count = 0;
        for (const drop of action.dropTable || []) {
            const expectedCounts = getDropExpectedCounts(
                drop,
                1 + summary.gatheringQuantityFraction,
                summary.processingFraction,
                summary.abundanceFraction
            );
            if (drop.itemHrid === targetItemHrid) {
                count += PROCESSABLE_ITEM_MAP.has(drop.itemHrid)
                    ? expectedCounts.baseItemExpectedCount
                    : expectedCounts.totalExpectedCount;
            }
            if (PROCESSABLE_ITEM_MAP.get(drop.itemHrid) === targetItemHrid) {
                count += expectedCounts.processedItemExpectedCount;
            }
        }
        return count;
    }

    function getAdditionalProcessedOutputFromInputs(action, targetItemHrid, summary) {
        const isProduction = isProductionAction(action);
        if (!isProduction || !targetItemHrid) {
            return 0;
        }

        let additionalCount = 0;
        for (const input of getDisplayInputs(action, summary)) {
            const sourceAction = findActionForItem(input.itemHrid);
            if (!sourceAction || sourceAction.hrid === action.hrid) {
                continue;
            }
            const sourceSummary = getActionSummary(sourceAction);
            const sourceBaseOutput = getDirectDisplayOutputCountPerAction(sourceAction, input.itemHrid, sourceSummary)
                + getSpecialGatheringRareCount(sourceAction, input.itemHrid, sourceSummary);
            if (!Number.isFinite(sourceBaseOutput) || sourceBaseOutput <= 0) {
                continue;
            }
            const sourceProcessedOutput = getDirectDisplayOutputCountPerAction(sourceAction, targetItemHrid, sourceSummary);
            if (!Number.isFinite(sourceProcessedOutput) || sourceProcessedOutput <= 0) {
                continue;
            }
            additionalCount += input.count * (sourceProcessedOutput / sourceBaseOutput);
        }
        return additionalCount;
    }

    function getDisplayOutputCountPerAction(action, targetItemHrid, summary) {
        const directCount = getDirectDisplayOutputCountPerAction(action, targetItemHrid, summary);
        const additionalProcessedCount = getAdditionalProcessedOutputFromInputs(action, targetItemHrid, summary);
        return directCount + additionalProcessedCount + getSpecialGatheringRareCount(action, targetItemHrid, summary);
    }

    function getSpecialGatheringRareCount(action, itemHrid, summary) {
        if (!SPECIAL_GATHERING_BYPRODUCTS[itemHrid]) return 0;
        let count = 0;
        for (const drop of action.rareDropTable || []) {
            if (drop.itemHrid !== itemHrid) continue;
            const dropRate = clamp01(drop.dropRate * (1 + summary.rareFindFraction));
            count += getExpectedDropCount({ ...drop, dropRate });
        }
        return count;
    }

    function getSpecialGatheringByproducts(action, itemHrid, summary) {
        const baseItemHrid = SPECIAL_GATHERING_BYPRODUCTS[itemHrid];
        if (!baseItemHrid) return [];
        return [baseItemHrid, PROCESSABLE_ITEM_MAP.get(baseItemHrid)].map((byproductHrid) => {
            const count = getDirectDisplayOutputCountPerAction(action, byproductHrid, summary);
            const effectiveCount = count * (1 + summary.efficiencyFraction);
            return { itemHrid: byproductHrid, count, effectiveCount };
        }).filter((byproduct) => byproduct.effectiveCount > 0);
    }

    function getEffectiveOutputCountPerAction(action, targetItemHrid, summary) {
        return getDisplayOutputCountPerAction(action, targetItemHrid, summary) * (1 + summary.efficiencyFraction);
    }

    function getProcessingProductDetail(action, targetItemHrid, summary) {
        if (!action || !targetItemHrid || !PROCESSABLE_ITEM_MAP.has(targetItemHrid)) {
            return null;
        }

        const processedItemHrid = PROCESSABLE_ITEM_MAP.get(targetItemHrid);
        let expectedCount = 0;
        for (const drop of action.dropTable || []) {
            if (drop.itemHrid !== targetItemHrid) {
                continue;
            }
            const expectedCounts = getDropExpectedCounts(
                drop,
                1 + summary.gatheringQuantityFraction,
                summary.processingFraction,
                summary.abundanceFraction
            );
            expectedCount += expectedCounts.processedItemExpectedCount;
        }

        if (!Number.isFinite(expectedCount) || expectedCount <= 0) {
            return null;
        }

        return {
            itemHrid: processedItemHrid,
            itemName: getLocalizedItemName(processedItemHrid),
            expectedCount,
        };
    }

    function getProcessingOutputOffsets(itemHrid, action, summary, getUnitSeconds) {
        if (!(summary.processingFraction > 0) || isProductionAction(action)) return [];
        const sourceItemHrid = SPECIAL_GATHERING_BYPRODUCTS[itemHrid] || itemHrid;
        const product = getProcessingProductDetail(action, sourceItemHrid, summary);
        if (!product) return [];
        const unitSeconds = getUnitSeconds(product.itemHrid);
        if (!(unitSeconds > 0) || !Number.isFinite(unitSeconds)) return [];
        const count = product.expectedCount * (1 + summary.efficiencyFraction);
        return [{ itemHrid: product.itemHrid, count, unitSeconds, totalSeconds: count * unitSeconds }];
    }

    function getRecipeInputSeconds(outputItemHrid, inputItemHrid, stack) {
        // The paired recipe already includes processed output made while gathering
        // this ingredient. Use the full gathering cost for that route.
        const useGrossTime = PROCESSABLE_ITEM_MAP.get(inputItemHrid) === outputItemHrid;
        return calculateItemSeconds(inputItemHrid, stack, useGrossTime);
    }

    function getRecipeInputs(action, summary, efficiencyMultiplier) {
        const resourceSavingFraction = Number(summary.teaBuffs?.lessResourceFraction || 0);
        const inputs = (action.inputItems || []).map(({ itemHrid, count }) => ({
            itemHrid,
            baseCount: Number(count || 0),
            count: Number(count || 0) * (1 - resourceSavingFraction) * efficiencyMultiplier,
            resourceSavingFraction,
        }));
        // The game lists the inherited equipment separately from Artisan-eligible materials.
        if (action.upgradeItemHrid) {
            inputs.push({
                itemHrid: action.upgradeItemHrid,
                baseCount: 1,
                count: efficiencyMultiplier,
                resourceSavingFraction: 0,
                inherited: true,
            });
        }
        return inputs;
    }

    function getAdjustedInputs(action, summary) {
        return getRecipeInputs(action, summary, 1 + summary.efficiencyFraction);
    }

    function getDisplayInputs(action, summary) {
        return getRecipeInputs(action, summary, 1);
    }

    function itemDependsOnCurrentRecipe(itemHrid, targetItemHrid) {
        if (!itemHrid || !targetItemHrid) {
            return false;
        }
        const cacheKey = getItemTargetRelationCacheKey(itemHrid, targetItemHrid);
        if (state.recipeDependencyCache.has(cacheKey)) return state.recipeDependencyCache.get(cacheKey);
        const depends = scanRecipeDependencies(itemHrid, targetItemHrid);
        state.recipeDependencyCache.set(cacheKey, depends);
        return depends;
    }

    function scanRecipeDependencies(itemHrid, targetItemHrid) {
        const pending = [itemHrid];
        const visited = new Set();
        while (pending.length > 0) {
            const currentItemHrid = pending.pop();
            if (!currentItemHrid) {
                continue;
            }
            if (currentItemHrid === targetItemHrid) {
                return true;
            }
            if (visited.has(currentItemHrid)) {
                continue;
            }
            visited.add(currentItemHrid);
            if (visited.size > 256) {
                return false;
            }
            const fixedDecomposeSourceItemHrid = FIXED_DECOMPOSE_SOURCE_RULES[currentItemHrid];
            if (fixedDecomposeSourceItemHrid) {
                if (!visited.has(fixedDecomposeSourceItemHrid)) {
                    pending.push(fixedDecomposeSourceItemHrid);
                }
                const decomposeActionTypeHrid = state.actionDetailMap?.["/actions/alchemy/decompose"]?.type || "/action_types/alchemy";
                const decomposeTeaBuffs = getTeaBuffs(decomposeActionTypeHrid);
                for (const teaItemHrid of decomposeTeaBuffs.activeTeas || []) {
                    if (teaItemHrid && teaItemHrid !== currentItemHrid && !visited.has(teaItemHrid)) {
                        pending.push(teaItemHrid);
                    }
                }
            }
            const essenceRule = ESSENCE_DECOMPOSE_RULES[currentItemHrid];
            if (essenceRule) {
                for (const sourceItemHrid of getDecomposeSources(currentItemHrid).keys()) {
                    if (visited.has(sourceItemHrid) || !isAllowedEssenceDecomposeSource(currentItemHrid, sourceItemHrid)) {
                        continue;
                    }
                    pending.push(sourceItemHrid);
                }
                const decomposeActionTypeHrid = state.actionDetailMap?.["/actions/alchemy/decompose"]?.type || "/action_types/alchemy";
                const decomposeTeaBuffs = getTeaBuffs(decomposeActionTypeHrid);
                for (const teaItemHrid of decomposeTeaBuffs.activeTeas || []) {
                    if (teaItemHrid && teaItemHrid !== currentItemHrid && !visited.has(teaItemHrid)) {
                        pending.push(teaItemHrid);
                    }
                }
            }
            const fixedTransmuteRule = FIXED_TRANSMUTE_SOURCE_RULES[currentItemHrid];
            if (fixedTransmuteRule?.sourceItemHrid) {
                if (!visited.has(fixedTransmuteRule.sourceItemHrid)) {
                    pending.push(fixedTransmuteRule.sourceItemHrid);
                }
                const transmuteActionTypeHrid = state.actionDetailMap?.[fixedTransmuteRule.actionHrid || "/actions/alchemy/transmute"]?.type || "/action_types/alchemy";
                const transmuteTeaBuffs = getTeaBuffs(transmuteActionTypeHrid);
                for (const teaItemHrid of transmuteTeaBuffs.activeTeas || []) {
                    if (teaItemHrid && teaItemHrid !== currentItemHrid && !visited.has(teaItemHrid)) {
                        pending.push(teaItemHrid);
                    }
                }
            }
            const action = findActionForItem(currentItemHrid);
            if (!action) {
                continue;
            }
            for (const input of action.inputItems || []) {
                if (input?.itemHrid && !visited.has(input.itemHrid)) {
                    pending.push(input.itemHrid);
                }
            }
            if (action.upgradeItemHrid && !visited.has(action.upgradeItemHrid)) {
                pending.push(action.upgradeItemHrid);
            }
            const teaBuffs = getTeaBuffs(action.type);
            for (const teaItemHrid of teaBuffs.activeTeas || []) {
                if (teaItemHrid && teaItemHrid !== currentItemHrid && !visited.has(teaItemHrid)) {
                    pending.push(teaItemHrid);
                }
            }
        }
        return false;
    }

    function getItemTargetRelationCacheKey(itemHrid, targetItemHrid) {
        return `${itemHrid}=>${targetItemHrid}`;
    }

    function getFixedSourceDecomposeRelationToTarget(itemHrid, targetItemHrid, sourceItemHrid, stack = new Set(), otherTargetItemHrid = "") {
        if (!itemHrid || !targetItemHrid || !sourceItemHrid) {
            return null;
        }
        const decomposeAction = state.actionDetailMap?.["/actions/alchemy/decompose"];
        const sourceItemDetail = state.itemDetailMap?.[sourceItemHrid];
        const match = (sourceItemDetail?.alchemyDetail?.decomposeItems || []).find((entry) => entry.itemHrid === itemHrid);
        if (!decomposeAction || !sourceItemDetail || !match) {
            return null;
        }

        const actionSummary = getActionSummary(decomposeAction);
        const bulkMultiplier = Math.max(1, Number(sourceItemDetail?.alchemyDetail?.bulkMultiplier || 1));
        const outputCount = Number(match.count || 0) * bulkMultiplier;
        if (!Number.isFinite(outputCount) || outputCount <= 0) {
            return null;
        }

        const successChance = getAlchemyDecomposeSuccessChance(sourceItemHrid, actionSummary);
        const efficiencyFraction = getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, actionSummary);
        const efficiencyMultiplier = 1 + efficiencyFraction;
        const expectedOutputCount = outputCount * successChance * efficiencyMultiplier;
        if (!Number.isFinite(expectedOutputCount) || expectedOutputCount <= 0) {
            return null;
        }

        const sourceStack = new Set(stack);
        if (itemDependsOnCurrentRecipe(sourceItemHrid, itemHrid)) {
            sourceStack.add(itemHrid);
        }
        const sourceRelation = getItemSecondsLinearRelationToTarget(sourceItemHrid, targetItemHrid, sourceStack, otherTargetItemHrid);
        if (!sourceRelation ||
            !Number.isFinite(sourceRelation.baseSeconds) ||
            sourceRelation.baseSeconds < 0 ||
            !Number.isFinite(sourceRelation.targetSecondsCoefficient) ||
            sourceRelation.targetSecondsCoefficient < 0) {
            return null;
        }

        const teaPerAction = Number(actionSummary.seconds || 0) / Math.max(actionSummary.teaBuffs.durationSeconds || 300, 1);
        let teaSecondsTotal = 0;
        let teaTargetCoefficient = 0;
        let teaOtherTargetCoefficient = 0;
        for (const teaItemHrid of actionSummary.teaBuffs.activeTeas || []) {
            if (itemDependsOnCurrentRecipe(teaItemHrid, itemHrid)) continue;
            const teaStack = new Set(stack);
            teaStack.add(itemHrid);
            if (itemDependsOnCurrentRecipe(teaItemHrid, targetItemHrid) ||
                (otherTargetItemHrid && itemDependsOnCurrentRecipe(teaItemHrid, otherTargetItemHrid))) {
                if (!otherTargetItemHrid) continue;
                const relation = getItemSecondsLinearRelationToTarget(teaItemHrid, targetItemHrid, teaStack, otherTargetItemHrid);
                if (!relation) return null;
                teaSecondsTotal += teaPerAction * relation.baseSeconds;
                teaTargetCoefficient += teaPerAction * relation.targetSecondsCoefficient;
                teaOtherTargetCoefficient += teaPerAction * (relation.otherTargetSecondsCoefficient || 0);
                continue;
            }
            const teaSeconds = calculateItemSeconds(teaItemHrid, teaStack);
            if (teaSeconds == null || !Number.isFinite(teaSeconds) || teaSeconds < 0) {
                if (isRecursiveDependencyFailureReason(getDependencyFailureReason(teaItemHrid))) {
                    continue;
                }
                return null;
            }
            teaSecondsTotal += teaPerAction * teaSeconds;
        }

        const relation = {
            baseSeconds: (
                Number(actionSummary.seconds || 0) +
                teaSecondsTotal +
                Number(sourceRelation.baseSeconds || 0) * bulkMultiplier * efficiencyMultiplier
            ) / expectedOutputCount,
            targetSecondsCoefficient: (
                sourceRelation.targetSecondsCoefficient * bulkMultiplier * efficiencyMultiplier + teaTargetCoefficient
            ) / expectedOutputCount,
        };
        if (otherTargetItemHrid) {
            relation.otherTargetSecondsCoefficient = (
                (sourceRelation.otherTargetSecondsCoefficient || 0) * bulkMultiplier * efficiencyMultiplier + teaOtherTargetCoefficient
            ) / expectedOutputCount;
        }
        return relation;
    }

    function getItemSecondsLinearRelationToTarget(itemHrid, targetItemHrid, stack = new Set(), otherTargetItemHrid = "") {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(null, () => getItemSecondsLinearRelationToTarget(itemHrid, targetItemHrid, stack, otherTargetItemHrid));
        }
        if (!itemHrid || !targetItemHrid) {
            return null;
        }
        if (itemHrid === targetItemHrid) {
            return {
                baseSeconds: 0,
                targetSecondsCoefficient: 1,
            };
        }
        if (itemHrid === otherTargetItemHrid) {
            return { baseSeconds: 0, targetSecondsCoefficient: 0, otherTargetSecondsCoefficient: 1 };
        }
        const dependsOnTarget = (hrid) => itemDependsOnCurrentRecipe(hrid, targetItemHrid) ||
            (otherTargetItemHrid && itemDependsOnCurrentRecipe(hrid, otherTargetItemHrid));
        const primaryKey = getItemTargetRelationCacheKey(itemHrid, targetItemHrid);
        const cacheKey = otherTargetItemHrid ? `${primaryKey}=>${otherTargetItemHrid}` : primaryKey;
        if (state.itemTargetRelationCache.has(cacheKey)) {
            return state.itemTargetRelationCache.get(cacheKey);
        }
        if (!dependsOnTarget(itemHrid)) {
            const directSeconds = calculateItemSeconds(itemHrid, stack);
            if (directSeconds == null || !Number.isFinite(directSeconds) || directSeconds < 0) {
                state.itemTargetRelationCache.set(cacheKey, null);
                return null;
            }
            const directRelation = {
                baseSeconds: directSeconds,
                targetSecondsCoefficient: 0,
            };
            state.itemTargetRelationCache.set(cacheKey, directRelation);
            return directRelation;
        }
        if (stack.has(itemHrid)) {
            state.itemTargetRelationCache.set(cacheKey, null);
            return null;
        }
        if (getGeneralShopPurchaseInfo(itemHrid)) {
            const shopRelation = {
                baseSeconds: 0,
                targetSecondsCoefficient: 0,
            };
            state.itemTargetRelationCache.set(cacheKey, shopRelation);
            return shopRelation;
        }
        const dungeonMaterialPlan = getDungeonMaterialPlan(itemHrid);
        if (dungeonMaterialPlan) {
            const dungeonRelation = {
                baseSeconds: dungeonMaterialPlan.secondsPerItem,
                targetSecondsCoefficient: 0,
            };
            state.itemTargetRelationCache.set(cacheKey, dungeonRelation);
            return dungeonRelation;
        }
        if (FIXED_DECOMPOSE_SOURCE_RULES[itemHrid]) {
            const fixedDecomposeRelation = getFixedSourceDecomposeRelationToTarget(
                itemHrid,
                targetItemHrid,
                FIXED_DECOMPOSE_SOURCE_RULES[itemHrid],
                stack,
                otherTargetItemHrid
            );
            state.itemTargetRelationCache.set(cacheKey, fixedDecomposeRelation);
            return fixedDecomposeRelation;
        }
        const essenceRule = ESSENCE_DECOMPOSE_RULES[itemHrid];
        if (essenceRule?.type === "fixed_source") {
            const fixedEssenceRelation = getFixedSourceDecomposeRelationToTarget(
                itemHrid,
                targetItemHrid,
                getConfiguredEssenceDecomposeSourceItemHrid(itemHrid),
                stack,
                otherTargetItemHrid
            );
            state.itemTargetRelationCache.set(cacheKey, fixedEssenceRelation);
            return fixedEssenceRelation;
        }
        if (isTimeCalculatorSupportedItem(itemHrid) ||
            FIXED_TRANSMUTE_SOURCE_RULES[itemHrid] ||
            FIXED_ATTACHED_RARE_TOOLTIP_SOURCE_RULES[itemHrid] ||
            ESSENCE_DECOMPOSE_RULES[itemHrid]) {
            state.itemTargetRelationCache.set(cacheKey, null);
            return null;
        }

        const action = findActionForItem(itemHrid);
        if (!action) {
            const emptyRelation = {
                baseSeconds: 0,
                targetSecondsCoefficient: 0,
            };
            state.itemTargetRelationCache.set(cacheKey, emptyRelation);
            return emptyRelation;
        }

        const summary = getActionSummary(action);
        const outputCount = getEffectiveOutputCountPerAction(action, itemHrid, summary);
        if (!outputCount || !Number.isFinite(outputCount)) {
            state.itemTargetRelationCache.set(cacheKey, null);
            return null;
        }

        stack.add(itemHrid);
        try {
            let baseSecondsPerAction = Number(summary.seconds || 0);
            let targetSecondsCoefficientPerAction = 0;
            let otherTargetSecondsCoefficientPerAction = 0;

            for (const input of getAdjustedInputs(action, summary)) {
                let inputRelation = null;
                if (input.itemHrid === targetItemHrid) {
                    inputRelation = {
                        baseSeconds: 0,
                        targetSecondsCoefficient: 1,
                    };
                } else if (dependsOnTarget(input.itemHrid)) {
                    inputRelation = getItemSecondsLinearRelationToTarget(input.itemHrid, targetItemHrid, stack, otherTargetItemHrid);
                } else {
                    const inputSeconds = getRecipeInputSeconds(itemHrid, input.itemHrid, stack);
                    if (inputSeconds != null && Number.isFinite(inputSeconds) && inputSeconds >= 0) {
                        inputRelation = {
                            baseSeconds: inputSeconds,
                            targetSecondsCoefficient: 0,
                        };
                    }
                }
                if (!inputRelation) {
                    state.itemTargetRelationCache.set(cacheKey, null);
                    return null;
                }
                baseSecondsPerAction += Number(input.count || 0) * Number(inputRelation.baseSeconds || 0);
                targetSecondsCoefficientPerAction +=
                    Number(input.count || 0) * Number(inputRelation.targetSecondsCoefficient || 0);
                otherTargetSecondsCoefficientPerAction +=
                    Number(input.count || 0) * Number(inputRelation.otherTargetSecondsCoefficient || 0);
            }

            const teaPerAction = Number(summary.seconds || 0) / Math.max(summary.teaBuffs.durationSeconds || 300, 1);
            let selfTeaCoefficient = 0;
            for (const teaItemHrid of summary.teaBuffs.activeTeas || []) {
                if (teaItemHrid === itemHrid) {
                    selfTeaCoefficient += teaPerAction;
                    continue;
                }
                if (itemDependsOnCurrentRecipe(teaItemHrid, itemHrid)) continue;
                if (dependsOnTarget(teaItemHrid)) {
                    if (!otherTargetItemHrid) continue;
                    const relation = getItemSecondsLinearRelationToTarget(teaItemHrid, targetItemHrid, stack, otherTargetItemHrid);
                    if (!relation) return null;
                    baseSecondsPerAction += teaPerAction * relation.baseSeconds;
                    targetSecondsCoefficientPerAction += teaPerAction * relation.targetSecondsCoefficient;
                    otherTargetSecondsCoefficientPerAction += teaPerAction * (relation.otherTargetSecondsCoefficient || 0);
                    continue;
                }
                const teaSeconds = calculateItemSeconds(teaItemHrid, stack);
                if (teaSeconds == null || !Number.isFinite(teaSeconds) || teaSeconds < 0) {
                    if (isRecursiveDependencyFailureReason(getDependencyFailureReason(teaItemHrid))) {
                        continue;
                    }
                    state.itemTargetRelationCache.set(cacheKey, null);
                    return null;
                }
                baseSecondsPerAction += teaPerAction * teaSeconds;
            }

            const denominator = outputCount - selfTeaCoefficient;
            if (!Number.isFinite(denominator) || denominator <= 0) {
                state.itemTargetRelationCache.set(cacheKey, null);
                return null;
            }

            const relation = {
                baseSeconds: baseSecondsPerAction / denominator,
                targetSecondsCoefficient: targetSecondsCoefficientPerAction / denominator,
            };
            if (otherTargetItemHrid) relation.otherTargetSecondsCoefficient = otherTargetSecondsCoefficientPerAction / denominator;
            state.itemTargetRelationCache.set(cacheKey, relation);
            return relation;
        } finally {
            stack.delete(itemHrid);
        }
    }

    function getDependentTeaTimeRelation(teaItemHrid, itemHrid, stack) {
        const relation = getItemSecondsLinearRelationToTarget(teaItemHrid, itemHrid, stack);
        return relation && Number.isFinite(relation.baseSeconds) && relation.baseSeconds >= 0 &&
            Number.isFinite(relation.targetSecondsCoefficient) && relation.targetSecondsCoefficient >= 0
            ? relation : null;
    }

    function getProcessingPairCosts(itemHrid, action, summary, rawHrid, processedHrid, stack) {
        const getRelation = (hrid) => getItemSecondsLinearRelationToTarget(hrid, rawHrid, stack, processedHrid);
        const inputs = getAdjustedInputs(action, summary).map((input) => ({ ...input, relation: getRelation(input.itemHrid) }));
        const teaPerAction = summary.seconds / Math.max(summary.teaBuffs.durationSeconds || 300, 1);
        const activeTeas = summary.teaBuffs.activeTeas;
        const selfTeaCoefficient = activeTeas.filter((tea) => tea === itemHrid).length * teaPerAction;
        const teas = activeTeas.filter((tea) => tea !== itemHrid).map((tea) =>
            ({ itemHrid: tea, count: teaPerAction, relation: getRelation(tea) }));

        const total = [summary.seconds, 0, 0];
        for (const { count, relation } of [...inputs, ...teas]) {
            if (!relation) return null;
            total[0] += count * relation.baseSeconds;
            total[1] += count * relation.targetSecondsCoefficient;
            total[2] += count * (relation.otherTargetSecondsCoefficient || 0);
        }
        return { total, inputs, teas, selfTeaCoefficient };
    }

    function calculateProcessingPair(itemHrid, action, stack) {
        const rawHrid = PROCESSING_SOURCE_ITEM_MAP.get(itemHrid) || itemHrid;
        const processedHrid = PROCESSABLE_ITEM_MAP.get(rawHrid);
        if (!processedHrid || SPECIAL_GATHERING_BYPRODUCTS[rawHrid] ||
            FIXED_DECOMPOSE_SOURCE_RULES[processedHrid] || FIXED_TRANSMUTE_SOURCE_RULES[processedHrid] ||
            FIXED_ATTACHED_RARE_TOOLTIP_SOURCE_RULES[processedHrid] || getGeneralShopPurchaseInfo(processedHrid)) return null;
        const otherHrid = itemHrid === rawHrid ? processedHrid : rawHrid;
        if (stack.has(otherHrid) || state.activeItemSolveSet.has(otherHrid) || state.itemTimeCache.has(otherHrid) ||
            state.assumedMaterialSeconds?.has(otherHrid)) return null;

        const rawAction = itemHrid === rawHrid ? action : findActionForItem(rawHrid);
        const processedAction = itemHrid === processedHrid ? action : findActionForItem(processedHrid);
        if (!rawAction || isProductionAction(rawAction) || !processedAction || !isProductionAction(processedAction) ||
            !processedAction.inputItems?.some((entry) => entry.itemHrid === rawHrid)) return null;
        const rawSummary = getActionSummary(rawAction);
        if (!(rawSummary.processingFraction > 0)) return null;
        const processing = getProcessingProductDetail(rawAction, rawHrid, rawSummary);
        if (!processing) return null;

        const processedSummary = getActionSummary(processedAction);
        const rawOutput = getEffectiveOutputCountPerAction(rawAction, rawHrid, rawSummary);
        const processedOutput = getDirectDisplayOutputCountPerAction(processedAction, processedHrid, processedSummary) *
            (1 + processedSummary.efficiencyFraction);
        const byproductCount = processing.expectedCount * (1 + rawSummary.efficiencyFraction);
        const pairStack = new Set([...stack, rawHrid, processedHrid]);
        const rawCosts = getProcessingPairCosts(rawHrid, rawAction, rawSummary, rawHrid, processedHrid, pairStack);
        const processedCosts = getProcessingPairCosts(processedHrid, processedAction, processedSummary, rawHrid, processedHrid, pairStack);
        if (!rawCosts || !processedCosts || !(rawOutput > rawCosts.selfTeaCoefficient) ||
            !(processedOutput > processedCosts.selfTeaCoefficient)) return null;

        // Gathering pays for both outputs. Crafting pays for its standalone output
        // using the net cost of the raw ingredient. Tea costs can depend on either.
        const [rawBase, rawUsesRaw, rawUsesProcessed] = rawCosts.total;
        const [processedBase, processedUsesRaw, processedUsesProcessed] = processedCosts.total;
        const prices = solveLinearSystem([
            [rawOutput - rawCosts.selfTeaCoefficient - rawUsesRaw, byproductCount - rawUsesProcessed],
            [-processedUsesRaw, processedOutput - processedCosts.selfTeaCoefficient - processedUsesProcessed],
        ], [rawBase, processedBase]);
        if (!prices || prices.some((price) => !Number.isFinite(price) || price < 0)) return null;
        const [rawSeconds, processedSeconds] = prices;
        const offsetSeconds = byproductCount * processedSeconds;
        const priceEntry = ({ relation, ...entry }) => {
            const secondsPerItem = relation.baseSeconds + relation.targetSecondsCoefficient * rawSeconds +
                (relation.otherTargetSecondsCoefficient || 0) * processedSeconds;
            return { ...entry, secondsPerItem, totalSeconds: entry.count * secondsPerItem };
        };
        for (const [hrid, costs] of [[rawHrid, rawCosts], [processedHrid, processedCosts]]) {
            const inputs = costs.inputs.map(priceEntry);
            for (const input of inputs) {
                if (input.itemHrid === rawHrid) input.includesProcessingCredit = true;
            }
            const teas = costs.teas.map(priceEntry);
            state.processingPairCostsCache.set(hrid, {
                inputs, teas, selfTeaCoefficient: costs.selfTeaCoefficient,
                inputSecondsTotal: inputs.reduce((sum, input) => sum + input.totalSeconds, 0),
                teaSecondsTotal: teas.reduce((sum, tea) => sum + tea.totalSeconds, 0),
            });
            state.itemFailureReasonCache.delete(hrid);
        }
        state.itemTimeCache.set(rawHrid, rawSeconds);
        state.itemTimeCache.set(processedHrid, processedSeconds);
        state.itemTimeCache.set(`gross-gathering:${rawHrid}`, rawSeconds + offsetSeconds / (rawOutput - rawCosts.selfTeaCoefficient));
        state.processingOffsetsCache.set(rawHrid, [{
            itemHrid: processedHrid, count: byproductCount, unitSeconds: processedSeconds, totalSeconds: offsetSeconds,
        }]);
        return itemHrid === rawHrid ? rawSeconds : processedSeconds;
    }

    function calculateItemSeconds(itemHrid, stack = new Set(), grossGathering = false) {
        const grossKey = `gross-gathering:${itemHrid}`;
        if (!state.calculationScopeDepth && itemHrid) {
            const cacheKey = stack.size ? null : grossGathering ? grossKey : `item:${itemHrid}`;
            return runCalculationRequest(cacheKey, () => calculateItemSeconds(itemHrid, stack, grossGathering), itemHrid);
        }
        if (!itemHrid) {
            return null;
        }
        if (isTraineeCharm(itemHrid)) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "实习护符耗时无法计算" : "Trainee charm time unavailable");
            return null;
        }
        if (state.assumedMaterialSeconds?.has(itemHrid)) {
            return state.assumedMaterialSeconds.get(itemHrid);
        }
        if (MIRROR_TIME_SOURCE_ITEM_HRIDS.has(itemHrid)) {
            const mirrorInfo = getLabyrinthRefinementTimeInfo();
            const mirrorSeconds = itemHrid === "/items/labyrinth_refinement_chest" ? mirrorInfo?.refinementChestSeconds
                : mirrorInfo?.shardSeconds;
            if (Number.isFinite(mirrorSeconds) && mirrorSeconds > 0) {
                state.itemFailureReasonCache.delete(itemHrid);
                return mirrorSeconds;
            }
            state.itemFailureReasonCache.set(itemHrid, isZh
                ? "请在时间计算设置中填写迷宫耗时和到达层数（至少第 7 层）"
                : "Set the Labyrinth duration and reached floor (at least floor 7) in time calculator settings");
            return null;
        }
        if (grossGathering && state.itemTimeCache.has(grossKey)) return state.itemTimeCache.get(grossKey);
        if (!grossGathering && state.itemTimeCache.has(itemHrid)) {
            return state.itemTimeCache.get(itemHrid);
        }
        if (ZERO_TIME_COMBAT_ESSENCE_HRIDS.has(itemHrid)) {
            state.itemFailureReasonCache.delete(itemHrid);
            state.itemTimeCache.set(itemHrid, 0);
            return 0;
        }
        if (stack.size === 0 && isMissingDerivedRuntimeState()) {
            ensureRuntimeStateFresh();
        }
        if (stack.size > 64) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "递归层级过深，已截断" : "Truncated: recursion depth exceeded");
            return null;
        }
        if (stack.has(itemHrid)) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "递归依赖环，已截断" : "Truncated: recursive dependency cycle");
            return null;
        }
        if (state.activeItemSolveSet.has(itemHrid)) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "递归依赖环，已截断" : "Truncated: recursive dependency cycle");
            return null;
        }

        state.activeItemSolveSet.add(itemHrid);
        state.cyclicSolveDepth += 1;
        try {
            if (CRATE_MIRROR_SOURCE_HRIDS.has(itemHrid)) {
                const plan = getCrateMirrorPlan(itemHrid, stack);
                if (!plan) return null;
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, plan.unitSeconds);
                return plan.unitSeconds;
            }
            if (itemHrid === STAR_FRAGMENT_HRID) {
                const plan = getStarFragmentTimePlan();
                if (!plan) return null;
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, plan.unitSeconds);
                return plan.unitSeconds;
            }
            if (itemHrid === PROTECTION_SHARD_HRID) {
                const plan = getProtectionShardTimePlan(stack);
                if (!plan) return null;
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, plan.unitSeconds);
                return plan.unitSeconds;
            }
            if (itemHrid === SUNSTONE_HRID || SUNSTONE_EQUIVALENT_GEM_HRIDS.has(itemHrid)) {
                const plan = getGemTransmuteTimePlan(itemHrid);
                if (!plan) return null;
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, plan.unitSeconds);
                return plan.unitSeconds;
            }
            if (TASK_SHOP_VALUE_ITEM_HRIDS.has(itemHrid)) {
                const plan = getTaskShopTimePlan(itemHrid, stack);
                if (!plan) return null;
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, plan.unitSeconds);
                return plan.unitSeconds;
            }
            if (LOOT_CONTAINER_HRIDS.has(itemHrid) || itemHrid === LABYRINTH_TOKEN_HRID) {
                const plan = itemHrid === LABYRINTH_TOKEN_HRID
                    ? getLabyrinthTokenTimePlan()
                    : getLootContainerTimePlan(itemHrid, stack);
                if (!plan) return null;
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, plan.unitSeconds);
                return plan.unitSeconds;
            }
            const timeCalculatorEntry = getConfiguredTimeCalculatorEntry(itemHrid);
            if (timeCalculatorEntry) {
                const summary = getTimeCalculatorEntrySummary(timeCalculatorEntry);
                if (summary.failureReason) {
                    state.itemFailureReasonCache.set(itemHrid, summary.failureReason);
                    return null;
                }
                const result = Number.isFinite(summary.secondsPerChest) && summary.secondsPerChest > 0 ? summary.secondsPerChest : 0;
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, result);
                return result;
            }

            if (isTimeCalculatorSupportedItem(itemHrid)) {
                const reason = getMissingConfiguredTimeReason(itemHrid);
                state.itemFailureReasonCache.set(itemHrid, reason);
                return null;
            }

            const shopPurchaseTimeInfo = getGeneralShopPurchaseTimeInfo(itemHrid);
            if (shopPurchaseTimeInfo) {
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, shopPurchaseTimeInfo.totalSeconds);
                return shopPurchaseTimeInfo.totalSeconds;
            }

            if (getGeneralShopPurchaseInfo(itemHrid)) {
                state.itemFailureReasonCache.set(itemHrid, isZh ? "\u91d1\u5e01\u65f6\u95f4\u4e0d\u53ef\u7528" : "Coin time unavailable");
                return null;
            }

            const dungeonMaterialPlan = getDungeonMaterialPlan(itemHrid);
            if (dungeonMaterialPlan) {
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, dungeonMaterialPlan.secondsPerItem);
                return dungeonMaterialPlan.secondsPerItem;
            }
            if (getDungeonTimeCatalog().materials.has(itemHrid) && state.itemFailureReasonCache.has(itemHrid)) {
                return null;
            }

            const fixedDecomposePlan = getFixedDecomposePlan(itemHrid, stack);
            if (fixedDecomposePlan) {
                state.itemTimeCache.set(itemHrid, fixedDecomposePlan.totalSeconds);
                return fixedDecomposePlan.totalSeconds;
            }
            if (FIXED_DECOMPOSE_SOURCE_RULES[itemHrid] && state.itemFailureReasonCache.has(itemHrid)) {
                return null;
            }

            const fixedTransmutePlan = getFixedTransmutePlan(itemHrid, stack);
            if (fixedTransmutePlan) {
                state.itemTimeCache.set(itemHrid, fixedTransmutePlan.totalSeconds);
                return fixedTransmutePlan.totalSeconds;
            }
            if (FIXED_TRANSMUTE_SOURCE_RULES[itemHrid] && state.itemFailureReasonCache.has(itemHrid)) {
                return null;
            }

            const fixedAttachedRareTooltipPlan = getFixedAttachedRareTooltipPlan(itemHrid, stack);
            if (fixedAttachedRareTooltipPlan) {
                state.itemTimeCache.set(itemHrid, fixedAttachedRareTooltipPlan.totalSeconds);
                return fixedAttachedRareTooltipPlan.totalSeconds;
            }
            if (FIXED_ATTACHED_RARE_TOOLTIP_SOURCE_RULES[itemHrid] && state.itemFailureReasonCache.has(itemHrid)) {
                return null;
            }

            const essencePlan = getEssenceDecomposePlan(itemHrid, stack);
            if (essencePlan) {
                state.itemTimeCache.set(itemHrid, essencePlan.totalSeconds);
                return essencePlan.totalSeconds;
            }
            if (ESSENCE_DECOMPOSE_RULES[itemHrid] && state.itemFailureReasonCache.has(itemHrid)) {
                return null;
            }

            const action = findActionForItem(itemHrid);
            if (!action) {
                const dungeonItems = getDungeonTimeCatalog().relatedItems;
                if (dungeonItems.has(itemHrid) && state.itemFailureReasonCache.has(itemHrid)) {
                    return null;
                }
                if (dungeonItems.has(itemHrid)) {
                    state.itemFailureReasonCache.set(
                        itemHrid,
                        isZh ? "地牢成品暂不参与时间计算" : "Dungeon equipment is not timed yet"
                    );
                    return null;
                }
                const transmutePlan = getCombatMaterialTransmuteTimePlan(itemHrid);
                if (transmutePlan) {
                    state.itemTimeCache.set(itemHrid, transmutePlan.unitSeconds);
                    return transmutePlan.unitSeconds;
                }
                state.itemFailureReasonCache.delete(itemHrid);
                state.itemTimeCache.set(itemHrid, 0);
                return 0;
            }

            if (!grossGathering) {
                const pairedSeconds = calculateProcessingPair(itemHrid, action, stack);
                if (pairedSeconds != null) return pairedSeconds;
            }
            const summary = getActionSummary(action);
            const canOffsetProcessing = (PROCESSABLE_ITEM_MAP.has(itemHrid) || SPECIAL_GATHERING_BYPRODUCTS[itemHrid])
                && !isProductionAction(action);
            stack.add(itemHrid);
            const actionSeconds = summary.seconds;
            const outputCount = getEffectiveOutputCountPerAction(action, itemHrid, summary);
            if (!outputCount || !Number.isFinite(outputCount)) {
                stack.delete(itemHrid);
                state.itemFailureReasonCache.set(itemHrid, isZh ? "产出无效，已截断" : "Truncated: invalid output");
                return null;
            }

            let totalSecondsPerAction = actionSeconds;
            for (const input of getAdjustedInputs(action, summary)) {
                const inputSeconds = getRecipeInputSeconds(itemHrid, input.itemHrid, stack);
                if (inputSeconds == null) {
                    stack.delete(itemHrid);
                    state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(input.itemHrid));
                    return null;
                }
                totalSecondsPerAction += input.count * inputSeconds;
            }

            const teaPerAction = actionSeconds / Math.max(summary.teaBuffs.durationSeconds || 300, 1);
            let selfTeaCoefficient = 0;
            let dependentTeaCoefficient = 0;
            for (const teaItemHrid of summary.teaBuffs.activeTeas) {
                if (teaItemHrid === itemHrid) {
                    selfTeaCoefficient += teaPerAction;
                    continue;
                }
                if (itemDependsOnCurrentRecipe(teaItemHrid, itemHrid)) {
                    const relation = getDependentTeaTimeRelation(teaItemHrid, itemHrid, stack);
                    if (relation) {
                        totalSecondsPerAction += teaPerAction * relation.baseSeconds;
                        dependentTeaCoefficient += teaPerAction * relation.targetSecondsCoefficient;
                    }
                    continue;
                }
                const teaSeconds = calculateItemSeconds(teaItemHrid, stack);
                if (teaSeconds == null) {
                    if (isRecursiveDependencyFailureReason(getDependencyFailureReason(teaItemHrid))) {
                        continue;
                    }
                    stack.delete(itemHrid);
                    state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(teaItemHrid));
                    return null;
                }
                totalSecondsPerAction += teaPerAction * teaSeconds;
            }

            // A dependent tea costs baseSeconds + coefficient × the price of this item.
            // Move the unknown part to the output side before solving the unit price.
            const denominator = outputCount - selfTeaCoefficient - dependentTeaCoefficient;
            let result = denominator > 0 ? totalSecondsPerAction / denominator : null;
            if (result != null && canOffsetProcessing) {
                state.itemTimeCache.set(grossKey, result);
                if (!grossGathering) {
                    const offsets = getProcessingOutputOffsets(itemHrid, action, summary, (outputItemHrid) =>
                        calculateItemSeconds(outputItemHrid, stack));
                    state.processingOffsetsCache.set(itemHrid, offsets);
                    const offsetSeconds = offsets.reduce((sum, offset) => sum + offset.totalSeconds, 0);
                    result = Math.max(0, totalSecondsPerAction - offsetSeconds) / denominator;
                }
            }
            stack.delete(itemHrid);

            if (result != null) {
                state.itemFailureReasonCache.delete(itemHrid);
                if (!grossGathering || !canOffsetProcessing) state.itemTimeCache.set(itemHrid, result);
            } else {
                state.itemFailureReasonCache.set(itemHrid, isZh ? "分母无效，已截断" : "Truncated: invalid denominator");
            }
            return result;
        } finally {
            state.activeItemSolveSet.delete(itemHrid);
            state.cyclicSolveDepth = Math.max(0, state.cyclicSolveDepth - 1);
            if (state.cyclicSolveDepth === 0) {
                state.activeItemSolveSet.clear();
            }
        }
    }

    function formatSignedPercent(value, digits = 1) {
        const prefix = value > 0 ? "+" : "";
        return `${prefix}${value.toFixed(digits)}%`;
    }

    function formatPercent(value, digits = 1) {
        return `${Number(value).toFixed(digits)}%`;
    }

    function formatNumber(value) {
        return Number(value).toFixed(2);
    }

    function formatQuantityValue(value) {
        const numeric = Number(value || 0);
        if (!Number.isFinite(numeric)) return "0";
        try {
            return new Intl.NumberFormat(isZh ? "zh-CN" : "en-US", { maximumFractionDigits: 3 }).format(numeric);
        } catch (_error) {
            return formatPreciseNumber(numeric);
        }
    }

    function formatPreciseNumber(value) {
        const numeric = Number(value || 0);
        if (!Number.isFinite(numeric)) {
            return "0";
        }
        const abs = Math.abs(numeric);
        let text = "0";
        if (abs === 0) {
            text = "0";
        } else if (abs >= 100) {
            text = numeric.toFixed(2);
        } else if (abs >= 1) {
            text = numeric.toFixed(3);
        } else if (abs >= 0.01) {
            text = numeric.toFixed(4);
        } else if (abs >= 0.0001) {
            text = numeric.toFixed(6);
        } else {
            text = numeric.toExponential(3);
        }
        return text
            .replace(/(\.\d*?[1-9])0+$/u, "$1")
            .replace(/\.0+$/u, "");
    }

    function formatAttachedRareNumber(value) {
        const numeric = Number(value || 0);
        if (!Number.isFinite(numeric) || numeric === 0) {
            return "0";
        }
        if (Math.abs(numeric) < 0.001) {
            return numeric
                .toFixed(9)
                .replace(/(\.\d*?[1-9])0+$/u, "$1")
                .replace(/\.0+$/u, "");
        }
        return formatPreciseNumber(numeric);
    }

    function parseNonNegativeDecimal(value) {
        const raw = String(value ?? "").trim();
        let normalized = raw;
        if (raw.includes(",") && raw.includes(".")) {
            normalized = raw.replace(/,/g, "");
        } else if (raw.includes(",")) {
            normalized = raw.replace(/,/g, ".");
        }
        const parsed = Number(normalized || 0);
        return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
    }

    function getExpectedDropCount(drop) {
        if (!drop) {
            return 0;
        }
        const minCount = Number(drop.minCount || 0);
        const maxCount = Number(drop.maxCount || 0);
        const dropRate = Number(drop.dropRate || 0);
        return Math.max(0, ((minCount + maxCount) / 2) * dropRate);
    }

    function getProtectionMirrorCraftInfo() {
        const mirrorHrid = "/items/mirror_of_protection";
        const shardHrid = PROTECTION_SHARD_HRID;
        const recipe = state.actionDetailMap?.["/actions/crafting/mirror_of_protection"];
        if (!recipe) return null;
        const summary = getActionSummary(recipe);
        const shardsPerCraft = getAdjustedInputs(recipe, summary).find((input) => input.itemHrid === shardHrid)?.count;
        const mirrorsPerCraft = getEffectiveOutputCountPerAction(recipe, mirrorHrid, summary);
        if (!(shardsPerCraft > 0) || !(mirrorsPerCraft > 0)) return null;
        return { mirrorHrid, shardHrid, recipe, summary, shardsPerCraft, mirrorsPerCraft };
    }

    function getProtectionShardTimePlan(stack = new Set()) {
        const craft = getProtectionMirrorCraftInfo();
        if (!craft) {
            state.itemFailureReasonCache.set(PROTECTION_SHARD_HRID, isZh ? "缺少保护之镜制作配方数据" : "Missing Mirror of Protection recipe");
            return null;
        }
        const { mirrorHrid, shardHrid, recipe, summary, shardsPerCraft, mirrorsPerCraft } = craft;
        const mirrorSeconds = calculateItemSeconds(mirrorHrid, new Set([...stack, shardHrid]));
        if (!Number.isFinite(mirrorSeconds) || !(mirrorSeconds > 0)) {
            state.itemFailureReasonCache.set(shardHrid, getDependencyFailureReason(mirrorHrid));
            return null;
        }
        const costs = getPerActionCostBreakdown(shardHrid, recipe, summary, shardHrid);
        const craftSeconds = summary.seconds + costs.inputSecondsTotal + costs.teaSecondsTotal;
        const mirrorOutputSeconds = mirrorsPerCraft * mirrorSeconds;
        const unitSeconds = (mirrorOutputSeconds - craftSeconds) / shardsPerCraft;
        if (!Number.isFinite(unitSeconds) || !(unitSeconds > 0)) {
            state.itemFailureReasonCache.set(shardHrid, isZh ? "保护之镜的时间价值未超过合成成本" : "Mirror of Protection time value does not exceed its crafting cost");
            return null;
        }
        return { kind: "protection_shard", mirrorHrid, mirrorSeconds, mirrorsPerCraft, shardsPerCraft, craftSeconds, mirrorOutputSeconds, unitSeconds };
    }

    function getCrateMirrorYield(itemHrid) {
        const drops = state.cachedInitClientData?.openableLootDropMap?.[itemHrid];
        const craft = getProtectionMirrorCraftInfo();
        if (!Array.isArray(drops) || !craft) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "缺少工匠匣掉落或保护之镜配方数据" : "Missing Artisan Crate drops or Mirror of Protection recipe");
            return null;
        }
        const { mirrorHrid, shardHrid, summary, shardsPerCraft, mirrorsPerCraft } = craft;
        const expectedCount = (hrid) => drops.reduce((sum, drop) => sum + (drop.itemHrid === hrid ? getExpectedDropCount(drop) : 0), 0);
        const directMirrors = expectedCount(mirrorHrid);
        const shards = expectedCount(shardHrid);
        const shardsPerMirror = shardsPerCraft / mirrorsPerCraft;
        const mirrorEquivalents = directMirrors + shards / shardsPerMirror;
        return {
            kind: "artisan_crate", mirrorHrid, shardHrid, directMirrors, shards, shardsPerMirror,
            resourceSavingFraction: summary.teaBuffs.lessResourceFraction,
            mirrorEquivalents,
        };
    }

    function getCrateMirrorPlan(itemHrid, stack = new Set()) {
        const yields = getCrateMirrorYield(itemHrid);
        if (!yields) return null;
        const mirrorSeconds = calculateItemSeconds(yields.mirrorHrid, new Set([...stack, itemHrid]));
        if (!Number.isFinite(mirrorSeconds) || mirrorSeconds <= 0) {
            state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(yields.mirrorHrid));
            return null;
        }
        return { ...yields, mirrorSeconds, unitSeconds: yields.mirrorEquivalents * mirrorSeconds };
    }

    function getStarFragmentTimePlan() {
        const solution = getGemTransmuteSolution();
        if (solution?.starPlan) return solution.starPlan;
        if (solution?.failureReason) state.itemFailureReasonCache.set(STAR_FRAGMENT_HRID, solution.failureReason);
        return null;
    }

    function getGemTransmuteSolution() {
        if (state.computingGemTransmuteTimePlans) return null;
        // Scroll quotes isolate recursive item prices. The full gem solve starts
        // its own calculation with fresh prices and can be reused for the same buffs.
        const buffKey = state.temporaryActionBuffKey && !state.assumedMaterialSeconds &&
            state.timeCalculatorLoadedCharacterId === getCurrentCharacterId()
            ? JSON.stringify([state.temporaryActionBuffKey, state.gourmetScrollPermanent,
                state.newGatheringRareScrollCoverage, state.newGatheringTaskCoverage])
            : "";
        if (buffKey && state.gemTransmuteBuffCache.has(buffKey)) return state.gemTransmuteBuffCache.get(buffKey);
        const revision = state.calculationRevision;
        const solution = runCalculationRequest("gem-transmute-plans", () => {
            state.computingGemTransmuteTimePlans = true;
            try {
                return buildGemTransmuteTimePlans();
            } finally {
                state.computingGemTransmuteTimePlans = false;
            }
        });
        if (buffKey && solution?.values && state.calculationRevision === revision) {
            state.gemTransmuteBuffCache.set(buffKey, solution);
        }
        return solution;
    }

    function getGemTransmuteTimePlan(itemHrid) {
        const solution = getGemTransmuteSolution();
        if (!solution) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "递归依赖环，已截断" : "Truncated: recursive dependency cycle");
            return null;
        }
        const { plans, failureReason } = solution;
        const plan = plans?.get(itemHrid);
        if (!plan) {
            state.itemFailureReasonCache.set(itemHrid, failureReason ||
                (isZh ? "宝石转化无法折算为正时间价值" : "Gem transmutation has no positive time equivalent"));
        }
        return plan || null;
    }

    function buildGemTransmuteTimePlans() {
        const gemHrids = [...SUNSTONE_EQUIVALENT_GEM_HRIDS, SUNSTONE_HRID];
        const coupledMaterials = [...gemHrids, MIRROR_OF_PROTECTION_HRID, STAR_FRAGMENT_HRID, ENHANCING_ESSENCE_HRID];
        let assumedValues = coupledMaterials.map(() => 0);
        const previousLabyrinthCalculation = state.computingLabyrinthRefinementInfo;
        try {
            // Reprice dependencies such as Alchemy Tea with the latest gem values.
            // The linear solve below handles direct gem returns within each pass.
            for (let iteration = 0; iteration < 32; iteration += 1) {
                state.assumedMaterialSeconds = new Map(coupledMaterials.map((hrid, index) => [hrid, assumedValues[index]]));
                state.computingLabyrinthRefinementInfo = false;
                const result = useIsolatedCalculationCaches(() => solveGemTransmuteTimePlans(gemHrids));
                if (!result.values) return result;
                const nextValues = result.values.map((value) => Math.max(0, value));
                if (nextValues.every((value, index) => Math.abs(value - assumedValues[index]) <= 1e-9 * Math.max(1, value))) {
                    return result;
                }
                assumedValues = nextValues;
            }
        } finally {
            state.assumedMaterialSeconds = null;
            state.computingLabyrinthRefinementInfo = previousLabyrinthCalculation;
        }
        return { failureReason: isZh ? "宝石与配方成本未能收敛" : "Gem and recipe costs did not converge" };
    }

    function solveGemTransmuteTimePlans(gemHrids) {
        const action = state.actionDetailMap?.["/actions/alchemy/transmute"];
        const solarIndex = gemHrids.length - 1;
        const recipes = gemHrids.map((hrid) => state.itemDetailMap?.[hrid]?.alchemyDetail);
        const stoneHrid = "/items/philosophers_stone";
        if (!action || recipes.some((recipe) => !recipe?.transmuteDropTable?.length) ||
            !recipes[solarIndex].transmuteDropTable.some((drop) => drop.itemHrid === stoneHrid && getExpectedDropCount(drop) > 0)) {
            return { failureReason: isZh ? "缺少宝石转化配方数据" : "Missing gem transmutation recipe data" };
        }
        const rewardValues = new Map();
        const catalystHrid = "/items/catalyst_of_transmutation";
        for (const hrid of [stoneHrid, catalystHrid]) {
            const seconds = calculateItemSeconds(hrid);
            if (!Number.isFinite(seconds) || !(seconds > 0)) {
                return { failureReason: `${getSafePanelItemName(hrid)} · ${getDependencyFailureReason(hrid)}` };
            }
            rewardValues.set(hrid, seconds);
        }
        const summary = getActionSummary(action);
        const actionAndTeaSeconds = summary.seconds + getPerActionCostBreakdown(SUNSTONE_HRID, action, summary).teaSecondsTotal;
        const mirrorSource = getFixedTransmutePlan(MIRROR_OF_PROTECTION_HRID);
        const mirrorRecipe = state.itemDetailMap?.[MIRROR_OF_PROTECTION_HRID]?.alchemyDetail;
        if (!mirrorSource) return { failureReason: getDependencyFailureReason(MIRROR_OF_PROTECTION_HRID) };
        const mirrorIndex = gemHrids.length;
        const starIndex = mirrorIndex + 1;
        const mirrorSuccess = clamp01(getAlchemyTransmuteSuccessChance(MIRROR_OF_PROTECTION_HRID, summary) + getAlchemyTransmuteCatalystSuccessBonus(catalystHrid));
        const mirrorEfficiency = 1 + getAlchemyDecomposeEfficiencyFraction(MIRROR_OF_PROTECTION_HRID, summary);
        const mirrorDropCount = (hrid) => (mirrorRecipe?.transmuteDropTable || []).reduce(
            (sum, drop) => sum + (drop.itemHrid === hrid ? mirrorSuccess * mirrorEfficiency * getExpectedDropCount(drop) : 0), 0);
        const mirrorInput = Number(mirrorRecipe?.bulkMultiplier || 1) * mirrorEfficiency;
        const fragments = mirrorDropCount(STAR_FRAGMENT_HRID);
        if (!(fragments > 0) || !Number.isFinite(fragments)) {
            return { failureReason: isZh ? "缺少保护之镜转化星光碎片的期望产出" : "Missing expected Star Fragment yield from mirror transmutation" };
        }
        const mirrorActionSeconds = summary.seconds;
        const mirrorTeaSeconds = getPerActionCostBreakdown(MIRROR_OF_PROTECTION_HRID, action, summary).teaSecondsTotal;
        const mirrorCatalystSeconds = mirrorSuccess * mirrorEfficiency * rewardValues.get(catalystHrid) * (1 - summary.conservationFraction);
        const mirrorOverhead = mirrorActionSeconds + mirrorTeaSeconds + mirrorCatalystSeconds;
        const matrix = [];
        const constants = [];
        const routes = recipes.map((recipe, index) => {
            const itemHrid = gemHrids[index];
            const catalyst = index === solarIndex ? catalystHrid : "";
            const success = clamp01(getAlchemyTransmuteSuccessChance(itemHrid, summary) + getAlchemyTransmuteCatalystSuccessBonus(catalyst));
            const efficiency = 1 + getAlchemyDecomposeEfficiencyFraction(itemHrid, summary);
            const bulk = Number(recipe.bulkMultiplier || 1);
            const countOnSuccess = (hrid) => recipe.transmuteDropTable.reduce(
                (sum, drop) => sum + (drop.itemHrid === hrid ? getExpectedDropCount(drop) : 0), 0
            );
            const returnedGems = gemHrids.map((hrid) => success * countOnSuccess(hrid));
            const actionSeconds = actionAndTeaSeconds / efficiency;
            const catalystSeconds = (rewardValues.get(catalyst) || 0) * (1 - summary.conservationFraction);
            const stoneCount = success * countOnSuccess(stoneHrid);
            const starCount = success * countOnSuccess(STAR_FRAGMENT_HRID);
            // Per batch: source value = direct rewards + value of gems to recycle - action and tea cost.
            matrix.push([...returnedGems.map((count, column) => (column === index ? bulk : 0) - count), 0, -starCount]);
            constants.push(stoneCount * rewardValues.get(stoneHrid) - actionSeconds - success * catalystSeconds);
            return { success, stoneCount, starCount, returnedGems, actionSeconds, catalystHrid: catalyst, catalystSeconds };
        });
        // Crushed stone produces both mirrors and fragments. Mirror transmutation
        // returns mirrors, gems and stone as well as fragments; solve both balances together.
        matrix.push([...gemHrids.map(() => 0), mirrorSource.expectedOutputCount, mirrorSource.expectedStarFragments]);
        constants.push(mirrorSource.netSeconds);
        matrix.push([...gemHrids.map(mirrorDropCount), mirrorDropCount(MIRROR_OF_PROTECTION_HRID) - mirrorInput, fragments]);
        constants.push(mirrorOverhead - mirrorDropCount(stoneHrid) * rewardValues.get(stoneHrid));
        const values = solveLinearSystem(matrix, constants);
        if (!values?.every(Number.isFinite) || !(values[mirrorIndex] > 0) || !(values[starIndex] > 0)) {
            return { failureReason: isZh ? "镜子、星光碎片与宝石的转化无法联合求得正时间价值" : "Mirror, Star Fragment and gem equations have no positive joint valuation" };
        }
        const sunstoneSeconds = values[solarIndex];
        const mirrorSeconds = values[mirrorIndex];
        const starSeconds = values[starIndex];
        const reward = (itemHrid, count, seconds) => ({ itemHrid, count, seconds, totalSeconds: count * seconds });
        const mirrorReturns = [...gemHrids.map((hrid, index) => reward(hrid, mirrorDropCount(hrid), values[index])),
            reward(MIRROR_OF_PROTECTION_HRID, mirrorDropCount(MIRROR_OF_PROTECTION_HRID), mirrorSeconds),
            reward(stoneHrid, mirrorDropCount(stoneHrid), rewardValues.get(stoneHrid))].filter(({ count }) => count > 0);
        const starPlan = {
            kind: "star_fragment", mirrorHrid: MIRROR_OF_PROTECTION_HRID, mirrorSeconds, mirrorInput,
            success: mirrorSuccess, fragments, actionSeconds: mirrorActionSeconds, teaSeconds: mirrorTeaSeconds,
            catalystHrid, catalystSeconds: mirrorCatalystSeconds, mirrorReturns, unitSeconds: starSeconds,
        };
        const starFragmentOffset = {
            itemHrid: STAR_FRAGMENT_HRID,
            itemName: getSafePanelItemName(STAR_FRAGMENT_HRID),
            expectedCount: mirrorSource.expectedStarFragments,
            outputSeconds: starSeconds,
            expectedSeconds: mirrorSource.expectedStarFragments * starSeconds,
        };
        const mirrorPlan = {
            ...mirrorSource, totalSeconds: mirrorSeconds, netSeconds: mirrorSeconds * mirrorSource.expectedOutputCount,
            sideOutputSeconds: mirrorSource.sideOutputSeconds + starFragmentOffset.expectedSeconds,
            starFragmentOffset, sideOutputs: [...mirrorSource.sideOutputs, starFragmentOffset],
        };
        const plans = new Map();
        for (let index = 0; index < gemHrids.length; index += 1) {
            const unitSeconds = values?.[index];
            if (!Number.isFinite(unitSeconds) || unitSeconds <= 0) continue;
            const route = routes[index];
            const rewards = [reward(stoneHrid, route.stoneCount, rewardValues.get(stoneHrid)),
                reward(STAR_FRAGMENT_HRID, route.starCount, starSeconds)].filter(({ count }) => count > 0);
            const recycledGems = route.returnedGems.flatMap((count, column) =>
                count > 0 ? [{ itemHrid: gemHrids[column], count, seconds: values[column], totalSeconds: count * values[column] }] : []);
            const recycledGemSeconds = recycledGems.reduce((sum, reward) => reward.itemHrid === SUNSTONE_HRID ? sum : sum + reward.totalSeconds, 0);
            plans.set(gemHrids[index], {
                kind: index === solarIndex ? "sunstone" : "gem_transmute",
                success: route.success, actionSeconds: route.actionSeconds, catalystHrid: route.catalystHrid, catalystSeconds: route.catalystSeconds,
                rewards: index === solarIndex ? [...rewards, ...recycledGems] : rewards,
                solar: route.returnedGems[solarIndex], sunstoneSeconds, recycledGemSeconds,
                sunstoneEquivalent: unitSeconds / sunstoneSeconds, unitSeconds,
            });
        }
        const enhancingEssencePlan = getFixedDecomposePlan(ENHANCING_ESSENCE_HRID);
        if (!enhancingEssencePlan) return { failureReason: getDependencyFailureReason(ENHANCING_ESSENCE_HRID) };
        return {
            values: [...values, enhancingEssencePlan.totalSeconds],
            plans,
            mirrorPlan,
            starPlan,
            enhancingEssencePlan,
        };
    }

    function getCombatMaterialTimeHrid(itemHrid) {
        return EQUIVALENT_COMBAT_MATERIAL_HRIDS.get(itemHrid) || itemHrid;
    }

    function getCombatMaterialTransmuteRoutes(itemHrid) {
        const monsters = state.cachedInitClientData?.combatMonsterDetailMap;
        const { actionDetailMap, itemDetailMap } = state;
        if (!monsters || !actionDetailMap || !itemDetailMap) return null;
        const cached = state.combatMaterialTransmuteIndex;
        if (cached?.monsters === monsters && cached.actionDetailMap === actionDetailMap && cached.itemDetailMap === itemDetailMap) {
            return cached.routes.get(itemHrid);
        }

        const routes = new Map();
        const materials = new Set();
        const directRoutes = new Map();
        for (const monster of Object.values(monsters)) {
            for (const { itemHrid: dropHrid } of [...(monster.dropTable || []), ...(monster.rareDropTable || [])]) {
                const item = itemDetailMap[dropHrid];
                if (item?.categoryHrid !== "/item_categories/resource") continue;
                // Gems are valued through their own transmutation table.
                if (!SUNSTONE_EQUIVALENT_GEM_HRIDS.has(dropHrid)) materials.add(dropHrid);
                if (item.alchemyDetail?.transmuteDropTable?.some((drop) => drop.itemHrid === "/items/crushed_philosophers_stone")) {
                    directRoutes.set(dropHrid, { sourceHrid: dropHrid, action: null });
                }
            }
        }
        for (const action of Object.values(actionDetailMap)) {
            const inputHrids = new Set((action.inputItems || [])
                .filter((input) => materials.has(input.itemHrid))
                .map((input) => getCombatMaterialTimeHrid(input.itemHrid)));
            if (!inputHrids.size) continue;
            for (const { itemHrid: sourceHrid } of action.outputItems || []) {
                const item = itemDetailMap[sourceHrid];
                if (!item?.equipmentDetail ||
                    !item.alchemyDetail?.transmuteDropTable?.some((drop) => drop.itemHrid === "/items/philosophers_stone")) continue;
                for (const inputHrid of inputHrids) {
                    if (!routes.has(inputHrid)) routes.set(inputHrid, []);
                    routes.get(inputHrid).push({ sourceHrid, action });
                }
            }
        }
        for (const [dropHrid, directRoute] of directRoutes) {
            const materialHrid = getCombatMaterialTimeHrid(dropHrid);
            if (!routes.has(materialHrid)) routes.set(materialHrid, []);
            routes.get(materialHrid).push(directRoute);
        }
        addCombatMaterialTransmutePools(materials, directRoutes, routes, itemDetailMap);
        state.combatMaterialTransmuteIndex = { monsters, actionDetailMap, itemDetailMap, routes };
        return routes.get(itemHrid);
    }

    function addCombatMaterialTransmutePools(materials, directRoutes, routes, itemDetailMap) {
        const outputsBySource = new Map();
        for (const hrid of materials) {
            if (getCombatMaterialTimeHrid(hrid) !== hrid || findActionForItem(hrid) ||
                ZERO_TIME_COMBAT_ESSENCE_HRIDS.has(hrid)) continue;
            const table = itemDetailMap[hrid].alchemyDetail?.transmuteDropTable;
            if (!table?.length) continue;
            const outputs = new Map();
            for (const drop of table) {
                const count = getExpectedDropCount(drop);
                const outputHrid = getCombatMaterialTimeHrid(drop.itemHrid);
                if (count > 0) outputs.set(outputHrid, (outputs.get(outputHrid) || 0) + count);
            }
            outputsBySource.set(hrid, outputs);
        }

        const reachable = (start) => {
            const visited = new Set([start]);
            for (const source of visited) {
                for (const output of outputsBySource.get(source).keys()) {
                    if (outputsBySource.has(output)) visited.add(output);
                }
            }
            return visited;
        };
        const remaining = new Set(outputsBySource.keys());
        for (const source of remaining) {
            const members = new Set([...reachable(source)].filter((hrid) => reachable(hrid).has(source)));
            for (const hrid of members) remaining.delete(hrid);
            // Close the equations only for cycles with a route to the separately priced sage material.
            if (members.size < 2 || ![...members].some((hrid) => directRoutes.has(hrid))) continue;
            const pool = { members, outputsBySource, craftedRoutes: new Map() };
            for (const hrid of members) {
                const previousRoutes = routes.get(hrid) || [];
                pool.craftedRoutes.set(hrid, previousRoutes.filter((route) => route.action));
                routes.set(hrid, [{ pool }, ...previousRoutes]);
            }
        }
    }

    function getCombatMaterialTransmuteTimePlan(itemHrid) {
        itemHrid = getCombatMaterialTimeHrid(itemHrid);
        if (state.computingCombatMaterialTimes.has(itemHrid)) return null;
        const routes = getCombatMaterialTransmuteRoutes(itemHrid);
        if (!routes) return null;
        const pool = routes[0].pool;
        const activeHrids = pool?.members || [itemHrid];
        for (const hrid of activeHrids) state.computingCombatMaterialTimes.add(hrid);
        try {
            if (pool) {
                const key = pool.members.values().next().value;
                const plans = runCalculationRequest(`combat-material-pool:${key}`, () => buildCombatMaterialPoolTimePlans(pool));
                const plan = plans?.get(itemHrid);
                if (plan) return plan;
            }
            return runCalculationRequest(
                `combat-material-transmute:${itemHrid}`,
                () => buildCombatMaterialTransmuteTimePlan(itemHrid, pool ? routes.slice(1) : routes)
            );
        } finally {
            for (const hrid of activeHrids) state.computingCombatMaterialTimes.delete(hrid);
        }
    }

    function getCombatMaterialTransmuteCatalysts() {
        const catalysts = [{ catalystHrid: "", catalystSeconds: 0 }];
        for (const catalystHrid of Object.keys(TRANSMUTE_CATALYST_SUCCESS_BONUSES)) {
            const catalystSeconds = runCalculationRequest(`item:${catalystHrid}`, () => calculateItemSeconds(catalystHrid), catalystHrid);
            if (Number.isFinite(catalystSeconds) && catalystSeconds > 0) catalysts.push({ catalystHrid, catalystSeconds });
        }
        return catalysts;
    }

    function buildCombatMaterialTransmuteTimePlan(itemHrid, routes, stack = new Set([itemHrid])) {
        if (!routes.length) return null;
        const transmuteAction = state.actionDetailMap?.["/actions/alchemy/transmute"];
        if (!transmuteAction) return null;
        const summary = getActionSummary(transmuteAction);
        const transmuteSeconds = summary.seconds + getPerActionCostBreakdown(itemHrid, transmuteAction, summary).teaSecondsTotal;
        const catalysts = getCombatMaterialTransmuteCatalysts();
        let best = null;
        for (const { sourceHrid, action } of routes) {
            const targetHrid = action ? "/items/philosophers_stone" : "/items/crushed_philosophers_stone";
            const alchemy = state.itemDetailMap[sourceHrid].alchemyDetail;
            if (!alchemy?.transmuteDropTable?.length) continue;
            const drops = alchemy.transmuteDropTable;
            const targetCount = drops.reduce((sum, drop) => sum + (drop.itemHrid === targetHrid ? getExpectedDropCount(drop) : 0), 0);
            const returnCount = drops.reduce((sum, drop) => sum + (drop.itemHrid === sourceHrid ? getExpectedDropCount(drop) : 0), 0);
            if (!(targetCount > 0)) continue;

            const targetSeconds = runCalculationRequest(`item:${targetHrid}`, () => calculateItemSeconds(targetHrid), targetHrid);
            if (!Number.isFinite(targetSeconds) || !(targetSeconds > 0)) continue;
            const craft = action ? getCombatMaterialCraftCost(itemHrid, sourceHrid, action, stack) : { count: 1, seconds: 0 };
            if (!craft || !(craft.count > 0)) continue;
            // An equipment route transmutes one crafted piece at a time.
            const efficiency = action ? 1 : 1 + getAlchemyDecomposeEfficiencyFraction(sourceHrid, summary);
            const baseSuccess = getAlchemyTransmuteSuccessChance(sourceHrid, summary);
            const bulkCount = Number(alchemy.bulkMultiplier || 1);
            for (const { catalystHrid, catalystSeconds } of catalysts) {
                const success = clamp01(baseSuccess + getAlchemyTransmuteCatalystSuccessBonus(catalystHrid));
                const netSourceCount = bulkCount - success * returnCount;
                if (!(success > 0) || !(netSourceCount > 0)) continue;
                const knownSeconds = craft.seconds * netSourceCount + success * catalystSeconds * (1 - summary.conservationFraction) + transmuteSeconds / efficiency;
                const expectedTargetCount = success * targetCount;
                // Compare the break-even value of each unit of raw material actually consumed.
                const netSeconds = (expectedTargetCount * targetSeconds - knownSeconds) / (netSourceCount * craft.count);
                if (!Number.isFinite(netSeconds) || netSeconds <= (best?.netSeconds ?? -Infinity)) continue;
                best = { kind: "combat_material_transmute", sourceHrid, targetHrid, catalystHrid, success,
                    netSeconds, unitSeconds: Math.max(0, netSeconds), crafted: Boolean(action) };
            }
        }
        return best;
    }

    function buildCombatMaterialPoolTimePlans({ members, outputsBySource, craftedRoutes }) {
        const action = state.actionDetailMap?.["/actions/alchemy/transmute"];
        if (!action) return null;
        const summary = getActionSummary(action);
        const catalysts = getCombatMaterialTransmuteCatalysts();
        const rewardPrices = new Map();
        const choices = [...members].map((sourceHrid) => {
            const outputs = [...outputsBySource.get(sourceHrid)];
            const reusable = outputs.filter(([hrid]) => members.has(hrid));
            const reusableCount = reusable.reduce((total, [, count]) => total + count, 0);
            const rewards = outputs.filter(([hrid]) => !members.has(hrid)).flatMap(([itemHrid, count]) => {
                if (!rewardPrices.has(itemHrid)) {
                    rewardPrices.set(itemHrid, runCalculationRequest(`item:${itemHrid}`, () => calculateItemSeconds(itemHrid), itemHrid));
                }
                const unitSeconds = rewardPrices.get(itemHrid);
                return unitSeconds > 0 && Number.isFinite(unitSeconds) ? [{ itemHrid, count, unitSeconds }] : [];
            });
            const rewardSeconds = rewards.reduce((total, { count, unitSeconds }) => total + count * unitSeconds, 0);
            const alchemy = state.itemDetailMap[sourceHrid].alchemyDetail;
            const bulkCount = Number(alchemy.bulkMultiplier || 1);
            const efficiency = 1 + getAlchemyDecomposeEfficiencyFraction(sourceHrid, summary);
            const actionSeconds = (summary.seconds + getPerActionCostBreakdown(sourceHrid, action, summary).teaSecondsTotal) / efficiency;
            const baseSuccess = getAlchemyTransmuteSuccessChance(sourceHrid, summary);
            return {
                sourceHrid, reusable, rewards, rewardSeconds,
                crafted: buildCombatMaterialTransmuteTimePlan(sourceHrid, craftedRoutes.get(sourceHrid), members),
                routes: catalysts.flatMap(({ catalystHrid, catalystSeconds }) => {
                    const success = clamp01(baseSuccess + getAlchemyTransmuteCatalystSuccessBonus(catalystHrid));
                    if (!(success > 0) || !(success * reusableCount < bulkCount)) return [];
                    const knownSeconds = actionSeconds + success * catalystSeconds * (1 - summary.conservationFraction);
                    return [{ catalystHrid, success, knownSeconds, bulkCount }];
                }),
            };
        });
        if (!choices.some(({ rewards, crafted }) => rewards.length || crafted?.unitSeconds > 0)) return null;

        // Each raw route pays for the input batch with its expected outputs, including
        // the value of materials in this same pool. Choose the best route for each member.
        let prices = new Map();
        for (let iteration = 0; iteration < 512; iteration += 1) {
            const plans = new Map();
            for (const { sourceHrid, reusable, rewards, rewardSeconds, crafted, routes } of choices) {
                const recycled = reusable.map(([itemHrid, count]) => ({ itemHrid, count, unitSeconds: prices.get(itemHrid) || 0 }));
                const recycledSeconds = recycled.reduce((total, { count, unitSeconds }) => total + count * unitSeconds, 0);
                let best = crafted;
                for (const { catalystHrid, success, knownSeconds, bulkCount } of routes) {
                    const netSeconds = (success * (rewardSeconds + recycledSeconds) - knownSeconds) / bulkCount;
                    if (!Number.isFinite(netSeconds) || netSeconds <= (best?.netSeconds ?? -Infinity)) continue;
                    best = {
                        kind: "combat_material_transmute", sourceHrid, catalystHrid, success,
                        netSeconds, unitSeconds: Math.max(0, netSeconds),
                        poolOutput: { rewards, recycled, knownSeconds },
                    };
                }
                if (best) plans.set(sourceHrid, best);
            }
            if ([...plans].every(([hrid, plan]) => Math.abs(plan.unitSeconds - (prices.get(hrid) || 0)) < 1e-9)) return plans;
            prices = new Map([...plans].map(([hrid, plan]) => [hrid, plan.unitSeconds]));
        }
        return null;
    }

    function getCombatMaterialCraftCost(itemHrid, sourceHrid, action, stack) {
        if (stack.has(sourceHrid) || stack.size > 64) return null;
        const nextStack = new Set(stack).add(sourceHrid);
        const summary = getActionSummary(action);
        const output = getDisplayOutputCountPerAction(action, sourceHrid, summary);
        if (!(output > 0)) return null;
        let count = 0;
        let seconds = summary.seconds;
        // Only this route crafts equipment one piece at a time. Keep the
        // normal cached unit times for bulk materials and other calculations.
        for (const input of getDisplayInputs(action, summary)) {
            if (getCombatMaterialTimeHrid(input.itemHrid) === itemHrid) {
                count += input.count;
                continue;
            }
            const inheritedRecipe = input.inherited && findActionForItem(input.itemHrid);
            if (inheritedRecipe) {
                const inherited = getCombatMaterialCraftCost(itemHrid, input.itemHrid, inheritedRecipe, nextStack);
                if (!inherited) return null;
                count += input.count * inherited.count;
                seconds += input.count * inherited.seconds;
                continue;
            }
            const inputSeconds = calculateItemSeconds(input.itemHrid, nextStack);
            if (!Number.isFinite(inputSeconds) || inputSeconds < 0) return null;
            seconds += input.count * inputSeconds;
        }
        const teaPerAction = summary.seconds / Math.max(summary.teaBuffs.durationSeconds || 300, 1);
        for (const teaHrid of summary.teaBuffs.activeTeas || []) {
            if (itemDependsOnCurrentRecipe(teaHrid, sourceHrid)) continue;
            const teaSeconds = calculateItemSeconds(teaHrid, nextStack);
            if (Number.isFinite(teaSeconds) && teaSeconds > 0) seconds += teaPerAction * teaSeconds;
        }
        return { count: count / output, seconds: seconds / output };
    }

    function getTaskShopTimePlan(itemHrid, stack = new Set()) {
        const tokenHrid = "/items/task_token";
        const cacheHrid = "/items/large_meteorite_cache";
        const shop = state.cachedInitClientData?.taskShopItemDetailMap;
        const cacheCost = shop?.["/task_shop_items/large_meteorite_cache"]?.cost;
        const targetCost = itemHrid === tokenHrid
            ? { itemHrid: tokenHrid, count: 1 }
            : shop?.["/task_shop_items/task_crystal"]?.cost;
        if (cacheCost?.itemHrid !== tokenHrid || targetCost?.itemHrid !== tokenHrid || !(cacheCost.count > 0) || !(targetCost.count > 0)) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "缺少任务商店兑换数据" : "Missing task shop exchange data");
            return null;
        }
        const cacheSeconds = calculateItemSeconds(cacheHrid, new Set([...stack, itemHrid]));
        if (!Number.isFinite(cacheSeconds) || cacheSeconds <= 0) {
            state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(cacheHrid));
            return null;
        }
        return {
            kind: "task_shop", itemHrid, tokenHrid, cacheHrid, cacheSeconds,
            cacheTokenCost: Number(cacheCost.count),
            tokenCost: Number(targetCost.count),
            unitSeconds: cacheSeconds / cacheCost.count * targetCost.count,
        };
    }

    function getLabyrinthTokenTimePlan() {
        const scrollHrid = "/items/seal_of_processing";
        const shop = state.cachedInitClientData?.labyrinthShopItemDetailMap?.["/labyrinth_shop_items/seal_of_processing"];
        if (shop?.itemHrid !== scrollHrid || shop.cost?.itemHrid !== LABYRINTH_TOKEN_HRID || !(shop.cost.count > 0) || !(shop.outputCount > 0)) {
            state.itemFailureReasonCache.set(LABYRINTH_TOKEN_HRID, isZh ? "缺少加工卷轴兑换数据" : "Missing Processing Scroll exchange data");
            return null;
        }
        const scrollSeconds = getSkillingScrollTimeSavings(scrollHrid)?.savedSeconds;
        if (!(scrollSeconds > 0) || !Number.isFinite(scrollSeconds)) {
            state.itemFailureReasonCache.set(LABYRINTH_TOKEN_HRID, isZh ? "加工卷轴收益无法计算" : "Processing Scroll savings unavailable");
            return null;
        }
        const tokenCost = shop.cost.count / shop.outputCount;
        return { kind: "labyrinth_token", scrollHrid, scrollSeconds, tokenCost, unitSeconds: scrollSeconds / tokenCost };
    }

    function getLootContainerTimePlan(itemHrid, stack = new Set()) {
        const drops = state.cachedInitClientData?.openableLootDropMap?.[itemHrid];
        if (!Array.isArray(drops)) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "缺少容器掉落数据" : "Missing container loot data");
            return null;
        }
        const expectedByItem = new Map();
        for (const drop of drops) {
            if (drop.itemHrid === "/items/coin") continue;
            const count = getExpectedDropCount(drop);
            if (count > 0) expectedByItem.set(drop.itemHrid, (expectedByItem.get(drop.itemHrid) || 0) + count);
        }
        const repeatExpected = expectedByItem.get(itemHrid) || 0;
        if (repeatExpected >= 1) {
            state.itemFailureReasonCache.set(itemHrid, isZh ? "同款容器的返还期望过高，无法折算时间价值" : "Repeat loot expectation is too high to price the container");
            return null;
        }
        expectedByItem.delete(itemHrid);
        const rewardStack = new Set([...stack, itemHrid]);
        const rewards = [];
        let directSeconds = 0;
        for (const [rewardHrid, expectedCount] of expectedByItem) {
            const scroll = itemHrid === SKILLING_PURDORAS_BOX_HRID && isSkillingScrollItem(rewardHrid)
                ? getSkillingScrollTimeSavings(rewardHrid)
                : null;
            const seconds = scroll?.savedSeconds ?? scroll?.routes?.[0]?.savedSeconds ?? calculateItemSeconds(rewardHrid, rewardStack);
            const secondsPerItem = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
            if (!secondsPerItem && (CRATE_MIRROR_SOURCE_HRIDS.has(rewardHrid) || METEORITE_CACHE_HRIDS.has(rewardHrid) ||
                TASK_SHOP_VALUE_ITEM_HRIDS.has(rewardHrid) || rewardHrid === LABYRINTH_TOKEN_HRID ||
                (METEORITE_CACHE_HRIDS.has(itemHrid) && rewardHrid === STAR_FRAGMENT_HRID))) {
                state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(rewardHrid));
                return null;
            }
            const totalSeconds = expectedCount * secondsPerItem;
            directSeconds += totalSeconds;
            rewards.push({ itemHrid: rewardHrid, expectedCount, secondsPerItem, totalSeconds });
        }
        return { kind: "loot_container", itemHrid, rewards, repeatExpected, directSeconds, unitSeconds: directSeconds / (1 - repeatExpected) };
    }

    function getAttachedRareYieldCacheKey(itemHrid, targetRareHrid) {
        return `${itemHrid}::${targetRareHrid}`;
    }

    function getAttachedRareLabel(targetRareHrid) {
        return isZh
            ? (ATTACHED_RARE_LABEL_ZH[targetRareHrid] || getLocalizedItemName(targetRareHrid, targetRareHrid))
            : (ATTACHED_RARE_LABEL_EN[targetRareHrid] || getLocalizedItemName(targetRareHrid, targetRareHrid));
    }

    function getDirectRareOutputCountPerAction(action, targetRareHrid, summary) {
        if (!action || !targetRareHrid || !ATTACHED_RARE_TARGET_ITEM_HRID_SET.has(targetRareHrid)) {
            return 0;
        }
        const efficiencyMultiplier = 1 + Math.max(0, Number(summary?.efficiencyFraction || 0));
        const rareFindMultiplier = Math.max(0, 1 + Number(summary?.rareFindFraction || 0));
        let total = 0;
        for (const drop of action.rareDropTable || []) {
            if (drop?.itemHrid !== targetRareHrid) {
                continue;
            }
            total += getExpectedDropCount(drop);
        }
        return total * efficiencyMultiplier * rareFindMultiplier;
    }

    function getAttachedRareYieldPerItem(itemHrid, targetRareHrid, stack = new Set()) {
        if (!state.calculationScopeDepth) {
            const cacheKey = stack.size ? null : `rare-yield:${itemHrid}#${targetRareHrid}`;
            return runCalculationRequest(cacheKey, () => getAttachedRareYieldPerItem(itemHrid, targetRareHrid, stack));
        }
        if (!itemHrid || !targetRareHrid || !ATTACHED_RARE_TARGET_ITEM_HRID_SET.has(targetRareHrid)) {
            return 0;
        }
        const cacheKey = getAttachedRareYieldCacheKey(itemHrid, targetRareHrid);
        if (state.attachedRareYieldCache.has(cacheKey)) {
            return state.attachedRareYieldCache.get(cacheKey);
        }
        if (stack.has(cacheKey)) {
            return 0;
        }

        const action = findActionForItem(itemHrid);
        if (!action) {
            state.attachedRareYieldCache.set(cacheKey, 0);
            return 0;
        }

        const summary = getActionSummary(action);
        const outputCount = getEffectiveOutputCountPerAction(action, itemHrid, summary);
        if (!Number.isFinite(outputCount) || outputCount <= 0) {
            state.attachedRareYieldCache.set(cacheKey, 0);
            return 0;
        }

        stack.add(cacheKey);
        let propagatedInputRarePerAction = 0;
        for (const input of getAdjustedInputs(action, summary)) {
            const attachedRare = getAttachedRareYieldPerItem(input.itemHrid, targetRareHrid, stack);
            if (!Number.isFinite(attachedRare) || attachedRare <= 0) {
                continue;
            }
            propagatedInputRarePerAction += Number(input.count || 0) * attachedRare;
        }
        stack.delete(cacheKey);

        const directRarePerAction = getDirectRareOutputCountPerAction(action, targetRareHrid, summary);
        const result = (directRarePerAction + propagatedInputRarePerAction) / outputCount;
        const safeResult = Number.isFinite(result) && result > 0 ? result : 0;
        state.attachedRareYieldCache.set(cacheKey, safeResult);
        return safeResult;
    }

    function getAttachedRareTooltipLines(itemHrid) {
        const lines = [];
        for (const targetRareHrid of ATTACHED_RARE_TARGET_ITEM_HRIDS) {
            const amount = getAttachedRareYieldPerItem(itemHrid, targetRareHrid);
            if (!Number.isFinite(amount) || amount <= 0) {
                continue;
            }
            const countPerRare = 1 / amount;
            if (!Number.isFinite(countPerRare) || countPerRare <= 0) {
                continue;
            }
            lines.push(
                isZh
                    ? `生产${formatAttachedRareNumber(countPerRare)}个此物品附带1个${getAttachedRareLabel(targetRareHrid)}`
                    : `Produce ${formatAttachedRareNumber(countPerRare)} of this item for 1 extra ${getAttachedRareLabel(targetRareHrid)}`
            );
        }
        return lines;
    }

    function getConsumableAttachedRareTimeSavings(itemHrid) {
        if (!itemHrid) {
            return {
                totalSeconds: 0,
                breakdown: [],
            };
        }

        let totalSeconds = 0;
        const breakdown = [];
        for (const targetRareHrid of CONSUMABLE_VALUE_ATTACHED_RARE_ITEM_HRIDS) {
            const attachedCount = Number(getAttachedRareYieldPerItem(itemHrid, targetRareHrid) || 0);
            if (!Number.isFinite(attachedCount) || attachedCount <= 0) {
                continue;
            }

            const targetSeconds = calculateItemSeconds(targetRareHrid, new Set([itemHrid]));
            if (!Number.isFinite(targetSeconds) || targetSeconds == null || targetSeconds <= 0) {
                continue;
            }

            const savedSeconds = attachedCount * targetSeconds;
            if (!Number.isFinite(savedSeconds) || savedSeconds <= 0) {
                continue;
            }

            totalSeconds += savedSeconds;
            breakdown.push({
                itemHrid: targetRareHrid,
                attachedCount,
                targetSeconds,
                savedSeconds,
            });
        }

        return {
            totalSeconds,
            breakdown,
        };
    }

    function getMissingConfiguredTimeReason(itemHrid) {
        const itemName = getLocalizedItemName(itemHrid, state.itemDetailMap?.[itemHrid]?.name || itemHrid);
        if (getDungeonTimeCatalog().combatDrops.has(itemHrid)) {
            return isZh
                ? `请在时间计算中填写${itemName}的24小时产量，或从战斗模拟器导入`
                : `Enter a 24-hour yield for ${itemName} in Time Calculator or import it from the combat simulator`;
        }
        if (getTimeCalculatorEntryType(itemHrid)) {
            return isZh
                ? `请在时间计算中填写${itemName}的通关耗时，或从战斗模拟器导入`
                : `Enter the clear time for ${itemName} in Time Calculator or import it from the combat simulator`;
        }
        return isZh
            ? `缺少${itemName}数据，已截断`
            : `Truncated: missing ${itemName} data`;
    }

    function isRecursiveDependencyFailureReason(reason) {
        return typeof reason === "string" && (
            reason.includes("递归依赖环") ||
            reason.includes("recursive dependency cycle")
        );
    }

    function getGeneralShopPurchaseInfo(itemHrid) {
        if (!itemHrid || itemHrid.includes("_charm")) {
            return null;
        }
        if (state.generalShopPurchaseInfoMap !== state.shopItemDetailMap) {
            const index = state.generalShopPurchaseInfoCache;
            index.clear();
            for (const detail of Object.values(state.shopItemDetailMap || {})) {
                if (!detail?.itemHrid || detail.category !== "/shop_categories/general") continue;
                const costs = Array.isArray(detail.costs) ? detail.costs : [];
                if (costs.length === 1 && costs[0]?.itemHrid === "/items/coin" && !index.has(detail.itemHrid)) {
                    index.set(detail.itemHrid, detail);
                }
            }
            state.generalShopPurchaseInfoMap = state.shopItemDetailMap;
        }
        return state.generalShopPurchaseInfoCache.get(itemHrid) || null;
    }

    function isTraineeCharm(itemHrid) {
        return /^\/items\/trainee_.+_charm$/.test(itemHrid);
    }

    function getGeneralShopCoinCost(purchaseInfo) {
        const coinCost = Number((purchaseInfo?.costs || []).find((cost) => cost?.itemHrid === "/items/coin")?.count || 0);
        return Number.isFinite(coinCost) && coinCost > 0 ? coinCost : 0;
    }

    function getCoinificationTimeInfo() {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest("coinification", getCoinificationTimeInfo, "/items/coin");
        }
        if (state.coinificationTimeCache !== null) {
            return state.coinificationTimeCache;
        }
        state.itemFailureReasonCache.delete("/items/coin");

        const sourceItemHrid = "/items/labyrinth_essence";
        const sourceItemDetail = state.itemDetailMap?.[sourceItemHrid];
        const coinifyAction = state.actionDetailMap?.["/actions/alchemy/coinify"];
        if (!sourceItemDetail) {
            state.itemFailureReasonCache.set("/items/coin", isZh ? "\u7f3a\u5c11\u8ff7\u5bab\u7cbe\u534e\u6570\u636e" : "Missing labyrinth essence data");
            state.coinificationTimeCache = null;
            return null;
        }
        if (!coinifyAction) {
            state.itemFailureReasonCache.set("/items/coin", isZh ? "\u7f3a\u5c11\u70b9\u91d1\u884c\u52a8\u6570\u636e" : "Missing coinify action data");
            state.coinificationTimeCache = null;
            return null;
        }
        if (!sourceItemDetail.alchemyDetail?.isCoinifiable) {
            state.itemFailureReasonCache.set("/items/coin", isZh ? "\u8ff7\u5bab\u7cbe\u534e\u4e0d\u53ef\u70b9\u91d1" : "Labyrinth essence is not coinifiable");
            state.coinificationTimeCache = null;
            return null;
        }

        const actionSummary = getActionSummary(coinifyAction);
        const successChance = getAlchemyCoinifySuccessChance(sourceItemHrid, actionSummary);
        const efficiencyFraction = getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, actionSummary);
        const efficiencyMultiplier = Math.max(1 + efficiencyFraction, 1);
        const bulkMultiplier = Math.max(1, Number(sourceItemDetail.alchemyDetail?.bulkMultiplier || 1));
        const coinifyMultiplier = 5;
        const outputCount = Number(sourceItemDetail.sellPrice || 0) * bulkMultiplier * coinifyMultiplier;
        const effectiveOutputCount = outputCount * efficiencyMultiplier;
        const expectedCoinCount = successChance * effectiveOutputCount;
        if (!Number.isFinite(expectedCoinCount) || expectedCoinCount <= 0) {
            state.itemFailureReasonCache.set(
                "/items/coin",
                isZh
                    ? `\u70b9\u91d1\u671f\u671b\u4ea7\u51fa\u65e0\u6548\uff1a\u4ea7\u51fa=${formatPreciseNumber(outputCount)}\uff0c\u6210\u529f=${formatPercent(successChance * 100, 2)}`
                    : `Invalid coinify expected output: output=${formatPreciseNumber(outputCount)}, success=${formatPercent(successChance * 100, 2)}`
            );
            state.coinificationTimeCache = null;
            return null;
        }

        const sourceItemSeconds = 0;
        const sourceSeconds = sourceItemSeconds * efficiencyMultiplier;
        const teaPerAction = Number(actionSummary.seconds || 0) / Math.max(actionSummary.teaBuffs.durationSeconds || 300, 1);
        let teaSecondsTotal = 0;
        for (const teaItemHrid of actionSummary.teaBuffs.activeTeas || []) {
            const teaSeconds = calculateItemSeconds(teaItemHrid, new Set(["/items/coin"]));
            if (teaSeconds == null || !Number.isFinite(teaSeconds) || teaSeconds < 0) {
                continue;
            }
            teaSecondsTotal += teaPerAction * teaSeconds;
        }

        const effectiveActionSeconds = Number(actionSummary.seconds || 0);
        const totalSeconds = effectiveActionSeconds + sourceSeconds + teaSecondsTotal;
        const secondsPerCoin = totalSeconds / expectedCoinCount;
        if (!Number.isFinite(secondsPerCoin) || secondsPerCoin <= 0) {
            state.itemFailureReasonCache.set(
                "/items/coin",
                isZh
                    ? `\u91d1\u5e01\u65f6\u95f4\u65e0\u6548\uff1a\u603b\u65f6\u95f4=${formatAutoDuration(totalSeconds)}\uff0c\u671f\u671b\u91d1\u5e01=${formatPreciseNumber(expectedCoinCount)}`
                    : `Invalid coin time: total=${formatAutoDuration(totalSeconds)}, expected coins=${formatPreciseNumber(expectedCoinCount)}`
            );
            state.coinificationTimeCache = null;
            return null;
        }

        state.coinificationTimeCache = {
            sourceItemHrid,
            sourceItemName: getLocalizedItemName(sourceItemHrid, sourceItemDetail?.name || sourceItemHrid),
            successChance,
            efficiencyFraction,
            efficiencyMultiplier,
            bulkMultiplier,
            coinifyMultiplier,
            outputCount,
            effectiveOutputCount,
            expectedCoinCount,
            sourceItemSeconds,
            actionSeconds: effectiveActionSeconds,
            rawActionSeconds: Number(actionSummary.seconds || 0),
            teaSecondsTotal,
            totalSeconds,
            secondsPerCoin,
            secondsPerMillion: secondsPerCoin * 1000000,
            action: coinifyAction,
        };
        state.itemFailureReasonCache.delete("/items/coin");
        return state.coinificationTimeCache;
    }

    function getCoinificationDebugInfo() {
        if (isMissingDerivedRuntimeState()) {
            ensureRuntimeStateFresh();
        }
        const sourceItemHrid = "/items/labyrinth_essence";
        const coinifyActionHrid = "/actions/alchemy/coinify";
        const sourceItemDetail = state.itemDetailMap?.[sourceItemHrid] || null;
        const coinifyAction = state.actionDetailMap?.[coinifyActionHrid] || null;
        const actionSummary = coinifyAction ? getActionSummary(coinifyAction) : null;
        const coinTimeInfo = getCoinificationTimeInfo();
        return {
            enabled: isCoinTimeEnabled(),
            hasItemDetailMap: Boolean(state.itemDetailMap),
            hasActionDetailMap: Boolean(state.actionDetailMap),
            hasShopItemDetailMap: Boolean(state.shopItemDetailMap),
            sourceItemHrid,
            hasSourceItem: Boolean(sourceItemDetail),
            sourceSellPrice: sourceItemDetail?.sellPrice,
            sourceBulkMultiplier: sourceItemDetail?.alchemyDetail?.bulkMultiplier,
            sourceIsCoinifiable: sourceItemDetail?.alchemyDetail?.isCoinifiable,
            coinifyActionHrid,
            hasCoinifyAction: Boolean(coinifyAction),
            actionBaseTimeCost: coinifyAction?.baseTimeCost,
            actionSummary: actionSummary ? {
                seconds: actionSummary.seconds,
                actionSpeedFraction: actionSummary.actionSpeedFraction,
                effectiveLevel: actionSummary.effectiveLevel,
                equipmentEfficiencyFraction: actionSummary.equipmentEfficiencyFraction,
                buffEfficiencyFraction: actionSummary.buffEfficiencyFraction,
                efficiencyFraction: actionSummary.efficiencyFraction,
                successRateFraction: actionSummary.successRateFraction,
                alchemySuccessFraction: actionSummary.alchemySuccessFraction,
                teaBuffs: actionSummary.teaBuffs,
            } : null,
            coinTimeInfo,
            failureReason: state.itemFailureReasonCache.get("/items/coin") || "",
            woodenBowPurchase: getGeneralShopPurchaseInfo("/items/wooden_bow"),
            woodenBowTimeInfo: getGeneralShopPurchaseTimeInfo("/items/wooden_bow"),
        };
    }

    function getGeneralShopPurchaseTimeInfo(itemHrid) {
        if (!isCoinTimeEnabled()) {
            return null;
        }
        const purchaseInfo = getGeneralShopPurchaseInfo(itemHrid);
        if (!purchaseInfo) {
            return null;
        }
        const coinCost = getGeneralShopCoinCost(purchaseInfo);
        if (!coinCost) {
            return null;
        }
        const coinTimeInfo = getCoinificationTimeInfo();
        if (!coinTimeInfo) {
            return null;
        }
        return {
            purchaseInfo,
            coinCost,
            coinTimeInfo,
            totalSeconds: coinCost * coinTimeInfo.secondsPerCoin,
        };
    }

    function getDependencyFailureReason(itemHrid) {
        return state.itemFailureReasonCache.get(itemHrid) || getMissingConfiguredTimeReason(itemHrid);
    }

    function parseUiNumber(value) {
        const raw = String(value ?? "").trim().replace(/\s+/g, "");
        if (!raw) {
            return 0;
        }
        let normalized = raw;
        if (normalized.includes(",") && normalized.includes(".")) {
            normalized = normalized.replace(/,/g, "");
        } else if (normalized.includes(",")) {
            normalized = normalized.replace(/,/g, ".");
        }
        const match = normalized.match(/-?\d+(?:\.\d+)?/);
        const parsed = Number(match ? match[0] : normalized);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    function parseBattleLootCount(value) {
        let raw = String(value ?? "").trim().replace(/\s+/g, "");
        if (!raw) return 0;
        const suffix = raw.slice(-1).toUpperCase();
        const multiplier = suffix === "K" ? 1e3 : suffix === "M" ? 1e6 : suffix === "B" ? 1e9 : 1;
        if (multiplier !== 1) raw = raw.slice(0, -1);
        if (/^[-+]?\d{1,3}(,\d{3})+$/.test(raw) || (raw.includes(",") && raw.includes("."))) {
            raw = raw.replace(/,/g, "");
        } else if (raw.includes(",")) {
            raw = raw.replace(/,/g, ".");
        }
        const count = Number(raw) * multiplier;
        return Number.isFinite(count) && count > 0 ? count : 0;
    }

    function parseUiPercent(value) {
        return clamp01(parseUiNumber(value) / 100);
    }

    function parseUiDurationSeconds(value) {
        const raw = String(value ?? "").trim().toLowerCase();
        if (!raw) {
            return 0;
        }
        let total = 0;
        const units = [
            { pattern: /(-?\d+(?:[.,]\d+)?)d/g, scale: 86400 },
            { pattern: /(-?\d+(?:[.,]\d+)?)h/g, scale: 3600 },
            { pattern: /(-?\d+(?:[.,]\d+)?)min/g, scale: 60 },
            { pattern: /(-?\d+(?:[.,]\d+)?)m(?![a-z])/g, scale: 60 },
            { pattern: /(-?\d+(?:[.,]\d+)?)s/g, scale: 1 },
        ];
        for (const unit of units) {
            let match;
            while ((match = unit.pattern.exec(raw))) {
                total += parseUiNumber(match[1]) * unit.scale;
            }
        }
        if (total > 0) {
            return total;
        }
        return Math.max(0, parseUiNumber(raw));
    }

    function isResolvableItemSeconds(itemHrid, seconds) {
        if (!itemHrid) {
            return false;
        }
        if (itemHrid === "/items/coin") {
            return true;
        }
        if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
            return false;
        }
        if (seconds > 0) {
            return true;
        }
        return Boolean(
            getGeneralShopPurchaseInfo(itemHrid) ||
            getConfiguredTimeCalculatorEntry(itemHrid) ||
            getDungeonMaterialPlan(itemHrid) ||
            FIXED_DECOMPOSE_SOURCE_RULES[itemHrid] ||
            FIXED_TRANSMUTE_SOURCE_RULES[itemHrid] ||
            ESSENCE_DECOMPOSE_RULES[itemHrid] ||
            findActionForItem(itemHrid)
        );
    }

    function isAlchemyInferenceResolvableItemSeconds(itemHrid, seconds) {
        if (ATTACHED_RARE_TARGET_ITEM_HRID_SET.has(itemHrid)) {
            return false;
        }
        return isResolvableItemSeconds(itemHrid, seconds);
    }

    function getDungeonMaterialOpenCost(chestItemHrid, chestSeconds, keyItemHrid, keySeconds) {
        const drops = state.cachedInitClientData?.openableLootDropMap?.[chestItemHrid] || [];
        let returnedKeyCount = 0;
        const gemDrops = [];
        const treasureChestDrops = [];
        for (const drop of drops) {
            if (keyItemHrid && drop.itemHrid === keyItemHrid) {
                returnedKeyCount += getExpectedDropCount(drop);
                continue;
            }
            const isTreasureChest = drop.itemHrid === "/items/large_treasure_chest";
            if (!isTreasureChest && drop.itemHrid !== SUNSTONE_HRID && !SUNSTONE_EQUIVALENT_GEM_HRIDS.has(drop.itemHrid)) continue;
            const expectedCount = getExpectedDropCount(drop);
            const unitSeconds = calculateItemSeconds(drop.itemHrid);
            if (!(expectedCount > 0) || !Number.isFinite(unitSeconds) || unitSeconds <= 0) continue;
            const offset = { itemHrid: drop.itemHrid, expectedCount, unitSeconds, totalSeconds: expectedCount * unitSeconds };
            (isTreasureChest ? treasureChestDrops : gemDrops).push(offset);
        }
        const netKeyCount = keyItemHrid ? Math.max(0, 1 - returnedKeyCount) : 0;
        const netKeySeconds = keySeconds * netKeyCount;
        const grossSeconds = chestSeconds + netKeySeconds;
        const gemOffsetSeconds = Math.min(grossSeconds, gemDrops.reduce((sum, drop) => sum + drop.totalSeconds, 0));
        const afterGems = grossSeconds - gemOffsetSeconds;
        const treasureChestOffsetSeconds = Math.min(afterGems, treasureChestDrops.reduce((sum, drop) => sum + drop.totalSeconds, 0));
        return {
            returnedKeyCount, netKeyCount, netKeySeconds, gemDrops, gemOffsetSeconds,
            treasureChestDrops, treasureChestOffsetSeconds, totalSecondsPerOpen: afterGems - treasureChestOffsetSeconds,
        };
    }

    function getDungeonLootConversion(chestItemHrid, targetHrid) {
        if (state.computingDungeonLootConversion) return null;
        const action = state.actionDetailMap?.["/actions/alchemy/transmute"];
        if (!action) return null;
        const stoneHrid = "/items/philosophers_stone";
        const shardHrid = "/items/crushed_philosophers_stone";
        const materialCatalystHrid = "/items/catalyst_of_transmutation";
        const equipmentCatalystHrid = "/items/prime_catalyst";
        const excluded = new Set([targetHrid, stoneHrid, shardHrid, SUNSTONE_HRID,
            ...SUNSTONE_EQUIVALENT_GEM_HRIDS, getDungeonTimeCatalog().chests[chestItemHrid]?.keyItemHrid]);
        const rewards = new Map();
        const drops = state.cachedInitClientData?.openableLootDropMap?.[chestItemHrid] || [];
        for (const drop of drops) {
            if (excluded.has(drop.itemHrid)) continue;
            const count = getExpectedDropCount(drop);
            if (count > 0) rewards.set(drop.itemHrid, (rewards.get(drop.itemHrid) || 0) + count);
        }
        const candidates = [];
        for (const [itemHrid, count] of rewards) {
            const detail = state.itemDetailMap?.[itemHrid];
            const isEquipment = Boolean(detail?.equipmentDetail);
            if (!isEquipment && detail?.categoryHrid !== "/item_categories/resource") continue;
            const alchemy = detail.alchemyDetail;
            if (!alchemy?.transmuteDropTable?.length) continue;
            const outputs = new Map();
            for (const drop of alchemy.transmuteDropTable) {
                if (isEquipment && drop.itemHrid !== itemHrid && drop.itemHrid !== stoneHrid) continue;
                const expectedCount = getExpectedDropCount(drop);
                if (expectedCount > 0) outputs.set(drop.itemHrid, (outputs.get(drop.itemHrid) || 0) + expectedCount);
            }
            if (isEquipment && !outputs.has(stoneHrid)) continue;
            candidates.push({ itemHrid, count, isEquipment, outputs, bulk: Math.max(1, Number(alchemy.bulkMultiplier || 1)) });
        }
        if (!candidates.length) return null;

        state.computingDungeonLootConversion = true;
        try {
            const stack = new Set([targetHrid]);
            const pricedSeconds = (hrid) => {
                const seconds = calculateItemSeconds(hrid, stack);
                return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
            };
            const sagePrices = new Map([[stoneHrid, pricedSeconds(stoneHrid)], [shardHrid, pricedSeconds(shardHrid)]]);
            const catalystPrices = new Map([
                [materialCatalystHrid, pricedSeconds(materialCatalystHrid)],
                [equipmentCatalystHrid, pricedSeconds(equipmentCatalystHrid)],
            ]);
            const summary = getActionSummary(action);
            const actionAndTeaSeconds = summary.seconds + getPerActionCostBreakdown(targetHrid, action, summary).teaSecondsTotal;
            const available = [];
            for (const candidate of candidates) {
                const { itemHrid, isEquipment, bulk } = candidate;
                const catalystHrid = isEquipment ? equipmentCatalystHrid : materialCatalystHrid;
                const catalystSeconds = catalystPrices.get(catalystHrid);
                if (!(catalystSeconds > 0)) continue;
                const success = clamp01(getAlchemyTransmuteSuccessChance(itemHrid, summary) + getAlchemyTransmuteCatalystSuccessBonus(catalystHrid));
                if (!(success > 0)) continue;
                const efficiency = isEquipment ? 1 : 1 + getAlchemyDecomposeEfficiencyFraction(itemHrid, summary);
                const outputScale = success * efficiency;
                available.push({
                    ...candidate, catalystHrid, inputPerAction: bulk * efficiency, outputScale,
                    costPerAction: actionAndTeaSeconds + catalystSeconds * outputScale * (1 - summary.conservationFraction),
                });
            }

            // Keep only routes that can eventually reach the target or priced Sage loot.
            const reachable = new Set([targetHrid, ...[...sagePrices].filter(([, price]) => price > 0).map(([hrid]) => hrid)]);
            for (let pass = 0; pass < available.length; pass += 1) {
                const size = reachable.size;
                for (const route of available) {
                    if ([...route.outputs.keys()].some((hrid) => reachable.has(hrid))) reachable.add(route.itemHrid);
                }
                if (reachable.size === size) break;
            }
            const routes = available.filter((route) => reachable.has(route.itemHrid));
            if (!routes.length) return null;

            // For each material: consumed per chest minus the amount returned by
            // all conversions equals its initial expected drop count per chest.
            const matrix = routes.map((input) => routes.map((output) =>
                (input === output ? input.inputPerAction : 0) - (output.outputs.get(input.itemHrid) || 0) * output.outputScale));
            const attempts = solveLinearSystem(matrix, routes.map((route) => route.count));
            if (!attempts || attempts.some((value) => !Number.isFinite(value) || value < 0)) return null;

            const sources = routes.map((route, index) => {
                const count = attempts[index];
                const expected = (hrid) => count * route.outputScale * (route.outputs.get(hrid) || 0);
                return {
                    itemHrid: route.itemHrid, isEquipment: route.isEquipment, catalystHrid: route.catalystHrid,
                    attempts: count, targetCount: expected(targetHrid), stoneCount: expected(stoneHrid),
                    shardCount: expected(shardHrid), costSeconds: count * route.costPerAction,
                };
            });
            const sum = (field) => sources.reduce((total, source) => total + source[field], 0);
            const sageDrops = [[stoneHrid, sum("stoneCount")], [shardHrid, sum("shardCount")]]
                .filter(([, count]) => count > 0)
                .map(([itemHrid, count]) => ({
                    itemHrid, count, unitSeconds: sagePrices.get(itemHrid), totalSeconds: count * sagePrices.get(itemHrid),
                }));
            return {
                sources, targetCount: sum("targetCount"), costSeconds: sum("costSeconds"), sageDrops,
                sageOffsetSeconds: sageDrops.reduce((total, drop) => total + drop.totalSeconds, 0),
            };
        } finally {
            state.computingDungeonLootConversion = false;
        }
    }

    function getDungeonMaterialPlan(itemHrid) {
        if (ZERO_TIME_COMBAT_ESSENCE_HRIDS.has(itemHrid)) {
            return null;
        }
        if (findActionForItem(itemHrid)) {
            return null;
        }
        const catalog = getDungeonTimeCatalog();
        if (!catalog.materials.has(itemHrid)) {
            return null;
        }
        const refinementBaseChestItemHrid = catalog.baseByShard[itemHrid];
        if (refinementBaseChestItemHrid) {
            const config = catalog.chests[refinementBaseChestItemHrid];
            const entry = config?.refinementChestItemHrid ? getConfiguredTimeCalculatorEntry(config.refinementChestItemHrid) : null;
            if (!entry) {
                state.itemFailureReasonCache.set(itemHrid, getMissingConfiguredTimeReason(config.refinementChestItemHrid));
                return null;
            }
            const summary = getTimeCalculatorEntrySummary(entry);
            if (summary.failureReason) {
                state.itemFailureReasonCache.set(itemHrid, summary.failureReason);
                return null;
            }
            if (!Number.isFinite(summary.secondsPerChest) || summary.secondsPerChest <= 0) {
                /*
                state.itemFailureReasonCache.set(itemHrid, isZh ? "绮剧偧瀹濈鏃堕棿鏃犳晥锛屽凡鎴柇" : "Truncated: invalid refinement chest time");
                */
                state.itemFailureReasonCache.set(itemHrid, "Truncated: invalid refinement chest time");
                return null;
            }
            const keyItemHrid = getRefinementChestOpenKeyHrid(config.refinementChestItemHrid);
            const keySeconds = keyItemHrid ? calculateItemSeconds(keyItemHrid) : 0;
            if (keyItemHrid && (!Number.isFinite(keySeconds) || keySeconds <= 0)) {
                state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(keyItemHrid));
                return null;
            }
            const directExpected = Math.max(0.0001, Number(config.refinementShardCountPerChest || 1));
            const openCost = getDungeonMaterialOpenCost(config.refinementChestItemHrid, summary.secondsPerChest, keyItemHrid, keySeconds);
            const secondsPerItem = openCost.totalSecondsPerOpen / directExpected;
            if (!Number.isFinite(secondsPerItem) || secondsPerItem < 0) {
                /*
                state.itemFailureReasonCache.set(itemHrid, isZh ? "绮剧偧纰庣墖鍒嗘瘝鏃犳晥锛屽凡鎴柇" : "Truncated: invalid refinement denominator");
                */
                state.itemFailureReasonCache.set(itemHrid, "Truncated: invalid refinement denominator");
                return null;
            }
            const chestName = getLocalizedItemName(
                config.refinementChestItemHrid,
                state.itemDetailMap?.[config.refinementChestItemHrid]?.name || config.refinementChestItemHrid
            );
            const keyName = keyItemHrid
                ? getLocalizedItemName(keyItemHrid, state.itemDetailMap?.[keyItemHrid]?.name || keyItemHrid)
                : "";
            return {
                itemHrid,
                chestItemHrid: config.refinementChestItemHrid,
                chestName,
                keyItemHrid,
                keyName,
                tokenItemHrid: "",
                chestSeconds: summary.secondsPerChest,
                keySeconds: Number.isFinite(keySeconds) ? keySeconds : 0,
                directExpected,
                tokenExpected: 0,
                tokenCost: 0,
                shopExpected: 0,
                totalExpected: directExpected,
                ...openCost,
                secondsPerItem,
            };
        }
        let bestPlan = null;
        let failureReason = "";
        for (const [chestItemHrid, config] of Object.entries(catalog.chests)) {
            const directExpected = (config.drops || [])
                .filter((drop) => drop.itemHrid === itemHrid)
                .reduce((total, drop) => total + getExpectedDropCount(drop), 0);
            const tokenExpected = (config.drops || [])
                .filter((drop) => drop.itemHrid === config.tokenItemHrid)
                .reduce((total, drop) => total + getExpectedDropCount(drop), 0);
            const tokenCost = Number(catalog.tokenShopCosts[config.tokenItemHrid]?.[itemHrid] || 0);
            const shopExpected = tokenCost > 0 ? tokenExpected / tokenCost : 0;
            const baseExpected = directExpected + shopExpected;
            if (!Number.isFinite(baseExpected) || baseExpected <= 0) continue;
            const entry = getConfiguredTimeCalculatorEntry(chestItemHrid);
            if (!entry) {
                failureReason = getMissingConfiguredTimeReason(chestItemHrid);
                continue;
            }
            const summary = getTimeCalculatorEntrySummary(entry);
            if (summary.failureReason) {
                failureReason = summary.failureReason;
                continue;
            }
            if (!Number.isFinite(summary.secondsPerChest) || summary.secondsPerChest <= 0) {
                failureReason = isZh ? "宝箱时间无效，已截断" : "Truncated: invalid chest time";
                continue;
            }
            const keySeconds = calculateItemSeconds(config.keyItemHrid);
            if (!Number.isFinite(keySeconds) || keySeconds <= 0) {
                failureReason = getDependencyFailureReason(config.keyItemHrid);
                continue;
            }
            const openCost = getDungeonMaterialOpenCost(chestItemHrid, summary.secondsPerChest, config.keyItemHrid, keySeconds);
            const conversion = getDungeonLootConversion(chestItemHrid, itemHrid);
            const totalExpected = baseExpected + (conversion?.targetCount || 0);
            const totalSecondsPerOpen = Math.max(0, openCost.totalSecondsPerOpen +
                (conversion?.costSeconds || 0) - (conversion?.sageOffsetSeconds || 0));
            const secondsPerItem = totalSecondsPerOpen / totalExpected;
            if (!Number.isFinite(secondsPerItem) || secondsPerItem < 0) {
                failureReason = isZh ? "地牢材料分母无效，已截断" : "Truncated: invalid dungeon denominator";
                continue;
            }
            const chestName = getLocalizedItemName(chestItemHrid, state.itemDetailMap?.[chestItemHrid]?.name || chestItemHrid);
            const keyName = getLocalizedItemName(config.keyItemHrid, state.itemDetailMap?.[config.keyItemHrid]?.name || config.keyItemHrid);
            const plan = {
                itemHrid,
                chestItemHrid,
                chestName,
                keyItemHrid: config.keyItemHrid,
                keyName,
                tokenItemHrid: config.tokenItemHrid,
                chestSeconds: summary.secondsPerChest,
                keySeconds,
                directExpected,
                tokenExpected,
                tokenCost,
                shopExpected,
                totalExpected,
                ...openCost,
                conversion,
                totalSecondsPerOpen,
                secondsPerItem,
            };
            if (!bestPlan || plan.secondsPerItem < bestPlan.secondsPerItem) {
                bestPlan = plan;
            }
        }
        if (!bestPlan && failureReason) {
            state.itemFailureReasonCache.set(itemHrid, failureReason);
        }
        return bestPlan;
    }

    function formatAutoDuration(seconds) {
        const safeSeconds = Math.max(0, Number(seconds || 0));
        if (safeSeconds >= 24 * 3600) {
            return `${formatNumber(safeSeconds / 86400)}${isZh ? "天" : " d"}`;
        }
        if (safeSeconds >= 2 * 3600) {
            return `${formatNumber(safeSeconds / 3600)}${isZh ? "时" : " h"}`;
        }
        if (safeSeconds >= 120) {
            return `${formatNumber(safeSeconds / 60)}${isZh ? "分" : " min"}`;
        }
        return `${formatNumber(safeSeconds)}${isZh ? "秒" : " s"}`;
    }

    function getPerActionCostBreakdown(itemHrid, action, summary, excludedInputHrid = "", unitSeconds = null) {
        const stack = new Set([itemHrid]);
        let inputSecondsTotal = 0;
        const inputs = [];
        const adjustedInputs = getAdjustedInputs(action, summary);
        for (const input of adjustedInputs) {
            if (input.itemHrid === excludedInputHrid) continue;
            const inputSeconds = getRecipeInputSeconds(itemHrid, input.itemHrid, stack);
            if (inputSeconds == null) {
                continue;
            }
            const totalSeconds = input.count * inputSeconds;
            inputSecondsTotal += totalSeconds;
            inputs.push({ ...input, secondsPerItem: inputSeconds, totalSeconds });
        }

        const teaPerAction = action.baseTimeCost
            ? summary.seconds / Math.max(summary.teaBuffs.durationSeconds || 300, 1)
            : 0;
        let teaSecondsTotal = 0;
        const teas = [];
        let selfTeaCoefficient = 0;
        for (const teaItemHrid of summary.teaBuffs.activeTeas) {
            if (teaItemHrid === itemHrid) {
                selfTeaCoefficient += teaPerAction;
                continue;
            }
            let teaSeconds;
            if (itemDependsOnCurrentRecipe(teaItemHrid, itemHrid)) {
                if (!Number.isFinite(unitSeconds) || unitSeconds < 0) continue;
                const relation = getDependentTeaTimeRelation(teaItemHrid, itemHrid, stack);
                if (!relation) continue;
                teaSeconds = relation.baseSeconds + relation.targetSecondsCoefficient * unitSeconds;
            } else {
                teaSeconds = calculateItemSeconds(teaItemHrid, stack);
            }
            if (teaSeconds == null) {
                continue;
            }
            const totalSeconds = teaPerAction * teaSeconds;
            teaSecondsTotal += totalSeconds;
            teas.push({ itemHrid: teaItemHrid, totalSeconds });
        }

        return {
            inputSecondsTotal,
            teaSecondsTotal,
            inputs,
            teas,
            selfTeaCoefficient,
        };
    }

    function getActionSecondsWithTea(itemHrid, action, summary, inputPrices, outputPrices, useDirectOutput, teaSeconds, selfTeaCount) {
        const grossOutput = useDirectOutput
            ? getDirectDisplayOutputCountPerAction(action, itemHrid, summary) * (1 + summary.efficiencyFraction)
            : getEffectiveOutputCountPerAction(action, itemHrid, summary);
        const outputCount = grossOutput - selfTeaCount;
        if (!(outputCount > 0)) return null;
        const inputSeconds = getAdjustedInputs(action, summary).reduce(
            (total, input) => total + input.count * inputPrices.get(input.itemHrid), 0
        );
        const offsets = getProcessingOutputOffsets(itemHrid, action, summary, (hrid) => outputPrices.get(hrid));
        const offsetSeconds = offsets.reduce((total, offset) => total + offset.totalSeconds, 0);
        return Math.max(0, summary.seconds + inputSeconds + teaSeconds - offsetSeconds) / outputCount;
    }

    function getActionTeaBenefits(itemHrid, action, summary, unitSeconds, costs, processingOffsets, useDirectOutput = false) {
        if (!Number.isFinite(unitSeconds) || !(unitSeconds > 0) || !(summary.seconds > 0)) return [];
        const inputPrices = new Map(costs.inputs.map((input) => [input.itemHrid, input.secondsPerItem]));
        const outputPrices = new Map(processingOffsets.map((offset) => [offset.itemHrid, offset.unitSeconds]));
        return [...new Set(summary.teaBuffs.activeTeas)].flatMap((teaItemHrid) => {
            const withoutTea = getActionSummary(action, teaItemHrid);
            const actionTimeRatio = withoutTea.seconds / summary.seconds;
            const selfTeaCount = teaItemHrid === itemHrid ? 0 : costs.selfTeaCoefficient * actionTimeRatio;
            const remainingTeaSeconds = costs.teas.reduce(
                (total, tea) => total + (tea.itemHrid === teaItemHrid ? 0 : tea.totalSeconds), 0
            ) * actionTimeRatio;
            const seconds = getActionSecondsWithTea(
                itemHrid, action, withoutTea, inputPrices, outputPrices, useDirectOutput, remainingTeaSeconds, selfTeaCount
            );
            return Number.isFinite(seconds) ? [{ itemHrid: teaItemHrid, savedSeconds: seconds - unitSeconds }] : [];
        });
    }

    function getStructuredActionBreakdown(itemHrid) {
        const action = findActionForItem(itemHrid);
        if (!action) return null;
        const summary = getActionSummary(action);
        const efficiencyMultiplier = 1 + summary.efficiencyFraction;
        const directOutputCount = getDirectDisplayOutputCountPerAction(action, itemHrid, summary);
        const recipeBaseCount = Number((action.outputItems || []).find((output) => output.itemHrid === itemHrid)?.count || 0);
        const unitSeconds = calculateItemSeconds(itemHrid);
        const pairCosts = state.processingPairCostsCache.get(itemHrid);
        const useDirectOutput = Boolean(pairCosts && PROCESSING_SOURCE_ITEM_MAP.has(itemHrid));
        const inputProcessedOutputCount = useDirectOutput ? 0 : getAdditionalProcessedOutputFromInputs(action, itemHrid, summary);
        const processingOffsets = state.processingOffsetsCache.get(itemHrid) || [];
        const costs = pairCosts || getPerActionCostBreakdown(itemHrid, action, summary, "", unitSeconds);
        const inputs = inputProcessedOutputCount > 0 && unitSeconds > 0
            ? costs.inputs.map((input) => {
                if (PROCESSABLE_ITEM_MAP.get(input.itemHrid) !== itemHrid) return input;
                const secondsPerItem = calculateItemSeconds(input.itemHrid);
                if (!Number.isFinite(secondsPerItem) || secondsPerItem >= input.secondsPerItem) return input;
                return { ...input, secondsPerItem, totalSeconds: input.count * secondsPerItem, includesProcessingCredit: true };
            })
            : costs.inputs;
        const inputSecondsTotal = inputs.reduce((sum, input) => sum + input.totalSeconds, 0);
        // The net ingredient price has already credited its processed output.
        // Remove that value's equivalent quantity from this displayed recipe.
        const creditedOutputCount = inputs === costs.inputs
            ? 0
            : (costs.inputSecondsTotal - inputSecondsTotal) / unitSeconds / efficiencyMultiplier;
        const remainingProcessedOutputCount = inputProcessedOutputCount - creditedOutputCount;
        const additionalProcessedOutputCount = Math.abs(remainingProcessedOutputCount) < 1e-9 ? 0 : remainingProcessedOutputCount;
        const processing = getProcessingProductDetail(action, itemHrid, summary);
        const byproducts = getSpecialGatheringByproducts(action, itemHrid, summary);
        const rareCount = getSpecialGatheringRareCount(action, itemHrid, summary);
        const displayOutputCount = directOutputCount + additionalProcessedOutputCount + rareCount;
        const effectiveOutputCount = displayOutputCount * efficiencyMultiplier;
        const outputs = [];
        if (rareCount > 0) {
            const ordinaryCount = displayOutputCount - rareCount;
            outputs.push(
                { itemHrid, label: isZh ? "普通掉落" : "Regular drop", count: ordinaryCount, effectiveCount: ordinaryCount * (1 + summary.efficiencyFraction) },
                { itemHrid, label: isZh ? "稀有掉落（含稀有发现）" : "Rare drop (with rare find)", count: rareCount, effectiveCount: rareCount * (1 + summary.efficiencyFraction) }
            );
        } else if (displayOutputCount > 0) {
            outputs.push({ itemHrid, label: isZh ? "直接产出" : "Direct output", count: displayOutputCount, effectiveCount: effectiveOutputCount });
        }
        if (processing) {
            const effectiveCount = processing.expectedCount * (1 + summary.efficiencyFraction);
            outputs.push({ itemHrid: processing.itemHrid, label: isZh ? "加工产出" : "Processed output", count: processing.expectedCount, effectiveCount });
        }
        for (const byproduct of byproducts) {
            outputs.push({ ...byproduct, label: isZh ? "副产物" : "Byproduct" });
        }
        return {
            kind: "action",
            actionHrid: action.hrid,
            actionSeconds: summary.seconds,
            baseActionSeconds: summary.baseSeconds,
            actionSpeedFraction: summary.actionSpeedFraction,
            taskSpeedFraction: summary.taskSpeedFraction,
            unitSeconds,
            efficiencyFraction: summary.efficiencyFraction,
            successChance: null,
            displayOutputCount,
            effectiveOutputCount,
            netOutputCount: effectiveOutputCount - costs.selfTeaCoefficient,
            directOutputCount,
            additionalProcessedOutputCount,
            recipeBaseCount,
            quantityFraction: Number(summary.gatheringQuantityFraction || 0),
            inputs,
            teas: costs.teas,
            teaBenefits: getActionTeaBenefits(itemHrid, action, summary, unitSeconds, costs, processingOffsets, useDirectOutput),
            teaComparisonInputs: inputs === costs.inputs ? undefined : costs.inputs,
            teaUseDirectOutput: useDirectOutput,
            outputs,
            rareCount,
            inputSecondsTotal,
            teaSecondsTotal: costs.teaSecondsTotal,
            positiveSecondsTotal: summary.seconds + inputSecondsTotal + costs.teaSecondsTotal,
            processingOffsets,
            offsetSecondsTotal: processingOffsets.reduce((total, offset) => total + offset.totalSeconds, 0),
        };
    }

    function getAlchemySecondsWithTea(breakdown, summary, teaSeconds) {
        if (!(breakdown.successChance > 0)) return null;
        const sourceHrid = breakdown.sourceItemHrid;
        const isTransmute = breakdown.alchemyMode === "transmute";
        const catalystHrid = breakdown.catalystItemHrid;
        const catalystBonus = isTransmute
            ? getAlchemyTransmuteCatalystSuccessBonus(catalystHrid, breakdown.catalystSuccessBonus)
            : 0;
        const success = isTransmute
            ? clamp01(getAlchemyTransmuteSuccessChance(sourceHrid, summary) + catalystBonus)
            : clamp01(getAlchemyDecomposeSuccessChance(sourceHrid, summary) * (catalystHrid ? 1.25 : 1));
        const efficiencyRatio = (1 + getAlchemyDecomposeEfficiencyFraction(sourceHrid, summary)) /
            (1 + breakdown.efficiencyFraction);
        const successfulOutputRatio = efficiencyRatio * success / breakdown.successChance;
        const attachedOutput = breakdown.attachedRareOutput;
        const outputCount = attachedOutput
            ? (attachedOutput.direct - attachedOutput.fromOtherOutputs) * successfulOutputRatio +
                attachedOutput.fromInput * efficiencyRatio
            : breakdown.expectedOutputCount * successfulOutputRatio;

        // Keep the route and its item prices fixed while changing this action's teas.
        const cost = summary.seconds + teaSeconds + breakdown.sourceTotalSeconds * efficiencyRatio;
        const catalystTime = (breakdown.catalyst?.totalSeconds ?? 0) * successfulOutputRatio;
        const returnedTime = breakdown.offsetSecondsTotal * successfulOutputRatio;
        return outputCount > 0 ? Math.max(0, cost + catalystTime - returnedTime) / outputCount : null;
    }

    function getAlchemyTeaBenefits(plan, breakdown) {
        if (!plan.action || !(breakdown.actionSeconds > 0) || !(breakdown.successChance > 0)) return [];
        const summary = getActionSummary(plan.action);
        const prices = new Map();
        for (const tea of breakdown.teas) {
            prices.set(tea.itemHrid, (prices.get(tea.itemHrid) ?? 0) + tea.totalSeconds);
        }
        return [...new Set(summary.teaBuffs.activeTeas)].map((itemHrid) => {
            const withoutTea = getActionSummary(plan.action, itemHrid);
            const teaCost = prices.get(itemHrid);
            const teaTime = (breakdown.teaSecondsTotal - (teaCost ?? 0)) * withoutTea.seconds / breakdown.actionSeconds;
            const unitSeconds = getAlchemySecondsWithTea(breakdown, withoutTea, teaTime);
            return {
                itemHrid,
                totalSeconds: teaCost ?? null,
                savedSeconds: Number.isFinite(unitSeconds) ? unitSeconds - breakdown.unitSeconds : null,
            };
        });
    }

    function getItemTeaRecommendation(itemHrid, breakdown) {
        if (!["action", "alchemy"].includes(breakdown?.kind) || !(breakdown.unitSeconds > 0)) return null;
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(`tea-recommendation:${itemHrid}`, () => getItemTeaRecommendation(itemHrid, breakdown));
        }
        const action = state.actionDetailMap?.[breakdown.actionHrid];
        if (!action) return null;
        const summary = getActionSummary(action);
        const active = summary.teaBuffs.activeTeas;
        const teaUnitsPerAction = summary.seconds / Math.max(summary.teaBuffs.durationSeconds || 300, 1);
        if (!(teaUnitsPerAction > 0)) return null;
        const isAlchemy = breakdown.kind === "alchemy";
        const currentPrices = new Map(breakdown.teas.map((row) => [row.itemHrid, row.totalSeconds / teaUnitsPerAction]));
        const selfTea = isAlchemy ? "" : itemHrid;
        if (active.some((hrid) => hrid !== selfTea && !currentPrices.has(hrid))) return null;

        const stack = new Set([itemHrid]);
        const skillLevelBuff = `/buff_types/${action.type.split("/").pop()}_level`;
        const candidates = [];
        for (const [hrid, item] of Object.entries(state.itemDetailMap)) {
            const drink = item.consumableDetail;
            if (item.categoryHrid !== "/item_categories/drink" || !drink?.usableInActionTypeMap?.[action.type] || !drink.buffs?.length) continue;
            let price = hrid === selfTea ? 0 : currentPrices.get(hrid);
            if (price == null) {
                if (itemDependsOnCurrentRecipe(hrid, itemHrid)) {
                    const relation = getDependentTeaTimeRelation(hrid, itemHrid, stack);
                    if (relation) price = relation.baseSeconds + relation.targetSecondsCoefficient * breakdown.unitSeconds;
                } else {
                    price = calculateItemSeconds(hrid, stack);
                }
            }
            if (!Number.isFinite(price) || price < 0) continue;
            const groups = new Set(drink.buffs.map((buff) => buff.uniqueHrid).filter(Boolean));
            if (drink.buffs.some((buff) => buff.typeHrid === skillLevelBuff)) groups.add("professional-tea");
            candidates.push({ hrid, price, groups });
        }
        if (!candidates.length) return null;

        const inputs = breakdown.teaComparisonInputs || breakdown.inputs || [];
        const inputPrices = new Map(inputs.map((input) => [input.itemHrid, input.secondsPerItem]));
        const outputPrices = new Map((breakdown.processingOffsets || []).map((offset) => [offset.itemHrid, offset.unitSeconds]));
        const processedHrid = PROCESSABLE_ITEM_MAP.get(SPECIAL_GATHERING_BYPRODUCTS[itemHrid] || itemHrid);
        if (!isAlchemy && processedHrid && !outputPrices.has(processedHrid) &&
            candidates.some(({ hrid }) => state.itemDetailMap[hrid].consumableDetail.buffs.some((buff) => buff.typeHrid === "/buff_types/processing"))) {
            const seconds = calculateItemSeconds(processedHrid);
            if (Number.isFinite(seconds) && seconds > 0) outputPrices.set(processedHrid, seconds);
        }
        const estimate = (trial, teaCost, containsSelfTea) => isAlchemy
            ? getAlchemySecondsWithTea(breakdown, trial, teaCost)
            : getActionSecondsWithTea(itemHrid, action, trial, inputPrices, outputPrices, breakdown.teaUseDirectOutput,
                teaCost, containsSelfTea ? trial.seconds / Math.max(trial.teaBuffs.durationSeconds || 300, 1) : 0);
        const tolerance = 1e-8 * Math.max(1, breakdown.unitSeconds);
        const current = estimate(summary, breakdown.teaSecondsTotal, active.includes(selfTea));
        if (!Number.isFinite(current) || Math.abs(current - breakdown.unitSeconds) > tolerance) return null;

        let best = null;
        const selection = { ...summary.teaBuffs, itemHrids: [] };
        const usedGroups = new Set();
        function search(start, price) {
            const remaining = 3 - selection.itemHrids.length;
            if (!remaining) {
                const trial = getActionSummary(action, "", selection);
                const cost = price * (trial.seconds / Math.max(trial.teaBuffs.durationSeconds || 300, 1));
                const seconds = estimate(trial, cost, selection.itemHrids.includes(selfTea));
                if (Number.isFinite(seconds) && seconds < (best?.unitSeconds ?? current) - tolerance) {
                    best = { itemHrids: [...selection.itemHrids], unitSeconds: seconds };
                }
                return;
            }
            for (let index = start; index <= candidates.length - remaining; index += 1) {
                const { hrid, price: candidatePrice, groups } = candidates[index];
                if ([...groups].some((group) => usedGroups.has(group))) continue;
                for (const group of groups) usedGroups.add(group);
                selection.itemHrids.push(hrid);
                search(index + 1, price + candidatePrice);
                selection.itemHrids.pop();
                for (const group of groups) usedGroups.delete(group);
            }
        }
        search(0, 0);
        return best ? { ...best, currentSeconds: current, savedSeconds: current - best.unitSeconds } : null;
    }

    function getStructuredSpecialBreakdown(itemHrid, includeTeaBenefits = false) {
        const attachedRarePlan = getFixedAttachedRareTooltipPlan(itemHrid);
        const transmutePlan = attachedRarePlan ? null : getFixedTransmutePlan(itemHrid);
        const plan = attachedRarePlan || transmutePlan || getFixedDecomposePlan(itemHrid) || getEssenceDecomposePlan(itemHrid);
        if (!plan) return null;
        const isAttachedRare = Number.isFinite(plan.effectiveTargetExpectedCount);
        const effectiveOutputCount = isAttachedRare
            ? plan.directTargetExpectedCount + plan.inputAttachedTargetExpectedCount - plan.knownOutputAttachedTargetExpectedCount
            : Number(plan.expectedOutputCount || plan.expectedEssenceCount || 0);
        const sourceItemHrid = plan.sourceItemHrid || plan.itemHrid || "";
        const catalystItemHrid = plan.catalystItemHrid || "";
        const sourceTotal = Number(plan.inputSecondsTotal ?? plan.sourceSeconds ?? plan.sourceItemSeconds ?? 0);
        const catalystTotal = Number(plan.catalystSecondsTotal || 0);
        const offsetSeconds = Number(plan.knownOutputSeconds || plan.sideOutputSeconds || 0);
        const breakdown = {
            kind: "alchemy",
            alchemyMode: attachedRarePlan || transmutePlan || plan.action?.hrid === "/actions/alchemy/transmute" ? "transmute" : "decompose",
            actionHrid: plan.action?.hrid || "",
            actionSeconds: Number(plan.actionSeconds || 0),
            baseActionSeconds: Number(plan.action?.baseTimeCost || 0) / 1000000000,
            actionSpeedFraction: Number(plan.actionSeconds || 0) > 0
                ? Math.max(0, (Number(plan.action?.baseTimeCost || 0) / 1000000000) / Number(plan.actionSeconds) - 1)
                : 0,
            unitSeconds: Number(plan.totalSeconds || 0),
            efficiencyFraction: Number(plan.efficiencyFraction || 0),
            successChance: Number.isFinite(Number(plan.successChance)) ? Number(plan.successChance) : null,
            displayOutputCount: effectiveOutputCount,
            effectiveOutputCount,
            directOutputCount: effectiveOutputCount,
            additionalProcessedOutputCount: 0,
            recipeBaseCount: 0,
            quantityFraction: 0,
            inputs: sourceItemHrid && sourceTotal > 0 ? [{ itemHrid: sourceItemHrid, count: 1, secondsPerItem: Number(plan.sourceItemSeconds || sourceTotal), totalSeconds: sourceTotal }] : [],
            teas: plan.teas || [],
            outputs: effectiveOutputCount > 0 ? [{ itemHrid, label: isZh ? "期望产出" : "Expected output", count: effectiveOutputCount, effectiveCount: effectiveOutputCount }] : [],
            catalyst: catalystItemHrid && catalystTotal > 0 ? { itemHrid: catalystItemHrid, totalSeconds: catalystTotal } : null,
            catalystItemHrid,
            catalystSuccessBonus: plan.catalystSuccessBonus,
            inputSecondsTotal: sourceTotal,
            teaSecondsTotal: Number(plan.teaSecondsTotal || 0),
            positiveSecondsTotal: Number(plan.actionSeconds || 0) + sourceTotal + catalystTotal + Number(plan.teaSecondsTotal || 0),
            offsetSecondsTotal: offsetSeconds,
            starFragmentOffset: transmutePlan?.starFragmentOffset,
            sourceItemHrid,
            sourceCount: Number(plan.sourceItemSeconds) > 0 ? sourceTotal / Number(plan.sourceItemSeconds) : Number(plan.bulkMultiplier || 1),
            sourceCountIncludesEfficiency: true,
            sourceSecondsPerItem: Number(plan.sourceItemSeconds || 0),
            sourceTotalSeconds: sourceTotal,
            baseOutputCount: Number(transmutePlan?.averageTargetCount ?? (plan.outputCount || plan.targetOutputCount || effectiveOutputCount)),
            expectedOutputCount: effectiveOutputCount,
            attachedRareOutput: isAttachedRare ? {
                direct: plan.directTargetExpectedCount,
                fromInput: plan.inputAttachedTargetExpectedCount,
                fromOtherOutputs: plan.knownOutputAttachedTargetExpectedCount,
            } : null,
        };
        if (includeTeaBenefits) breakdown.teaBenefits = getAlchemyTeaBenefits(plan, breakdown);
        return breakdown;
    }

    function getStructuredTooltipBreakdown(itemHrid) {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(`breakdown:${itemHrid}`, () => getStructuredTooltipBreakdown(itemHrid));
        }
        if (CRATE_MIRROR_SOURCE_HRIDS.has(itemHrid)) return getCrateMirrorPlan(itemHrid);
        if (itemHrid === STAR_FRAGMENT_HRID) return getStarFragmentTimePlan();
        if (itemHrid === PROTECTION_SHARD_HRID) return getProtectionShardTimePlan();
        if (itemHrid === SUNSTONE_HRID || SUNSTONE_EQUIVALENT_GEM_HRIDS.has(itemHrid)) return getGemTransmuteTimePlan(itemHrid);
        if (TASK_SHOP_VALUE_ITEM_HRIDS.has(itemHrid)) return getTaskShopTimePlan(itemHrid);
        if (LOOT_CONTAINER_HRIDS.has(itemHrid)) return getLootContainerTimePlan(itemHrid);
        if (itemHrid === LABYRINTH_TOKEN_HRID) return getLabyrinthTokenTimePlan();
        const shop = getGeneralShopPurchaseTimeInfo(itemHrid);
        if (shop) {
            return { kind: "shop_purchase", unitSeconds: shop.totalSeconds, coinCost: shop.coinCost, secondsPerCoin: shop.coinTimeInfo.secondsPerCoin };
        }
        return getStructuredDungeonBreakdown(itemHrid) ||
            getStructuredDungeonMaterialBreakdown(itemHrid) ||
            getStructuredSpecialBreakdown(itemHrid, true) ||
            getStructuredActionBreakdown(itemHrid) ||
            (!findActionForItem(itemHrid) && getCombatMaterialTransmuteTimePlan(itemHrid)) || null;
    }

    const TIME_SHARE_SKILL_META = {
        milking: { nameZh: "挤奶", nameEn: "Milking", icon: "milking", sprite: "skills" },
        foraging: { nameZh: "采集", nameEn: "Foraging", icon: "foraging", sprite: "skills" },
        woodcutting: { nameZh: "伐木", nameEn: "Woodcutting", icon: "woodcutting", sprite: "skills" },
        cheesesmithing: { nameZh: "奶酪锻造", nameEn: "Cheesesmithing", icon: "cheesesmithing", sprite: "skills" },
        crafting: { nameZh: "制作", nameEn: "Crafting", icon: "crafting", sprite: "skills" },
        tailoring: { nameZh: "裁缝", nameEn: "Tailoring", icon: "tailoring", sprite: "skills" },
        cooking: { nameZh: "烹饪", nameEn: "Cooking", icon: "cooking", sprite: "skills" },
        brewing: { nameZh: "冲泡", nameEn: "Brewing", icon: "brewing", sprite: "skills" },
        alchemy: { nameZh: "炼金", nameEn: "Alchemy", icon: "alchemy", sprite: "skills" },
        enhancing: { nameZh: "强化", nameEn: "Enhancing", icon: "enhancing", sprite: "skills" },
        labyrinth: { nameZh: "迷宫", nameEn: "Labyrinth", icon: "labyrinth", sprite: "misc" },
        combat: { nameZh: "战斗", nameEn: "Combat", icon: "combat", sprite: "misc" },
    };

    function getTimeShareSkillKey(actionTypeHrid) {
        if (actionTypeHrid === "/action_types/combat") return "combat";
        return String(actionTypeHrid || "").replace("/action_types/", "");
    }

    function addTimeShareContribution(target, skillKey, seconds) {
        const value = Number(seconds || 0);
        if (!skillKey || !Number.isFinite(value) || Math.abs(value) < 1e-9) return;
        target.set(skillKey, (target.get(skillKey) || 0) + value);
    }

    function mergeTimeShareContribution(target, source, multiplier = 1) {
        if (!source || !(multiplier > 0)) return;
        for (const [skillKey, seconds] of source.entries()) {
            addTimeShareContribution(target, skillKey, Number(seconds || 0) * multiplier);
        }
    }

    function normalizeTimeShareContribution(target, totalSeconds) {
        const total = Number(totalSeconds || 0);
        if (!(total > 0)) return [];
        let sum = 0;
        for (const value of target.values()) sum += Math.max(0, Number(value || 0));
        if (!(sum > 0)) return [];
        const scale = total / sum;
        return Array.from(target.entries())
            .map(([skillKey, seconds]) => ({ skillKey, seconds: Math.max(0, Number(seconds || 0) * scale) }))
            .filter((entry) => entry.seconds > 1e-9)
            .sort((left, right) => right.seconds - left.seconds);
    }

    function getTimeShareEntryConsumableContributions(entry, summary, stack, memo) {
        const result = new Map();
        const itemType = summary?.itemType || getTimeCalculatorEntryType(entry?.itemHrid);
        const hours = itemType === "combat_drop" ? 24 : Number(summary?.runMinutes || 0) / 60;
        for (const consumable of [...(entry?.foods || []), ...(entry?.drinks || [])]) {
            const count = Number(consumable?.perHour || 0) * Math.max(0, hours);
            if (!(count > 0) || !consumable?.itemHrid) continue;
            const child = getItemTimeShareContributionMap(consumable.itemHrid, 0, stack, memo);
            if (child) mergeTimeShareContribution(result, child, count);
        }
        return result;
    }

    function getTimeShareActionContribution(itemHrid, action, summary, stack, memo) {
        const result = new Map();
        if (!action || !summary) return result;
        addTimeShareContribution(result, getTimeShareSkillKey(action.type), summary.seconds);
        for (const input of getAdjustedInputs(action, summary)) {
            const child = getItemTimeShareContributionMap(input.itemHrid, 0, stack, memo);
            if (child) mergeTimeShareContribution(result, child, Number(input.count || 0));
        }
        const teaPerAction = Number(summary.seconds || 0) / Math.max(Number(summary.teaBuffs?.durationSeconds || 300), 1);
        for (const teaItemHrid of summary.teaBuffs?.activeTeas || []) {
            if (teaItemHrid === itemHrid) continue;
            const child = getItemTimeShareContributionMap(teaItemHrid, 0, stack, memo);
            if (child) mergeTimeShareContribution(result, child, teaPerAction);
        }
        return result;
    }

    function getItemTimeShareContributionMap(itemHrid, enhancementLevel = 0, stack = new Set(), memo = null) {
        if (!itemHrid || stack.has(itemHrid)) return null;
        const cacheKey = `${itemHrid}#${Math.max(0, Number(enhancementLevel || 0))}`;
        const memoMap = memo || new Map();
        // Memoize by item within one root traversal.  The memo is discarded
        // after the root finishes, so a result computed under one parent's
        // stack can never poison another root evaluation.  A false sentinel
        // breaks an in-progress recursive cycle without re-entering it.
        const memoKey = cacheKey;
        const canUseGlobalCache = stack.size === 0 && !memo;
        if (canUseGlobalCache && state.itemTimeShareCache.has(cacheKey)) {
            return new Map(state.itemTimeShareCache.get(cacheKey));
        }
        if (memoMap.has(memoKey)) {
            const memoValue = memoMap.get(memoKey);
            return memoValue ? new Map(memoValue) : null;
        }
        const unitSeconds = enhancementLevel > 0
            ? Number(getEnhancingRecommendationForItem(itemHrid, enhancementLevel)?.totalSeconds || 0)
            : Number(calculateItemSeconds(itemHrid) || 0);
        if (!(unitSeconds > 0)) {
            if (canUseGlobalCache) state.itemTimeShareCache.set(cacheKey, []);
            memoMap.set(memoKey, null);
            return null;
        }
        memoMap.set(memoKey, false);
        const nextStack = new Set(stack);
        nextStack.add(itemHrid);
        const raw = new Map();
        const entry = enhancementLevel > 0 ? null : getConfiguredTimeCalculatorEntry(itemHrid);
        if (enhancementLevel === 0 && MIRROR_TIME_SOURCE_ITEM_HRIDS.has(itemHrid)) {
            // Mirror-time mode supplies the refinement chest/shard seconds
            // directly from the configured labyrinth run.  Keep the source
            // breakdown visible instead of attributing the whole value to the
            // consuming action (for example, a refined cape's tailoring row).
            const mirrorInfo = getLabyrinthRefinementTimeInfo();
            const divisor = itemHrid === "/items/labyrinth_refinement_chest"
                ? Number(mirrorInfo?.refinementChestCount || 0)
                : Number(mirrorInfo?.refinementShardCount || 0);
            if (mirrorInfo && divisor > 0) {
                addTimeShareContribution(raw, "labyrinth", Number(mirrorInfo.rawLabyrinthSeconds || 0) / divisor);
                for (const consumable of mirrorInfo.labyrinthConsumables || []) {
                    const count = Number(consumable.count || 0);
                    if (!(count > 0) || !consumable.itemHrid || !(Number(consumable.secondsPerItem || 0) > 0)) continue;
                    const child = getItemTimeShareContributionMap(consumable.itemHrid, 0, nextStack, memoMap);
                    if (child) mergeTimeShareContribution(raw, child, count / divisor);
                }
            }
        } else if (enhancementLevel > 0) {
            const recommendation = getEnhancingRecommendationForItem(itemHrid, enhancementLevel);
            const merge = recommendation?.mirrorMerge;
            if (merge) {
                for (const input of merge.equipment) {
                    const child = getItemTimeShareContributionMap(input.itemHrid, input.level, stack, memoMap);
                    if (child) mergeTimeShareContribution(raw, child, input.count);
                }
                const mirror = getItemTimeShareContributionMap(PHILOSOPHERS_MIRROR_HRID, 0, nextStack, memoMap);
                if (mirror) mergeTimeShareContribution(raw, mirror, merge.mirrorCount);
                addTimeShareContribution(raw, "enhancing", merge.actionSeconds + merge.teaSeconds);
            } else if (recommendation) {
                const baseChild = getItemTimeShareContributionMap(itemHrid, 0, stack, memoMap);
                if (baseChild && Number(recommendation.baseItemSeconds || 0) > 0) {
                    mergeTimeShareContribution(raw, baseChild, Number(recommendation.baseItemSeconds || 0) / Math.max(Number(calculateItemSeconds(itemHrid) || 1), 1e-9));
                }
                addTimeShareContribution(raw, "enhancing", Number(recommendation.attemptSeconds || 0) * Number(recommendation.attempts || 0) + Number(recommendation.teaSecondsPerAttempt || 0) * Number(recommendation.attempts || 0));
                for (const material of recommendation.enhancementMaterialCounts || []) {
                    const child = material.canConvertTime ? getItemTimeShareContributionMap(material.itemHrid, 0, nextStack, memoMap) : null;
                    // The recommendation object stores the per-attempt count; the
                    // structured renderer later derives totalCount.  Time-share
                    // calculation runs directly on the recommendation, so derive
                    // the total here as well instead of silently merging with 0.
                    const materialTotalCount = Number.isFinite(Number(material.totalCount))
                        ? Number(material.totalCount)
                        : Number(material.countPerAttempt || 0) * Number(recommendation.attempts || 0);
                    if (child && materialTotalCount > 0) mergeTimeShareContribution(raw, child, materialTotalCount);
                }
                const protectionCount = Number(recommendation.protects || 0);
                const protectionChild = recommendation.recommendMaterialHrid && Number(recommendation.protectionSecondsPerItem || 0) > 0
                    ? getItemTimeShareContributionMap(recommendation.recommendMaterialHrid, 0, nextStack, memoMap)
                    : null;
                if (protectionChild) mergeTimeShareContribution(raw, protectionChild, protectionCount);
            }
        } else if (entry) {
            const summary = getTimeCalculatorEntrySummary(entry);
            if (summary && !summary.failureReason) {
                const expectedCount = Math.max(0.0001, Number(summary.expectedChestCount || 1));
                const totalRunSeconds = Number(summary.itemType === "combat_drop" ? 24 * 60 * 60 : summary.runSeconds || 0);
                addTimeShareContribution(raw, "combat", totalRunSeconds / expectedCount);
                mergeTimeShareContribution(raw, getTimeShareEntryConsumableContributions(entry, summary, nextStack, memoMap), 1 / expectedCount);
                if (summary.dungeonEntryKeyHrid && Number(summary.dungeonEntryKeyContributionSeconds || 0) > 0) {
                    const keyChild = getItemTimeShareContributionMap(summary.dungeonEntryKeyHrid, 0, nextStack, memoMap);
                    if (keyChild) {
                        const keySeconds = Number(calculateItemSeconds(summary.dungeonEntryKeyHrid) || 0);
                        mergeTimeShareContribution(raw, keyChild, keySeconds > 0 ? Number(summary.dungeonEntryKeyContributionSeconds || 0) / keySeconds / expectedCount : 0);
                    }
                }
                if (summary.itemType === "refinement_chest") {
                    const baseChestHrid = getBaseDungeonChestHrid(itemHrid);
                    const baseEntry = baseChestHrid ? getConfiguredTimeCalculatorEntry(baseChestHrid) : null;
                    if (baseEntry) {
                        const baseChild = getItemTimeShareContributionMap(baseChestHrid, 0, nextStack, memoMap);
                        const normalExpected = Number(summary.normalExpectedCount || 0);
                        if (baseChild && normalExpected > 0) mergeTimeShareContribution(raw, baseChild, -normalExpected);
                    }
                }
            }
        } else {
            const dungeonMaterial = getDungeonMaterialPlan(itemHrid);
            if (dungeonMaterial) {
                const chestChild = getItemTimeShareContributionMap(dungeonMaterial.chestItemHrid, 0, nextStack, memoMap);
                if (chestChild) mergeTimeShareContribution(raw, chestChild, 1);
                const keyChild = getItemTimeShareContributionMap(dungeonMaterial.keyItemHrid, 0, nextStack, memoMap);
                if (keyChild) mergeTimeShareContribution(raw, keyChild, dungeonMaterial.netKeyCount);
            } else {
                const structured = getStructuredSpecialBreakdown(itemHrid);
                if (structured?.kind === "alchemy") {
                    addTimeShareContribution(raw, "alchemy", Number(structured.actionSeconds || 0));
                    if (structured.sourceItemHrid && Number(structured.sourceCount || 0) > 0) {
                        const sourceChild = getItemTimeShareContributionMap(structured.sourceItemHrid, 0, nextStack, memoMap);
                        if (sourceChild) mergeTimeShareContribution(raw, sourceChild, Number(structured.sourceCount || 1));
                    }
                    if (structured.catalyst?.itemHrid) {
                        const catalystChild = getItemTimeShareContributionMap(structured.catalyst.itemHrid, 0, nextStack, memoMap);
                        if (catalystChild) {
                            const catalystSeconds = Number(calculateItemSeconds(structured.catalyst.itemHrid) || 0);
                            mergeTimeShareContribution(raw, catalystChild, catalystSeconds > 0 ? Number(structured.catalyst.totalSeconds || 0) / catalystSeconds : 0);
                        }
                    }
                } else {
                    const action = findActionForItem(itemHrid);
                    if (action) {
                        const summary = getActionSummary(action);
                        mergeTimeShareContribution(raw, getTimeShareActionContribution(itemHrid, action, summary, nextStack, memoMap), 1);
                    }
                }
            }
        }
        const normalized = normalizeTimeShareContribution(raw, unitSeconds);
        memoMap.set(memoKey, normalized.map((entryValue) => [entryValue.skillKey, entryValue.seconds]));
        if (canUseGlobalCache) {
            state.itemTimeShareCache.set(cacheKey, normalized.map((entryValue) => [entryValue.skillKey, entryValue.seconds]));
        }
        return new Map(normalized.map((entryValue) => [entryValue.skillKey, entryValue.seconds]));
    }

    function getItemTimeShareBreakdown(itemHrid, enhancementLevel = 0) {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(`share:${itemHrid}#${enhancementLevel}`, () => getItemTimeShareBreakdown(itemHrid, enhancementLevel));
        }
        const totalSeconds = enhancementLevel > 0
            ? Number(getEnhancingRecommendationForItem(itemHrid, enhancementLevel)?.totalSeconds || 0)
            : Number(calculateItemSeconds(itemHrid) || 0);
        const contributions = getItemTimeShareContributionMap(itemHrid, enhancementLevel);
        if (!(totalSeconds > 0) || !contributions?.size) return null;
        const entries = Array.from(contributions.entries()).map(([skillKey, seconds]) => {
            const meta = TIME_SHARE_SKILL_META[skillKey] || { nameZh: skillKey, nameEn: skillKey, icon: "combat", sprite: "misc" };
            return {
                skillKey,
                name: isZh ? meta.nameZh : meta.nameEn,
                seconds: Number(seconds || 0),
                percent: Number(seconds || 0) / totalSeconds * 100,
                meta,
            };
        }).sort((left, right) => right.seconds - left.seconds);
        return { totalSeconds, entries };
    }

    function getStructuredDungeonMaterialBreakdown(itemHrid) {
        const plan = getDungeonMaterialPlan(itemHrid);
        if (!plan) return null;
        const isRefinementShard = Boolean(getDungeonTimeCatalog().baseByShard[itemHrid]);
        return {
            kind: "dungeon_material",
            itemHrid,
            unitSeconds: Number(plan.secondsPerItem || 0),
            chestItemHrid: plan.chestItemHrid,
            chestName: plan.chestName,
            chestSeconds: Number(plan.chestSeconds || 0),
            keyItemHrid: plan.keyItemHrid,
            keyName: plan.keyName,
            keySeconds: Number(plan.keySeconds || 0),
            returnedKeyCount: plan.returnedKeyCount,
            netKeyCount: plan.netKeyCount,
            netKeySeconds: plan.netKeySeconds,
            tokenItemHrid: plan.tokenItemHrid,
            directExpected: Number(plan.directExpected || 0),
            tokenExpected: Number(plan.tokenExpected || 0),
            tokenCost: Number(plan.tokenCost || 0),
            shopExpected: Number(plan.shopExpected || 0),
            totalExpected: Number(plan.totalExpected || 0),
            gemDrops: plan.gemDrops,
            gemOffsetSeconds: plan.gemOffsetSeconds,
            treasureChestDrops: plan.treasureChestDrops,
            treasureChestOffsetSeconds: plan.treasureChestOffsetSeconds,
            conversion: plan.conversion || null,
            totalSecondsPerOpen: Number(plan.totalSecondsPerOpen || 0),
            isRefinementShard,
        };
    }

    function getStructuredDungeonBreakdown(itemHrid) {
        const entry = getConfiguredTimeCalculatorEntry(itemHrid);
        if (!entry) return null;
        const summary = getTimeCalculatorEntrySummary(entry);
        if (!summary || summary.failureReason || !(summary.secondsPerChest > 0)) return null;
        const hours = summary.itemType === "combat_drop" ? 24 : Number(summary.runMinutes || 0) / 60;
        const makeConsumables = (items, type) => (items || []).map((item) => {
            const secondsPerItem = Number(calculateItemSeconds(item.itemHrid) || 0);
            const count = Number(item.perHour || 0) * hours;
            return { itemHrid: item.itemHrid, type, perHour: Number(item.perHour || 0), count, secondsPerItem, totalSeconds: count * secondsPerItem };
        }).filter((item) => item.totalSeconds > 0);
        return {
            kind: "dungeon",
            itemType: summary.itemType,
            unitSeconds: Number(summary.secondsPerChest || 0),
            runSeconds: Number(summary.runSeconds || 0),
            totalSeconds: Number(summary.totalSeconds || 0),
            expectedCount: Number(summary.expectedChestCount || 0),
            partyCount: Number(summary.partyCount || 0),
            chestQuantityMultiplier: Number(summary.chestQuantityMultiplier || 1),
            entryKey: summary.dungeonEntryKeyHrid && summary.dungeonEntryKeyContributionSeconds > 0 ? { itemHrid: summary.dungeonEntryKeyHrid, totalSeconds: Number(summary.dungeonEntryKeyContributionSeconds) } : null,
            consumables: [...makeConsumables(entry.foods, "food"), ...makeConsumables(entry.drinks, "drink")],
            normalChestSecondsPerChest: Number(summary.normalChestSecondsPerChest || 0),
            totalSecondsPerNormalChest: Number(summary.totalSecondsPerNormalChest || 0),
            refinementExpectedCountPerNormalChest: Number(summary.refinementExpectedCountPerNormalChest || 0),
            refinementBaseCount: Number(summary.refinementBaseCount || 0),
        };
    }

    function getSafePanelItemName(itemHrid) {
        const localized = getLocalizedItemName(itemHrid, "");
        const fallback = state.itemDetailMap?.[itemHrid]?.name || itemHrid;
        if (!localized || localized.length > 40 || /[。！？]/.test(localized)) return fallback;
        return localized;
    }

    function getLoadoutDisplayText(action) {
        const loadoutInfo = resolveSkillingLoadout(action?.type);
        if (!loadoutInfo.loadout) {
            return isZh ? "配装: 当前装备" : "Loadout: Current";
        }
        const mode = loadoutInfo.loadout.useExactEnhancement
            ? (isZh ? "精确强化" : "Exact")
            : (isZh ? "最高强化" : "Highest");
        return isZh
            ? `配装: ${loadoutInfo.loadout.name || loadoutInfo.loadout.id} (${mode})`
            : `Loadout: ${loadoutInfo.loadout.name || loadoutInfo.loadout.id} (${mode})`;
    }

    function isAllowedEssenceDecomposeSource(essenceHrid, sourceItemHrid) {
        const rule = ESSENCE_DECOMPOSE_RULES[essenceHrid];
        if (!rule || !sourceItemHrid) {
            return false;
        }
        const itemDetail = state.itemDetailMap?.[sourceItemHrid];
        const action = findActionForItem(sourceItemHrid);
        if (rule.type === "fixed_source") {
            return sourceItemHrid === getConfiguredEssenceDecomposeSourceItemHrid(essenceHrid);
        }
        if (rule.type === "raw_skill") {
            return Boolean(action && action.type === rule.actionTypeHrid && !isProductionAction(action));
        }
        if (rule.type === "resource_skill") {
            return Boolean(action && action.type === rule.actionTypeHrid && itemDetail?.categoryHrid === "/item_categories/resource");
        }
        if (rule.type === "food_skill") {
            return Boolean(action && action.type === rule.actionTypeHrid && itemDetail?.categoryHrid === "/item_categories/food");
        }
        if (rule.type === "brewing_base") {
            return Boolean(
                sourceItemHrid.endsWith("_tea_leaf") ||
                sourceItemHrid.endsWith("_coffee_bean") ||
                (action && action.type === "/action_types/brewing")
            );
        }
        return false;
    }

    function getDecomposeSources(itemHrid) {
        if (!state.decomposeSourceIndex || state.decomposeSourceIndexItemMap !== state.itemDetailMap) {
            const index = new Map();
            for (const [sourceItemHrid, detail] of Object.entries(state.itemDetailMap || {})) {
                for (const output of detail?.alchemyDetail?.decomposeItems || []) {
                    if (!ESSENCE_DECOMPOSE_RULES[output.itemHrid]) continue;
                    if (!index.has(output.itemHrid)) index.set(output.itemHrid, new Map());
                    const sources = index.get(output.itemHrid);
                    if (!sources.has(sourceItemHrid)) sources.set(sourceItemHrid, output);
                }
            }
            state.decomposeSourceIndex = index;
            state.decomposeSourceIndexItemMap = state.itemDetailMap;
        }
        return state.decomposeSourceIndex.get(itemHrid) || new Map();
    }

    function getFixedDecomposePlan(itemHrid, stack = new Set()) {
        if (!state.calculationScopeDepth) {
            const cacheKey = stack.size ? null : `decompose:${itemHrid}`;
            return runCalculationRequest(cacheKey, () => getFixedDecomposePlan(itemHrid, stack), itemHrid);
        }
        const sourceItemHrid = FIXED_DECOMPOSE_SOURCE_RULES[itemHrid];
        if (!sourceItemHrid) {
            return null;
        }
        const catalystItemHrid = itemHrid === ENHANCING_ESSENCE_HRID ? "/items/prime_catalyst" : "";
        if (catalystItemHrid && !state.assumedMaterialSeconds) {
            const solution = getGemTransmuteSolution();
            if (solution?.enhancingEssencePlan) {
                state.itemFailureReasonCache.delete(itemHrid);
                return solution.enhancingEssencePlan;
            }
            if (solution?.failureReason) state.itemFailureReasonCache.set(itemHrid, solution.failureReason);
            return null;
        }
        if (state.fixedDecomposePlanCache.has(itemHrid)) {
            return state.fixedDecomposePlanCache.get(itemHrid);
        }
        const decomposeAction = state.actionDetailMap?.["/actions/alchemy/decompose"];
        const sourceItemDetail = state.itemDetailMap?.[sourceItemHrid];
        const match = (sourceItemDetail?.alchemyDetail?.decomposeItems || []).find((entry) => entry.itemHrid === itemHrid);
        if (!decomposeAction || !sourceItemDetail || !match) {
            const failureReason = !match
                ? (isZh ? "分解产出无效，已截断" : "Truncated: invalid decompose output")
                : getDependencyFailureReason(sourceItemHrid);
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            state.fixedDecomposePlanCache.set(itemHrid, null);
            return null;
        }

        const actionSummary = getActionSummary(decomposeAction);
        const bulkMultiplier = Math.max(1, Number(sourceItemDetail?.alchemyDetail?.bulkMultiplier || 1));
        const outputCount = Number(match.count || 0) * bulkMultiplier;
        if (!outputCount) {
            const failureReason = isZh ? "分解产出无效，已截断" : "Truncated: invalid decompose output";
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            state.fixedDecomposePlanCache.set(itemHrid, null);
            return null;
        }

        const successChance = clamp01(getAlchemyDecomposeSuccessChance(sourceItemHrid, actionSummary) * (catalystItemHrid ? 1.25 : 1));
        const efficiencyFraction = getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, actionSummary);
        const efficiencyMultiplier = 1 + efficiencyFraction;
        const expectedOutputCount = outputCount * successChance * efficiencyMultiplier;
        if (!expectedOutputCount) {
            const failureReason = isZh ? "分解期望无效，已截断" : "Truncated: invalid decompose expectation";
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            state.fixedDecomposePlanCache.set(itemHrid, null);
            return null;
        }

        const sourceStack = new Set(stack);
        sourceStack.add(itemHrid);
        const sourceItemSeconds = calculateItemSeconds(sourceItemHrid, sourceStack);
        if (sourceItemSeconds == null || !Number.isFinite(sourceItemSeconds) || sourceItemSeconds < 0) {
            state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(sourceItemHrid));
            state.fixedDecomposePlanCache.set(itemHrid, null);
            return null;
        }

        const sourceBaseSeconds = sourceItemSeconds * bulkMultiplier;
        const sourceSeconds = sourceBaseSeconds * efficiencyMultiplier;
        const teaPerAction = actionSummary.seconds / Math.max(actionSummary.teaBuffs.durationSeconds || 300, 1);
        let teaSecondsTotal = 0;
        const teas = [];
        for (const teaItemHrid of actionSummary.teaBuffs.activeTeas) {
            if (itemDependsOnCurrentRecipe(teaItemHrid, itemHrid)) {
                continue;
            }
            const teaStack = new Set(stack);
            teaStack.add(itemHrid);
            const teaSeconds = calculateItemSeconds(teaItemHrid, teaStack);
            if (teaSeconds == null) {
                continue;
            }
            const totalSeconds = teaPerAction * teaSeconds;
            teaSecondsTotal += totalSeconds;
            teas.push({ itemHrid: teaItemHrid, totalSeconds });
        }
        const catalystSeconds = catalystItemHrid ? calculateItemSeconds(catalystItemHrid, sourceStack) : 0;
        if (catalystItemHrid && (!Number.isFinite(catalystSeconds) || catalystSeconds <= 0)) {
            state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(catalystItemHrid));
            return null;
        }
        const catalystSecondsTotal = catalystSeconds * successChance * efficiencyMultiplier * (1 - actionSummary.conservationFraction);
        const totalSeconds = (actionSummary.seconds + teaSecondsTotal + sourceSeconds + catalystSecondsTotal) / expectedOutputCount;
        if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
            const failureReason = isZh ? "分解总耗时无效，已截断" : "Truncated: invalid decompose total";
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            state.fixedDecomposePlanCache.set(itemHrid, null);
            return null;
        }
        const plan = {
            itemHrid: sourceItemHrid,
            itemName: getLocalizedItemName(sourceItemHrid, sourceItemDetail?.name || sourceItemHrid),
            outputCount,
            bulkMultiplier,
            efficiencyFraction,
            successChance,
            expectedOutputCount,
            sourceItemSeconds,
            sourceBaseSeconds,
            sourceSeconds,
            catalystItemHrid,
            catalystSecondsTotal,
            teaSecondsTotal,
            teas,
            actionSeconds: actionSummary.seconds,
            totalSeconds,
            action: decomposeAction,
        };
        state.itemFailureReasonCache.delete(itemHrid);
        state.fixedDecomposePlanCache.set(itemHrid, plan);
        state.itemTooltipDataCache.delete(itemHrid);
        return plan;
    }

    function getFixedTransmutePlan(itemHrid, stack = new Set()) {
        if (!state.calculationScopeDepth) {
            const cacheKey = stack.size ? null : `transmute:${itemHrid}`;
            return runCalculationRequest(cacheKey, () => getFixedTransmutePlan(itemHrid, stack), itemHrid);
        }
        if (itemHrid === MIRROR_OF_PROTECTION_HRID && !state.assumedMaterialSeconds) {
            const solution = getGemTransmuteSolution();
            if (solution?.mirrorPlan) {
                state.itemFailureReasonCache.delete(itemHrid);
                return solution.mirrorPlan;
            }
            if (solution?.failureReason) state.itemFailureReasonCache.set(itemHrid, solution.failureReason);
            return null;
        }
        const rule = FIXED_TRANSMUTE_SOURCE_RULES[itemHrid];
        if (!rule) {
            return null;
        }
        if (state.fixedTransmutePlanCache.has(itemHrid)) {
            return state.fixedTransmutePlanCache.get(itemHrid);
        }

        const transmuteAction = state.actionDetailMap?.[rule.actionHrid || "/actions/alchemy/transmute"];
        const sourceItemHrid = rule.sourceItemHrid;
        const sourceItemDetail = state.itemDetailMap?.[sourceItemHrid];
        const transmuteDrop = (sourceItemDetail?.alchemyDetail?.transmuteDropTable || []).find((drop) => drop?.itemHrid === itemHrid);
        if (!transmuteAction || !sourceItemDetail || !transmuteDrop) {
            const failureReason = !transmuteDrop
                ? (isZh ? "转化产出无效，已截断" : "Truncated: invalid transmute output")
                : getDependencyFailureReason(sourceItemHrid);
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            state.fixedTransmutePlanCache.set(itemHrid, null);
            return null;
        }

        const actionSummary = getActionSummary(transmuteAction);
        const successChance = clamp01(getAlchemyTransmuteSuccessChance(sourceItemHrid, actionSummary) + getAlchemyTransmuteCatalystSuccessBonus(rule.catalystItemHrid || ""));
        const efficiencyFraction = getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, actionSummary);
        const efficiencyMultiplier = Math.max(1 + efficiencyFraction, 1);
        const averageTargetCount = ((Number(transmuteDrop.minCount || 0) + Number(transmuteDrop.maxCount || 0)) / 2) * Number(transmuteDrop.dropRate || 0);
        const expectedOutputCount = successChance * averageTargetCount * efficiencyMultiplier;
        if (!Number.isFinite(expectedOutputCount) || expectedOutputCount <= 0) {
            const failureReason = isZh ? "转化期望无效，已截断" : "Truncated: invalid transmute expectation";
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            state.fixedTransmutePlanCache.set(itemHrid, null);
            return null;
        }

        const sourceStack = new Set(stack);
        sourceStack.add(itemHrid);
        const sourceItemSeconds = calculateItemSeconds(sourceItemHrid, sourceStack);
        if (sourceItemSeconds == null || !Number.isFinite(sourceItemSeconds) || sourceItemSeconds < 0) {
            const reason = getDependencyFailureReason(sourceItemHrid);
            state.itemFailureReasonCache.set(itemHrid, reason);
            if (!isRecursiveDependencyFailureReason(reason)) {
                state.fixedTransmutePlanCache.set(itemHrid, null);
            }
            return null;
        }

        const teaPerAction = Number(actionSummary.seconds || 0) / Math.max(actionSummary.teaBuffs.durationSeconds || 300, 1);
        let teaSecondsTotal = 0;
        const teas = [];
        for (const teaItemHrid of actionSummary.teaBuffs.activeTeas) {
            if (itemDependsOnCurrentRecipe(teaItemHrid, itemHrid)) {
                continue;
            }
            const teaStack = new Set(stack);
            teaStack.add(itemHrid);
            const teaSeconds = calculateItemSeconds(teaItemHrid, teaStack);
            if (teaSeconds == null || !Number.isFinite(teaSeconds) || teaSeconds < 0) {
                continue;
            }
            const totalSeconds = teaPerAction * teaSeconds;
            teaSecondsTotal += totalSeconds;
            teas.push({ itemHrid: teaItemHrid, totalSeconds });
        }

        let catalystSecondsTotal = 0;
        if (rule.catalystItemHrid) {
            const catalystSeconds = calculateItemSeconds(rule.catalystItemHrid, new Set([...stack, itemHrid]));
            if (Number.isFinite(catalystSeconds) && catalystSeconds > 0) {
                catalystSecondsTotal = catalystSeconds * successChance * efficiencyMultiplier * (1 - actionSummary.conservationFraction);
            }
        }

        const sourceSeconds = sourceItemSeconds * efficiencyMultiplier;
        let sideOutputSeconds = 0;
        const sideOutputs = [];
        let expectedStarFragments = 0;
        for (const drop of sourceItemDetail.alchemyDetail?.transmuteDropTable || []) {
            if (!drop?.itemHrid || drop.itemHrid === itemHrid) {
                continue;
            }
            const averageCount = (Number(drop.minCount || 0) + Number(drop.maxCount || 0)) / 2;
            const expectedCount = successChance * Number(drop.dropRate || 0) * averageCount * efficiencyMultiplier;
            if (!Number.isFinite(expectedCount) || expectedCount <= 0) {
                continue;
            }
            if (itemHrid === MIRROR_OF_PROTECTION_HRID && drop.itemHrid === STAR_FRAGMENT_HRID) {
                expectedStarFragments += expectedCount;
                continue;
            }
            // Keep gem fragments out of this offset; Sunstone is valued through the mirror chain.
            if (itemHrid === "/items/mirror_of_protection" && GEM_FRAGMENT_ITEM_HRIDS.has(drop.itemHrid)) {
                continue;
            }
            const outputStack = new Set(stack);
            outputStack.add(itemHrid);
            const outputSeconds = calculateItemSeconds(drop.itemHrid, outputStack);
            if (outputSeconds == null || !Number.isFinite(outputSeconds) || outputSeconds <= 0) {
                continue;
            }
            const expectedSeconds = expectedCount * outputSeconds;
            sideOutputSeconds += expectedSeconds;
            sideOutputs.push({
                itemHrid: drop.itemHrid,
                itemName: getLocalizedItemName(drop.itemHrid, state.itemDetailMap?.[drop.itemHrid]?.name || drop.itemHrid),
                expectedCount,
                outputSeconds,
                expectedSeconds,
            });
        }

        const netSeconds = Math.max(0, Number(actionSummary.seconds || 0) + teaSecondsTotal + catalystSecondsTotal + sourceSeconds - sideOutputSeconds);
        const totalSeconds = netSeconds / expectedOutputCount;
        if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
            const failureReason = isZh ? "转化总耗时无效，已截断" : "Truncated: invalid transmute total";
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            state.fixedTransmutePlanCache.set(itemHrid, null);
            return null;
        }

        const plan = {
            itemHrid: sourceItemHrid,
            itemName: getLocalizedItemName(sourceItemHrid, sourceItemDetail?.name || sourceItemHrid),
            successChance,
            sourceItemSeconds,
            sourceSeconds,
            teaSecondsTotal,
            teas,
            catalystItemHrid: rule.catalystItemHrid || "",
            catalystSecondsTotal,
            sideOutputSeconds,
            netSeconds,
            expectedStarFragments,
            actionSeconds: Number(actionSummary.seconds || 0),
            rawActionSeconds: actionSummary.seconds,
            efficiencyFraction,
            efficiencyMultiplier,
            expectedOutputCount,
            averageTargetCount,
            transmuteDropRate: Number(transmuteDrop.dropRate || 0),
            totalSeconds,
            sideOutputs,
            action: transmuteAction,
        };
        state.itemFailureReasonCache.delete(itemHrid);
        state.fixedTransmutePlanCache.set(itemHrid, plan);
        state.itemTooltipDataCache.delete(itemHrid);
        return plan;
    }

    function getFixedAttachedRareTooltipPlan(itemHrid, stack = new Set()) {
        if (!state.calculationScopeDepth) {
            const cacheKey = stack.size ? null : `attached-rare:${itemHrid}`;
            return runCalculationRequest(cacheKey, () => getFixedAttachedRareTooltipPlan(itemHrid, stack), itemHrid);
        }
        const rule = FIXED_ATTACHED_RARE_TOOLTIP_SOURCE_RULES[itemHrid];
        if (!rule) {
            return null;
        }
        if (state.fixedAttachedRareTooltipPlanCache.has(itemHrid)) {
            return state.fixedAttachedRareTooltipPlanCache.get(itemHrid);
        }

        loadTimeCalculatorData();
        const sourceItemCandidates = itemHrid === "/items/thread_of_expertise" && state.radiantFabricThreadSource
            ? ["/items/radiant_robe_top"]
            : [rule.sourceItemHrid, ...(rule.fallbackSourceItemHrids || [])];
        const plan = buildAttachedRareTooltipPlan(itemHrid, rule, sourceItemCandidates, stack);
        if (plan) {
            state.itemFailureReasonCache.delete(itemHrid);
            state.itemTooltipDataCache.delete(itemHrid);
        }
        state.fixedAttachedRareTooltipPlanCache.set(itemHrid, plan);
        return plan;
    }

    function buildAttachedRareTooltipPlan(itemHrid, rule, sourceItemCandidates, stack) {
        const transmuteAction = state.actionDetailMap?.["/actions/alchemy/transmute"];
        let sourceItemHrid = sourceItemCandidates[0];
        let sourceItemDetail = null;
        let targetDrop = null;
        for (const candidateItemHrid of sourceItemCandidates) {
            const candidateItemDetail = state.itemDetailMap?.[candidateItemHrid];
            const candidateTargetDrop = (candidateItemDetail?.alchemyDetail?.transmuteDropTable || [])
                .find((drop) => drop?.itemHrid === itemHrid);
            if (!candidateItemDetail || !candidateTargetDrop) {
                continue;
            }
            sourceItemHrid = candidateItemHrid;
            sourceItemDetail = candidateItemDetail;
            targetDrop = candidateTargetDrop;
            break;
        }
        if (!transmuteAction || !sourceItemDetail || !targetDrop) {
            const failureReason = !targetDrop
                ? (isZh ? "转化产出无效，已截断" : "Truncated: invalid transmute output")
                : getDependencyFailureReason(sourceItemHrid);
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            return null;
        }

        const actionSummary = getActionSummary(transmuteAction);
        const baseSuccessChance = getAlchemyTransmuteSuccessChance(sourceItemHrid, actionSummary);
        const catalystSuccessBonus = getAlchemyTransmuteCatalystSuccessBonus(
            rule.catalystItemHrid || "",
            rule.catalystSuccessBonus || 0
        );
        const successChance = clamp01(baseSuccessChance + catalystSuccessBonus);
        const efficiencyFraction = getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, actionSummary);
        const efficiencyMultiplier = Math.max(1 + efficiencyFraction, 1);
        const averageTargetCount =
            ((Number(targetDrop.minCount || 0) + Number(targetDrop.maxCount || 0)) / 2) *
            Number(targetDrop.dropRate || 0);
        const directTargetExpectedCount = successChance * averageTargetCount * efficiencyMultiplier;
        if (!Number.isFinite(directTargetExpectedCount) || directTargetExpectedCount <= 0) {
            const failureReason = isZh ? "转化期望无效，已截断" : "Truncated: invalid transmute expectation";
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            return null;
        }

        const sourceStack = new Set(stack);
        sourceStack.add(itemHrid);
        const sourceItemRelation = getItemSecondsLinearRelationToTarget(sourceItemHrid, itemHrid, sourceStack);
        if (!sourceItemRelation ||
            !Number.isFinite(sourceItemRelation.baseSeconds) ||
            sourceItemRelation.baseSeconds < 0 ||
            !Number.isFinite(sourceItemRelation.targetSecondsCoefficient) ||
            sourceItemRelation.targetSecondsCoefficient < 0) {
            state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(sourceItemHrid));
            return null;
        }
        const inputBaseSecondsTotal = Number(sourceItemRelation.baseSeconds || 0) * efficiencyMultiplier;
        const inputTargetSecondsCoefficient = Number(sourceItemRelation.targetSecondsCoefficient || 0) * efficiencyMultiplier;

        const teaPerAction = Number(actionSummary.seconds || 0) / Math.max(actionSummary.teaBuffs.durationSeconds || 300, 1);
        let teaSecondsTotal = 0;
        const teas = [];
        for (const teaItemHrid of actionSummary.teaBuffs.activeTeas || []) {
            if (itemDependsOnCurrentRecipe(teaItemHrid, itemHrid)) {
                continue;
            }
            const teaStack = new Set(stack);
            teaStack.add(itemHrid);
            const teaSeconds = calculateItemSeconds(teaItemHrid, teaStack);
            if (teaSeconds == null || !Number.isFinite(teaSeconds) || teaSeconds < 0) {
                continue;
            }
            const totalSeconds = teaPerAction * teaSeconds;
            teaSecondsTotal += totalSeconds;
            teas.push({ itemHrid: teaItemHrid, totalSeconds });
        }

        let catalystBaseSecondsTotal = 0;
        let catalystTargetSecondsCoefficient = 0;
        if (rule.catalystItemHrid) {
            const catalystStack = new Set(stack);
            catalystStack.add(itemHrid);
            const catalystRelation = getItemSecondsLinearRelationToTarget(rule.catalystItemHrid, itemHrid, catalystStack);
            if (!catalystRelation ||
                !Number.isFinite(catalystRelation.baseSeconds) ||
                catalystRelation.baseSeconds < 0 ||
                !Number.isFinite(catalystRelation.targetSecondsCoefficient) ||
                catalystRelation.targetSecondsCoefficient < 0) {
                state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(rule.catalystItemHrid));
                return null;
            }
            const catalystConsumptionPerAction = successChance * efficiencyMultiplier * (1 - actionSummary.conservationFraction);
            catalystBaseSecondsTotal = Math.max(0, Number(catalystRelation.baseSeconds || 0)) * catalystConsumptionPerAction;
            catalystTargetSecondsCoefficient = Math.max(0, Number(catalystRelation.targetSecondsCoefficient || 0)) * catalystConsumptionPerAction;
        }

        const inputAttachedTargetExpectedCount =
            efficiencyMultiplier * Math.max(0, Number(getAttachedRareYieldPerItem(sourceItemHrid, itemHrid) || 0));

        let knownOutputSeconds = 0;
        let knownOutputAttachedTargetExpectedCount = 0;
        const sideOutputs = [];
        for (const drop of sourceItemDetail.alchemyDetail?.transmuteDropTable || []) {
            if (!drop?.itemHrid || drop.itemHrid === itemHrid) {
                continue;
            }
            const averageCount = (Number(drop.minCount || 0) + Number(drop.maxCount || 0)) / 2;
            const expectedCount = successChance * Number(drop.dropRate || 0) * averageCount * efficiencyMultiplier;
            if (!Number.isFinite(expectedCount) || expectedCount <= 0) {
                continue;
            }
            const outputStack = new Set(stack);
            outputStack.add(itemHrid);
            const outputSeconds = calculateItemSeconds(drop.itemHrid, outputStack);
            const attachedRare = Math.max(0, Number(getAttachedRareYieldPerItem(drop.itemHrid, itemHrid) || 0));
            const attachedExpectedCount = expectedCount * attachedRare;
            const expectedSeconds = Number.isFinite(outputSeconds) && outputSeconds >= 0
                ? expectedCount * Math.max(0, Number(outputSeconds || 0))
                : 0;
            knownOutputSeconds += expectedSeconds;
            knownOutputAttachedTargetExpectedCount += attachedExpectedCount;
            sideOutputs.push({
                itemHrid: drop.itemHrid,
                itemName: getLocalizedItemName(drop.itemHrid, state.itemDetailMap?.[drop.itemHrid]?.name || drop.itemHrid),
                expectedCount,
                outputSeconds: Number.isFinite(outputSeconds) ? Math.max(0, Number(outputSeconds || 0)) : 0,
                expectedSeconds,
                attachedExpectedCount,
            });
        }

        const effectiveTargetExpectedCount =
            directTargetExpectedCount +
            inputAttachedTargetExpectedCount -
            knownOutputAttachedTargetExpectedCount -
            inputTargetSecondsCoefficient -
            catalystTargetSecondsCoefficient;
        if (!Number.isFinite(effectiveTargetExpectedCount) || effectiveTargetExpectedCount <= 0) {
            const failureReason = isZh ? "转化总期望无效，已截断" : "Truncated: invalid transmute denominator";
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            return null;
        }

        const totalSeconds =
            (inputBaseSecondsTotal + Number(actionSummary.seconds || 0) + teaSecondsTotal + catalystBaseSecondsTotal - knownOutputSeconds) /
            effectiveTargetExpectedCount;
        if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
            const failureReason = isZh ? "转化总耗时无效，已截断" : "Truncated: invalid transmute total";
            state.itemFailureReasonCache.set(itemHrid, failureReason);
            return null;
        }

        const sourceItemSeconds =
            Number(sourceItemRelation.baseSeconds || 0) +
            Number(sourceItemRelation.targetSecondsCoefficient || 0) * totalSeconds;
        const inputSecondsTotal = inputBaseSecondsTotal + inputTargetSecondsCoefficient * totalSeconds;
        const catalystSecondsTotal = catalystBaseSecondsTotal + catalystTargetSecondsCoefficient * totalSeconds;

        return {
            targetItemHrid: itemHrid,
            targetItemName: getLocalizedItemName(itemHrid, state.itemDetailMap?.[itemHrid]?.name || itemHrid),
            itemHrid: sourceItemHrid,
            itemName: getLocalizedItemName(sourceItemHrid, sourceItemDetail?.name || sourceItemHrid),
            catalystItemHrid: rule.catalystItemHrid || "",
            catalystItemName: rule.catalystItemHrid
                ? getLocalizedItemName(rule.catalystItemHrid, state.itemDetailMap?.[rule.catalystItemHrid]?.name || rule.catalystItemHrid)
                : "",
            successChance,
            baseSuccessChance,
            catalystSuccessBonus,
            efficiencyFraction,
            efficiencyMultiplier,
            directTargetExpectedCount,
            inputAttachedTargetExpectedCount,
            knownOutputAttachedTargetExpectedCount,
            effectiveTargetExpectedCount,
            sourceItemSeconds,
            sourceItemBaseSeconds: Number(sourceItemRelation.baseSeconds || 0),
            sourceItemTargetSecondsCoefficient: Number(sourceItemRelation.targetSecondsCoefficient || 0),
            inputBaseSecondsTotal,
            inputTargetSecondsCoefficient,
            inputSecondsTotal,
            catalystBaseSecondsTotal,
            catalystTargetSecondsCoefficient,
            catalystSecondsTotal,
            knownOutputSeconds,
            teaSecondsTotal,
            teas,
            actionSeconds: Number(actionSummary.seconds || 0),
            totalSeconds,
            targetDropRate: Number(targetDrop.dropRate || 0),
            targetAverageCount: (Number(targetDrop.minCount || 0) + Number(targetDrop.maxCount || 0)) / 2,
            sideOutputs,
            action: transmuteAction,
        };
    }

    function getEssenceDecomposePlan(itemHrid, stack = new Set()) {
        if (!state.calculationScopeDepth) {
            const cacheKey = stack.size ? null : `essence:${itemHrid}`;
            return runCalculationRequest(cacheKey, () => getEssenceDecomposePlan(itemHrid, stack), itemHrid);
        }
        const rule = ESSENCE_DECOMPOSE_RULES[itemHrid];
        if (!rule) {
            return null;
        }
        if (state.essencePlanCache.has(itemHrid)) {
            return state.essencePlanCache.get(itemHrid);
        }
        const decomposeAction = state.actionDetailMap?.["/actions/alchemy/decompose"];
        if (!decomposeAction) {
            return null;
        }
        const actionSummary = getActionSummary(decomposeAction);
        let best = null;
        let failureReason = "";
        for (const [sourceItemHrid, match] of getDecomposeSources(itemHrid)) {
            if (!isAllowedEssenceDecomposeSource(itemHrid, sourceItemHrid)) {
                continue;
            }
            const itemDetail = state.itemDetailMap[sourceItemHrid];
            const bulkMultiplier = Math.max(1, Number(itemDetail?.alchemyDetail?.bulkMultiplier || 1));
            const outputCount = Number(match.count || 0) * bulkMultiplier;
            if (!outputCount) {
                failureReason = isZh ? "分解产出无效，已截断" : "Truncated: invalid decompose output";
                continue;
            }
            const successChance = getAlchemyDecomposeSuccessChance(sourceItemHrid, actionSummary);
            const efficiencyFraction = getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, actionSummary);
            const efficiencyMultiplier = 1 + efficiencyFraction;
            const expectedOutputCount = outputCount * successChance * efficiencyMultiplier;
            if (!expectedOutputCount) {
                failureReason = isZh ? "分解期望无效，已截断" : "Truncated: invalid decompose expectation";
                continue;
            }

            const sourceStack = new Set(stack);
            sourceStack.add(itemHrid);
            const sourceItemSeconds = calculateItemSeconds(sourceItemHrid, sourceStack);
            if (sourceItemSeconds == null || !Number.isFinite(sourceItemSeconds) || sourceItemSeconds < 0) {
                failureReason = getDependencyFailureReason(sourceItemHrid);
                continue;
            }

            const sourceBaseSeconds = sourceItemSeconds * bulkMultiplier;
            const sourceSeconds = sourceBaseSeconds * efficiencyMultiplier;
            const teaPerAction = actionSummary.seconds / Math.max(actionSummary.teaBuffs.durationSeconds || 300, 1);
            const teaRelations = [];
            for (const teaItemHrid of actionSummary.teaBuffs.activeTeas) {
                let relation;
                if (itemDependsOnCurrentRecipe(teaItemHrid, itemHrid)) {
                    relation = getDependentTeaTimeRelation(teaItemHrid, itemHrid, new Set(sourceStack));
                } else {
                    const teaSeconds = calculateItemSeconds(teaItemHrid, new Set(sourceStack));
                    if (Number.isFinite(teaSeconds) && teaSeconds >= 0) {
                        relation = { baseSeconds: teaSeconds, targetSecondsCoefficient: 0 };
                    }
                }
                if (relation) teaRelations.push({ itemHrid: teaItemHrid, ...relation });
            }
            const fixedTeaSeconds = teaPerAction * teaRelations.reduce((sum, tea) => sum + tea.baseSeconds, 0);
            const teaCoefficient = teaPerAction * teaRelations.reduce((sum, tea) => sum + tea.targetSecondsCoefficient, 0);
            const totalSeconds = (actionSummary.seconds + fixedTeaSeconds + sourceSeconds) / (expectedOutputCount - teaCoefficient);
            if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
                failureReason = isZh ? "分解总耗时无效，已截断" : "Truncated: invalid decompose total";
                continue;
            }
            const sourceName = getLocalizedItemName(sourceItemHrid, itemDetail?.name || sourceItemHrid);
            if (!best || totalSeconds < best.totalSeconds) {
                const teas = teaRelations.map((tea) => ({
                    itemHrid: tea.itemHrid,
                    totalSeconds: teaPerAction * (tea.baseSeconds + tea.targetSecondsCoefficient * totalSeconds),
                }));
                best = {
                    itemHrid: sourceItemHrid,
                    itemName: sourceName,
                    outputCount,
                    bulkMultiplier,
                    efficiencyFraction,
                    successChance,
                    expectedOutputCount,
                    sourceItemSeconds,
                    sourceBaseSeconds,
                    sourceSeconds,
                    teas,
                    teaSecondsTotal: teas.reduce((sum, tea) => sum + tea.totalSeconds, 0),
                    actionSeconds: actionSummary.seconds,
                    totalSeconds,
                    action: decomposeAction,
                };
            }
        }
        if (best) {
            state.itemFailureReasonCache.delete(itemHrid);
        } else if (rule.type === "fixed_source") {
            const configuredSourceItemHrid = getConfiguredEssenceDecomposeSourceItemHrid(itemHrid);
            state.itemFailureReasonCache.set(itemHrid, failureReason || getDependencyFailureReason(configuredSourceItemHrid));
        } else if (failureReason) {
            state.itemFailureReasonCache.set(itemHrid, failureReason);
        }
        state.essencePlanCache.set(itemHrid, best);
        state.itemTooltipDataCache.delete(itemHrid);
        return best;
    }

    function getItemCalculationDetail(itemHrid, actionBreakdown = null) {
        if (itemHrid === SUNSTONE_HRID) {
            return isZh ? "由转化产出的贤者之石和星光碎片倒推时间价值" : "Time value inferred from transmuting into Philosopher's Stone and Star Fragments";
        }
        if (itemHrid === STAR_FRAGMENT_HRID) {
            return isZh ? "由保护之镜转化推算，计入返还的镜子、太阳石和贤者之石" : "Inferred from mirror transmutation, including returned mirrors, Sunstone and Philosopher's Stone";
        }
        if (LOOT_CONTAINER_HRIDS.has(itemHrid)) {
            return isZh ? "按开箱奖励的期望时间价值计算" : "Time value based on expected loot rewards";
        }
        if (itemHrid === LABYRINTH_TOKEN_HRID) {
            return isZh ? "按迷宫商店兑换加工卷轴折算" : "Equivalent time based on the Labyrinth shop Processing Scroll exchange";
        }
        if (TASK_SHOP_VALUE_ITEM_HRIDS.has(itemHrid)) {
            return isZh ? "按任务商店的大陨石舱兑换比例折算" : "Equivalent time based on the task shop Large Meteorite Cache exchange";
        }
        if (CRATE_MIRROR_SOURCE_HRIDS.has(itemHrid)) {
            const plan = getStructuredTooltipBreakdown(itemHrid);
            if (!plan) return "";
            return isZh ? `每箱折合 ${formatPreciseNumber(plan.mirrorEquivalents)} 面保护之镜` : `${formatPreciseNumber(plan.mirrorEquivalents)} mirror equivalents per crate`;
        }
        if (isMissingDerivedRuntimeState()) {
            ensureRuntimeStateFresh();
        }
        if (ZERO_TIME_COMBAT_ESSENCE_HRIDS.has(itemHrid)) {
            return isZh ? "战斗精华耗时按 0 计算" : "Combat essence time is treated as zero";
        }
        const timeCalculatorEntry = getConfiguredTimeCalculatorEntry(itemHrid);
        if (timeCalculatorEntry) {
            const summary = getTimeCalculatorEntrySummary(timeCalculatorEntry);
            if (summary.itemType === "combat_drop") {
                return [
                    isZh ? `24小时产量${formatNumber(summary.quantityPer24h)}` : `24h qty ${formatNumber(summary.quantityPer24h)}`,
                    isZh ? `食物${formatAutoDuration(summary.foodSeconds)}` : `food ${formatAutoDuration(summary.foodSeconds)}`,
                    isZh ? `饮料${formatAutoDuration(summary.drinkSeconds)}` : `drink ${formatAutoDuration(summary.drinkSeconds)}`,
                ].join(" | ");
                }
                return [
                    isZh ? `\u5355\u6b21\u5730\u7262${formatAutoDuration(summary.runMinutes * 60)}` : `run ${formatAutoDuration(summary.runMinutes * 60)}`,
                    ...(summary.dungeonEntryKeySeconds > 0
                        ? [isZh ? `\u5730\u7262\u94a5\u5319${formatAutoDuration(summary.dungeonEntryKeySeconds)}` : `entry key ${formatAutoDuration(summary.dungeonEntryKeySeconds)}`]
                        : []),
                    isZh
                        ? `${summary.itemType === "refinement_chest" ? "\u7cbe\u70bc\u7bb1\u5b50\u671f\u671b" : "\u5b9d\u7bb1\u671f\u671b"}${formatNumber(summary.expectedChestCount)}`
                        : `exp ${formatNumber(summary.expectedChestCount)}`,
                    isZh ? `\u98df\u7269${formatAutoDuration(summary.foodSeconds)}` : `food ${formatAutoDuration(summary.foodSeconds)}`,
                    isZh ? `\u996e\u6599${formatAutoDuration(summary.drinkSeconds)}` : `drink ${formatAutoDuration(summary.drinkSeconds)}`,
                ].join(" | ");
                return [
                isZh ? `单次地牢${formatAutoDuration(summary.runMinutes * 60)}` : `run ${formatAutoDuration(summary.runMinutes * 60)}`,
                ...(summary.dungeonEntryKeySeconds > 0
                    ? [isZh ? `地牢钥匙${formatAutoDuration(summary.dungeonEntryKeySeconds)}` : `entry key ${formatAutoDuration(summary.dungeonEntryKeySeconds)}`]
                    : []),
                isZh ? `宝箱期望${formatNumber(summary.expectedChestCount)}` : `exp ${formatNumber(summary.expectedChestCount)}`,
                isZh ? `食物${formatAutoDuration(summary.foodSeconds)}` : `food ${formatAutoDuration(summary.foodSeconds)}`,
                isZh ? `饮料${formatAutoDuration(summary.drinkSeconds)}` : `drink ${formatAutoDuration(summary.drinkSeconds)}`,
            ].join(" | ");
        }
        const dungeonMaterialPlan = getDungeonMaterialPlan(itemHrid);
        if (dungeonMaterialPlan) {
            return [
                isZh ? `宝箱${formatAutoDuration(dungeonMaterialPlan.chestSeconds)}` : `chest ${formatAutoDuration(dungeonMaterialPlan.chestSeconds)}`,
                isZh ? `钥匙净耗${formatAutoDuration(dungeonMaterialPlan.netKeySeconds)}` : `net key cost ${formatAutoDuration(dungeonMaterialPlan.netKeySeconds)}`,
                isZh ? `直掉${formatNumber(dungeonMaterialPlan.directExpected)}` : `drop ${formatNumber(dungeonMaterialPlan.directExpected)}`,
                isZh ? `代币换算${formatNumber(dungeonMaterialPlan.shopExpected)}` : `shop ${formatNumber(dungeonMaterialPlan.shopExpected)}`,
                ...(dungeonMaterialPlan.conversion?.targetCount > 0
                    ? [isZh ? `转化额外产出${formatPreciseNumber(dungeonMaterialPlan.conversion.targetCount)}` : `transmuted +${formatPreciseNumber(dungeonMaterialPlan.conversion.targetCount)}`]
                    : []),
                isZh ? `总期望${formatNumber(dungeonMaterialPlan.totalExpected)}` : `exp ${formatNumber(dungeonMaterialPlan.totalExpected)}`,
            ].join(" | ");
        }
        const shopPurchaseTimeInfo = getGeneralShopPurchaseTimeInfo(itemHrid);
        if (shopPurchaseTimeInfo) {
            return [
                isZh ? `\u5546\u5e97\u8d2d\u4e70${formatPreciseNumber(shopPurchaseTimeInfo.coinCost)}\u91d1\u5e01` : `shop ${formatPreciseNumber(shopPurchaseTimeInfo.coinCost)} coins`,
                isZh ? `1M\u91d1\u5e01\u8017\u65f6${formatAutoDuration(shopPurchaseTimeInfo.coinTimeInfo.secondsPerMillion)}` : `1M coins ${formatAutoDuration(shopPurchaseTimeInfo.coinTimeInfo.secondsPerMillion)}`,
            ].join(" | ");
        }
        if (!isCoinTimeEnabled() && getGeneralShopPurchaseInfo(itemHrid)) {
            return isZh ? "\u5546\u5e97\u8d2d\u4e70" : "Shop purchase";
        }
        if (getGeneralShopPurchaseInfo(itemHrid)) {
            return isZh ? "\u5546\u5e97\u8d2d\u4e70 | \u91d1\u5e01\u65f6\u95f4\u4e0d\u53ef\u7528" : "Shop purchase | Coin time unavailable";
        }
        const fixedAttachedRareTooltipPlan = getFixedAttachedRareTooltipPlan(itemHrid);
        if (fixedAttachedRareTooltipPlan) {
            const parts = [
                isZh ? `单次转化${formatAutoDuration(fixedAttachedRareTooltipPlan.actionSeconds)}` : `transmute ${formatAutoDuration(fixedAttachedRareTooltipPlan.actionSeconds)}`,
                isZh ? `效率${formatSignedPercent(fixedAttachedRareTooltipPlan.efficiencyFraction * 100, 2)}` : `eff ${formatSignedPercent(fixedAttachedRareTooltipPlan.efficiencyFraction * 100, 2)}`,
                isZh ? `成功${formatPercent(fixedAttachedRareTooltipPlan.successChance * 100, 2)}` : `succ ${formatPercent(fixedAttachedRareTooltipPlan.successChance * 100, 2)}`,
                isZh ? `总期望${formatAttachedRareNumber(fixedAttachedRareTooltipPlan.effectiveTargetExpectedCount)}` : `exp ${formatAttachedRareNumber(fixedAttachedRareTooltipPlan.effectiveTargetExpectedCount)}`,
            ];
            if (Number.isFinite(fixedAttachedRareTooltipPlan.inputAttachedTargetExpectedCount) && fixedAttachedRareTooltipPlan.inputAttachedTargetExpectedCount > 0) {
                parts.push(
                    isZh
                        ? `输入附带${formatAttachedRareNumber(fixedAttachedRareTooltipPlan.inputAttachedTargetExpectedCount)}`
                        : `input extra ${formatAttachedRareNumber(fixedAttachedRareTooltipPlan.inputAttachedTargetExpectedCount)}`
                );
            }
            if (Number.isFinite(fixedAttachedRareTooltipPlan.knownOutputAttachedTargetExpectedCount) && fixedAttachedRareTooltipPlan.knownOutputAttachedTargetExpectedCount > 0) {
                parts.push(
                    isZh
                        ? `产出附带抵扣${formatAttachedRareNumber(fixedAttachedRareTooltipPlan.knownOutputAttachedTargetExpectedCount)}`
                        : `output extra ${formatAttachedRareNumber(fixedAttachedRareTooltipPlan.knownOutputAttachedTargetExpectedCount)}`
                );
            }
            if (Number.isFinite(fixedAttachedRareTooltipPlan.teaSecondsTotal) && fixedAttachedRareTooltipPlan.teaSecondsTotal > 0) {
                parts.push(isZh ? `单次茶${formatAutoDuration(fixedAttachedRareTooltipPlan.teaSecondsTotal)}` : `tea ${formatAutoDuration(fixedAttachedRareTooltipPlan.teaSecondsTotal)}`);
            }
            if (Number.isFinite(fixedAttachedRareTooltipPlan.catalystSecondsTotal) && fixedAttachedRareTooltipPlan.catalystSecondsTotal > 0) {
                parts.push(isZh ? `单次催化剂${formatAutoDuration(fixedAttachedRareTooltipPlan.catalystSecondsTotal)}` : `cat ${formatAutoDuration(fixedAttachedRareTooltipPlan.catalystSecondsTotal)}`);
            }
            if (Number.isFinite(fixedAttachedRareTooltipPlan.sourceItemSeconds) && fixedAttachedRareTooltipPlan.sourceItemSeconds > 0) {
                parts.push(isZh ? `原料Time${formatAutoDuration(fixedAttachedRareTooltipPlan.sourceItemSeconds)}` : `src ${formatAutoDuration(fixedAttachedRareTooltipPlan.sourceItemSeconds)}`);
            }
            if (Number.isFinite(fixedAttachedRareTooltipPlan.knownOutputSeconds) && fixedAttachedRareTooltipPlan.knownOutputSeconds > 0) {
                parts.push(
                    isZh
                        ? `副产物抵扣${formatAutoDuration(fixedAttachedRareTooltipPlan.knownOutputSeconds)}`
                        : `side ${formatAutoDuration(fixedAttachedRareTooltipPlan.knownOutputSeconds)}`
                );
            }
            return parts.join(" | ");
        }
        const fixedDecomposePlan = getFixedDecomposePlan(itemHrid);
        if (fixedDecomposePlan) {
            const parts = [
                isZh ? `单次分解${formatAutoDuration(fixedDecomposePlan.actionSeconds)}` : `decomp ${formatAutoDuration(fixedDecomposePlan.actionSeconds)}`,
                isZh ? `效率${formatSignedPercent(fixedDecomposePlan.efficiencyFraction * 100, 2)}` : `eff ${formatSignedPercent(fixedDecomposePlan.efficiencyFraction * 100, 2)}`,
                isZh ? `成功${formatPercent(fixedDecomposePlan.successChance * 100, 2)}` : `succ ${formatPercent(fixedDecomposePlan.successChance * 100, 2)}`,
            ];
            if (Number.isFinite(fixedDecomposePlan.teaSecondsTotal) && fixedDecomposePlan.teaSecondsTotal > 0) {
                parts.push(isZh ? `单次茶${formatAutoDuration(fixedDecomposePlan.teaSecondsTotal)}` : `tea ${formatAutoDuration(fixedDecomposePlan.teaSecondsTotal)}`);
            }
            if (Number.isFinite(fixedDecomposePlan.sourceItemSeconds) && fixedDecomposePlan.sourceItemSeconds > 0) {
                parts.push(
                    isZh
                        ? `原料Time${formatAutoDuration(fixedDecomposePlan.sourceItemSeconds)}`
                        : `src ${formatAutoDuration(fixedDecomposePlan.sourceItemSeconds)}`
                );
            }
            if (Number.isFinite(fixedDecomposePlan.sourceSeconds) && fixedDecomposePlan.sourceSeconds > 0) {
                parts.push(
                    isZh
                        ? `本次原料${formatAutoDuration(fixedDecomposePlan.sourceSeconds)}`
                        : `mat ${formatAutoDuration(fixedDecomposePlan.sourceSeconds)}`
                );
            }
            return parts.join(" | ");
        }
        const fixedTransmutePlan = getFixedTransmutePlan(itemHrid);
        if (fixedTransmutePlan) {
            const parts = [
                isZh ? `单次转化${formatAutoDuration(fixedTransmutePlan.actionSeconds)}` : `transmute ${formatAutoDuration(fixedTransmutePlan.actionSeconds)}`,
                isZh ? `效率${formatSignedPercent(fixedTransmutePlan.efficiencyFraction * 100, 2)}` : `eff ${formatSignedPercent(fixedTransmutePlan.efficiencyFraction * 100, 2)}`,
                isZh ? `成功${formatPercent(fixedTransmutePlan.successChance * 100, 2)}` : `succ ${formatPercent(fixedTransmutePlan.successChance * 100, 2)}`,
                isZh ? `期望产出${formatNumber(fixedTransmutePlan.expectedOutputCount)}` : `exp ${formatNumber(fixedTransmutePlan.expectedOutputCount)}`,
            ];
            if (Number.isFinite(fixedTransmutePlan.teaSecondsTotal) && fixedTransmutePlan.teaSecondsTotal > 0) {
                parts.push(isZh ? `单次茶${formatAutoDuration(fixedTransmutePlan.teaSecondsTotal)}` : `tea ${formatAutoDuration(fixedTransmutePlan.teaSecondsTotal)}`);
            }
            if (Number.isFinite(fixedTransmutePlan.sourceItemSeconds) && fixedTransmutePlan.sourceItemSeconds > 0) {
                parts.push(isZh ? `原料Time${formatAutoDuration(fixedTransmutePlan.sourceItemSeconds)}` : `src ${formatAutoDuration(fixedTransmutePlan.sourceItemSeconds)}`);
            }
            if (Number.isFinite(fixedTransmutePlan.sideOutputSeconds) && fixedTransmutePlan.sideOutputSeconds > 0) {
                parts.push(isZh ? `副产物抵扣${formatAutoDuration(fixedTransmutePlan.sideOutputSeconds)}` : `side ${formatAutoDuration(fixedTransmutePlan.sideOutputSeconds)}`);
            }
            return parts.join(" | ");
        }
        const essencePlan = getEssenceDecomposePlan(itemHrid);
        if (essencePlan) {
            const parts = [
                isZh ? `单次分解${formatAutoDuration(essencePlan.actionSeconds)}` : `decomp ${formatAutoDuration(essencePlan.actionSeconds)}`,
                isZh ? `效率${formatSignedPercent(essencePlan.efficiencyFraction * 100, 2)}` : `eff ${formatSignedPercent(essencePlan.efficiencyFraction * 100, 2)}`,
                isZh ? `成功${formatPercent(essencePlan.successChance * 100, 2)}` : `succ ${formatPercent(essencePlan.successChance * 100, 2)}`,
            ];
            if (Number.isFinite(essencePlan.teaSecondsTotal) && essencePlan.teaSecondsTotal > 0) {
                parts.push(isZh ? `单次茶${formatAutoDuration(essencePlan.teaSecondsTotal)}` : `tea ${formatAutoDuration(essencePlan.teaSecondsTotal)}`);
            }
            if (Number.isFinite(essencePlan.sourceItemSeconds) && essencePlan.sourceItemSeconds > 0) {
                parts.push(
                    isZh
                        ? `原料Time${formatAutoDuration(essencePlan.sourceItemSeconds)}`
                        : `src ${formatAutoDuration(essencePlan.sourceItemSeconds)}`
                );
            }
            if (Number.isFinite(essencePlan.sourceSeconds) && essencePlan.sourceSeconds > 0) {
                parts.push(
                    isZh
                        ? `本次原料${formatAutoDuration(essencePlan.sourceSeconds)}`
                        : `mat ${formatAutoDuration(essencePlan.sourceSeconds)}`
                );
            }
            return parts.join(" | ");
        }
        const action = findActionForItem(itemHrid);
        if (!action) {
            return null;
        }

        const actionInfo = getActionSummary(action);
        const outputCount = actionBreakdown?.displayOutputCount ?? getDisplayOutputCountPerAction(action, itemHrid, actionInfo);
        const breakdown = actionBreakdown || getPerActionCostBreakdown(itemHrid, action, actionInfo, "", calculateItemSeconds(itemHrid));
        const displayInputs = getDisplayInputs(action, actionInfo);
        const parts = [
            isZh ? `单次耗时${formatAutoDuration(actionInfo.seconds)}` : `act ${formatAutoDuration(actionInfo.seconds)}`,
            isZh ? `效率${formatSignedPercent(actionInfo.efficiencyFraction * 100, 2)}` : `eff ${formatSignedPercent(actionInfo.efficiencyFraction * 100, 2)}`,
        ];

        if (Number.isFinite(outputCount) && outputCount > 0) {
            parts.push(isZh ? `产出${formatNumber(outputCount)}` : `out ${formatNumber(outputCount)}`);
        }
        const processingProductDetail = getProcessingProductDetail(action, itemHrid, actionInfo);
        if (processingProductDetail) {
            parts.push(
                isZh
                    ? `加工${processingProductDetail.itemName}${formatNumber(processingProductDetail.expectedCount)}`
                    : `proc ${processingProductDetail.itemName} ${formatNumber(processingProductDetail.expectedCount)}`
            );
        }
        if (Number.isFinite(breakdown.teaSecondsTotal) && breakdown.teaSecondsTotal > 0) {
            parts.push(isZh ? `单次茶${formatAutoDuration(breakdown.teaSecondsTotal)}` : `tea ${formatAutoDuration(breakdown.teaSecondsTotal)}`);
        }
        if (displayInputs.length === 1) {
            const sourceSeconds = breakdown.inputs.find((input) => input.itemHrid === displayInputs[0].itemHrid)?.secondsPerItem;
            if (Number.isFinite(sourceSeconds) && sourceSeconds > 0) {
                parts.push(isZh ? `原料Time${formatAutoDuration(sourceSeconds)}` : `src ${formatAutoDuration(sourceSeconds)}`);
            }
        }
        if (Number.isFinite(breakdown.inputSecondsTotal) && breakdown.inputSecondsTotal > 0) {
            parts.push(isZh ? `本次原料${formatAutoDuration(breakdown.inputSecondsTotal)}` : `mat ${formatAutoDuration(breakdown.inputSecondsTotal)}`);
        }

        return parts.join(" | ");
    }

    function getItemLoadoutDetail(itemHrid) {
        if (isMissingDerivedRuntimeState()) {
            ensureRuntimeStateFresh();
        }
        if (getConfiguredTimeCalculatorEntry(itemHrid)) {
            return isZh ? "来源: 时间计算面板" : "Source: Time calculator";
        }
        const shopPurchaseTimeInfo = getGeneralShopPurchaseTimeInfo(itemHrid);
        if (shopPurchaseTimeInfo) {
            return isZh
                ? `\u6765\u6e90: \u5546\u5e97\u8d2d\u4e70 | 1M\u91d1\u5e01\u8017\u65f6${formatAutoDuration(shopPurchaseTimeInfo.coinTimeInfo.secondsPerMillion)}`
                : `Source: Shop purchase | 1M coins ${formatAutoDuration(shopPurchaseTimeInfo.coinTimeInfo.secondsPerMillion)}`;
        }
        if (!isCoinTimeEnabled() && getGeneralShopPurchaseInfo(itemHrid)) {
            return isZh ? "\u6765\u6e90: \u5546\u5e97\u8d2d\u4e70" : "Source: Shop purchase";
        }
        if (getGeneralShopPurchaseInfo(itemHrid)) {
            return isZh ? "\u6765\u6e90: \u5546\u5e97\u8d2d\u4e70 | \u91d1\u5e01\u65f6\u95f4\u4e0d\u53ef\u7528" : "Source: Shop purchase | Coin time unavailable";
        }
        const fixedAttachedRareTooltipPlan = getFixedAttachedRareTooltipPlan(itemHrid);
        if (fixedAttachedRareTooltipPlan) {
            const catalystText = fixedAttachedRareTooltipPlan.catalystItemName
                ? `${isZh ? `催化剂: ${fixedAttachedRareTooltipPlan.catalystItemName}` : `Catalyst: ${fixedAttachedRareTooltipPlan.catalystItemName}`} | `
                : "";
            return `${isZh ? `转化: ${fixedAttachedRareTooltipPlan.itemName}` : `Transmute: ${fixedAttachedRareTooltipPlan.itemName}`} | ${catalystText}${getLoadoutDisplayText(fixedAttachedRareTooltipPlan.action)}`;
        }
        const fixedDecomposePlan = getFixedDecomposePlan(itemHrid);
        if (fixedDecomposePlan) {
            return `${isZh ? `分解: ${fixedDecomposePlan.itemName}` : `Decompose: ${fixedDecomposePlan.itemName}`} | ${getLoadoutDisplayText(fixedDecomposePlan.action)}`;
        }
        const fixedTransmutePlan = getFixedTransmutePlan(itemHrid);
        if (fixedTransmutePlan) {
            return `${isZh ? `转化: ${fixedTransmutePlan.itemName}` : `Transmute: ${fixedTransmutePlan.itemName}`} | ${getLoadoutDisplayText(fixedTransmutePlan.action)}`;
        }
        const dungeonMaterialPlan = getDungeonMaterialPlan(itemHrid);
        if (dungeonMaterialPlan) {
            return isZh
                ? `来源: ${dungeonMaterialPlan.chestName} + ${dungeonMaterialPlan.keyName}`
                : `Source: ${dungeonMaterialPlan.chestName} + ${dungeonMaterialPlan.keyName}`;
        }
        const essencePlan = getEssenceDecomposePlan(itemHrid);
        if (essencePlan) {
            return `${isZh ? `分解: ${essencePlan.itemName}` : `Decompose: ${essencePlan.itemName}`} | ${getLoadoutDisplayText(essencePlan.action)}`;
        }
        const action = findActionForItem(itemHrid);
        if (!action) {
            return null;
        }
        return getLoadoutDisplayText(action);
    }

    function getLoadoutById(loadoutId) {
        if (!Number.isFinite(Number(loadoutId))) {
            return null;
        }
        return state.characterLoadoutDict?.[Number(loadoutId)] || null;
    }

    function getEquippedItemsForLoadout(actionTypeHrid, explicitLoadout) {
        const loadout = explicitLoadout || resolveSkillingLoadout(actionTypeHrid).loadout;
        if (loadout?.wearableMap) {
            const items = [];
            for (const [slotKey, rawRef] of Object.entries(loadout.wearableMap || {})) {
                const entry = parseWearableReference(rawRef);
                if (!entry?.itemHrid) {
                    continue;
                }
                items.push({
                    itemHrid: entry.itemHrid,
                    enhancementLevel: resolveWearableEnhancement(entry, loadout),
                    itemLocationHrid: slotKey,
                    count: 1,
                });
            }
            return items;
        }
        return getEquippedItems(actionTypeHrid);
    }

    function addSkillingTalismanBonuses(items, loadout, totals, buffs) {
        const belt = items.find((item) => item.itemLocationHrid === "/item_locations/belt");
        const detail = state.itemDetailMap?.[belt?.itemHrid]?.equipmentDetail;
        const slots = Number(detail?.combatStats?.talismanSlots || 0);
        if (!(slots > 0) || !state.talismanModifierDetailMap || !state.characterTalismanMap) return;
        const power = Number(detail.combatStats.talismanPower || 0) +
            Number(detail.combatEnhancementBonuses?.talismanPower || 0) * getEnhancementBonusMultiplier(belt.enhancementLevel || 0);
        const equipped = loadout
            ? Array.from({ length: slots }, (_, index) => getContainerValue(state.characterTalismanMap, Number(loadout.talismanIdMap?.[index + 1])))
            : getContainerValues(state.characterTalismanMap).filter((rune) => rune.slotIndex > 0 && rune.slotIndex <= slots);
        for (const rune of new Set(equipped)) {
            if (rune?.talismanTypeHrid !== "/talisman_types/skilling") continue;
            for (const { hrid, grade } of rune.modifiers || []) {
                const modifier = getContainerValue(state.talismanModifierDetailMap, hrid);
                const value = Number(modifier?.gradeValues?.[Number(grade) - 1]) * (1 + power);
                if (!Number.isFinite(value)) continue;
                for (const key of modifier.keys || []) {
                    if (modifier.targetHrid === "/talisman_modifier_targets/noncombat_stat") {
                        const stat = key[0].toLowerCase() + key.slice(1);
                        totals[stat] = (totals[stat] || 0) + value;
                    } else if (modifier.targetHrid === "/talisman_modifier_targets/buff") {
                        buffs.push({ typeHrid: key, flatBoost: value });
                    }
                }
            }
        }
    }

    function getNoncombatLoadoutBonuses(actionTypeHrid, explicitLoadout = null) {
        const totals = {};
        const talismanBuffs = [];
        const loadout = explicitLoadout || resolveSkillingLoadout(actionTypeHrid).loadout;
        const items = getEquippedItemsForLoadout(actionTypeHrid, loadout);
        const toolSlot = getToolSlotForActionType(actionTypeHrid);
        for (const item of items) {
            const location = item.itemLocationHrid || "";
            if (location.endsWith("_tool") && location !== toolSlot) {
                continue;
            }
            const equipmentDetail = state.itemDetailMap?.[item.itemHrid]?.equipmentDetail;
            if (!equipmentDetail) {
                continue;
            }
            const enhancementMultiplier = getEnhancementBonusMultiplier(item.enhancementLevel || 0);
            const baseStats = equipmentDetail.noncombatStats || {};
            const enhancementStats = equipmentDetail.noncombatEnhancementBonuses || {};
            for (const [key, value] of Object.entries(baseStats)) {
                if (Number.isFinite(Number(value))) {
                    totals[key] = (totals[key] || 0) + Number(value);
                }
            }
            for (const [key, value] of Object.entries(enhancementStats)) {
                if (Number.isFinite(Number(value))) {
                    totals[key] = (totals[key] || 0) + Number(value) * enhancementMultiplier;
                }
            }
        }
        addSkillingTalismanBonuses(items, loadout, totals, talismanBuffs);
        return { totals, talismanBuffs };
    }

    function applySkillingTalismanEffects(action, totals, summary) {
        summary.abundanceFraction = clamp01(Number(totals.abundance || 0));
        summary.conservationFraction = clamp01(Number(totals.conservation || 0));
        if (action.type !== "/action_types/cooking" && action.type !== "/action_types/brewing") return summary;
        const chance = clamp01(Number(totals.invigoration || 0));
        if (!chance) return summary;

        const teas = summary.teaBuffs;
        const levelChange = teas.skillLevelBonus - teas.actionLevelPenalty;
        const requirement = Number(action.levelRequirement?.level || 0);
        const levelEfficiencyChange = (
            Math.max(0, summary.effectiveLevel + levelChange - requirement) -
            Math.max(0, summary.effectiveLevel - requirement)
        ) / 100;
        const efficiencyChange = teas.efficiencyFraction + levelEfficiencyChange;
        const boostedMultiplier = 1 + summary.efficiencyFraction + efficiencyChange;
        summary.effectiveLevel += chance * levelChange;
        summary.buffEfficiencyFraction += chance * teas.efficiencyFraction;
        summary.efficiencyFraction += chance * efficiencyChange;

        // Yield and material costs are weighted by completed actions in each tea state.
        const boostedShare = chance * boostedMultiplier / (1 + summary.efficiencyFraction);
        summary.gatheringQuantityFraction += boostedShare * teas.quantityFraction;
        summary.rareFindFraction += boostedShare * teas.rareFindFraction;
        summary.buffRareFindFraction += boostedShare * teas.rareFindFraction;
        summary.teaBuffs = {
            ...teas,
            lessResourceFraction: teas.lessResourceFraction * (1 + boostedShare),
        };
        return summary;
    }

    function getEquipmentNoncombatStatsAtLevel(itemHrid, enhancementLevel = 0) {
        const equipmentDetail = state.itemDetailMap?.[itemHrid]?.equipmentDetail;
        if (!equipmentDetail) return {};
        const totals = {};
        const enhancementMultiplier = getEnhancementBonusMultiplier(Math.max(0, Number(enhancementLevel || 0)));
        for (const [key, value] of Object.entries(equipmentDetail.noncombatStats || {})) {
            if (Number.isFinite(Number(value))) totals[key] = (totals[key] || 0) + Number(value);
        }
        for (const [key, value] of Object.entries(equipmentDetail.noncombatEnhancementBonuses || {})) {
            if (Number.isFinite(Number(value))) totals[key] = (totals[key] || 0) + Number(value) * enhancementMultiplier;
        }
        return totals;
    }

    function getEquipmentNoncombatStatDelta(fromItemHrid, fromEnhancementLevel, toItemHrid, toEnhancementLevel) {
        const delta = {};
        const addStats = (stats, multiplier) => {
            for (const [key, value] of Object.entries(stats || {})) {
                if (!Number.isFinite(Number(value))) continue;
                delta[key] = (delta[key] || 0) + Number(value) * multiplier;
            }
        };
        if (fromItemHrid) addStats(getEquipmentNoncombatStatsAtLevel(fromItemHrid, fromEnhancementLevel), -1);
        if (toItemHrid) addStats(getEquipmentNoncombatStatsAtLevel(toItemHrid, toEnhancementLevel), 1);
        return delta;
    }

    function applyEquipmentNoncombatStatDelta(totals, equipmentStatDelta) {
        const adjusted = { ...(totals || {}) };
        for (const [key, value] of Object.entries(equipmentStatDelta || {})) {
            if (Number.isFinite(Number(value))) adjusted[key] = (adjusted[key] || 0) + Number(value);
        }
        return adjusted;
    }

    function getDrinkConcentrationForLoadout(actionTypeHrid, explicitLoadout) {
        const pouch = getEquippedItemsForLoadout(actionTypeHrid, explicitLoadout).find((item) => item.itemHrid === "/items/guzzling_pouch");
        if (!pouch || !state.itemDetailMap?.["/items/guzzling_pouch"]?.equipmentDetail) {
            return 1;
        }
        const detail = state.itemDetailMap["/items/guzzling_pouch"].equipmentDetail;
        const base = detail.noncombatStats?.drinkConcentration || 0;
        const bonus = detail.noncombatEnhancementBonuses?.drinkConcentration || 0;
        return 1 + base + bonus * getEnhancementBonusMultiplier(pouch.enhancementLevel || 0);
    }

    function getTeaBuffsForLoadout(actionTypeHrid, explicitLoadout) {
        const skillId = actionTypeHrid.replace("/action_types/", "");
        const concentration = getDrinkConcentrationForLoadout(actionTypeHrid, explicitLoadout);
        const buffs = {
            blessedFraction: 0,
            efficiencyFraction: 0,
            quantityFraction: 0,
            lessResourceFraction: 0,
            processingFraction: 0,
            rareFindFraction: 0,
            successRateFraction: 0,
            alchemySuccessFraction: 0,
            skillLevelBonus: 0,
            actionLevelPenalty: 0,
            wisdomFraction: 0,
            activeTeas: [],
            concentrationMultiplier: concentration,
            durationSeconds: 300 / concentration,
        };

        const loadoutTeaList = Array.isArray(explicitLoadout?.drinkItemHrids)
            ? explicitLoadout.drinkItemHrids.filter(Boolean).map((itemHrid) => ({ itemHrid }))
            : [];
        const currentTeaList = state.actionTypeDrinkSlotsMap?.[actionTypeHrid] || [];
        const teaList = loadoutTeaList.length > 0 ? loadoutTeaList : currentTeaList;
        for (const tea of teaList) {
            if (!tea?.itemHrid) {
                continue;
            }
            buffs.activeTeas.push(tea.itemHrid);
            const teaDetail = state.itemDetailMap?.[tea.itemHrid];
            for (const buff of teaDetail?.consumableDetail?.buffs || []) {
                if (buff.typeHrid === "/buff_types/artisan") {
                    buffs.lessResourceFraction += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/gathering" || buff.typeHrid === "/buff_types/gourmet") {
                    buffs.quantityFraction += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/processing") {
                    buffs.processingFraction += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/rare_find") {
                    buffs.rareFindFraction += getBuffAmount(buff);
                } else if (buff.typeHrid === "/buff_types/efficiency") {
                    buffs.efficiencyFraction += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/success_rate") {
                    buffs.successRateFraction += getBuffAmount(buff);
                } else if (buff.typeHrid === "/buff_types/alchemy_success") {
                    buffs.alchemySuccessFraction += getBuffAmount(buff);
                } else if (buff.typeHrid === "/buff_types/blessed") {
                    buffs.blessedFraction += getBuffAmount(buff);
                } else if (buff.typeHrid === "/buff_types/wisdom") {
                    buffs.wisdomFraction += getBuffAmount(buff);
                } else if (buff.typeHrid === `/buff_types/${skillId}_level`) {
                    buffs.skillLevelBonus += buff.flatBoost;
                } else if (buff.typeHrid === "/buff_types/action_level") {
                    buffs.actionLevelPenalty += buff.flatBoost;
                }
            }
        }

        buffs.blessedFraction *= concentration;
        buffs.efficiencyFraction *= concentration;
        buffs.quantityFraction *= concentration;
        buffs.lessResourceFraction *= concentration;
        buffs.processingFraction *= concentration;
        buffs.rareFindFraction *= concentration;
        buffs.successRateFraction *= concentration;
        buffs.alchemySuccessFraction *= concentration;
        buffs.skillLevelBonus *= concentration;
        buffs.actionLevelPenalty *= concentration;
        buffs.wisdomFraction *= concentration;
        return buffs;
    }

    function getActionSummaryForLoadout(action, explicitLoadout, equipmentStatDelta = null) {
        if (!action || !explicitLoadout) return null;
        const skillId = action.type.replace("/action_types/", "");
        const bonuses = getNoncombatLoadoutBonuses(action.type, explicitLoadout);
        const totals = applyEquipmentNoncombatStatDelta(bonuses.totals, equipmentStatDelta);
        const globalBuffs = getGlobalActionBuffs(action.type, bonuses.talismanBuffs);
        const { rareScrollFraction, taskSpeedFraction } = getNewGatheringCoverage(action, totals);
        const teaBuffs = getTeaBuffsForLoadout(action.type, explicitLoadout);
        const actionSpeedFraction = Number(totals[`${skillId}Speed`] || 0) + Number(totals.skillingSpeed || 0) + sumBuffsByType(globalBuffs, "/buff_types/action_speed");
        const equipmentEfficiencyFraction = Number(totals[`${skillId}Efficiency`] || 0) + Number(totals.skillingEfficiency || 0);
        const equipmentRareFindFraction = Number(totals[`${skillId}RareFind`] || 0) + Number(totals.skillingRareFind || 0);
        const buffEfficiencyFraction = sumBuffsByType(globalBuffs, "/buff_types/efficiency") + teaBuffs.efficiencyFraction;
        const buffRareFindFraction = sumBuffsByType(globalBuffs, "/buff_types/rare_find") + Number(teaBuffs.rareFindFraction || 0) + rareScrollFraction;
        const processingFraction = sumBuffsByType(globalBuffs, "/buff_types/processing") + teaBuffs.processingFraction;
        const baseLevel = Math.max(getSkillLevel(action.levelRequirement?.skillHrid), Number(action.levelRequirement?.level || 0));
        const levelBonus = sumBuffsByType(globalBuffs, `/buff_types/${skillId}_level`) + teaBuffs.skillLevelBonus - sumBuffsByType(globalBuffs, "/buff_types/action_level") - teaBuffs.actionLevelPenalty;
        const levelEfficiencyFraction = Math.max(baseLevel + levelBonus - Number(action.levelRequirement?.level || 0), 0) / 100;
        const buffQuantityFraction = sumBuffsByType(globalBuffs, "/buff_types/gathering") + sumBuffsByType(globalBuffs, "/buff_types/gourmet");
        const gatheringQuantityFraction =
            (SUPPORTED_ACTION_TYPES.has(action.type) && !isProductionAction(action))
                ? Number(totals.gatheringQuantity || 0) + buffQuantityFraction + teaBuffs.quantityFraction
                : buffQuantityFraction + teaBuffs.quantityFraction;
        const baseSeconds = (action.baseTimeCost || 0) / 1000000000;
        return applySkillingTalismanEffects(action, totals, {
            seconds: Math.max(baseSeconds / (1 + actionSpeedFraction) / (1 + taskSpeedFraction), 3),
            baseSeconds,
            actionSpeedFraction,
            taskSpeedFraction,
            effectiveLevel: baseLevel + levelBonus,
            equipmentEfficiencyFraction,
            buffEfficiencyFraction,
            efficiencyFraction: equipmentEfficiencyFraction + buffEfficiencyFraction + levelEfficiencyFraction,
            equipmentRareFindFraction,
            buffRareFindFraction,
            rareFindFraction: equipmentRareFindFraction + buffRareFindFraction,
            gatheringQuantityFraction,
            processingFraction,
            successRateFraction: sumBuffsByType(globalBuffs, "/buff_types/success_rate") + teaBuffs.successRateFraction,
            alchemySuccessFraction: Number(totals.alchemySuccess || 0) + sumBuffsByType(globalBuffs, "/buff_types/alchemy_success") + teaBuffs.alchemySuccessFraction,
            teaBuffs,
        });
    }

    const LIFE_EQUIPMENT_PAYBACK_TARGET_ITEM_HRIDS = {
        "/action_types/milking": ["/items/holy_milk"],
        "/action_types/foraging": ["/items/spacia_coffee_bean"],
        "/action_types/woodcutting": ["/items/arcane_log"],
        "/action_types/cheesesmithing": ["/items/holy_cheese"],
        "/action_types/crafting": ["/items/arcane_lumber"],
        "/action_types/tailoring": ["/items/radiant_fabric"],
        "/action_types/cooking": ["/items/star_fruit_yogurt"],
        "/action_types/brewing": ["/items/ultra_magic_coffee"],
        "/action_types/alchemy": ["/items/milking_essence"],
    };
    const GATHERING_EQUIPMENT_PAYBACK_TARGETS = {
        "/items/dairyhands_top": "/items/eternal_milk",
        "/items/dairyhands_bottoms": "/items/eternal_milk",
        "/items/lumberjacks_top": "/items/ancient_log",
        "/items/lumberjacks_bottoms": "/items/ancient_log",
        "/items/celestial_brush": "/items/eternal_milk",
        "/items/celestial_hatchet": "/items/ancient_log",
    };
    const NEXT_ENHANCEMENT_PAYBACK_ITEM_ACTION_TYPES = {
        "/items/dairyhands_top": ["/action_types/milking"],
        "/items/dairyhands_bottoms": ["/action_types/milking"],
        "/items/foragers_top": ["/action_types/foraging"],
        "/items/foragers_bottoms": ["/action_types/foraging"],
        "/items/lumberjacks_top": ["/action_types/woodcutting"],
        "/items/lumberjacks_bottoms": ["/action_types/woodcutting"],
        "/items/cheesesmiths_top": ["/action_types/cheesesmithing"],
        "/items/cheesesmiths_bottoms": ["/action_types/cheesesmithing"],
        "/items/crafters_top": ["/action_types/crafting"],
        "/items/crafters_bottoms": ["/action_types/crafting"],
        "/items/tailors_top": ["/action_types/tailoring"],
        "/items/tailors_bottoms": ["/action_types/tailoring"],
        "/items/cooks_top": ["/action_types/cooking"],
        "/items/cooks_bottoms": ["/action_types/cooking"],
        "/items/brewers_top": ["/action_types/brewing"],
        "/items/brewers_bottoms": ["/action_types/brewing"],
        "/items/alchemists_top": ["/action_types/alchemy"],
        "/items/alchemists_bottoms": ["/action_types/alchemy"],
        "/items/enhancers_top": [ENHANCING_ACTION_TYPE],
        "/items/enhancers_bottoms": [ENHANCING_ACTION_TYPE],
        "/items/holy_brush": ["/action_types/milking"],
        "/items/holy_shears": ["/action_types/foraging"],
        "/items/holy_hatchet": ["/action_types/woodcutting"],
        "/items/holy_hammer": ["/action_types/cheesesmithing"],
        "/items/holy_chisel": ["/action_types/crafting"],
        "/items/holy_needle": ["/action_types/tailoring"],
        "/items/holy_spatula": ["/action_types/cooking"],
        "/items/holy_pot": ["/action_types/brewing"],
        "/items/holy_alembic": ["/action_types/alchemy"],
        "/items/celestial_brush": ["/action_types/milking"],
        "/items/celestial_shears": ["/action_types/foraging"],
        "/items/celestial_hatchet": ["/action_types/woodcutting"],
        "/items/celestial_hammer": ["/action_types/cheesesmithing"],
        "/items/celestial_chisel": ["/action_types/crafting"],
        "/items/celestial_needle": ["/action_types/tailoring"],
        "/items/celestial_spatula": ["/action_types/cooking"],
        "/items/celestial_pot": ["/action_types/brewing"],
        "/items/celestial_alembic": ["/action_types/alchemy"],
        "/items/collectors_boots": ["/action_types/milking", "/action_types/foraging", "/action_types/woodcutting"],
        "/items/eye_watch": ["/action_types/cheesesmithing", "/action_types/crafting", "/action_types/tailoring"],
        "/items/red_culinary_hat": ["/action_types/cooking", "/action_types/brewing"],
        "/items/enchanted_gloves": ["/action_types/alchemy", ENHANCING_ACTION_TYPE],
        "/items/gatherer_cape": ["/action_types/milking", "/action_types/foraging", "/action_types/woodcutting"],
        "/items/gatherer_cape_refined": ["/action_types/milking", "/action_types/foraging", "/action_types/woodcutting"],
        "/items/artificer_cape": ["/action_types/cheesesmithing", "/action_types/crafting", "/action_types/tailoring"],
        "/items/artificer_cape_refined": ["/action_types/cheesesmithing", "/action_types/crafting", "/action_types/tailoring"],
        "/items/culinary_cape": ["/action_types/cooking", "/action_types/brewing"],
        "/items/culinary_cape_refined": ["/action_types/cooking", "/action_types/brewing"],
        "/items/chance_cape": ["/action_types/alchemy", ENHANCING_ACTION_TYPE],
        "/items/chance_cape_refined": ["/action_types/alchemy", ENHANCING_ACTION_TYPE],
    };
    const PHILOSOPHER_ACCESSORY_ITEM_HRIDS = new Set([
        "/items/philosophers_earrings",
        "/items/philosophers_necklace",
        "/items/philosophers_ring",
    ]);
    const MIRROR_DEFAULT_PROTECTION_ITEM_HRIDS = new Set(
        [
            ...PHILOSOPHER_ACCESSORY_ITEM_HRIDS,
            "/items/celestial_enhancer",
            "/items/guzzling_pouch",
            ...Object.keys(NEXT_ENHANCEMENT_PAYBACK_ITEM_ACTION_TYPES).filter((itemHrid) =>
                itemHrid.startsWith("/items/celestial_") || /_(top|bottoms)$/.test(itemHrid)
            ),
        ]
    );

    function getFixedLifeEquipmentPaybackActions(actionTypeHrid, equipmentItemHrid) {
        const gatheringTarget = GATHERING_EQUIPMENT_PAYBACK_TARGETS[equipmentItemHrid];
        const gatheringAction = gatheringTarget && findActionForItem(gatheringTarget);
        if (gatheringAction?.type === actionTypeHrid) {
            return [{ itemHrid: gatheringTarget, action: gatheringAction, essencePlan: null }];
        }
        return (LIFE_EQUIPMENT_PAYBACK_TARGET_ITEM_HRIDS[actionTypeHrid] || []).map((itemHrid) => {
            const essencePlan = actionTypeHrid === "/action_types/alchemy" ? getEssenceDecomposePlan(itemHrid) : null;
            return {
                itemHrid,
                action: essencePlan?.action || findActionForItem(itemHrid),
                essencePlan,
            };
        }).filter((entry) => entry.action);
    }

    function getLifePaybackUnitSecondsForLoadout(entry, loadout, equipmentStatDelta = null) {
        if (!entry?.action || !loadout) return 0;
        const summary = getActionSummaryForLoadout(entry.action, loadout, equipmentStatDelta);
        if (!summary) return 0;
        if (entry.essencePlan) {
            const sourceItemHrid = entry.essencePlan.itemHrid;
            const sourceDetail = state.itemDetailMap?.[sourceItemHrid];
            const output = (sourceDetail?.alchemyDetail?.decomposeItems || []).find((item) => item.itemHrid === entry.itemHrid);
            const bulkMultiplier = Math.max(1, Number(sourceDetail?.alchemyDetail?.bulkMultiplier || 1));
            const outputCount = Number(output?.count || 0) * bulkMultiplier;
            const successChance = getAlchemyDecomposeSuccessChance(sourceItemHrid, summary);
            const efficiencyMultiplier = 1 + getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, summary);
            const expectedOutputCount = outputCount * successChance * efficiencyMultiplier;
            if (!(expectedOutputCount > 0)) return 0;

            const stack = new Set([entry.itemHrid]);
            const sourceItemSeconds = calculateItemSeconds(sourceItemHrid, stack);
            if (!Number.isFinite(sourceItemSeconds) || sourceItemSeconds < 0) return 0;
            let totalSecondsPerAction = summary.seconds + sourceItemSeconds * bulkMultiplier * efficiencyMultiplier;
            const teaPerAction = summary.seconds / Math.max(summary.teaBuffs.durationSeconds || 300, 1);
            for (const teaItemHrid of summary.teaBuffs.activeTeas || []) {
                if (itemDependsOnCurrentRecipe(teaItemHrid, entry.itemHrid)) continue;
                const teaSeconds = calculateItemSeconds(teaItemHrid, stack);
                if (!Number.isFinite(teaSeconds) || teaSeconds < 0) {
                    if (isRecursiveDependencyFailureReason(getDependencyFailureReason(teaItemHrid))) continue;
                    return 0;
                }
                totalSecondsPerAction += teaPerAction * teaSeconds;
            }
            return totalSecondsPerAction / expectedOutputCount;
        }

        const effectiveOutput = getEffectiveOutputCountPerAction(entry.action, entry.itemHrid, summary);
        if (!(effectiveOutput > 0)) return 0;
        const stack = new Set([entry.itemHrid]);
        let totalSecondsPerAction = summary.seconds;
        for (const input of getAdjustedInputs(entry.action, summary)) {
            const inputSeconds = calculateItemSeconds(input.itemHrid, stack);
            if (!Number.isFinite(inputSeconds) || inputSeconds < 0) return 0;
            totalSecondsPerAction += Number(input.count || 0) * inputSeconds;
        }

        const teaPerAction = summary.seconds / Math.max(summary.teaBuffs.durationSeconds || 300, 1);
        let selfTeaCoefficient = 0;
        for (const teaItemHrid of summary.teaBuffs.activeTeas || []) {
            if (teaItemHrid === entry.itemHrid) {
                selfTeaCoefficient += teaPerAction;
                continue;
            }
            if (itemDependsOnCurrentRecipe(teaItemHrid, entry.itemHrid)) continue;
            const teaSeconds = calculateItemSeconds(teaItemHrid, stack);
            if (!Number.isFinite(teaSeconds) || teaSeconds < 0) {
                if (isRecursiveDependencyFailureReason(getDependencyFailureReason(teaItemHrid))) continue;
                return 0;
            }
            totalSecondsPerAction += teaPerAction * teaSeconds;
        }

        const denominator = effectiveOutput - selfTeaCoefficient;
        return denominator > 0 ? totalSecondsPerAction / denominator : 0;
    }

    function getLifeEquipmentPaybackInfo(itemHrid) {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(`equipment-payback:${itemHrid}`, () => getLifeEquipmentPaybackInfo(itemHrid));
        }
        const itemDetail = state.itemDetailMap?.[itemHrid];
        const equipmentDetail = itemDetail?.equipmentDetail;
        const recipeAction = Object.values(state.actionDetailMap || {}).find((action) =>
            (action?.outputItems || []).some((output) => output.itemHrid === itemHrid)
        ) || null;
        if (!equipmentDetail || !recipeAction) return null;
        const stats = equipmentDetail.noncombatStats || {};
        const skillId = Object.keys(stats).map((key) => key.match(/^(.+?)(?:Speed|Efficiency|RareFind|Experience)$/)?.[1]).find(Boolean) || "";
        const actionTypeHrid = skillId ? `/action_types/${skillId}` : "";
        if (!SUPPORTED_ACTION_TYPES.has(actionTypeHrid) && actionTypeHrid !== ENHANCING_ACTION_TYPE) return null;
        const currentLoadout = actionTypeHrid ? resolveSkillingLoadout(actionTypeHrid).loadout : null;
        if (!currentLoadout?.wearableMap) return null;

        let slotHrid = "";
        let targetEnhancementLevel = 0;
        if (itemHrid.startsWith("/items/celestial_") && recipeAction.upgradeItemHrid?.startsWith("/items/holy_")) {
            if (actionTypeHrid === ENHANCING_ACTION_TYPE) return null;
            slotHrid = getToolSlotForActionType(actionTypeHrid);
            const equippedTool = getEquippedItemsForLoadout(actionTypeHrid, currentLoadout).find((item) => item.itemLocationHrid === slotHrid);
            if (!equippedTool || equippedTool.itemHrid !== recipeAction.upgradeItemHrid) return null;
            targetEnhancementLevel = Math.floor(Math.max(0, Number(equippedTool.enhancementLevel || 0)) * 0.7);
        } else if (/_top$/.test(itemHrid) && equipmentDetail.type === "/equipment_types/body") {
            slotHrid = "/item_locations/body";
        } else if (/_bottoms$/.test(itemHrid) && equipmentDetail.type === "/equipment_types/legs") {
            slotHrid = "/item_locations/legs";
        } else return null;

        const equippedAtSlot = getEquippedItemsForLoadout(actionTypeHrid, currentLoadout).find((item) => item.itemLocationHrid === slotHrid);
        if (!itemHrid.startsWith("/items/celestial_") && equippedAtSlot?.itemHrid === itemHrid) return null;
        const equipmentStatDelta = getEquipmentNoncombatStatDelta(
            itemHrid.startsWith("/items/celestial_") ? equippedAtSlot?.itemHrid : "",
            itemHrid.startsWith("/items/celestial_") ? equippedAtSlot?.enhancementLevel : 0,
            itemHrid,
            targetEnhancementLevel
        );
        let targetEntries = [];
        if (actionTypeHrid === ENHANCING_ACTION_TYPE) {
            const level95Item = Object.values(state.itemDetailMap || {}).find((detail) => Number(detail?.itemLevel || 0) === 95 && detail?.equipmentDetail);
            const baselineMetrics = level95Item ? getEnhancingAttemptMetrics(level95Item.hrid, currentLoadout) : null;
            const improvedMetrics = level95Item ? getEnhancingAttemptMetrics(level95Item.hrid, currentLoadout, equipmentStatDelta) : null;
            const baselineSeconds = Number(baselineMetrics?.attemptSeconds || 0);
            const improvedSeconds = Number(improvedMetrics?.attemptSeconds || 0);
            if (baselineSeconds > improvedSeconds) {
                targetEntries = [{ itemHrid: "", itemName: isZh ? "次95级装备强化" : "level-95 enhancing attempts", baselineSeconds, improvedSeconds, savingsRate: baselineSeconds / improvedSeconds - 1 }];
            }
        } else {
            targetEntries = getFixedLifeEquipmentPaybackActions(actionTypeHrid, itemHrid).map((entry) => {
                const targetItemHrid = entry.itemHrid;
                const baselineSeconds = getLifePaybackUnitSecondsForLoadout(entry, currentLoadout);
                const improvedSeconds = getLifePaybackUnitSecondsForLoadout(entry, currentLoadout, equipmentStatDelta);
            const savingsRate = improvedSeconds > 0 ? baselineSeconds / improvedSeconds - 1 : 0;
            if (!Number.isFinite(savingsRate) || savingsRate <= 0) return null;
            return { itemHrid: targetItemHrid, itemName: getLocalizedItemName(targetItemHrid, state.itemDetailMap?.[targetItemHrid]?.name || targetItemHrid), baselineSeconds, improvedSeconds, savingsRate };
            }).filter(Boolean);
        }
        if (!targetEntries.length) return null;

        const rareCosts = (recipeAction.inputItems || []).filter((input) => ATTACHED_RARE_TARGET_ITEM_HRID_SET.has(input.itemHrid));
        const essenceCost = (recipeAction.inputItems || []).find((input) => /_essence$/.test(input.itemHrid));
        if (rareCosts.length !== 2 || !essenceCost) return null;
        const recipeLoadout = resolveSkillingLoadout(recipeAction.type).loadout;
        const recipeSummary = recipeLoadout ? getActionSummaryForLoadout(recipeAction, recipeLoadout) : getActionSummary(recipeAction);
        const displayedRecipeInputs = recipeSummary ? getDisplayInputs(recipeAction, recipeSummary) : (recipeAction.inputItems || []);
        const makeEntry = (input, fixedSingle = false) => {
            const secondsPerItem = calculateItemSeconds(input.itemHrid);
            if (!Number.isFinite(secondsPerItem) || secondsPerItem <= 0) return null;
            const displayedInput = displayedRecipeInputs.find((entry) => entry.itemHrid === input.itemHrid);
            const actualCount = fixedSingle ? 1 : Number(displayedInput?.count ?? input.count ?? 0);
            const acquisitionSeconds = secondsPerItem * actualCount;
            return {
                itemHrid: input.itemHrid,
                itemName: getLocalizedItemName(input.itemHrid, state.itemDetailMap?.[input.itemHrid]?.name || input.itemHrid),
                baseCount: Number(input.count || 0),
                count: actualCount,
                fixedSingle,
                resourceSavingFraction: Number(recipeSummary?.teaBuffs?.lessResourceFraction || 0),
                secondsPerItem,
                acquisitionSeconds,
                paybackTargets: targetEntries.map((target) => ({
                    itemHrid: target.itemHrid,
                    itemName: target.itemName,
                    baselineSeconds: target.baselineSeconds,
                    improvedSeconds: target.improvedSeconds,
                    savedSeconds: target.baselineSeconds - target.improvedSeconds,
                    count: acquisitionSeconds / (target.baselineSeconds - target.improvedSeconds),
                })),
            };
        };
        const rareEntries = rareCosts.map((input) => makeEntry(input, true));
        const essenceEntry = makeEntry(essenceCost);
        if (rareEntries.some((entry) => !entry) || !essenceEntry) return null;
        return { itemHrid, actionTypeHrid, targetEntries, inheritedEnhancementLevel: targetEnhancementLevel, rareEntries, essenceEntry };
    }

    function getNextEnhancementPaybackInfo(itemHrid) {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(`enhancement-payback:${itemHrid}`, () => getNextEnhancementPaybackInfo(itemHrid));
        }
        const actionTypeHrids = NEXT_ENHANCEMENT_PAYBACK_ITEM_ACTION_TYPES[itemHrid];
        if (!actionTypeHrids?.length || !state.itemDetailMap?.[itemHrid]?.equipmentDetail) return null;
        const level95Item = Object.values(state.itemDetailMap || {}).find((detail) => Number(detail?.itemLevel || 0) === 95 && detail?.equipmentDetail) || null;
        const entries = [];
        for (const actionTypeHrid of actionTypeHrids) {
            const currentLoadout = resolveSkillingLoadout(actionTypeHrid).loadout;
            if (!currentLoadout?.wearableMap) continue;
            const equippedItem = getEquippedItemsForLoadout(actionTypeHrid, currentLoadout).find((item) => item.itemHrid === itemHrid);
            if (!equippedItem?.itemLocationHrid) continue;
            const currentLevel = Math.max(0, Number(equippedItem.enhancementLevel || 0));
            const nextLevel = currentLevel + 1;
            const getTotalSeconds = (level) => {
                const recommendation = getEnhancingRecommendationForItem(itemHrid, level);
                if (Number.isFinite(Number(recommendation?.totalSeconds))) return Number(recommendation.totalSeconds);
                if (level < 1) return isLifeSkillCapeItemHrid(itemHrid) ? 0 : Number(calculateItemSeconds(itemHrid) || 0);
                const enhancingLoadout = resolveSkillingLoadout(ENHANCING_ACTION_TYPE).loadout;
                const metrics = getEnhancingAttemptMetrics(itemHrid, enhancingLoadout);
                const solved = metrics ? solveEnhancingAttempts(level, level >= 7 ? 7 : level, metrics.totalBonus, Math.max(0, Number(metrics.teaBuffs?.blessedFraction || 0))) : null;
                if (!metrics || !solved) return NaN;
                let materialSecondsPerAttempt = 0;
                for (const cost of state.itemDetailMap?.[itemHrid]?.enhancementCosts || []) {
                    if (!cost?.itemHrid || cost.itemHrid === "/items/coin") continue;
                    const seconds = getEnhancingMaterialSeconds(cost.itemHrid);
                    if (seconds > 0) materialSecondsPerAttempt += Number(cost.count || 0) * seconds;
                }
                const baseItemSeconds = isLifeSkillCapeItemHrid(itemHrid) ? 0 : Number(calculateItemSeconds(itemHrid) || 0);
                const teaSeconds = getTeaCostSeconds(metrics.teaBuffs, metrics.attemptSeconds);
                return baseItemSeconds + Number(solved.attempts || 0) * (metrics.attemptSeconds + materialSecondsPerAttempt + teaSeconds);
            };
            const marginalSeconds = getTotalSeconds(nextLevel) - getTotalSeconds(currentLevel);
            if (!Number.isFinite(marginalSeconds) || marginalSeconds <= 0) continue;
            const equipmentStatDelta = getEquipmentNoncombatStatDelta(itemHrid, currentLevel, itemHrid, nextLevel);
            const targets = [];
            if (actionTypeHrid === ENHANCING_ACTION_TYPE) {
                const baselineMetrics = level95Item ? getEnhancingAttemptMetrics(level95Item.hrid, currentLoadout) : null;
                const improvedMetrics = level95Item ? getEnhancingAttemptMetrics(level95Item.hrid, currentLoadout, equipmentStatDelta) : null;
                const baselineSeconds = Number(baselineMetrics?.attemptSeconds || 0);
                const improvedSeconds = Number(improvedMetrics?.attemptSeconds || 0);
                const savedSeconds = baselineSeconds - improvedSeconds;
                if (savedSeconds > 0) targets.push({ itemHrid: "", itemName: isZh ? "95级装备强化" : "level-95 enhancing attempts", count: marginalSeconds / savedSeconds, baselineSeconds, improvedSeconds, savedSeconds });
            } else {
                for (const entry of getFixedLifeEquipmentPaybackActions(actionTypeHrid, itemHrid)) {
                    const targetItemHrid = entry.itemHrid;
                    const baselineSeconds = getLifePaybackUnitSecondsForLoadout(entry, currentLoadout);
                    const improvedSeconds = getLifePaybackUnitSecondsForLoadout(entry, currentLoadout, equipmentStatDelta);
                    const savedSeconds = baselineSeconds - improvedSeconds;
                    if (!(savedSeconds > 0)) continue;
                    targets.push({ itemHrid: targetItemHrid, itemName: getLocalizedItemName(targetItemHrid, state.itemDetailMap?.[targetItemHrid]?.name || targetItemHrid), count: marginalSeconds / savedSeconds, baselineSeconds, improvedSeconds, savedSeconds });
                }
            }
            if (targets.length) entries.push({ actionTypeHrid, currentLevel, nextLevel, marginalSeconds, targets });
        }
        return entries.length ? { itemHrid, entries } : null;
    }

    function getNextEnhancementPaybackInfoForLoadout(itemHrid, actionTypeHrid, currentLoadout) {
        if (!currentLoadout?.wearableMap) return null;
        const equippedItem = getEquippedItemsForLoadout(actionTypeHrid, currentLoadout).find((item) => item.itemHrid === itemHrid);
        if (!equippedItem?.itemLocationHrid) return null;
        const currentLevel = Math.max(0, Number(equippedItem.enhancementLevel || 0));
        const nextLevel = currentLevel + 1;
        const currentRecommendation = getEnhancingRecommendationForItem(itemHrid, currentLevel);
        const nextRecommendation = getEnhancingRecommendationForItem(itemHrid, nextLevel);
        const marginalSeconds = Number(nextRecommendation?.totalSeconds || 0) - Number(currentRecommendation?.totalSeconds || 0);
        if (!(marginalSeconds > 0)) return null;
        const equipmentStatDelta = getEquipmentNoncombatStatDelta(itemHrid, currentLevel, itemHrid, nextLevel);
        const targets = [];
        for (const entry of getFixedLifeEquipmentPaybackActions(actionTypeHrid, itemHrid)) {
            const baselineSeconds = getLifePaybackUnitSecondsForLoadout(entry, currentLoadout);
            const improvedSeconds = getLifePaybackUnitSecondsForLoadout(entry, currentLoadout, equipmentStatDelta);
            const savedSeconds = baselineSeconds - improvedSeconds;
            if (savedSeconds > 0) targets.push({ itemHrid: entry.itemHrid, count: marginalSeconds / savedSeconds, baselineSeconds, improvedSeconds, savedSeconds });
        }
        return targets.length ? { currentLevel, nextLevel, marginalSeconds, targets } : null;
    }

    function getLifeEquipmentPaybackText(itemHrid) {
        const info = getLifeEquipmentPaybackInfo(itemHrid);
        if (!info) return "";
        const formatPaybackCount = (count) => {
            const roundedCount = Math.ceil(Number(count || 0));
            if (roundedCount > 1000) {
                const thousands = roundedCount / 1000;
                const text = Math.floor(thousands).toString().length > 3
                    ? Math.ceil(thousands).toString()
                    : thousands.toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
                return `${text}k`;
            }
            return String(roundedCount);
        };
        const formatTargets = (entry) => entry.paybackTargets.map((target) => `${formatPaybackCount(target.count)}${target.itemName}`).join(isZh ? "或" : " or ");
        return [...info.rareEntries.map((entry) => isZh
            ? `1${ATTACHED_RARE_LABEL_ZH[entry.itemHrid] || entry.itemName}回本周期：${formatTargets(entry)}`
            : `1 ${ATTACHED_RARE_LABEL_EN[entry.itemHrid] || entry.itemName} payback: ${formatTargets(entry)}`
        ), isZh ? `全部精华回本周期：${formatTargets(info.essenceEntry)}` : `All essence payback: ${formatTargets(info.essenceEntry)}`].join("\n");
    }

    function getHouseRoomLevel(roomHrid) {
        const room = getContainerValue(state.characterHouseRoomMap, roomHrid);
        return Math.max(0, Number(room?.level || 0));
    }

    const enhancingDetailSelector = '[class*="SkillActionDetail_enhancingComponent__"]';

    function getEnhancingPanel() {
        const root = document.querySelector(enhancingDetailSelector);
        if (!root) {
            state.enhancingPanelRef = null;
            return null;
        }
        if (state.enhancingPanelRef && root.contains(state.enhancingPanelRef)) {
            return state.enhancingPanelRef;
        }
        let best = root;
        let bestLength = Infinity;
        for (const element of [root, ...root.querySelectorAll("div")]) {
            const text = element.textContent || "";
            if (text.length < bestLength && text.includes("推荐等级") && text.includes("目标等级") &&
                text.includes("保护") && text.includes("成功率")) {
                best = element;
                bestLength = text.length;
            }
        }
        state.enhancingPanelRef = best;
        return state.enhancingPanelRef;
    }

    function shouldRefreshEnhancingFromTarget(target) {
        if (!(target instanceof Element)) {
            return false;
        }
        if (target.closest(enhancingDetailSelector)) {
            return true;
        }
        const clickable = target.closest("button, [role='button'], input, select, textarea, label");
        const text = ((clickable && clickable.textContent) || target.textContent || "").trim();
        return (text === "强化" || text === "当前行动") && Boolean(getEnhancingPanel());
    }

    let itemsSpriteBaseHref;
    function getItemsSpriteBaseHref() {
        if (itemsSpriteBaseHref) return itemsSpriteBaseHref;
        const spriteUse = 'use[*|href*="items_sprite"][*|href*="#"]';
        const itemUse = document.querySelector(`[class*="Item_item__"] ${spriteUse}`) ?? document.querySelector(spriteUse);
        if (!itemUse) {
            return `${location.origin}/static/media/items_sprite.svg`;
        }
        const value = itemUse.getAttribute("href") || itemUse.getAttribute("xlink:href") || "";
        itemsSpriteBaseHref = value.split("#")[0];
        return itemsSpriteBaseHref;
    }

    function getIconHrefByItemHrid(itemHrid) {
        return `${getItemsSpriteBaseHref()}#${(itemHrid || "").split("/").pop() || ""}`;
    }

    function getSpriteBaseHref(spriteName) {
        const use = Array.from(document.querySelectorAll("use")).find((node) => {
            const value = node.getAttribute("href") || node.getAttribute("xlink:href") || "";
            return value.includes(`${spriteName}_sprite`) && value.includes("#");
        });
        if (use) {
            const value = use.getAttribute("href") || use.getAttribute("xlink:href") || "";
            return value.split("#")[0];
        }
        const fallback = {
            skills: "/static/media/skills_sprite.svg",
            misc: "/static/media/misc_sprite.svg",
        };
        return fallback[spriteName] || "";
    }

    function getIconHrefByTimeShareSkill(skillKey) {
        const meta = TIME_SHARE_SKILL_META[skillKey];
        if (!meta) return "";
        const baseHref = getSpriteBaseHref(meta.sprite);
        return baseHref ? `${baseHref}#${meta.icon}` : "";
    }

    function createIconSvg(iconHref, sizePx = 18) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("width", `${sizePx}px`);
        svg.setAttribute("height", `${sizePx}px`);
        svg.style.display = "block";
        const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
        use.setAttributeNS("http://www.w3.org/1999/xlink", "href", iconHref);
        svg.appendChild(use);
        return svg;
    }

    function getVisibleEnhancingProtectionNames(panel) {
        const names = new Map();
        if (!panel) {
            return names;
        }
        for (const icon of panel.querySelectorAll('svg[role="img"][aria-label]')) {
            const label = (icon.getAttribute("aria-label") || "").trim();
            if (!label || label === "Guide" || label === "Skill" || label === "Unlimited") {
                continue;
            }
            const use = icon.querySelector("use");
            const href = use?.getAttribute("href") || use?.getAttribute("xlink:href") || "";
            const hashIndex = href.indexOf("#");
            if (hashIndex < 0 || !href.includes("items_sprite")) {
                continue;
            }
            names.set(`/items/${href.slice(hashIndex + 1)}`, label);
        }
        return names;
    }

    function findDescendantWithText(root, text) {
        if (!root) {
            return null;
        }
        const candidates = root.querySelectorAll("div, span");
        for (const candidate of candidates) {
            if ((candidate.textContent || "").trim().startsWith(text)) {
                return candidate;
            }
        }
        return null;
    }

    function getEnhancingNotesContainer(panel) {
        if (!panel) {
            return null;
        }
        const candidates = Array.from(panel.querySelectorAll("div")).filter((element) => {
            const text = (element.textContent || "").trim().replace(/\s+/g, " ");
            return text.startsWith("推荐等级") && text.length < 40;
        });
        const noteText = candidates.sort((left, right) => {
            return (left.textContent || "").length - (right.textContent || "").length;
        })[0] || null;
        return noteText?.parentElement || null;
    }

    function getEnhancingPanelSelection() {
        const panel = getEnhancingPanel();
        if (!panel) {
            return null;
        }

        const itemUse = Array.from(panel.querySelectorAll("use")).find((node) => {
            const value = node.getAttribute("href") || node.getAttribute("xlink:href") || "";
            return value.includes("items_sprite");
        });
        const href = itemUse ? (itemUse.getAttribute("href") || itemUse.getAttribute("xlink:href") || "") : "";
        const hashIndex = href.indexOf("#");
        const itemHrid = hashIndex >= 0 ? `/items/${href.slice(hashIndex + 1)}` : "";
        if (!itemHrid || !state.itemDetailMap?.[itemHrid]) {
            return null;
        }

        const targetInput = panel.querySelector('input[role="spinbutton"], input[type="number"]');
        const targetLevel = Math.max(1, Math.min(20, Number(targetInput?.value || 1) || 1));

        const loadoutContainer = findDescendantWithText(panel, "配装")?.parentElement || null;
        const loadoutInput = loadoutContainer
            ? Array.from(loadoutContainer.querySelectorAll("input")).find((input) => /^\d+$/.test(String(input.value || "")))
            : null;
        const loadout = getLoadoutById(Number(loadoutInput?.value || 0)) || resolveSkillingLoadout(ENHANCING_ACTION_TYPE).loadout;

        return {
            panel,
            itemHrid,
            targetLevel,
            loadout,
            notesContainer: getEnhancingNotesContainer(panel),
        };
    }

    function solveLinearSystem(matrix, constants) {
        const size = constants.length;
        const rows = matrix.map((row, index) => row.slice().concat([constants[index]]));
        for (let col = 0; col < size; col += 1) {
            let pivot = col;
            for (let row = col + 1; row < size; row += 1) {
                if (Math.abs(rows[row][col]) > Math.abs(rows[pivot][col])) {
                    pivot = row;
                }
            }
            if (Math.abs(rows[pivot][col]) < 1e-12) {
                return null;
            }
            if (pivot !== col) {
                const temp = rows[col];
                rows[col] = rows[pivot];
                rows[pivot] = temp;
            }
            const pivotValue = rows[col][col];
            for (let currentCol = col; currentCol <= size; currentCol += 1) {
                rows[col][currentCol] /= pivotValue;
            }
            for (let row = 0; row < size; row += 1) {
                if (row === col) {
                    continue;
                }
                const factor = rows[row][col];
                if (!factor) {
                    continue;
                }
                for (let currentCol = col; currentCol <= size; currentCol += 1) {
                    rows[row][currentCol] -= factor * rows[col][currentCol];
                }
            }
        }
        return rows.map((row) => row[size]);
    }

    function getEnhancingProtectionOptions(itemHrid) {
        const itemDetail = state.itemDetailMap?.[itemHrid];
        if (!itemDetail) {
            return [];
        }
        const seen = new Set();
        const options = [];
        for (const candidateHrid of (UNIQUE_LIFE_EQUIPMENT_ITEM_HRIDS.has(itemHrid) ? [] : [itemHrid])
            .concat(itemDetail.protectionItemHrids || [], ["/items/mirror_of_protection"])) {
            if (!candidateHrid || candidateHrid.includes("_refined") || seen.has(candidateHrid)) {
                continue;
            }
            seen.add(candidateHrid);
            options.push(candidateHrid);
        }
        return options;
    }

    function getBaseLifeSkillCapeItemHrid(itemHrid) {
        const normalized = String(itemHrid || "").replace(/_refined$/, "");
        return LIFESKILL_CAPE_ITEM_HRIDS.has(normalized) ? normalized : "";
    }

    function isLifeSkillCapeItemHrid(itemHrid) {
        return Boolean(getBaseLifeSkillCapeItemHrid(itemHrid));
    }

    function getEnhancingBaseItemSeconds(itemHrid) {
        if (MIRROR_REFINED_CAPE_ITEM_HRIDS.has(itemHrid)) {
            const refinedCapeSeconds = Number(getRefinedCapeTimeInfo()?.refinedCapeSeconds || 0);
            if (Number.isFinite(refinedCapeSeconds) && refinedCapeSeconds > 0) {
                return refinedCapeSeconds;
            }
        }
        return calculateItemSeconds(itemHrid);
    }

    function getBaseLabyrinthShoeItemHrid(itemHrid) {
        const normalized = String(itemHrid || "").replace(/_refined$/, "");
        return LABYRINTH_SHOE_ITEM_HRIDS.has(normalized) ? normalized : "";
    }

    function isLabyrinthShoeItemHrid(itemHrid) {
        return Boolean(getBaseLabyrinthShoeItemHrid(itemHrid));
    }

    function isLabyrinthShoeCraftStoneItemHrid(itemHrid) {
        return LABYRINTH_SHOE_CRAFT_STONE_ITEM_HRIDS.has(itemHrid);
    }

    function isDungeonRelatedItemHrid(itemHrid) {
        const normalized = String(itemHrid || "").replace(/_refined$/, "");
        const catalog = getDungeonTimeCatalog();
        return catalog.relatedItems.has(itemHrid) || catalog.relatedItems.has(normalized) ||
            catalog.materials.has(itemHrid) || catalog.materials.has(normalized);
    }

    function isDungeonEquipmentItemHrid(itemHrid) {
        const detail = state.itemDetailMap?.[itemHrid];
        if (!detail?.equipmentDetail || isLifeSkillCapeItemHrid(itemHrid) || isLabyrinthShoeItemHrid(itemHrid)) {
            return false;
        }
        if (isDungeonRelatedItemHrid(itemHrid)) {
            return true;
        }
        const relatedProtectionMaterial = [itemHrid].concat(detail.protectionItemHrids || [])
            .some((candidateHrid) => isDungeonRelatedItemHrid(candidateHrid));
        if (relatedProtectionMaterial) {
            return true;
        }
        return (detail.enhancementCosts || [])
            .filter((cost) => cost?.itemHrid && cost.itemHrid !== "/items/coin")
            .some((cost) => isDungeonRelatedItemHrid(cost.itemHrid));
    }

    function getEnhancingAttemptMetrics(itemHrid, explicitLoadout, equipmentStatDelta = null) {
        const itemDetail = state.itemDetailMap?.[itemHrid];
        const actionDetail = state.actionDetailMap?.[ENHANCING_ACTION_HRID];
        if (!itemDetail || !actionDetail) {
            return null;
        }
        const bonuses = getNoncombatLoadoutBonuses(ENHANCING_ACTION_TYPE, explicitLoadout);
        const totals = applyEquipmentNoncombatStatDelta(bonuses.totals, equipmentStatDelta);
        const teaBuffs = getTeaBuffsForLoadout(ENHANCING_ACTION_TYPE, explicitLoadout);
        const globalBuffs = getGlobalActionBuffs(ENHANCING_ACTION_TYPE, bonuses.talismanBuffs);
        const observatoryLevel = getHouseRoomLevel("/house_rooms/observatory");
        const enhancingLevel = getSkillLevel("/skills/enhancing");
        const effectiveLevel = enhancingLevel + teaBuffs.skillLevelBonus;
        const itemLevel = Math.max(1, Number(itemDetail.itemLevel || 1));
        const enhancingSuccessBonus =
            Number(totals.enhancingSuccess || 0) * 100 +
            sumBuffsByType(globalBuffs, "/buff_types/enhancing_success") * 100;
        const actionSpeedBonus =
            Number(totals.enhancingSpeed || 0) * 100 +
            Number(totals.skillingSpeed || 0) * 100 +
            sumBuffsByType(globalBuffs, "/buff_types/action_speed") * 100 +
            teaBuffs.actionLevelPenalty * 0;
        let totalBonus = 1;
        if (effectiveLevel >= itemLevel) {
            totalBonus = 1 + (0.05 * (effectiveLevel + observatoryLevel - itemLevel) + enhancingSuccessBonus) / 100;
        } else {
            totalBonus = (1 - (0.5 * (1 - effectiveLevel / itemLevel))) + ((0.05 * observatoryLevel) + enhancingSuccessBonus) / 100;
        }
        const speedBonus = (enhancingLevel > itemLevel
            ? (effectiveLevel + observatoryLevel - itemLevel)
            : observatoryLevel) + actionSpeedBonus;
        const attemptSeconds = Math.max((actionDetail.baseTimeCost / 1000000000) / (1 + speedBonus / 100), 3);
        return {
            attemptSeconds,
            totalBonus,
            itemLevel,
            effectiveLevel,
            observatoryLevel,
            conservationFraction: clamp01(Number(totals.conservation || 0)),
            teaBuffs,
        };
    }

    function getEnhancingMaterialSeconds(itemHrid) {
        if (itemHrid === "/items/coin") {
            return 0;
        }
        const seconds = calculateItemSeconds(itemHrid);
        return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    }

    function getTeaCostSeconds(teaBuffs, elapsedSeconds) {
        const teaConsumed = Number(elapsedSeconds || 0) / Math.max(teaBuffs?.durationSeconds || 300, 1);
        let total = 0;
        for (const teaItemHrid of teaBuffs?.activeTeas || []) {
            const teaSeconds = calculateItemSeconds(teaItemHrid);
            if (teaSeconds == null || !Number.isFinite(teaSeconds) || teaSeconds <= 0) {
                continue;
            }
            total += teaConsumed * teaSeconds;
        }
        return total;
    }

    function solveEnhancingAttempts(stopAt, protectAt, successMultiplier, blessedExtraChance) {
        const size = stopAt + 1;
        const matrix = Array.from({ length: size }, () => Array(size).fill(0));
        const attemptsConstants = Array(size).fill(0);
        const protectsConstants = Array(size).fill(0);

        matrix[stopAt][stopAt] = 1;

        for (let level = 0; level < stopAt; level += 1) {
            const baseSuccessChance = clamp01((ENHANCING_SUCCESS_RATES[level] || ENHANCING_SUCCESS_RATES[ENHANCING_SUCCESS_RATES.length - 1]) * successMultiplier);
            const doubleSuccessChance = clamp01(baseSuccessChance * blessedExtraChance);
            const normalSuccessChance = Math.max(0, baseSuccessChance - doubleSuccessChance);
            const failureChance = Math.max(0, 1 - baseSuccessChance);
            const failureUsesProtection = level >= protectAt;
            const failureDestination = failureUsesProtection ? Math.max(0, level - 1) : 0;
            const normalSuccessDestination = Math.min(stopAt, level + 1);
            const doubleSuccessDestination = Math.min(stopAt, level + 2);

            matrix[level][level] = 1;
            matrix[level][normalSuccessDestination] -= normalSuccessChance;
            matrix[level][doubleSuccessDestination] -= doubleSuccessChance;
            matrix[level][failureDestination] -= failureChance;
            attemptsConstants[level] = 1;
            protectsConstants[level] = failureChance * (failureUsesProtection ? 1 : 0);
        }

        const attempts = solveLinearSystem(matrix, attemptsConstants);
        const protects = solveLinearSystem(matrix, protectsConstants);
        if (!attempts || !protects) {
            return null;
        }
        return {
            attempts: attempts[0],
            protects: protects[0],
        };
    }

    function getEnhancingRecommendationForItem(itemHrid, targetLevel, explicitLoadout = null, options = {}) {
        if (!state.calculationScopeDepth) {
            const cacheKey = explicitLoadout || Object.keys(options).length ? null : `enhancement:${itemHrid}#${targetLevel}`;
            return runCalculationRequest(cacheKey, () => getEnhancingRecommendationForItem(itemHrid, targetLevel, explicitLoadout, options), itemHrid);
        }
        const ordinary = getOrdinaryEnhancingPlan(itemHrid, targetLevel, explicitLoadout, options);
        if (!ordinary || targetLevel < 3 || options.excludePhilosophersMirror ||
            state.assumedMaterialSeconds || !state.itemDetailMap?.[PHILOSOPHERS_MIRROR_HRID]) return ordinary;

        const mirrorSeconds = calculateItemSeconds(PHILOSOPHERS_MIRROR_HRID);
        if (!(mirrorSeconds > 0) || !Number.isFinite(mirrorSeconds) || mirrorSeconds >= ordinary.totalSeconds) return ordinary;
        const plans = new Map();
        const rootKey = `${itemHrid}#${targetLevel}`;
        const solve = (hrid, level) => {
            const key = `${hrid}#${level}`;
            if (plans.has(key)) return plans.get(key);
            const normal = key === rootKey ? ordinary : getOrdinaryEnhancingPlan(hrid, level, explicitLoadout, options);
            let plan = normal;
            if (normal && level >= 3 && mirrorSeconds < normal.totalSeconds) {
                const fodderHrid = state.itemDetailMap[hrid]?.baseItemHrids?.[0] || hrid;
                const main = solve(hrid, level - 1);
                const fodder = solve(fodderHrid, level - 2);
                if (main && fodder) {
                    const actionSeconds = normal.attemptSeconds;
                    const teaSeconds = normal.teaSecondsPerAttempt;
                    const totalSeconds = main.totalSeconds + fodder.totalSeconds + mirrorSeconds + actionSeconds + teaSeconds;
                    if (totalSeconds < normal.totalSeconds) {
                        const equipment = new Map();
                        for (const component of [main, fodder]) {
                            const inputs = component.mirrorMerge?.equipment || [{
                                itemHrid: component.itemHrid,
                                level: component.targetLevel,
                                seconds: component.totalSeconds,
                                count: 1,
                            }];
                            for (const input of inputs) {
                                const inputKey = `${input.itemHrid}#${input.level}`;
                                const existing = equipment.get(inputKey);
                                if (existing) existing.count += input.count;
                                else equipment.set(inputKey, { ...input });
                            }
                        }
                        plan = {
                            itemHrid: hrid,
                            targetLevel: level,
                            loadout: normal.loadout,
                            baseItemSeconds: normal.baseItemSeconds,
                            totalSeconds,
                            mirrorMerge: {
                                equipment: [...equipment.values()].sort((a, b) => a.level - b.level),
                                mirrorSeconds,
                                actionSeconds: actionSeconds + (main.mirrorMerge?.actionSeconds || 0) + (fodder.mirrorMerge?.actionSeconds || 0),
                                teaSeconds: teaSeconds + (main.mirrorMerge?.teaSeconds || 0) + (fodder.mirrorMerge?.teaSeconds || 0),
                                mirrorCount: 1 + (main.mirrorMerge?.mirrorCount || 0) + (fodder.mirrorMerge?.mirrorCount || 0),
                            },
                        };
                    }
                }
            }
            plans.set(key, plan);
            return plan;
        };
        return solve(itemHrid, targetLevel);
    }

    function getOrdinaryEnhancingPlan(itemHrid, targetLevel, explicitLoadout, options) {
        if (isMissingDerivedRuntimeState()) {
            ensureRuntimeStateFresh();
        }
        const itemDetail = state.itemDetailMap?.[itemHrid];
        if (!itemDetail) {
            return null;
        }
        if (targetLevel < 1) {
            const baseItemSeconds = getEnhancingBaseItemSeconds(itemHrid) || 0;
            return {
                itemHrid,
                targetLevel,
                loadout: explicitLoadout || resolveSkillingLoadout(ENHANCING_ACTION_TYPE).loadout,
                recommendProtectAt: 0,
                recommendMaterialHrid: "",
                recommendMaterialName: isZh ? "无需" : "None",
                totalSeconds: baseItemSeconds,
                attempts: 0,
                protects: 0,
                enhancementMaterialCounts: [],
                perAttemptSeconds: 0,
                attemptSeconds: 0,
                baseItemSeconds,
            };
        }

        const loadout = explicitLoadout || resolveSkillingLoadout(ENHANCING_ACTION_TYPE).loadout;
        const metrics = getEnhancingAttemptMetrics(itemHrid, loadout);
        if (!metrics) {
            return null;
        }

        const canUseProtection = targetLevel >= 2;
        const activeProtectionOptions = (canUseProtection ? getEnhancingProtectionOptions(itemHrid) : [])
            .filter((candidateHrid) => candidateHrid !== PHILOSOPHERS_MIRROR_HRID &&
                (!options.excludeMirrorProtection || candidateHrid !== MIRROR_OF_PROTECTION_HRID));
        const isLifeSkillCapeEnhancing = isLifeSkillCapeItemHrid(itemHrid);
        const isUniqueLifeEquipmentEnhancing = UNIQUE_LIFE_EQUIPMENT_ITEM_HRIDS.has(itemHrid);
        const isLabyrinthShoeEnhancing = isLabyrinthShoeItemHrid(itemHrid);
        const isDungeonEquipmentEnhancing = isDungeonEquipmentItemHrid(itemHrid);
        const protectionCandidates = activeProtectionOptions
            .map((candidateHrid) => ({
                itemHrid: candidateHrid,
                itemName: getLocalizedItemName(candidateHrid, state.itemDetailMap?.[candidateHrid]?.name || candidateHrid),
                seconds: (isUniqueLifeEquipmentEnhancing && candidateHrid !== "/items/mirror_of_protection") ||
                    (isLabyrinthShoeEnhancing && isLabyrinthShoeCraftStoneItemHrid(candidateHrid) && candidateHrid !== "/items/mirror_of_protection") ||
                    candidateHrid === "/items/coin"
                    ? 0
                    : calculateItemSeconds(candidateHrid),
            }))
            .filter((candidate) => (
                Number.isFinite(candidate.seconds) &&
                (candidate.seconds > 0 || ((isUniqueLifeEquipmentEnhancing || isLabyrinthShoeEnhancing) && candidate.seconds >= 0))
            ))
            .sort((left, right) => left.seconds - right.seconds);
        const dedicatedProtectionCandidates = protectionCandidates.filter((candidate) => candidate.itemHrid !== "/items/mirror_of_protection");
        const mirrorProtectionCandidate = protectionCandidates.find((candidate) => candidate.itemHrid === "/items/mirror_of_protection") || null;
        const bestProtectionMaterial = TASK_BADGE_ITEM_HRIDS.has(itemHrid)
            ? protectionCandidates[0]
            : MIRROR_DEFAULT_PROTECTION_ITEM_HRIDS.has(itemHrid)
                ? mirrorProtectionCandidate
                : (dedicatedProtectionCandidates[0] || mirrorProtectionCandidate);
        const hasValidProtectionTime = Boolean(
            bestProtectionMaterial &&
            Number.isFinite(bestProtectionMaterial.seconds) &&
            (bestProtectionMaterial.seconds > 0 || ((isUniqueLifeEquipmentEnhancing || isLabyrinthShoeEnhancing) && bestProtectionMaterial.seconds >= 0))
        );

        const rawBaseItemSeconds = getEnhancingBaseItemSeconds(itemHrid);
        const hasValidZeroBaseItemTime = isLifeSkillCapeEnhancing && Number(rawBaseItemSeconds) === 0;
        if (!Number.isFinite(rawBaseItemSeconds) || (rawBaseItemSeconds <= 0 && !hasValidZeroBaseItemTime)) {
            if (!state.itemFailureReasonCache.has(itemHrid)) {
                state.itemFailureReasonCache.set(itemHrid, isZh ? "强化本体时间无法计算，已截断" : "Truncated: enhancing base item time unavailable");
            }
            return null;
        }
        const baseItemSeconds = Math.max(0, rawBaseItemSeconds);

        let enhancementMaterialSeconds = 0;
        const enhancementMaterialCounts = [];
        for (const cost of itemDetail.enhancementCosts || []) {
            if (!cost?.itemHrid) continue;
            const materialSeconds = calculateItemSeconds(cost.itemHrid);
            const isZeroTimeEssence = ZERO_TIME_COMBAT_ESSENCE_HRIDS.has(cost.itemHrid);
            const canConvertTime = cost.itemHrid !== "/items/coin" && (isZeroTimeEssence || isResolvableItemSeconds(cost.itemHrid, materialSeconds));
            enhancementMaterialCounts.push({
                itemHrid: cost.itemHrid,
                itemName: getLocalizedItemName(cost.itemHrid, state.itemDetailMap?.[cost.itemHrid]?.name || cost.itemHrid),
                countPerAttempt: Number(cost.count || 0),
                secondsPerItem: canConvertTime ? materialSeconds : 0,
                canConvertTime,
            });
            if (cost.itemHrid === "/items/coin") continue;
            if (!Number.isFinite(materialSeconds) || materialSeconds < 0 ||
                (
                    materialSeconds <= 0 &&
                    !canConvertTime &&
                    !(isUniqueLifeEquipmentEnhancing && materialSeconds === 0) &&
                    !(isLifeSkillCapeEnhancing && materialSeconds === 0) &&
                    !(isLabyrinthShoeEnhancing && materialSeconds === 0 && LABYRINTH_SHOE_ZERO_ENHANCEMENT_MATERIAL_ITEM_HRIDS.has(cost.itemHrid))
                )) {
                state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(cost.itemHrid));
                return null;
            }
            enhancementMaterialSeconds += Number(cost.count || 0) * materialSeconds;
        }
        const teaSeconds = getTeaCostSeconds(metrics.teaBuffs, metrics.attemptSeconds);
        const perAttemptSeconds = metrics.attemptSeconds + enhancementMaterialSeconds + teaSeconds;
        const blessedExtraChance = Math.max(0, Number(metrics.teaBuffs.blessedFraction || 0));

        let bestPlan = null;
        // A threshold above the target represents the no-protection plan.
        const protectionCandidatesToTry = [targetLevel + 1];
        if (canUseProtection && PHILOSOPHER_ACCESSORY_ITEM_HRIDS.has(itemHrid)) {
            protectionCandidatesToTry[0] = 2;
        } else if (canUseProtection && !isLifeSkillCapeEnhancing && isUniqueLifeEquipmentEnhancing) {
            protectionCandidatesToTry[0] = 5;
        } else if (canUseProtection && !isLifeSkillCapeEnhancing && (isLabyrinthShoeEnhancing || isDungeonEquipmentEnhancing)) {
            protectionCandidatesToTry[0] = 7;
        } else if (canUseProtection) {
            for (let protectAt = 2; protectAt <= targetLevel; protectAt += 1) {
                protectionCandidatesToTry.push(protectAt);
            }
        }
        for (const protectAt of protectionCandidatesToTry) {
            const solved = solveEnhancingAttempts(targetLevel, protectAt, metrics.totalBonus, blessedExtraChance);
            if (!solved || (solved.protects > 0 && !hasValidProtectionTime)) {
                continue;
            }
            const consumedProtects = solved.protects * (1 - metrics.conservationFraction);
            const totalSeconds = baseItemSeconds +
                perAttemptSeconds * solved.attempts +
                (bestProtectionMaterial ? bestProtectionMaterial.seconds * consumedProtects : 0);
            if (!bestPlan || totalSeconds < bestPlan.totalSeconds) {
                bestPlan = {
                    itemHrid,
                    targetLevel,
                    loadout,
                    recommendProtectAt: protectAt > targetLevel ? 0 : protectAt,
                    recommendMaterialHrid: bestProtectionMaterial?.itemHrid || "",
                    recommendMaterialName: bestProtectionMaterial?.itemName || (isZh ? "无" : "None"),
                    totalSeconds,
                    attempts: solved.attempts,
                    protects: consumedProtects,
                    enhancementMaterialCounts,
                    perAttemptSeconds,
                    attemptSeconds: metrics.attemptSeconds,
                    enhancementMaterialSecondsPerAttempt: enhancementMaterialSeconds,
                    teaSecondsPerAttempt: teaSeconds,
                    protectionSecondsPerItem: Number(bestProtectionMaterial?.seconds || 0),
                    baseItemSeconds,
                };
            }
        }
        if (!bestPlan && canUseProtection && !hasValidProtectionTime) {
            state.itemFailureReasonCache.set(itemHrid, getDependencyFailureReason(activeProtectionOptions[0] || itemHrid));
        }
        return bestPlan;
    }

    function getEnhancingRecommendation() {
        const selection = getEnhancingPanelSelection();
        if (!selection) {
            return null;
        }
        const recommendation = getEnhancingRecommendationForItem(selection.itemHrid, selection.targetLevel, selection.loadout);
        return recommendation ? { ...selection, ...recommendation } : null;
    }

    function renderEnhancingRecommendation() {
        document.querySelectorAll(".ictime-enhancing-recommend").forEach((node) => node.remove());
    }

    function queueEnhancingRefresh() {
        if (state.enhancingRefreshQueued || state.isShutDown) {
            return;
        }
        state.enhancingRefreshQueued = true;
        requestAnimationFrame(() => {
            state.enhancingRefreshQueued = false;
            renderEnhancingRecommendation();
        });
    }

    function getAlchemyTransmutePanel() {
        const panel = document.querySelector('[class*="SkillActionDetail_alchemyComponent"]');
        if (!(panel instanceof HTMLElement) || !panel.isConnected) {
            return null;
        }
        const selectedTab = Array.from(document.querySelectorAll('[class*="AlchemyPanel_tabsComponentContainer"] button, [class*="AlchemyPanel_tabsComponentContainer"] [role="tab"]'))
            .find((button) => button.classList.contains("Mui-selected") || button.getAttribute("aria-selected") === "true");
        const selectedText = (selectedTab?.textContent || "").trim().toLowerCase();
        if (selectedText && !["转化", "transmute", "当前行动", "current action"].includes(selectedText)) {
            return null;
        }
        return panel;
    }

    function shouldRefreshAlchemyInferenceFromTarget(target) {
        if (!(target instanceof Element)) {
            return false;
        }
        const panel = getAlchemyTransmutePanel();
        if (panel?.contains(target)) {
            return true;
        }
        const clickable = target.closest("button, [role='button'], input, select, textarea, label");
        const text = ((clickable && clickable.textContent) || target.textContent || "").trim();
        return ["转化", "当前行动", "炼金", "Transmute", "Current Action", "Alchemy"].includes(text);
    }

    function isAlchemyInferenceOwnedNode(node) {
        if (node instanceof Element) {
            return node.matches(".ictime-alchemy-inference, .ictime-alchemy-inference-row") ||
                Boolean(node.closest(".ictime-alchemy-inference, .ictime-alchemy-inference-row"));
        }
        return node instanceof Text
            ? Boolean(node.parentElement?.closest(".ictime-alchemy-inference, .ictime-alchemy-inference-row"))
            : false;
    }

    function ensureAlchemyInferenceObserver() {
        const panel = getAlchemyTransmutePanel();
        if (state.alchemyObservedPanel === panel && state.alchemyInferenceObserver) {
            return;
        }
        state.alchemyInferenceObserver?.disconnect();
        state.alchemyInferenceObserver = null;
        state.alchemyObservedPanel = null;
        if (!panel) {
            return;
        }
        const observer = new MutationObserver((mutations) => {
            if (state.isShutDown) {
                return;
            }
            let shouldRefresh = false;
            for (const mutation of mutations) {
                if (mutation.type === "characterData") {
                    if (!isAlchemyInferenceOwnedNode(mutation.target)) {
                        shouldRefresh = true;
                        break;
                    }
                    continue;
                }
                if (mutation.type !== "childList") {
                    continue;
                }
                const changedNodes = [...mutation.addedNodes, ...mutation.removedNodes];
                if (!changedNodes.length) {
                    continue;
                }
                if (changedNodes.every((node) => isAlchemyInferenceOwnedNode(node))) {
                    continue;
                }
                shouldRefresh = true;
                break;
            }
            if (shouldRefresh) {
                queueAlchemyInferenceRefresh();
            }
        });
        observer.observe(panel, { childList: true, subtree: true, characterData: true });
        state.alchemyInferenceObserver = observer;
        state.alchemyObservedPanel = panel;
    }

    function getAlchemyNotesContainer(panel) {
        if (!panel) {
            return null;
        }
        return panel.querySelector('[class*="SkillActionDetail_notes"]') || panel;
    }

    function extractItemHridFromElement(element) {
        if (!(element instanceof Element)) {
            return "";
        }
        const anchor = element.querySelector('a[href*="#"]');
        if (anchor) {
            const href = anchor.getAttribute("href") || "";
            const hashIndex = href.indexOf("#");
            if (hashIndex >= 0) {
                return `/items/${href.slice(hashIndex + 1)}`;
            }
        }
        const use = element.querySelector("use");
        if (use) {
            const href = use.getAttribute("href") || use.getAttribute("xlink:href") || "";
            const hashIndex = href.indexOf("#");
            if (hashIndex >= 0) {
                return `/items/${href.slice(hashIndex + 1)}`;
            }
        }
        const labelled = element.querySelector("[aria-label]") || element.closest("[aria-label]");
        const label = labelled?.getAttribute("aria-label") || "";
        return findItemHridByDisplayName(label);
    }

    function parseAlchemyDropRows(panel, selector, section = "output") {
        return Array.from(panel.querySelectorAll(selector)).map((row) => {
            const children = Array.from(row.children || []);
            const countText = children[0]?.textContent || "";
            const nameText = (children[1]?.textContent || row.querySelector('[class*="Item_name"]')?.textContent || "").trim();
            const rateText = children[2]?.textContent || "";
            const itemHrid = extractItemHridFromElement(row) || findItemHridByDisplayName(nameText);
            const count = Math.max(0, parseUiNumber(countText));
            const rate = rateText ? parseUiPercent(rateText) : 1;
            return {
                row,
                itemHrid,
                itemName: nameText || getLocalizedItemName(itemHrid, itemHrid),
                count,
                rate,
                expectedCount: count * rate,
                section,
            };
        }).filter((entry) => entry.itemHrid && Number.isFinite(entry.expectedCount) && entry.expectedCount > 0);
    }

    function getAlchemyTransmutePanelSelection() {
        const panel = getAlchemyTransmutePanel();
        if (!panel) {
            return null;
        }
        const requirementsRoot = panel.querySelector('[class*="SkillActionDetail_itemRequirements"]');
        const inputItems = [];
        for (const container of requirementsRoot?.querySelectorAll('[class*="Item_itemContainer"]') || []) {
            let countNode = container.previousElementSibling;
            while (countNode && !String(countNode.className || "").includes("SkillActionDetail_inputCount")) {
                countNode = countNode.previousElementSibling;
            }
            const count = Math.max(0, parseUiNumber(countNode?.textContent || 0));
            const rawName = (container.querySelector('[class*="Item_name"]')?.textContent || "").trim();
            const baseName = rawName.split("+")[0].trim();
            const itemHrid = extractItemHridFromElement(container) || findItemHridByDisplayName(baseName);
            if (!itemHrid) {
                continue;
            }
            inputItems.push({
                itemHrid,
                itemName: baseName || getLocalizedItemName(itemHrid, itemHrid),
                count,
            });
        }
        if (!inputItems.length) {
            return null;
        }
        const sourceItemHrid = inputItems.find((item) => item.itemHrid !== "/items/coin")?.itemHrid || inputItems[0].itemHrid;
        const sourceItemDetail = state.itemDetailMap?.[sourceItemHrid];
        if (!(sourceItemDetail?.alchemyDetail?.transmuteDropTable || []).length) {
            return null;
        }

        const successNode = panel.querySelector('[class*="SkillActionDetail_successRate"] [class*="SkillActionDetail_value"]');
        const timeNode = panel.querySelector('[class*="SkillActionDetail_timeCost"] [class*="SkillActionDetail_value"]');
        const successChance = parseUiPercent(successNode?.textContent || 0);
        const actionSeconds = parseUiDurationSeconds(timeNode?.textContent || 0);
        if (!Number.isFinite(successChance) || successChance <= 0 || !Number.isFinite(actionSeconds) || actionSeconds <= 0) {
            return null;
        }
        const transmuteAction = state.actionDetailMap?.["/actions/alchemy/transmute"];
        const actionSummary = transmuteAction ? getActionSummary(transmuteAction) : null;
        const efficiencyFraction = getAlchemyDecomposeEfficiencyFraction(sourceItemHrid, actionSummary);
        const efficiencyMultiplier = Math.max(1 + efficiencyFraction, 1);

        const catalystElement = panel.querySelector(
            '[class*="SkillActionDetail_catalystItemInput"] [class*="Item_item"] [aria-label], ' +
            '[class*="SkillActionDetail_catalystItemInputContainer"] [class*="Item_item"] [aria-label]'
        );
        const catalystItemHrid = catalystElement
            ? (extractItemHridFromElement(catalystElement) || findItemHridByDisplayName(catalystElement.getAttribute("aria-label") || ""))
            : "";

        const outputItems = parseAlchemyDropRows(panel, '[class*="SkillActionDetail_alchemyOutput"] [class*="SkillActionDetail_drop__"]', "output");
        const essenceDrops = parseAlchemyDropRows(panel, '[class*="SkillActionDetail_essenceDrops"] [class*="SkillActionDetail_drop__"]', "essence");
        const rareDrops = parseAlchemyDropRows(panel, '[class*="SkillActionDetail_rareDrops"] [class*="SkillActionDetail_drop__"]', "rare");

        return {
            panel,
            notesContainer: getAlchemyNotesContainer(panel),
            sourceItemHrid,
            sourceItemName: getLocalizedItemName(sourceItemHrid, sourceItemDetail?.name || sourceItemHrid),
            inputItems,
            catalystItemHrid,
            successChance,
            actionSeconds,
            rawActionSeconds: actionSeconds,
            efficiencyFraction,
            efficiencyMultiplier,
            conservationFraction: actionSummary?.conservationFraction || 0,
            outputs: outputItems.concat(essenceDrops, rareDrops),
        };
    }

    function getCurrentAlchemyTransmuteInference() {
        const selection = getAlchemyTransmutePanelSelection();
        if (!selection) {
            return null;
        }

        const efficiencyMultiplier = Math.max(1, Number(selection.efficiencyMultiplier || (1 + Number(selection.efficiencyFraction || 0)) || 1));
        let inputBaseSecondsTotal = 0;
        for (const input of selection.inputItems) {
            if (input.itemHrid === "/items/coin") {
                continue;
            }
            const seconds = calculateItemSeconds(input.itemHrid);
            if (!isAlchemyInferenceResolvableItemSeconds(input.itemHrid, seconds)) {
                return null;
            }
            inputBaseSecondsTotal += Number(input.count || 0) * Math.max(0, Number(seconds || 0));
        }
        const inputSecondsTotal = inputBaseSecondsTotal * efficiencyMultiplier;

        let catalystBaseSecondsTotal = 0;
        let catalystSecondsTotal = 0;
        if (selection.catalystItemHrid) {
            const catalystSeconds = calculateItemSeconds(selection.catalystItemHrid);
            if (!isAlchemyInferenceResolvableItemSeconds(selection.catalystItemHrid, catalystSeconds)) {
                return null;
            }
            catalystBaseSecondsTotal = Math.max(0, Number(catalystSeconds || 0));
            catalystSecondsTotal = catalystBaseSecondsTotal * selection.successChance * efficiencyMultiplier * (1 - selection.conservationFraction);
        }

        const teaBuffs = getTeaBuffs("/action_types/alchemy");
        const actionSeconds = Number(selection.actionSeconds || 0);
        const teaPerAction = actionSeconds / Math.max(teaBuffs.durationSeconds || 300, 1);
        let teaSecondsTotal = 0;
        for (const teaItemHrid of teaBuffs.activeTeas || []) {
            const teaSeconds = calculateItemSeconds(teaItemHrid);
            if (teaSeconds == null || !Number.isFinite(teaSeconds) || teaSeconds < 0) {
                continue;
            }
            teaSecondsTotal += teaPerAction * teaSeconds;
        }

        const consideredOutputs = selection.outputs.filter((output) => output.section === "output");
        if (!consideredOutputs.length) {
            return null;
        }

        let knownOutputBaseSeconds = 0;
        let knownOutputSeconds = 0;
        const knownOutputs = [];
        const unknownOutputs = [];
        for (const output of consideredOutputs) {
            const baseExpectedCount = output.expectedCount;
            const weightedExpectedCount = baseExpectedCount * selection.successChance * efficiencyMultiplier;
            if (!Number.isFinite(weightedExpectedCount) || weightedExpectedCount <= 0) {
                continue;
            }
            const seconds = calculateItemSeconds(output.itemHrid);
            if (!isAlchemyInferenceResolvableItemSeconds(output.itemHrid, seconds)) {
                unknownOutputs.push({
                    ...output,
                    baseExpectedCount,
                    weightedExpectedCount,
                });
                continue;
            }
            const outputSeconds = Math.max(0, Number(seconds || 0));
            knownOutputBaseSeconds += baseExpectedCount * outputSeconds;
            knownOutputSeconds += weightedExpectedCount * outputSeconds;
            knownOutputs.push({
                ...output,
                baseExpectedCount,
                weightedExpectedCount,
            });
        }
        if (unknownOutputs.length !== 1) {
            return null;
        }

        const unknownOutput = unknownOutputs[0];
        if (!Number.isFinite(unknownOutput.weightedExpectedCount) || unknownOutput.weightedExpectedCount <= 0) {
            return null;
        }

        const isAttachedRareTarget = ATTACHED_RARE_TARGET_ITEM_HRID_SET.has(unknownOutput.itemHrid);
        const directTargetExpectedCount = unknownOutput.weightedExpectedCount;
        let inputAttachedTargetExpectedCount = 0;
        let knownOutputAttachedTargetExpectedCount = 0;
        if (isAttachedRareTarget) {
            for (const input of selection.inputItems) {
                if (!input?.itemHrid || input.itemHrid === "/items/coin") {
                    continue;
                }
                const attachedRare = getAttachedRareYieldPerItem(input.itemHrid, unknownOutput.itemHrid);
                if (!Number.isFinite(attachedRare) || attachedRare <= 0) {
                    continue;
                }
                inputAttachedTargetExpectedCount += Number(input.count || 0) * efficiencyMultiplier * attachedRare;
            }
            for (const output of knownOutputs) {
                const attachedRare = getAttachedRareYieldPerItem(output.itemHrid, unknownOutput.itemHrid);
                if (!Number.isFinite(attachedRare) || attachedRare <= 0) {
                    continue;
                }
                knownOutputAttachedTargetExpectedCount += output.weightedExpectedCount * attachedRare;
            }
        }

        const effectiveTargetExpectedCount = directTargetExpectedCount + inputAttachedTargetExpectedCount - knownOutputAttachedTargetExpectedCount;
        if (!Number.isFinite(effectiveTargetExpectedCount) || effectiveTargetExpectedCount <= 0) {
            return null;
        }

        const inferredSeconds = (inputSecondsTotal + catalystSecondsTotal + actionSeconds + teaSecondsTotal - knownOutputSeconds) / effectiveTargetExpectedCount;
        if (!Number.isFinite(inferredSeconds) || inferredSeconds <= 0) {
            return null;
        }

        return {
            ...selection,
            targetItemHrid: unknownOutput.itemHrid,
            targetItemName: unknownOutput.itemName || getLocalizedItemName(unknownOutput.itemHrid, unknownOutput.itemHrid),
            targetConditionalCount: unknownOutput.baseExpectedCount,
            targetExpectedCount: effectiveTargetExpectedCount,
            directTargetExpectedCount,
            inputAttachedTargetExpectedCount,
            knownOutputAttachedTargetExpectedCount,
            effectiveTargetExpectedCount,
            isAttachedRareTarget,
            targetRow: unknownOutput.row,
            inferredSeconds,
            inputBaseSecondsTotal,
            inputSecondsTotal,
            catalystBaseSecondsTotal,
            catalystSecondsTotal,
            rawActionSeconds: Number(selection.rawActionSeconds || selection.actionSeconds || 0),
            actionSeconds,
            efficiencyFraction: Number(selection.efficiencyFraction || 0),
            efficiencyMultiplier,
            teaSecondsTotal,
            knownOutputBaseSeconds,
            knownOutputSeconds,
        };
    }

    function renderAlchemyTransmuteInference() {
        document.querySelectorAll(".ictime-alchemy-inference").forEach((node) => node.remove());
        document.querySelectorAll(".ictime-alchemy-inference-row").forEach((node) => node.remove());

        const inference = getCurrentAlchemyTransmuteInference();
        if (!inference) {
            return;
        }

        if (inference.targetRow instanceof HTMLElement) {
            const inline = document.createElement("span");
            inline.className = "ictime-alchemy-inference-row";
            inline.dataset.ictimeOwner = instanceId;
            inline.style.marginLeft = "6px";
            inline.style.color = "#7dd3fc";
            inline.style.fontSize = "0.85em";
            inline.textContent = isZh
                ? `ICTime推导 ${formatAutoDuration(inference.inferredSeconds)}`
                : `ICTime ${formatAutoDuration(inference.inferredSeconds)}`;
            inference.targetRow.appendChild(inline);
        }

        if (isTimeCalculatorCompactModeEnabled()) {
            return;
        }

        const host = inference.notesContainer || inference.panel;
        if (!(host instanceof HTMLElement)) {
            return;
        }
        const efficiencyMultiplier = Math.max(1, Number(inference.efficiencyMultiplier || (1 + Number(inference.efficiencyFraction || 0)) || 1));
        const efficiencyText = formatPreciseNumber(efficiencyMultiplier);
        const successRateTextCurrent = `${formatPreciseNumber(inference.successChance * 100)}%`;
        const actionTermTextCurrent = isZh
            ? `行动(${formatAutoDuration(inference.actionSeconds)})`
            : `action(${formatAutoDuration(inference.actionSeconds)})`;
        const inputTermTextCurrent = efficiencyMultiplier > 1
            ? (isZh
                ? `输入(${formatAutoDuration(inference.inputBaseSecondsTotal)} * ${efficiencyText} = ${formatAutoDuration(inference.inputSecondsTotal)})`
                : `input(${formatAutoDuration(inference.inputBaseSecondsTotal)} * ${efficiencyText} = ${formatAutoDuration(inference.inputSecondsTotal)})`)
            : (isZh
                ? `输入(${formatAutoDuration(inference.inputSecondsTotal)})`
                : `input(${formatAutoDuration(inference.inputSecondsTotal)})`);
        const catalystConsumptionText = inference.conservationFraction > 0
            ? ` * ${formatPreciseNumber(1 - inference.conservationFraction)}`
            : "";
        const catalystTermTextCurrent = Number(inference.catalystBaseSecondsTotal || 0) > 0
            ? (efficiencyMultiplier > 1 || Number(inference.successChance || 0) < 1 || catalystConsumptionText
                ? (isZh
                    ? `催化剂(${formatAutoDuration(inference.catalystBaseSecondsTotal)} * ${successRateTextCurrent} * ${efficiencyText}${catalystConsumptionText} = ${formatAutoDuration(inference.catalystSecondsTotal)})`
                    : `catalyst(${formatAutoDuration(inference.catalystBaseSecondsTotal)} * ${successRateTextCurrent} * ${efficiencyText}${catalystConsumptionText} = ${formatAutoDuration(inference.catalystSecondsTotal)})`)
                : (isZh
                    ? `催化剂(${formatAutoDuration(inference.catalystSecondsTotal)})`
                    : `catalyst(${formatAutoDuration(inference.catalystSecondsTotal)})`))
            : (isZh ? "催化剂(0 s)" : "catalyst(0 s)");
        const knownOutputTermTextCurrent = (efficiencyMultiplier > 1 || Number(inference.successChance || 0) < 1) && Number(inference.knownOutputBaseSeconds || 0) > 0
            ? (isZh
                ? `其余产出(${formatAutoDuration(inference.knownOutputBaseSeconds)} * ${successRateTextCurrent} * ${efficiencyText} = ${formatAutoDuration(inference.knownOutputSeconds)})`
                : `other outputs(${formatAutoDuration(inference.knownOutputBaseSeconds)} * ${successRateTextCurrent} * ${efficiencyText} = ${formatAutoDuration(inference.knownOutputSeconds)})`)
            : (isZh
                ? `其余产出(${formatAutoDuration(inference.knownOutputSeconds)})`
                : `other outputs(${formatAutoDuration(inference.knownOutputSeconds)})`);
        const numeratorTextCurrent = isZh
            ? `${inputTermTextCurrent} + ${actionTermTextCurrent} + 茶(${formatAutoDuration(inference.teaSecondsTotal)}) + ${catalystTermTextCurrent} - ${knownOutputTermTextCurrent}`
            : `${inputTermTextCurrent} + ${actionTermTextCurrent} + tea(${formatAutoDuration(inference.teaSecondsTotal)}) + ${catalystTermTextCurrent} - ${knownOutputTermTextCurrent}`;
        const directDenominatorTextCurrent = efficiencyMultiplier > 1 || Number(inference.successChance || 0) < 1
            ? `${formatPreciseNumber(inference.targetConditionalCount)} * ${successRateTextCurrent} * ${efficiencyText} = ${formatPreciseNumber(inference.directTargetExpectedCount || inference.targetExpectedCount)}`
            : formatPreciseNumber(inference.directTargetExpectedCount || inference.targetExpectedCount);
        const denominatorTextCurrent = formatPreciseNumber(inference.effectiveTargetExpectedCount || inference.targetExpectedCount);
        const targetRateTextCurrent = `${formatPreciseNumber(inference.targetConditionalCount * 100)}%`;
        const expectedRateTextCurrent = `${formatPreciseNumber((inference.directTargetExpectedCount || inference.targetExpectedCount) * 100)}%`;
        const formulaBlockCurrent = document.createElement("div");
        formulaBlockCurrent.className = "ictime-alchemy-inference";
        formulaBlockCurrent.dataset.ictimeOwner = instanceId;
        formulaBlockCurrent.style.marginTop = "8px";
        formulaBlockCurrent.style.color = "#7dd3fc";
        formulaBlockCurrent.style.fontSize = "0.85rem";
        formulaBlockCurrent.style.lineHeight = "1.35";
        const formulaTitleCurrent = document.createElement("div");
        formulaTitleCurrent.textContent = isZh
            ? `ICTime推导公式: (${numeratorTextCurrent}) / ${denominatorTextCurrent} = ${formatAutoDuration(inference.inferredSeconds)}`
            : `ICTime formula: (${numeratorTextCurrent}) / ${denominatorTextCurrent} = ${formatAutoDuration(inference.inferredSeconds)}`;
        const formulaDetailCurrent = document.createElement("div");
        formulaDetailCurrent.style.opacity = "0.85";
        if (inference.isAttachedRareTarget) {
            const attachedLabel = getAttachedRareLabel(inference.targetItemHrid);
            formulaDetailCurrent.textContent = isZh
                ? `目标期望产出: 直接转化(${directDenominatorTextCurrent}) + 输入附带${attachedLabel}(${formatPreciseNumber(inference.inputAttachedTargetExpectedCount)}) - 其余产出附带${attachedLabel}(${formatPreciseNumber(inference.knownOutputAttachedTargetExpectedCount)}) = ${formatPreciseNumber(inference.effectiveTargetExpectedCount)}`
                : `expected target output: direct(${directDenominatorTextCurrent}) + input extra ${attachedLabel}(${formatPreciseNumber(inference.inputAttachedTargetExpectedCount)}) - other outputs extra ${attachedLabel}(${formatPreciseNumber(inference.knownOutputAttachedTargetExpectedCount)}) = ${formatPreciseNumber(inference.effectiveTargetExpectedCount)}`;
        } else {
            formulaDetailCurrent.textContent = isZh
                ? `目标期望产出: ${targetRateTextCurrent} * ${successRateTextCurrent}${efficiencyMultiplier > 1 ? ` * ${efficiencyText}` : ""} = ${expectedRateTextCurrent}`
                : `expected target output: ${targetRateTextCurrent} * ${successRateTextCurrent}${efficiencyMultiplier > 1 ? ` * ${efficiencyText}` : ""} = ${expectedRateTextCurrent}`;
        }
        formulaBlockCurrent.appendChild(formulaTitleCurrent);
        formulaBlockCurrent.appendChild(formulaDetailCurrent);
        host.appendChild(formulaBlockCurrent);
        return;
        const actionTermText = Number(inference.efficiencyFraction || 0) > 0
            ? (isZh
                ? `行动(${formatAutoDuration(inference.rawActionSeconds || inference.effectiveActionSeconds)} / ${formatPreciseNumber(1 + Number(inference.efficiencyFraction || 0))} = ${formatAutoDuration(inference.effectiveActionSeconds || inference.actionSeconds)})`
                : `action(${formatAutoDuration(inference.rawActionSeconds || inference.effectiveActionSeconds)} / ${formatPreciseNumber(1 + Number(inference.efficiencyFraction || 0))} = ${formatAutoDuration(inference.effectiveActionSeconds || inference.actionSeconds)})`)
            : (isZh
                ? `行动(${formatAutoDuration(inference.effectiveActionSeconds || inference.actionSeconds)})`
                : `action(${formatAutoDuration(inference.effectiveActionSeconds || inference.actionSeconds)})`);
        const numeratorText = isZh
            ? `输入(${formatAutoDuration(inference.inputSecondsTotal)}) + ${actionTermText} + 茶(${formatAutoDuration(inference.teaSecondsTotal)}) + 催化剂(${formatAutoDuration(inference.catalystSecondsTotal)}) - 其余产出(${formatAutoDuration(inference.knownOutputSeconds)})`
            : `input(${formatAutoDuration(inference.inputSecondsTotal)}) + ${actionTermText} + tea(${formatAutoDuration(inference.teaSecondsTotal)}) + catalyst(${formatAutoDuration(inference.catalystSecondsTotal)}) - other outputs(${formatAutoDuration(inference.knownOutputSeconds)})`;
        const denominatorText = formatPreciseNumber(inference.targetExpectedCount);
        const targetRateText = `${formatPreciseNumber(inference.targetConditionalCount * 100)}%`;
        const successRateText = `${formatPreciseNumber(inference.successChance * 100)}%`;
        const expectedRateText = `${formatPreciseNumber(inference.targetExpectedCount * 100)}%`;
        const formulaBlock = document.createElement("div");
        formulaBlock.className = "ictime-alchemy-inference";
        formulaBlock.dataset.ictimeOwner = instanceId;
        formulaBlock.style.marginTop = "8px";
        formulaBlock.style.color = "#7dd3fc";
        formulaBlock.style.fontSize = "0.85rem";
        formulaBlock.style.lineHeight = "1.35";
        const formulaTitle = document.createElement("div");
        formulaTitle.textContent = isZh
            ? `ICTime推导公式: (${numeratorText}) / ${denominatorText} = ${formatAutoDuration(inference.inferredSeconds)}`
            : `ICTime formula: (${numeratorText}) / ${denominatorText} = ${formatAutoDuration(inference.inferredSeconds)}`;
        const formulaDetail = document.createElement("div");
        formulaDetail.style.opacity = "0.85";
        formulaDetail.textContent = isZh
            ? `目标期望产出: ${targetRateText} × ${successRateText} = ${expectedRateText}`
            : `expected target output: ${targetRateText} * ${successRateText} = ${expectedRateText}`;
        formulaBlock.appendChild(formulaTitle);
        formulaBlock.appendChild(formulaDetail);
        host.appendChild(formulaBlock);
        return;
        const block = document.createElement("div");
        block.className = "ictime-alchemy-inference";
        block.dataset.ictimeOwner = instanceId;
        block.style.marginTop = "8px";
        block.style.color = "#7dd3fc";
        block.style.fontSize = "0.85rem";
        block.style.lineHeight = "1.35";
        const title = document.createElement("div");
        title.textContent = isZh
            ? `ICTime推导: ${inference.targetItemName} ≈ ${formatAutoDuration(inference.inferredSeconds)}`
            : `ICTime derive: ${inference.targetItemName} ≈ ${formatAutoDuration(inference.inferredSeconds)}`;
        const detail = document.createElement("div");
        detail.style.opacity = "0.85";
        detail.textContent = isZh
            ? `输入${formatAutoDuration(inference.inputSecondsTotal)} + 行动${formatAutoDuration(inference.actionSeconds)} + 茶${formatAutoDuration(inference.teaSecondsTotal)} - 其余产出${formatAutoDuration(inference.knownOutputSeconds)}`
            : `input ${formatAutoDuration(inference.inputSecondsTotal)} + action ${formatAutoDuration(inference.actionSeconds)} + tea ${formatAutoDuration(inference.teaSecondsTotal)} - other outputs ${formatAutoDuration(inference.knownOutputSeconds)}`;
        block.appendChild(title);
        block.appendChild(detail);
        host.appendChild(block);
    }

    function queueAlchemyInferenceRefresh() {
        if (state.alchemyInferenceRefreshQueued || state.isShutDown) {
            return;
        }
        state.alchemyInferenceRefreshQueued = true;
        requestAnimationFrame(() => {
            state.alchemyInferenceRefreshQueued = false;
            ensureAlchemyInferenceObserver();
            renderAlchemyTransmuteInference();
        });
    }

    function scheduleAlchemyInferenceRefreshBurst() {
        for (const timerId of state.alchemyInferenceDelayTimers) {
            clearTimeout(timerId);
        }
        state.alchemyInferenceDelayTimers = [120, 400, 900].map((delayMs) => setTimeout(() => {
            queueAlchemyInferenceRefresh();
        }, delayMs));
    }

    function getCurrentCharacterId() {
        const search = location.search;
        if (state.characterIdSearch !== search) {
            const fromUrl = Number(new URLSearchParams(search).get("characterId") || 0);
            state.characterIdFromUrl = Number.isFinite(fromUrl) && fromUrl > 0 ? fromUrl : 0;
            state.characterIdSearch = search;
        }
        return state.characterIdFromUrl;
    }

    function getTimeCalculatorStorageKey(characterId = getCurrentCharacterId()) {
        return `ICTime_TimeCalculator_${characterId || "default"}`;
    }

    function getMirrorTimeSettings() {
        loadTimeCalculatorData();
        return { ...MIRROR_TIME_DEFAULT_SETTINGS, ...(state.mirrorTimeSettings || {}) };
    }

    function setMirrorTimeSettings(nextSettings) {
        loadTimeCalculatorData();
        state.mirrorTimeSettings = {
            labyrinthHours: parseNonNegativeDecimal(nextSettings?.labyrinthHours),
            labyrinthFloor: Math.max(0, Math.floor(Number(nextSettings?.labyrinthFloor || 0))),
        };
        saveTimeCalculatorData();
        queueTimeCalculatorRefresh();
        refreshOpenTooltips();
    }

    function getLabyrinthConfiguredConsumableCosts() {
        const labyrinth = state.characterLabyrinth || {};
        const setting = state.characterSetting || {};
        const characterInfo = state.characterInfo || state.cachedInitClientData?.characterInfo || state.cachedInitClientData?.character || {};
        const quantityByType = {
            torch: Math.max(0, Number(labyrinth.labyrinthTorchCap ?? characterInfo.labyrinthTorchCap ?? 0)),
            shroud: Math.max(0, Number(labyrinth.labyrinthShroudCap ?? characterInfo.labyrinthShroudCap ?? 0)),
            beacon: Math.max(0, Number(labyrinth.labyrinthBeaconCap ?? characterInfo.labyrinthBeaconCap ?? 0)),
        };
        const rows = [];
        let totalSeconds = 0;
        for (const [field, type] of LABYRINTH_SETTING_CONSUMABLE_FIELDS) {
            const itemHrid = String(labyrinth[field.replace(/^labyrinth/, "").replace(/^./, (char) => char.toLowerCase())] || setting[field] || "");
            if (!itemHrid) continue;
            const count = Object.prototype.hasOwnProperty.call(quantityByType, type) ? quantityByType[type] : 1;
            const seconds = Number(calculateItemSeconds(itemHrid, new Set(MIRROR_TIME_SOURCE_ITEM_HRIDS)) || 0);
            const itemTotalSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds * count : 0;
            rows.push({
                type,
                itemHrid,
                itemName: getLocalizedItemName(itemHrid, state.itemDetailMap?.[itemHrid]?.name || itemHrid),
                count,
                secondsPerItem: Number.isFinite(seconds) && seconds > 0 ? seconds : 0,
                totalSeconds: itemTotalSeconds,
                canConvertTime: Number.isFinite(seconds) && seconds > 0,
            });
            totalSeconds += itemTotalSeconds;
        }
        return { rows, totalSeconds };
    }

    function getLabyrinthRefinementTimeInfo() {
        if (state.computingLabyrinthRefinementInfo) return null;
        if (!state.calculationScopeDepth) {
            return runCalculationRequest("labyrinth-refinement", getLabyrinthRefinementTimeInfo);
        }
        if (state.labyrinthRefinementInfoCache !== undefined) return state.labyrinthRefinementInfoCache;
        state.computingLabyrinthRefinementInfo = true;
        try {
            const revision = state.calculationRevision;
            const info = useIsolatedCalculationCaches(buildLabyrinthRefinementTimeInfo);
            if (revision === state.calculationRevision) state.labyrinthRefinementInfoCache = info;
            return info;
        } finally {
            state.computingLabyrinthRefinementInfo = false;
        }
    }

    function buildLabyrinthRefinementTimeInfo() {
        const settings = getMirrorTimeSettings();
        const rawLabyrinthSeconds = Number(settings.labyrinthHours || 0) * 3600;
        if (Number(settings.labyrinthFloor) < 7) return null;
        const configuredConsumables = getLabyrinthConfiguredConsumableCosts();
        const labyrinthSeconds = rawLabyrinthSeconds + configuredConsumables.totalSeconds;
        const completedFloor = Math.max(0, Number(settings.labyrinthFloor || 0) - 1);
        const refinementChestByFloor = [];
        let refinementChestCount = 0;
        for (let floor = 6; floor <= completedFloor; floor += 1) {
            const count = Math.max(0, (floor - 4) / 2);
            refinementChestByFloor.push({ floor, count });
            refinementChestCount += count;
        }
        const refinementShardCount = refinementChestCount * 1.875;
        if (!(labyrinthSeconds > 0) || !(refinementShardCount > 0)) return null;
        const shardSeconds = labyrinthSeconds / refinementShardCount;
        const refinementChestSeconds = labyrinthSeconds / refinementChestCount;
        return {
            rawLabyrinthSeconds,
            labyrinthConsumableSeconds: configuredConsumables.totalSeconds,
            labyrinthConsumables: configuredConsumables.rows,
            labyrinthSeconds,
            labyrinthFloor: settings.labyrinthFloor,
            completedFloor,
            refinementChestByFloor,
            refinementChestCount,
            refinementChestSeconds,
            refinementShardCount,
            shardSeconds,
        };
    }

    function getRefinedCapeTimeInfo() {
        const labyrinthInfo = getLabyrinthRefinementTimeInfo();
        if (!labyrinthInfo) return null;
        const { shardSeconds } = labyrinthInfo;
        const refinedCapeHrid = "/items/gatherer_cape_refined";
        const refinedCapeAction = state.actionDetailMap?.["/actions/tailoring/gatherer_cape_refined"] || findActionForItem(refinedCapeHrid);
        if (!refinedCapeAction) return null;
        const capeSummary = getActionSummary(refinedCapeAction);
        const capeInput = (refinedCapeAction?.inputItems || []).find((input) => input.itemHrid === "/items/labyrinth_refinement_shard");
        const capeOutput = getEffectiveOutputCountPerAction(refinedCapeAction, refinedCapeHrid, capeSummary);
        if (!capeSummary || !(capeOutput > 0) || !capeInput) return null;
        const refinedCapeSeconds = (capeSummary.seconds + Number(capeInput.count || 0) * shardSeconds) / capeOutput;
        return { ...labyrinthInfo, refinedCapeSeconds };
    }

    function getMirrorTimeInfo() {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest("mirror-info", getMirrorTimeInfo);
        }
        const capeInfo = getRefinedCapeTimeInfo();
        if (!capeInfo) return null;
        return {
            ...capeInfo,
            philosophersStoneSeconds: calculateItemSeconds("/items/philosophers_stone"),
            crushedStoneSeconds: calculateItemSeconds("/items/crushed_philosophers_stone"),
            mirrorSeconds: calculateItemSeconds(MIRROR_OF_PROTECTION_HRID),
        };
    }

    function normalizeDungeonTier(value) {
        const numeric = Math.floor(Number(value || 0));
        if (numeric >= 2) {
            return 2;
        }
        if (numeric >= 1) {
            return 1;
        }
        return 0;
    }

    function normalizeDungeonPartyCount(value) {
        const numeric = Math.floor(Number(value || 5));
        if (numeric >= 5) {
            return 5;
        }
        if (numeric >= 1) {
            return numeric;
        }
        return 5;
    }

    function getRefinementExpectedCountByTier(tier, itemHrid) {
        const difficulty = normalizeDungeonTier(tier);
        const reward = getDungeonChestConfigByAnyItem(itemHrid)?.refinementReward;
        if (!reward) return REFINEMENT_TIER_EXPECTED_COUNTS[difficulty] || 0;
        const dropRate = clamp01(reward.dropRate + difficulty * (reward.dropRatePerDifficultyTier || 0));
        return getExpectedDropCount({ ...reward, dropRate });
    }

    function getBaseDungeonChestHrid(itemHrid) {
        const catalog = getDungeonTimeCatalog();
        if (catalog.normalChests.has(itemHrid)) {
            return itemHrid;
        }
        return catalog.baseByRefinementChest[itemHrid] || catalog.baseByShard[itemHrid] || "";
    }

    function getDungeonChestConfigByAnyItem(itemHrid) {
        const baseChestItemHrid = getBaseDungeonChestHrid(itemHrid);
        return getDungeonTimeCatalog().chests[baseChestItemHrid] || null;
    }

    function getRefinementChestOpenKeyHrid(itemHrid) {
        const config = getDungeonChestConfigByAnyItem(itemHrid);
        if (!config?.refinementChestItemHrid) {
            return "";
        }
        const runtimeOpenKeyHrid = state.itemDetailMap?.[config.refinementChestItemHrid]?.openKeyItemHrid;
        return runtimeOpenKeyHrid || config.keyItemHrid || "";
    }

    function getCombatChestQuantityMultiplier() {
        return Math.max(0.0001, 1 + getCombatChestQuantityFraction());
    }

    function getDungeonPartyChestQuantityMultiplier(partyCount) {
        return Math.max(0.0001, 5 / normalizeDungeonPartyCount(partyCount));
    }

    function isTimeCalculatorSupportedItem(itemHrid) {
        return Boolean(getTimeCalculatorEntryType(itemHrid));
    }

    function getTimeCalculatorEntryType(itemHrid) {
        const catalog = getDungeonTimeCatalog();
        if (catalog.normalChests.has(itemHrid)) {
            return "chest";
        }
        if (catalog.refinementChests.has(itemHrid)) {
            return "refinement_chest";
        }
        if (catalog.combatDrops.has(itemHrid)) {
            return "combat_drop";
        }
        return "";
    }

    function getTimeCalculatorItemDisplayName(itemHrid) {
        if (!itemHrid) {
            return "";
        }
        if (isZh && TIME_CALCULATOR_ITEM_NAME_OVERRIDES_ZH[itemHrid]) {
            return TIME_CALCULATOR_ITEM_NAME_OVERRIDES_ZH[itemHrid];
        }
        return getLocalizedItemName(itemHrid, state.itemDetailMap?.[itemHrid]?.name || itemHrid);
    }

    function getConfiguredEssenceDecomposeSourceItemHrid(essenceHrid) {
        loadTimeCalculatorData();
        const essenceRule = ESSENCE_DECOMPOSE_RULES[essenceHrid];
        const fixedRuleSourceItemHrid = essenceRule?.type === "fixed_source"
            ? (essenceRule.sourceItemHrid || "")
            : "";
        const defaultSourceItemHrid = TIME_CALCULATOR_DEFAULT_ESSENCE_SOURCE_ITEM_HRIDS[essenceHrid] || fixedRuleSourceItemHrid || "";
        const configuredSourceItemHrid = state.timeCalculatorEssenceSourceItemHrids?.[essenceHrid] || defaultSourceItemHrid;
        if (!state.itemDetailMap) {
            return configuredSourceItemHrid || defaultSourceItemHrid;
        }
        if (isValidTimeCalculatorEssenceSourceItemHrid(essenceHrid, configuredSourceItemHrid)) {
            return configuredSourceItemHrid;
        }
        if (isValidTimeCalculatorEssenceSourceItemHrid(essenceHrid, defaultSourceItemHrid)) {
            return defaultSourceItemHrid;
        }
        const firstOption = getTimeCalculatorEssenceSourceOptions(essenceHrid)[0];
        return firstOption?.itemHrid || configuredSourceItemHrid || defaultSourceItemHrid;
    }

    function isValidTimeCalculatorEssenceSourceItemHrid(essenceHrid, sourceItemHrid) {
        if (!essenceHrid || !sourceItemHrid) {
            return false;
        }
        const itemDetail = state.itemDetailMap?.[sourceItemHrid];
        const decomposeItems = itemDetail?.alchemyDetail?.decomposeItems || [];
        if (!decomposeItems.some((entry) => entry?.itemHrid === essenceHrid)) {
            return false;
        }
        if (essenceHrid === "/items/brewing_essence") {
            return sourceItemHrid.endsWith("_tea_leaf");
        }
        if (essenceHrid === "/items/tailoring_essence") {
            return sourceItemHrid.endsWith("_hide");
        }
        return true;
    }

    function getTimeCalculatorEssenceSourceOptions(essenceHrid) {
        const options = [];
        const seen = new Set();
        for (const [itemHrid, itemDetail] of Object.entries(state.itemDetailMap || {})) {
            if (!isValidTimeCalculatorEssenceSourceItemHrid(essenceHrid, itemHrid)) {
                continue;
            }
            if (seen.has(itemHrid)) {
                continue;
            }
            seen.add(itemHrid);
            options.push({
                itemHrid,
                itemName: getLocalizedItemName(itemHrid, itemDetail?.name || itemHrid),
            });
        }
        options.sort((left, right) => left.itemName.localeCompare(right.itemName, isZh ? "zh-CN" : "en"));
        return options;
    }

    function setTimeCalculatorEssenceSourceItemHrid(essenceHrid, sourceItemHrid) {
        loadTimeCalculatorData();
        const nextSourceItemHrid = getConfiguredEssenceDecomposeSourceItemHrid(essenceHrid) === sourceItemHrid
            ? sourceItemHrid
            : (isValidTimeCalculatorEssenceSourceItemHrid(essenceHrid, sourceItemHrid)
                ? sourceItemHrid
                : getConfiguredEssenceDecomposeSourceItemHrid(essenceHrid));
        const currentSourceItemHrid = getConfiguredEssenceDecomposeSourceItemHrid(essenceHrid);
        if (currentSourceItemHrid === nextSourceItemHrid) {
            return;
        }
        state.timeCalculatorEssenceSourceItemHrids = {
            ...TIME_CALCULATOR_DEFAULT_ESSENCE_SOURCE_ITEM_HRIDS,
            ...(state.timeCalculatorEssenceSourceItemHrids || {}),
            [essenceHrid]: nextSourceItemHrid,
        };
        saveTimeCalculatorData();
        rerenderTimeCalculatorPanel();
        refreshOpenTooltips();
        renderAlchemyTransmuteInference();
        renderEnhancingRecommendation();
    }

    function loadTimeCalculatorData() {
        const characterId = getCurrentCharacterId();
        if (state.timeCalculatorLoadedCharacterId === characterId) {
            return;
        }
        state.timeCalculatorLoadedCharacterId = characterId;
        state.timeCalculatorEntries = [];
        state.configuredTimeCalculatorEntryMap = null;
        state.autoShowTimePanel = false;
        state.gourmetScrollPermanent = false;
        state.radiantFabricThreadSource = false;
        state.newGatheringRareScrollCoverage = true;
        state.newGatheringTaskCoverage = true;

        state.detailPanelScalePercent = 100;
        state.timeCalculatorEssenceSourceItemHrids = { ...TIME_CALCULATOR_DEFAULT_ESSENCE_SOURCE_ITEM_HRIDS };
        state.mirrorTimeSettings = { ...MIRROR_TIME_DEFAULT_SETTINGS };
        const raw = localStorage.getItem(getTimeCalculatorStorageKey(characterId));
        if (!raw) {
            return;
        }
        try {
            const parsed = JSON.parse(raw);
            state.autoShowTimePanel = parsed?.autoShowTimePanel === true;
            state.gourmetScrollPermanent = parsed?.gourmetScrollPermanent === true;
            state.radiantFabricThreadSource = parsed?.radiantFabricThreadSource === true;
            state.newGatheringRareScrollCoverage = parsed?.newGatheringRareScrollCoverage !== false;
            state.newGatheringTaskCoverage = parsed?.newGatheringTaskCoverage !== false;
            state.detailPanelScalePercent = normalizeDetailPanelScalePercent(parsed?.detailPanelScalePercent);
            const parsedEssenceSources = parsed?.essenceSources && typeof parsed.essenceSources === "object"
                ? parsed.essenceSources
                : {};
            state.timeCalculatorEssenceSourceItemHrids = {
                ...TIME_CALCULATOR_DEFAULT_ESSENCE_SOURCE_ITEM_HRIDS,
                ...parsedEssenceSources,
            };
            const parsedMirrorSettings = parsed?.mirrorTimeSettings && typeof parsed.mirrorTimeSettings === "object" ? parsed.mirrorTimeSettings : {};
            const legacyHours = parsedMirrorSettings.labyrinthMinutes == null
                ? MIRROR_TIME_DEFAULT_SETTINGS.labyrinthHours
                : parseNonNegativeDecimal(parsedMirrorSettings.labyrinthMinutes) / 60;
            const labyrinthHours = parseNonNegativeDecimal(parsedMirrorSettings.labyrinthHours ?? legacyHours);
            const labyrinthFloor = Math.floor(parseNonNegativeDecimal(parsedMirrorSettings.labyrinthFloor ?? MIRROR_TIME_DEFAULT_SETTINGS.labyrinthFloor));
            // Earlier versions wrote 0 hours / floor 6 even when no Labyrinth time had been entered.
            if (parsed.mirrorTimeSettingsVersion || labyrinthHours !== 0 || labyrinthFloor !== 6) {
                state.mirrorTimeSettings = { labyrinthHours, labyrinthFloor };
            }
            const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
            state.timeCalculatorEntries = entries
                .map((entry, index) => normalizeTimeCalculatorEntry(entry, index))
                .filter(Boolean);
                } catch (error) {
            console.error("[ICTime] Failed to load time calculator data.", error);
        }
    }

    function getConfiguredTimeCalculatorEntryMap() {
        loadTimeCalculatorData();
        if (state.configuredTimeCalculatorEntryMap instanceof Map) {
            return state.configuredTimeCalculatorEntryMap;
        }
        const entryMap = new Map();
        for (const entry of state.timeCalculatorEntries || []) {
            if (entry?.itemHrid && !entryMap.has(entry.itemHrid)) {
                entryMap.set(entry.itemHrid, entry);
            }
        }
        state.configuredTimeCalculatorEntryMap = entryMap;
        return entryMap;
    }

    function normalizeTimeCalculatorEntry(entry, index = 0) {
        const itemHrid = entry?.itemHrid || entry?.chestItemHrid;
        if (typeof itemHrid !== "string" || !itemHrid.startsWith("/items/")) {
            return null;
        }
        return {
            id: String(entry.id || `chest-${Date.now()}-${index}`),
            itemHrid,
            collapsed: Boolean(entry.collapsed),
            dungeonTier: normalizeDungeonTier(entry.dungeonTier),
            partyCount: normalizeDungeonPartyCount(entry.partyCount),
            runMinutes: parseNonNegativeDecimal(entry.runMinutes),
            quantityPer24h: parseNonNegativeDecimal(entry.quantityPer24h),
            foods: Array.isArray(entry.foods) ? entry.foods.map((item, itemIndex) => ({
                id: String(item.id || `food-${index}-${itemIndex}`),
                itemHrid: item.itemHrid,
                perHour: parseNonNegativeDecimal(item.perHour),
            })).filter((item) => item.itemHrid) : [],
            drinks: Array.isArray(entry.drinks) ? entry.drinks.map((item, itemIndex) => ({
                id: String(item.id || `drink-${index}-${itemIndex}`),
                itemHrid: item.itemHrid,
                perHour: parseNonNegativeDecimal(item.perHour),
            })).filter((item) => item.itemHrid) : [],
        };
    }

    function serializeTimeCalculatorEntriesForJson() {
        loadTimeCalculatorData();
        return {
            version: 1,
            type: "ICTime_TimeCalculatorEntries",
            exportedAt: new Date().toISOString(),
            entries: (state.timeCalculatorEntries || []).map((entry) => ({
                itemHrid: entry.itemHrid,
                collapsed: Boolean(entry.collapsed),
                dungeonTier: normalizeDungeonTier(entry.dungeonTier),
                partyCount: normalizeDungeonPartyCount(entry.partyCount),
                runMinutes: parseNonNegativeDecimal(entry.runMinutes),
                quantityPer24h: parseNonNegativeDecimal(entry.quantityPer24h),
                foods: (entry.foods || []).map((item) => ({
                    itemHrid: item.itemHrid,
                    perHour: parseNonNegativeDecimal(item.perHour),
                })),
                drinks: (entry.drinks || []).map((item) => ({
                    itemHrid: item.itemHrid,
                    perHour: parseNonNegativeDecimal(item.perHour),
                })),
            })),
        };
    }

    function importTimeCalculatorEntriesFromJson(rawJson) {
        let parsed = null;
        try {
            parsed = JSON.parse(String(rawJson || ""));
        } catch (_error) {
            return {
                ok: false,
                message: isZh ? "JSON解析失败" : "Failed to parse JSON",
            };
        }
        const rawEntries = Array.isArray(parsed)
            ? parsed
            : (Array.isArray(parsed?.entries) ? parsed.entries : null);
        if (!rawEntries) {
            return {
                ok: false,
                message: isZh ? "未找到entries数组" : "Missing entries array",
            };
        }
        const entries = rawEntries
            .map((entry, index) => normalizeTimeCalculatorEntry({
                ...entry,
                id: `chest-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`,
            }, index))
            .filter((entry) => entry && isTimeCalculatorSupportedItem(entry.itemHrid));
        loadTimeCalculatorData();
        state.timeCalculatorEntries = entries;
        saveTimeCalculatorData();
        rerenderTimeCalculatorPanel();
        refreshOpenTooltips();
        renderAlchemyTransmuteInference();
        renderEnhancingRecommendation();
        return {
            ok: true,
            count: entries.length,
            message: isZh ? `已导入${entries.length}条时间面板数据` : `Imported ${entries.length} time calculator entries`,
        };
    }

    function saveTimeCalculatorData(shouldClearDerivedCaches = true) {
        const characterId = getCurrentCharacterId();
        state.timeCalculatorLoadedCharacterId = characterId;
        state.configuredTimeCalculatorEntryMap = null;
        localStorage.setItem(getTimeCalculatorStorageKey(characterId), JSON.stringify({
            autoShowTimePanel: Boolean(state.autoShowTimePanel),
            gourmetScrollPermanent: Boolean(state.gourmetScrollPermanent),
            radiantFabricThreadSource: state.radiantFabricThreadSource,
            newGatheringRareScrollCoverage: state.newGatheringRareScrollCoverage,
            newGatheringTaskCoverage: state.newGatheringTaskCoverage,

            detailPanelScalePercent: normalizeDetailPanelScalePercent(state.detailPanelScalePercent),
            essenceSources: {
                ...TIME_CALCULATOR_DEFAULT_ESSENCE_SOURCE_ITEM_HRIDS,
                ...(state.timeCalculatorEssenceSourceItemHrids || {}),
            },
            mirrorTimeSettings: getMirrorTimeSettings(),
            mirrorTimeSettingsVersion: 1,
            entries: state.timeCalculatorEntries.map((entry, index) => normalizeTimeCalculatorEntry(entry, index)).filter(Boolean),
        }));
        if (shouldClearDerivedCaches) {
            clearCaches();
        }
    }

    function handleTimeCalculatorStorageChange(event) {
        if (event.storageArea !== localStorage || (event.key !== null && event.key !== getTimeCalculatorStorageKey())) {
            return;
        }
        state.timeCalculatorLoadedCharacterId = null;
        loadTimeCalculatorData();
        clearCaches();
        queueTimeCalculatorRefresh();
        refreshOpenTooltips();
    }

    function isTimeCalculatorCompactModeEnabled() {
        return false;
    }

    function isGuildCreditDisabled() {
        return false;
    }

    function isCoinTimeEnabled() {
        return true;
    }

    function isItemScrollValueEnabled() {
        return true;
    }

    function isAutoShowTimePanelEnabled() {
        loadTimeCalculatorData();
        return Boolean(state.autoShowTimePanel);
    }

    function setAutoShowTimePanelEnabled(enabled) {
        loadTimeCalculatorData();
        const nextValue = Boolean(enabled);
        if (state.autoShowTimePanel === nextValue) return;
        state.autoShowTimePanel = nextValue;
        saveTimeCalculatorData(false);
        rerenderTimeCalculatorPanel();
        if (!nextValue) hideIctimeDetailPanel();
        refreshOpenTooltips();
    }

    function isGourmetScrollPermanentEnabled() {
        loadTimeCalculatorData();
        return Boolean(state.gourmetScrollPermanent);
    }

    function normalizeDetailPanelScalePercent(value) {
        const numeric = Number(value);
        if (!Number.isFinite(numeric)) return 100;
        return Math.min(150, Math.max(50, Math.round(numeric / 10) * 10));
    }

    function getDetailPanelScalePercent() {
        loadTimeCalculatorData();
        return normalizeDetailPanelScalePercent(state.detailPanelScalePercent);
    }

    function setDetailPanelScalePercent(value) {
        loadTimeCalculatorData();
        const nextValue = normalizeDetailPanelScalePercent(value);
        if (state.detailPanelScalePercent === nextValue) return;
        state.detailPanelScalePercent = nextValue;
        saveTimeCalculatorData(false);
        if (state.detailPanel?.isConnected) {
            state.detailPanel.style.transform = `scale(${nextValue / 100})`;
            positionIctimeDetailPanel(state.detailPanel, state.activeDetailTooltip);
        }
        rerenderTimeCalculatorPanel();
    }

    function setGourmetScrollPermanentEnabled(enabled) {
        loadTimeCalculatorData();
        const nextValue = Boolean(enabled);
        if (state.gourmetScrollPermanent === nextValue) return;
        state.gourmetScrollPermanent = nextValue;
        saveTimeCalculatorData(true);
        rerenderTimeCalculatorPanel();
        refreshOpenTooltips();
    }

    function isTimeCalculatorSettingsOpen() {
        return Boolean(state.timeCalculatorSettingsOpen);
    }

    function setTimeCalculatorSettingsOpen(open) {
        const nextValue = Boolean(open);
        if (state.timeCalculatorSettingsOpen === nextValue) {
            return;
        }
        state.timeCalculatorSettingsOpen = nextValue;
        rerenderTimeCalculatorPanel();
    }

    function rerenderTimeCalculatorPanel() {
        if (state.timeCalculatorContainer?.isConnected) {
            renderTimeCalculatorPanel();
            return;
        }
        queueTimeCalculatorRefresh();
    }

    function shouldDeferTimeCalculatorRefresh() {
        if (state.timeCalculatorSettingsOpen) {
            return true;
        }
        const container = state.timeCalculatorContainer;
        const activeElement = document.activeElement;
        if (!container?.isConnected || !(activeElement instanceof HTMLElement) || !container.contains(activeElement)) {
            return false;
        }
        return activeElement.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(activeElement.tagName);
    }

    function flushPendingTimeCalculatorRefresh() {
        if (!state.timeCalculatorRefreshPending || state.timeCalculatorRefreshQueued || state.isShutDown) {
            return;
        }
        if (shouldDeferTimeCalculatorRefresh()) {
            return;
        }
        state.timeCalculatorRefreshPending = false;
        queueTimeCalculatorRefresh();
    }

    function moveTimeCalculatorEntry(entryId, offset) {
        const index = state.timeCalculatorEntries.findIndex((entry) => entry.id === entryId);
        if (index < 0) {
            return;
        }
        const nextIndex = Math.max(0, Math.min(state.timeCalculatorEntries.length - 1, index + offset));
        if (nextIndex === index) {
            return;
        }
        const [entry] = state.timeCalculatorEntries.splice(index, 1);
        state.timeCalculatorEntries.splice(nextIndex, 0, entry);
        saveTimeCalculatorData(false);
        rerenderTimeCalculatorPanel();
    }

    function syncTimeCalculatorEntriesFromCardOrder(container) {
        if (!(container instanceof HTMLElement)) {
            return;
        }
        const orderedIds = Array.from(container.querySelectorAll(".ictime-timecalc-entry-card"))
            .map((node) => node.dataset.entryId || "")
            .filter(Boolean);
        if (!orderedIds.length) {
            return;
        }
        const entryMap = new Map(state.timeCalculatorEntries.map((entry) => [entry.id, entry]));
        const reorderedEntries = [];
        const seen = new Set();
        for (const entryId of orderedIds) {
            const entry = entryMap.get(entryId);
            if (!entry || seen.has(entryId)) {
                continue;
            }
            reorderedEntries.push(entry);
            seen.add(entryId);
        }
        for (const entry of state.timeCalculatorEntries) {
            if (entry?.id && !seen.has(entry.id)) {
                reorderedEntries.push(entry);
            }
        }
        state.timeCalculatorEntries = reorderedEntries;
        saveTimeCalculatorData(false);
    }

    function animateTimeCalculatorCardReorder(container, draggingCard, targetCard = null) {
        if (!(container instanceof HTMLElement) || !(draggingCard instanceof HTMLElement)) {
            return;
        }
        const cards = Array.from(container.querySelectorAll(".ictime-timecalc-entry-card"));
        const firstRects = new Map();
        cards.forEach((card) => {
            firstRects.set(card, card.getBoundingClientRect());
        });
        if (targetCard instanceof HTMLElement && targetCard !== draggingCard) {
            container.insertBefore(draggingCard, targetCard);
        } else if (container.lastElementChild !== draggingCard) {
            container.appendChild(draggingCard);
        }
        cards.forEach((card) => {
            const first = firstRects.get(card);
            const last = card.getBoundingClientRect();
            if (!first) {
                return;
            }
            const dx = first.left - last.left;
            const dy = first.top - last.top;
            if (!dx && !dy) {
                return;
            }
            card.style.transform = `translate(${dx}px, ${dy}px)`;
            card.style.transition = "transform 0s";
            card.style.willChange = "transform";
            requestAnimationFrame(() => {
                card.style.transform = "";
                card.style.transition = "transform 150ms cubic-bezier(.2,.8,.2,1)";
            });
        });
    }

    function enableTimeCalculatorPointerSort(container) {
        if (!(container instanceof HTMLElement) || container.dataset.ictimePointerSort === "true") {
            return;
        }
        container.dataset.ictimePointerSort = "true";

        let draggingCard = null;
        let captureHandle = null;
        let pointerY = 0;
        let rafPending = false;

        const processMove = () => {
            rafPending = false;
            if (!(draggingCard instanceof HTMLElement)) {
                return;
            }
            const cards = Array.from(container.querySelectorAll(".ictime-timecalc-entry-card"));
            const draggingIndex = cards.indexOf(draggingCard);
            if (draggingIndex < 0) {
                return;
            }
            for (const card of cards) {
                if (card === draggingCard) {
                    continue;
                }
                const box = card.getBoundingClientRect();
                const middle = box.top + (box.height / 2);
                if (pointerY < middle) {
                    if (cards[draggingIndex] !== card) {
                        animateTimeCalculatorCardReorder(container, draggingCard, card);
                    }
                    return;
                }
            }
            animateTimeCalculatorCardReorder(container, draggingCard, null);
        };

        const onMove = (event) => {
            if (!(draggingCard instanceof HTMLElement)) {
                return;
            }
            pointerY = event.clientY;
            if (!rafPending) {
                rafPending = true;
                requestAnimationFrame(processMove);
            }
        };

        const finishDrag = (pointerId = null) => {
            if (!(draggingCard instanceof HTMLElement)) {
                return;
            }
            draggingCard.style.opacity = "";
            draggingCard.style.zIndex = "";
            if (captureHandle instanceof HTMLElement) {
                captureHandle.style.cursor = "grab";
                if (pointerId != null && typeof captureHandle.releasePointerCapture === "function") {
                    try {
                        captureHandle.releasePointerCapture(pointerId);
                    } catch (_error) {
                        // Ignore stale pointer capture cleanup.
                    }
                }
            }
            document.body.style.userSelect = "";
            syncTimeCalculatorEntriesFromCardOrder(container);
            draggingCard = null;
            captureHandle = null;
            document.removeEventListener("pointermove", onMove);
            document.removeEventListener("pointerup", onUp);
            document.removeEventListener("pointercancel", onCancel);
        };

        const onUp = (event) => {
            finishDrag(event.pointerId);
        };

        const onCancel = () => {
            finishDrag(null);
        };

        container.addEventListener("pointerdown", (event) => {
            const handle = event.target instanceof Element
                ? event.target.closest(".ictime-timecalc-drag-handle")
                : null;
            if (!(handle instanceof HTMLElement)) {
                return;
            }
            const card = handle.closest(".ictime-timecalc-entry-card");
            if (!(card instanceof HTMLElement)) {
                return;
            }
            event.preventDefault();
            draggingCard = card;
            captureHandle = handle;
            pointerY = event.clientY;
            draggingCard.style.opacity = "0.55";
            draggingCard.style.zIndex = "1";
            document.body.style.userSelect = "none";
            handle.style.cursor = "grabbing";
            if (typeof handle.setPointerCapture === "function") {
                try {
                    handle.setPointerCapture(event.pointerId);
                } catch (_error) {
                    // Ignore pointer capture failures on detached nodes.
                }
            }
            document.addEventListener("pointermove", onMove);
            document.addEventListener("pointerup", onUp);
            document.addEventListener("pointercancel", onCancel);
        });
    }

    function getTimeCalculatorItemOptions() {
        const catalog = getDungeonTimeCatalog();
        return [...catalog.normalChests, ...catalog.refinementChests, ...catalog.combatDrops]
            .filter((itemHrid) => state.itemDetailMap?.[itemHrid])
            .map((itemHrid) => ({
                itemHrid,
                itemName: getTimeCalculatorItemDisplayName(itemHrid),
            }));
    }

    function getTimeCalculatorConsumableOptions(kind = "") {
        const results = [];
        for (const item of Object.values(state.itemDetailMap || {})) {
            if (!item?.hrid || !item.consumableDetail) {
                continue;
            }
            const consumable = item.consumableDetail;
            const isFood = Number(consumable.hitpointRestore || 0) > 0 || Number(consumable.manapointRestore || 0) > 0;
            const isDrink = Array.isArray(consumable.buffs) && consumable.buffs.length > 0;
            if ((kind === "food" && !isFood) || (kind === "drink" && !isDrink) || (!isFood && !isDrink)) {
                continue;
            }
            results.push({
                itemHrid: item.hrid,
                itemName: getLocalizedItemName(item.hrid, item.name || item.hrid),
                kind: isFood ? "food" : "drink",
            });
        }
        results.sort((left, right) => left.itemName.localeCompare(right.itemName, isZh ? "zh-CN" : "en"));
        return results;
    }

    function getCombatChestQuantityFraction() {
        const combatBuffs = getActionTypeBuffs("communityActionTypeBuffsDict", "/action_types/combat");
        return Math.max(0, sumBuffsByType(combatBuffs, "/buff_types/combat_drop_quantity"));
    }

    function parseSimulatorDungeonTierValue(...sources) {
        for (const source of sources) {
            if (Number.isFinite(Number(source))) {
                return normalizeDungeonTier(source);
            }
        }
        for (const source of sources) {
            const text = String(source || "");
            const match = text.match(/T\s*([012])/i);
            if (match) {
                return normalizeDungeonTier(match[1]);
            }
        }
        for (const source of sources) {
            const text = String(source || "");
            if (/精炼|精煉|refinement/i.test(text)) {
                return 2;
            }
        }
        return 0;
    }

    function inferSimulatorRefinementTierFromDrops(drops) {
        for (const drop of drops || []) {
            const itemHrid = drop?.itemHrid || findItemHridByDisplayName(drop?.name);
            if (getDungeonTimeCatalog().baseByShard[itemHrid]) {
                return 2;
            }
        }
        return 0;
    }

    function getCurrentCharacterName() {
        if (state.currentCharacterName) {
            return state.currentCharacterName;
        }
        const appState = getGameState?.() || null;
        const candidates = [
            appState?.character?.name,
            appState?.characterDTO?.name,
            appState?.selectedCharacter?.name,
            appState?.characterName,
            appState?.characterSetting?.name,
            appState?.characterSetting?.characterName,
        ].filter((value) => typeof value === "string" && value.trim());
        if (candidates.length > 0) {
            return candidates[0].trim();
        }
        const activeCharacterLabel = Array.from(document.querySelectorAll("button, div, span"))
            .map((node) => (node.textContent || "").trim())
            .find((text) => text && text.length <= 24 && /活跃角色|当前角色|切换角色/.test(text) === false && /Lv\\.|等级|推荐|时间计算/.test(text) === false);
        return activeCharacterLabel || "";
    }

    async function publishSimulatorFragmentTime() {
        if (state.isShutDown || !state.itemDetailMap || !state.actionDetailMap) return;
        const invalidatedAt = Number(await sharedGetValue(SIMULATOR_RUN_INVALIDATED_AT_KEY, 0)) || 0;
        if (state.simulatorFragmentTimeInvalidatedAt !== invalidatedAt) {
            state.simulatorFragmentTimeInvalidatedAt = invalidatedAt;
            state.simulatorFragmentTimeSignature = "";
            state.simulatorFragmentTimeComputedAt = 0;
        }
        const snapshot = await sharedGetValue(SIMULATOR_IMPORT_STORAGE_KEY, null);
        if (!snapshot?.characters?.length || !state.currentCharacterName) return;
        const characterName = getCurrentCharacterName();
        const matched = snapshot.characters.find((entry) =>
            normalizeCharacterName(entry.name) === normalizeCharacterName(characterName));
        if (!matched?.nonRandomDrops?.length) return;
        const signature = getSimulatorFragmentSignature({ ...snapshot, selectedCharacterName: matched.name });
        if (!signature || (signature === state.simulatorFragmentTimeSignature &&
            Date.now() - state.simulatorFragmentTimeComputedAt < 10000)) return;
        const cached = await sharedGetValue(getSimulatorSignatureTimeKey(signature), null);
        if (cached?.signature === signature && cached.gameCharacterName === characterName &&
            (!invalidatedAt || Number(cached.sourceCapturedAt || 0) >= invalidatedAt) &&
            Date.now() - Number(cached.computedAt || 0) < 10000) return;
        const selectedName = String(snapshot.selectedCharacterName || snapshot.characters[0]?.name || "").trim();
        const selected = snapshot.characters.find((entry) => String(entry.name || "").trim() === selectedName);
        if (isMissingDerivedRuntimeState()) ensureRuntimeStateFresh(false, { refreshTooltips: false });
        const consumables = (matched.consumables || []).map((item) => {
            const itemHrid = item.itemHrid || findItemHridByDisplayName(item.name);
            const seconds = itemHrid ? calculateItemSeconds(itemHrid) : 0;
            return {
                itemHrid,
                name: item.name,
                secondsPerItem: Number.isFinite(seconds) && seconds > 0 ? seconds : 0,
            };
        });
        const lootItems = matched.nonRandomDrops.map((drop) => {
            const itemHrid = drop.itemHrid || findItemHridByDisplayName(drop.name);
            const entryType = getTimeCalculatorEntryType(itemHrid);
            if (!itemHrid || entryType.endsWith("chest") || getSimulatorFragmentHrid({ itemHrid, name: drop.name })) return null;
            const seconds = calculateItemSeconds(itemHrid);
            return Number.isFinite(seconds) && seconds > 0
                ? { itemHrid, name: drop.name, secondsPerItem: seconds } : null;
        }).filter(Boolean);
        const result = {
            signature,
            status: "matched",
            characterName: matched.name,
            gameCharacterName: characterName,
            sourceCapturedAt: Number(snapshot.capturedAt || 0),
            consumables,
            lootItems,
            computedAt: Date.now(),
        };
        await sharedSetValue(getSimulatorSignatureTimeKey(signature), result);
        await sharedSetValue(getSimulatorCharacterTimeKey(matched.name), result);
        if (matched === selected) {
            await sharedSetValue(SIMULATOR_FRAGMENT_TIME_KEY, result);
        }
        state.simulatorFragmentTimeSignature = signature;
        state.simulatorFragmentTimeComputedAt = Date.now();
    }

    function mapDungeonNameToChestHrid(dungeonName) {
        const text = String(dungeonName || "").trim().toLowerCase();
        for (const [chestHrid, { dungeonName: name }] of Object.entries(getDungeonTimeCatalog().chests)) {
            if (name && text.includes(name.toLowerCase())) return chestHrid;
        }
        if (text.includes("\u79d8\u6cd5\u8981\u585e") || text.includes("enchanted fortress")) {
            return "/items/enchanted_chest";
        }
        if (text.includes("\u5947\u5e7b\u6d1e\u7a74") || text.includes("chimerical den")) {
            return "/items/chimerical_chest";
        }
        if (text.includes("\u9634\u68ee\u9a6c\u620f\u56e2") || text.includes("sinister circus")) {
            return "/items/sinister_chest";
        }
        if (text.includes("\u6d77\u76d7\u57fa\u5730") || text.includes("pirate cove")) {
            return "/items/pirate_chest";
        }
        return "";
    }

    function findItemHridByDisplayName(itemName) {
        const target = String(itemName || "").trim();
        if (!target) {
            return "";
        }
        if (SIMULATOR_ITEM_NAME_ALIASES[target]) {
            return SIMULATOR_ITEM_NAME_ALIASES[target];
        }
        for (const [hrid, localized] of state.localizedItemNameMap.entries()) {
            if (localized === target) {
                return hrid;
            }
        }
        for (const [hrid, localized] of Object.entries(MWITOOLS_ZH_ITEM_NAME_OVERRIDES)) {
            if (localized === target) {
                return hrid;
            }
        }
        for (const [hrid, item] of Object.entries(state.itemDetailMap || {})) {
            if ((item?.name || "").trim() === target) {
                return hrid;
            }
            if (getLocalizedItemName(hrid, item?.name || hrid) === target) {
                return hrid;
            }
        }
        const normalized = target
            .replace(/钥匙碎片/g, "")
            .replace(/颜色/g, "")
            .replace(/黑暗/g, "暗")
            .replace(/石头/g, "石")
            .replace(/蓝色/g, "蓝")
            .replace(/绿色/g, "绿")
            .replace(/紫色/g, "紫")
            .replace(/白色/g, "白")
            .replace(/橙色/g, "橙")
            .replace(/棕色/g, "棕")
            .replace(/\s+/g, "");
        const fragmentFallbacks = {
            "蓝": "/items/blue_key_fragment",
            "绿": "/items/green_key_fragment",
            "紫": "/items/purple_key_fragment",
            "白": "/items/white_key_fragment",
            "橙": "/items/orange_key_fragment",
            "棕": "/items/brown_key_fragment",
            "石": "/items/stone_key_fragment",
            "暗": "/items/dark_key_fragment",
            "燃烧": "/items/burning_key_fragment",
        };
        if (fragmentFallbacks[normalized]) {
            return fragmentFallbacks[normalized];
        }
        return "";
    }

    function buildSimulatorConsumables(consumables) {
        const foods = [];
        const drinks = [];
        for (const consumable of consumables || []) {
            const itemHrid = consumable?.itemHrid || findItemHridByDisplayName(consumable.name);
            if (!itemHrid) {
                continue;
            }
            const option = getTimeCalculatorConsumableOptions().find((candidate) => candidate.itemHrid === itemHrid);
            if (!option) {
                continue;
            }
            const target = option.kind === "food" ? foods : drinks;
            target.push({
                id: `${option.kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                itemHrid,
                perHour: parseNonNegativeDecimal(consumable.perHour),
            });
        }
        return { foods, drinks };
    }

    function normalizeCharacterName(value) {
        return String(value || "")
            .trim()
            .replace(/[\s\u3000]+/g, "")
            .replace(/[()（）\[\]【】\-_.]/g, "")
            .toLowerCase();
    }

    function upsertTimeCalculatorEntry(payload) {
        const existing = state.timeCalculatorEntries.find((entry) => entry.itemHrid === payload.itemHrid);
        const itemType = getTimeCalculatorEntryType(payload.itemHrid);
        const isRefinement = itemType === "refinement_chest";
        const isChest = itemType === "chest" || isRefinement;
        if (existing) {
            existing.collapsed = typeof payload.collapsed === "boolean" ? payload.collapsed : Boolean(existing.collapsed);
            existing.dungeonTier = isRefinement
                ? normalizeDungeonTier(payload.dungeonTier || existing.dungeonTier || 1)
                : 0;
            existing.partyCount = isChest
                ? normalizeDungeonPartyCount(payload.partyCount || existing.partyCount || 5)
                : 5;
            existing.runMinutes = parseNonNegativeDecimal(payload.runMinutes);
            existing.quantityPer24h = parseNonNegativeDecimal(payload.quantityPer24h);
            existing.foods = Array.isArray(payload.foods) ? payload.foods : [];
            existing.drinks = Array.isArray(payload.drinks) ? payload.drinks : [];
            return existing;
        }
        state.timeCalculatorEntries.push({
            id: payload.id || `entry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            itemHrid: payload.itemHrid,
            collapsed: typeof payload.collapsed === "boolean" ? payload.collapsed : false,
            dungeonTier: isRefinement
                ? normalizeDungeonTier(payload.dungeonTier || 1)
                : 0,
            partyCount: isChest
                ? normalizeDungeonPartyCount(payload.partyCount || 5)
                : 5,
            runMinutes: parseNonNegativeDecimal(payload.runMinutes),
            quantityPer24h: parseNonNegativeDecimal(payload.quantityPer24h),
            foods: Array.isArray(payload.foods) ? payload.foods : [],
            drinks: Array.isArray(payload.drinks) ? payload.drinks : [],
        });
        return state.timeCalculatorEntries[state.timeCalculatorEntries.length - 1];
    }

    function getConfiguredTimeCalculatorEntry(itemHrid) {
        if (!isTimeCalculatorSupportedItem(itemHrid)) return null;
        return getConfiguredTimeCalculatorEntryMap().get(itemHrid) || null;
    }

    function getDungeonEntryKeyHridByChest(itemHrid) {
        return getDungeonChestConfigByAnyItem(itemHrid)?.entryKeyItemHrid || "";
    }

    async function importFromSimulatorSnapshot() {
        ensureRuntimeStateFresh(true, { refreshTooltips: false });
        const previousSnapshot = await sharedGetValue(SIMULATOR_IMPORT_STORAGE_KEY, null);
        const requestAt = Date.now();
        await sharedSetValue(SIMULATOR_IMPORT_REQUEST_KEY, { requestedAt: requestAt });
        let snapshot = null;
        const startedAt = Date.now();
        while (Date.now() - startedAt < 12000) {
            const response = await sharedGetValue(SIMULATOR_IMPORT_RESPONSE_KEY, null);
            if (response?.importRequestedAt === requestAt && response?.characters?.length) {
                snapshot = response;
                break;
            }
            const candidate = await sharedGetValue(SIMULATOR_IMPORT_STORAGE_KEY, null);
            if (candidate?.characters?.length) {
                snapshot = candidate;
            }
            if (candidate?.importRequestedAt === requestAt && candidate?.characters?.length) {
                snapshot = candidate;
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if ((!snapshot?.characters?.length) && previousSnapshot?.characters?.length) {
            snapshot = previousSnapshot;
        }
        state.lastSimulatorImportSnapshot = snapshot;
        if (!snapshot?.characters?.length) {
            return false;
        }
        const mappedChestItemHrid = mapDungeonNameToChestHrid(snapshot.dungeonName);
        const currentCharacterName = getCurrentCharacterName();
        const normalizedCurrentCharacterName = normalizeCharacterName(currentCharacterName);
        const matched = snapshot.characters.find((entry) => normalizeCharacterName(entry.name) === normalizedCurrentCharacterName);
        if (!matched) {
            return false;
        }
        const { foods, drinks } = buildSimulatorConsumables(matched.consumables);
        let importedCount = 0;
        const chestItemHrid = mappedChestItemHrid || (matched.nonRandomDrops || []).map((drop) => {
            const itemHrid = drop?.itemHrid || findItemHridByDisplayName(drop?.name);
            return getTimeCalculatorEntryType(itemHrid).endsWith("chest") ? getBaseDungeonChestHrid(itemHrid) : "";
        }).find(Boolean) || "";
        const chestConfig = getDungeonTimeCatalog().chests[chestItemHrid];
        const inferredRefinementTier = inferSimulatorRefinementTierFromDrops(matched.nonRandomDrops);
        const dungeonTier = Math.max(
            parseSimulatorDungeonTierValue(snapshot?.dungeonTier, snapshot?.dungeonName),
            inferredRefinementTier
        );
        if (chestItemHrid && parseNonNegativeDecimal(matched.averageMinutes) > 0) {
            if (dungeonTier <= 0) {
                upsertTimeCalculatorEntry({
                    id: `chest-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    itemHrid: chestItemHrid,
                    runMinutes: parseNonNegativeDecimal(matched.averageMinutes),
                    quantityPer24h: 0,
                    foods,
                    drinks,
                });
                importedCount += 1;
            } else if (chestConfig?.refinementChestItemHrid) {
                const existingBaseChestEntry = state.timeCalculatorEntries.find((entry) => entry.itemHrid === chestItemHrid);
                if (!existingBaseChestEntry) {
                    upsertTimeCalculatorEntry({
                        id: `chest-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                        itemHrid: chestItemHrid,
                        runMinutes: 0,
                        quantityPer24h: 0,
                        foods: [],
                        drinks: [],
                    });
                    importedCount += 1;
                }
                upsertTimeCalculatorEntry({
                    id: `refinement-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    itemHrid: chestConfig.refinementChestItemHrid,
                    dungeonTier,
                    runMinutes: parseNonNegativeDecimal(matched.averageMinutes),
                    quantityPer24h: 0,
                    foods,
                    drinks,
                });
                importedCount += 1;
            }
        }

        const durationHours = Math.max(0.0001, parseNonNegativeDecimal(matched.durationHours || 24));
        for (const drop of matched.nonRandomDrops || []) {
            const itemHrid = drop?.itemHrid || findItemHridByDisplayName(drop?.name);
            if (!getDungeonTimeCatalog().combatDrops.has(itemHrid) || !(parseNonNegativeDecimal(drop.count) > 0)) {
                continue;
            }
            upsertTimeCalculatorEntry({
                id: `fragment-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                itemHrid,
                runMinutes: 0,
                quantityPer24h: parseNonNegativeDecimal(drop.count) * (24 / durationHours),
                foods: foods.map((item) => ({ ...item, id: `food-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` })),
                drinks: drinks.map((item) => ({ ...item, id: `drink-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` })),
            });
            importedCount += 1;
        }
        if (!importedCount) {
            return false;
        }
        saveTimeCalculatorData();
        rerenderTimeCalculatorPanel();
        return true;
    }

    function getTimeCalculatorEntrySummary(entry) {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(null, () => getTimeCalculatorEntrySummary(entry));
        }
        const itemType = getTimeCalculatorEntryType(entry?.itemHrid);
        const runMinutes = parseNonNegativeDecimal(entry?.runMinutes);
        const runSeconds = runMinutes * 60;
        const quantityPer24h = parseNonNegativeDecimal(entry?.quantityPer24h);
        const partyCount = itemType === "chest" || itemType === "refinement_chest"
            ? normalizeDungeonPartyCount(entry?.partyCount || 5)
            : 5;
        const dungeonEntryKeyHrid = itemType === "chest" || itemType === "refinement_chest"
            ? getDungeonEntryKeyHridByChest(entry?.itemHrid)
            : "";
        const rawDungeonEntryKeySeconds = dungeonEntryKeyHrid ? calculateItemSeconds(dungeonEntryKeyHrid) : 0;
        const dungeonEntryKeyFailureReason =
            dungeonEntryKeyHrid && (!Number.isFinite(rawDungeonEntryKeySeconds) || rawDungeonEntryKeySeconds <= 0)
                ? getDependencyFailureReason(dungeonEntryKeyHrid)
                : "";
        const dungeonEntryKeySeconds = Number.isFinite(rawDungeonEntryKeySeconds) && rawDungeonEntryKeySeconds > 0
            ? rawDungeonEntryKeySeconds
            : 0;
        const foodSeconds = (entry?.foods || []).reduce((total, item) => {
            const itemSeconds = calculateItemSeconds(item.itemHrid);
            if (!Number.isFinite(itemSeconds) || itemSeconds <= 0) {
                return total;
            }
            const hours = itemType === "combat_drop" ? 24 : (runMinutes / 60);
            return total + itemSeconds * parseNonNegativeDecimal(item.perHour) * hours;
        }, 0);
        const drinkSeconds = (entry?.drinks || []).reduce((total, item) => {
            const itemSeconds = calculateItemSeconds(item.itemHrid);
            if (!Number.isFinite(itemSeconds) || itemSeconds <= 0) {
                return total;
            }
            const hours = itemType === "combat_drop" ? 24 : (runMinutes / 60);
            return total + itemSeconds * parseNonNegativeDecimal(item.perHour) * hours;
        }, 0);
        if (itemType === "combat_drop") {
            const hasYield = quantityPer24h > 0;
            const baseSeconds = 24 * 60 * 60;
            const totalSeconds = baseSeconds + foodSeconds + drinkSeconds;
            return {
                itemType,
                runMinutes,
                runSeconds,
                quantityPer24h,
                failureReason: hasYield ? "" : getMissingConfiguredTimeReason(entry.itemHrid),
                dungeonEntryKeyHrid,
                dungeonEntryKeySeconds: Number.isFinite(dungeonEntryKeySeconds) ? dungeonEntryKeySeconds : 0,
                dungeonEntryKeyContributionSeconds: 0,
                foodSeconds,
                foodContributionSeconds: hasYield ? foodSeconds / quantityPer24h : 0,
                drinkSeconds,
                drinkContributionSeconds: hasYield ? drinkSeconds / quantityPer24h : 0,
                totalSeconds,
                expectedChestCount: quantityPer24h,
                secondsPerChest: hasYield ? totalSeconds / quantityPer24h : 0,
                dungeonTier: 0,
                partyCount,
                partyMultiplier: 1,
                chestQuantityMultiplier: 1,
            };
        }

        const partyMultiplier = getDungeonPartyChestQuantityMultiplier(partyCount);
        const chestQuantityMultiplier = getCombatChestQuantityMultiplier() * partyMultiplier;
        const adjustedDungeonEntryKeySeconds = dungeonEntryKeySeconds * chestQuantityMultiplier;
        const sharedRunSeconds = runSeconds + foodSeconds + drinkSeconds;
        const adjustedTotalSeconds = sharedRunSeconds + adjustedDungeonEntryKeySeconds;
        const baseSeconds = runSeconds + foodSeconds + drinkSeconds + dungeonEntryKeySeconds;
        if (itemType === "refinement_chest") {
            const dungeonTier = normalizeDungeonTier(entry?.dungeonTier || 1);
            const refinementBaseCount = getRefinementExpectedCountByTier(dungeonTier, entry.itemHrid);
            if (!refinementBaseCount) {
                return {
                    itemType,
                    runMinutes,
                    runSeconds,
                    quantityPer24h,
                    /*
                    failureReason: isZh ? "绮剧偧瀹濈闅炬害鏃犳晥锛屽凡鎴柇" : "Truncated: invalid refinement tier",
                    */
                    failureReason: "Truncated: invalid refinement tier",
                    dungeonEntryKeyHrid,
                    dungeonEntryKeySeconds: adjustedDungeonEntryKeySeconds,
                    dungeonEntryKeyContributionSeconds: 0,
                    foodSeconds,
                    foodContributionSeconds: 0,
                    drinkSeconds,
                    drinkContributionSeconds: 0,
                    totalSeconds: adjustedTotalSeconds,
                    expectedChestCount: 0,
                    refinementExpectedCount: 0,
                    normalExpectedCount: 0,
                    secondsPerChest: 0,
                    dungeonTier,
                    partyCount,
                    partyMultiplier,
                    chestQuantityMultiplier,
                };
            }
            const baseChestItemHrid = getBaseDungeonChestHrid(entry?.itemHrid);
            const baseChestEntry = baseChestItemHrid ? getConfiguredTimeCalculatorEntry(baseChestItemHrid) : null;
            if (!baseChestEntry || parseNonNegativeDecimal(baseChestEntry.runMinutes) <= 0) {
                return {
                    itemType,
                    runMinutes,
                    runSeconds,
                    quantityPer24h,
                    /*
                    failureReason: isZh ? "鏈厤缃甌0瀹濈鏃堕棿锛屽凡鎴柇" : "Truncated: missing T0 chest time",
                    */
                    failureReason: isZh ? "缺少T0普通箱时间" : "Missing T0 normal chest time",
                    dungeonEntryKeyHrid,
                    dungeonEntryKeySeconds: adjustedDungeonEntryKeySeconds,
                    dungeonEntryKeyContributionSeconds: 0,
                    foodSeconds,
                    foodContributionSeconds: 0,
                    drinkSeconds,
                    drinkContributionSeconds: 0,
                    totalSeconds: adjustedTotalSeconds,
                    expectedChestCount: 0,
                    refinementExpectedCount: 0,
                    normalExpectedCount: 0,
                    secondsPerChest: 0,
                    dungeonTier,
                    partyCount,
                    partyMultiplier,
                    chestQuantityMultiplier,
                };
            }
            const baseChestSummary = getTimeCalculatorEntrySummary(baseChestEntry);
            if (baseChestSummary.failureReason) {
                return {
                    itemType,
                    runMinutes,
                    runSeconds,
                    quantityPer24h,
                    failureReason: baseChestSummary.failureReason,
                    dungeonEntryKeyHrid,
                    dungeonEntryKeySeconds: adjustedDungeonEntryKeySeconds,
                    dungeonEntryKeyContributionSeconds: 0,
                    foodSeconds,
                    foodContributionSeconds: 0,
                    drinkSeconds,
                    drinkContributionSeconds: 0,
                    totalSeconds: adjustedTotalSeconds,
                    expectedChestCount: 0,
                    refinementExpectedCount: 0,
                    normalExpectedCount: 0,
                    secondsPerChest: 0,
                    dungeonTier,
                    partyCount,
                    partyMultiplier,
                    chestQuantityMultiplier,
                };
            }
            const baseChestEntryKeyHrid = getDungeonEntryKeyHridByChest(baseChestItemHrid);
            const rawBaseChestEntryKeySeconds = baseChestEntryKeyHrid ? calculateItemSeconds(baseChestEntryKeyHrid) : 0;
            const baseChestEntryKeyFailureReason =
                baseChestEntryKeyHrid && (!Number.isFinite(rawBaseChestEntryKeySeconds) || rawBaseChestEntryKeySeconds <= 0)
                    ? getDependencyFailureReason(baseChestEntryKeyHrid)
                    : "";
            if (baseChestEntryKeyFailureReason) {
                return {
                    itemType,
                    runMinutes,
                    runSeconds,
                    quantityPer24h,
                    failureReason: baseChestEntryKeyFailureReason,
                    dungeonEntryKeyHrid,
                    dungeonEntryKeySeconds: adjustedDungeonEntryKeySeconds,
                    dungeonEntryKeyContributionSeconds: 0,
                    foodSeconds,
                    foodContributionSeconds: 0,
                    drinkSeconds,
                    drinkContributionSeconds: 0,
                    totalSeconds: adjustedTotalSeconds,
                    expectedChestCount: 0,
                    refinementExpectedCount: 0,
                    normalExpectedCount: 0,
                    secondsPerChest: 0,
                    dungeonTier,
                    partyCount,
                    partyMultiplier,
                    chestQuantityMultiplier,
                };
            }
            const normalExpectedCount = chestQuantityMultiplier *
                (getExpectedDropCount(getDungeonChestConfigByAnyItem(entry.itemHrid)?.normalReward) || 1);
            const refinementExpectedCount = Math.max(0.0001, refinementBaseCount * chestQuantityMultiplier);
            const baseChestRunSeconds = Math.max(0, Number(baseChestSummary.runSeconds || 0));
            const baseChestFoodSeconds = Math.max(0, Number(baseChestSummary.foodSeconds || 0));
            const baseChestDrinkSeconds = Math.max(0, Number(baseChestSummary.drinkSeconds || 0));
            const baseChestEntryKeySeconds = Math.max(0, Number(baseChestSummary.dungeonEntryKeyContributionSeconds || 0));
            const normalChestSecondsPerChest = Math.max(0, Number(baseChestSummary.secondsPerChest || 0));
            const totalSecondsPerNormalChest = adjustedTotalSeconds / normalExpectedCount;
            const refinementExpectedCountPerNormalChest = refinementExpectedCount / normalExpectedCount;
            const remainingSecondsPerNormalChest = totalSecondsPerNormalChest - normalChestSecondsPerChest;
            const remainingSeconds = remainingSecondsPerNormalChest * normalExpectedCount;
            const normalChestBaselineSeconds = normalChestSecondsPerChest * normalExpectedCount;
            if (!Number.isFinite(remainingSecondsPerNormalChest) || remainingSecondsPerNormalChest <= 0 || !refinementExpectedCountPerNormalChest) {
                return {
                    itemType,
                    runMinutes,
                    runSeconds,
                    quantityPer24h,
                    failureReason: isZh
                        ? `精炼箱剩余耗时无效（${formatAutoDuration(totalSecondsPerNormalChest)} 减去普通箱 ${formatAutoDuration(normalChestSecondsPerChest)}）。请核对两条地牢记录的单趟耗时、队伍人数和补给。`
                        : "Refinement chest time is unavailable. Check the run time, party size and supplies for both dungeon entries.",
                    dungeonEntryKeyHrid,
                    dungeonEntryKeySeconds: adjustedDungeonEntryKeySeconds,
                    dungeonEntryKeyContributionSeconds: 0,
                    foodSeconds,
                    foodContributionSeconds: 0,
                    drinkSeconds,
                    drinkContributionSeconds: 0,
                    totalSeconds: adjustedTotalSeconds,
                    expectedChestCount: refinementExpectedCount,
                    refinementExpectedCount,
                    normalExpectedCount,
                    baseChestRunSeconds,
                    baseChestFoodSeconds,
                    baseChestDrinkSeconds,
                    baseChestEntryKeySeconds,
                    normalChestBaselineSeconds,
                    secondsPerChest: 0,
                    dungeonTier,
                    partyCount,
                    partyMultiplier,
                    chestQuantityMultiplier,
                };
            }
            return {
                itemType,
                runMinutes,
                runSeconds,
                quantityPer24h,
                failureReason: dungeonEntryKeyFailureReason,
                dungeonEntryKeyHrid,
                dungeonEntryKeySeconds: Number.isFinite(adjustedDungeonEntryKeySeconds) ? adjustedDungeonEntryKeySeconds : 0,
                dungeonEntryKeyContributionSeconds: adjustedDungeonEntryKeySeconds,
                foodSeconds,
                foodContributionSeconds: foodSeconds,
                drinkSeconds,
                drinkContributionSeconds: drinkSeconds,
                totalSeconds: adjustedTotalSeconds,
                expectedChestCount: refinementExpectedCount,
                refinementExpectedCount,
                refinementBaseCount,
                normalExpectedCount,
                baseChestRunSeconds,
                baseChestFoodSeconds,
                baseChestDrinkSeconds,
                baseChestEntryKeySeconds,
                normalChestBaselineSeconds,
                normalChestSecondsPerChest,
                totalSecondsPerNormalChest,
                refinementExpectedCountPerNormalChest,
                secondsPerChest: remainingSecondsPerNormalChest / refinementExpectedCountPerNormalChest,
                dungeonTier,
                partyCount,
                partyMultiplier,
                chestQuantityMultiplier,
            };
        }

        const expectedChestCount = chestQuantityMultiplier *
            (getExpectedDropCount(getDungeonChestConfigByAnyItem(entry.itemHrid)?.normalReward) || 1);
        return {
            itemType,
            runMinutes,
            runSeconds,
            quantityPer24h,
            failureReason: dungeonEntryKeyFailureReason,
            dungeonEntryKeyHrid,
            dungeonEntryKeySeconds: Number.isFinite(adjustedDungeonEntryKeySeconds) ? adjustedDungeonEntryKeySeconds : 0,
            dungeonEntryKeyContributionSeconds: adjustedDungeonEntryKeySeconds,
            foodSeconds,
            foodContributionSeconds: foodSeconds,
            drinkSeconds,
            drinkContributionSeconds: drinkSeconds,
            totalSeconds: adjustedTotalSeconds,
            expectedChestCount,
            secondsPerChest: adjustedTotalSeconds / expectedChestCount,
            dungeonTier: 0,
            partyCount,
            partyMultiplier,
            chestQuantityMultiplier,
        };
    }

    function getTimeCalculatorPanelRoots() {
        const tabsContainer = document.querySelector('[class^="CharacterManagement_tabsComponentContainer"] [class*="TabsComponent_tabsContainer"]');
        const tabPanelsContainer = document.querySelector('[class^="CharacterManagement_tabsComponentContainer"] [class*="TabsComponent_tabPanelsContainer"]');
        return {
            tabsContainer,
            tabPanelsContainer,
        };
    }

    function syncTimeCalculatorPanelHiddenState(tabPanelsContainer = getTimeCalculatorPanelRoots().tabPanelsContainer) {
        if (!(tabPanelsContainer instanceof HTMLElement)) {
            return;
        }
        for (const panelNode of tabPanelsContainer.children) {
            if (!(panelNode instanceof HTMLElement)) {
                continue;
            }
            if (!Array.from(panelNode.classList).some((name) => name.startsWith("TabPanel_tabPanel__"))) {
                continue;
            }
            panelNode.hidden = panelNode.classList.contains("TabPanel_hidden__26UM3");
        }
    }

    function createTimeCalculatorSearchControl(options, placeholderText, addButtonText, onAdd, config = {}) {
        const {
            getDraftValue = () => "",
            setDraftValue = () => {},
        } = config;
        const wrapper = document.createElement("div");
        wrapper.style.display = "flex";
        wrapper.style.alignItems = "center";
        wrapper.style.gap = "6px";
        wrapper.style.position = "relative";

        const input = document.createElement("input");
        input.type = "text";
        input.placeholder = placeholderText;
        input.style.background = "#dde2f8";
        input.style.color = "#000000";
        input.style.border = "none";
        input.style.borderRadius = "4px";
        input.style.padding = "4px";
        input.style.margin = "2px";
        input.style.minWidth = "180px";
        input.style.flex = "1";
        input.autocomplete = "off";
        input.value = String(getDraftValue() || "");

        const addButton = document.createElement("button");
        addButton.textContent = addButtonText;
        addButton.style.background = "#4caf50";
        addButton.style.color = "#ffffff";
        addButton.style.border = "none";
        addButton.style.borderRadius = "4px";
        addButton.style.padding = "4px 8px";
        addButton.style.cursor = "pointer";

        const searchResults = document.createElement("div");
        searchResults.style.background = "#2c2e45";
        searchResults.style.border = "none";
        searchResults.style.borderRadius = "4px";
        searchResults.style.padding = "4px";
        searchResults.style.margin = "2px";
        searchResults.style.width = "240px";
        searchResults.style.maxHeight = "260px";
        searchResults.style.overflowY = "auto";
        searchResults.style.zIndex = "1000";
        searchResults.style.display = "none";
        searchResults.style.position = "absolute";
        searchResults.style.left = "4px";
        searchResults.style.top = "36px";

        const optionMap = new Map(options.map((option) => [option.itemName, option]));
        const hideResults = () => {
            searchResults.style.display = "none";
        };
        const populateResults = (filteredOptions) => {
            searchResults.innerHTML = "";
            filteredOptions.forEach((option, index) => {
                const resultItem = document.createElement("div");
                resultItem.style.borderBottom = "1px solid #98a7e9";
                resultItem.style.borderRadius = "4px";
                resultItem.style.padding = "4px";
                resultItem.style.alignItems = "center";
                resultItem.style.display = "flex";
                resultItem.style.cursor = "pointer";
                if (index === 0) {
                    resultItem.style.background = "#4a4c6a";
                }
                const itemIcon = document.createElement("div");
                itemIcon.appendChild(createIconSvg(getIconHrefByItemHrid(option.itemHrid), 18));
                const itemName = document.createElement("span");
                itemName.textContent = option.itemName;
                itemName.style.marginLeft = "2px";
                resultItem.appendChild(itemIcon);
                resultItem.appendChild(itemName);
                resultItem.addEventListener("mouseenter", () => {
                    resultItem.style.background = "#4a4c6a";
                });
                resultItem.addEventListener("mouseleave", () => {
                    resultItem.style.background = "transparent";
                });
                resultItem.addEventListener("click", () => {
                    input.value = option.itemName;
                    setDraftValue(option.itemName);
                    hideResults();
                });
                searchResults.appendChild(resultItem);
            });
            searchResults.style.display = filteredOptions.length ? "block" : "none";
        };
        const triggerAdd = () => {
            const option = optionMap.get(input.value.trim()) || null;
            if (!option?.itemHrid) {
                return;
            }
            onAdd(option.itemHrid);
            input.value = "";
            setDraftValue("");
            hideResults();
        };
        addButton.addEventListener("click", triggerAdd);
        input.addEventListener("focus", () => {
            setTimeout(() => {
                input.select();
            }, 0);
            const searchTerm = input.value.toLowerCase().trim();
            if (searchTerm.length >= 1) {
                const filtered = options.filter((option) => option.itemName.toLowerCase().includes(searchTerm));
                populateResults(filtered);
            }
        });
        input.addEventListener("input", () => {
            setDraftValue(input.value);
            const searchTerm = input.value.toLowerCase().trim();
            if (searchTerm.length < 1) {
                hideResults();
                return;
            }
            const filtered = options.filter((option) => option.itemName.toLowerCase().includes(searchTerm));
            populateResults(filtered);
        });
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                triggerAdd();
            } else if (event.key === "Escape") {
                hideResults();
            }
        });
        document.addEventListener("click", (event) => {
            if (!wrapper.contains(event.target)) {
                hideResults();
            }
        });

        wrapper.appendChild(input);
        wrapper.appendChild(addButton);
        wrapper.appendChild(searchResults);
        return wrapper;
    }

    function createTimeCalculatorItemBadge(itemHrid, itemName) {
        const badge = document.createElement("div");
        badge.style.minWidth = "40px";
        badge.style.alignItems = "center";
        badge.style.display = "flex";

        const iconContainer = document.createElement("div");
        iconContainer.style.marginLeft = "2px";
        const svg = createIconSvg(getIconHrefByItemHrid(itemHrid), 18);
        iconContainer.appendChild(svg);

        const name = document.createElement("span");
        name.textContent = itemName;
        name.style.padding = "4px 1px";
        name.style.marginLeft = "2px";
        name.style.whiteSpace = "nowrap";
        name.style.overflow = "hidden";

        badge.appendChild(iconContainer);
        badge.appendChild(name);
        return badge;
    }

    function makeTimeCalculatorItemRow(entry, kind, item) {
        const row = document.createElement("div");
        row.style.display = "flex";
        row.style.alignItems = "center";
        row.style.gap = "6px";
        row.style.marginTop = "4px";

        const itemName = getLocalizedItemName(item.itemHrid, state.itemDetailMap?.[item.itemHrid]?.name || item.itemHrid);
        const name = createTimeCalculatorItemBadge(item.itemHrid, itemName);
        name.style.flex = "1";
        row.appendChild(name);

        const rateInput = document.createElement("input");
        rateInput.type = "number";
        rateInput.min = "0";
        rateInput.step = "0.01";
        rateInput.value = String(Number(item.perHour || 0));
        rateInput.style.background = "#dde2f8";
        rateInput.style.color = "#000000";
        rateInput.style.border = "none";
        rateInput.style.borderRadius = "4px";
        rateInput.style.padding = "4px";
        rateInput.style.width = "88px";
        rateInput.title = isZh ? "每小时消耗数量" : "Per-hour consumption";
        const commitRateInput = () => {
            item.perHour = Math.max(0, Number(rateInput.value || 0));
            saveTimeCalculatorData();
            rerenderTimeCalculatorPanel();
        };
        rateInput.addEventListener("change", commitRateInput);
        rateInput.addEventListener("blur", commitRateInput);
        rateInput.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                rateInput.blur();
            }
        });
        row.appendChild(rateInput);

        const removeButton = document.createElement("button");
        removeButton.textContent = isZh ? "删除" : "Remove";
        removeButton.style.background = "#b33939";
        removeButton.style.color = "#ffffff";
        removeButton.style.border = "none";
        removeButton.style.borderRadius = "4px";
        removeButton.style.padding = "4px 8px";
        removeButton.style.cursor = "pointer";
        removeButton.textContent = isZh ? "\u5220\u9664" : "Remove";
        removeButton.addEventListener("click", () => {
            entry[kind] = (entry[kind] || []).filter((candidate) => candidate.id !== item.id);
            saveTimeCalculatorData();
            rerenderTimeCalculatorPanel();
        });
        row.appendChild(removeButton);
        return row;
    }

    function createTimeCalculatorEntryCard(entry) {
        const summary = getTimeCalculatorEntrySummary(entry);
        const card = document.createElement("div");
        card.className = "ictime-timecalc-entry-card";
        card.dataset.entryId = entry.id;
        card.style.background = "#2c2e45";
        card.style.borderRadius = "6px";
        card.style.padding = "8px";
        card.style.margin = "6px 0";
        card.style.transition = "transform 150ms cubic-bezier(.2,.8,.2,1)";

        const header = document.createElement("div");
        header.style.display = "flex";
        header.style.alignItems = "center";
        header.style.justifyContent = "space-between";
        header.style.textAlign = "left";
        card.appendChild(header);

        const title = createTimeCalculatorItemBadge(
            entry.itemHrid,
            getTimeCalculatorItemDisplayName(entry.itemHrid)
        );
        title.style.flex = "1";
        title.style.fontWeight = "bold";
        header.appendChild(title);

        const headerButtons = document.createElement("div");
        headerButtons.style.display = "flex";
        headerButtons.style.alignItems = "center";
        headerButtons.style.gap = "6px";
        header.appendChild(headerButtons);

        const dragHandle = document.createElement("span");
        dragHandle.className = "ictime-timecalc-drag-handle";
        dragHandle.textContent = isZh ? "拖动" : "Drag";
        dragHandle.style.cursor = "grab";
        dragHandle.style.padding = "0 6px";
        dragHandle.style.opacity = "0.68";
        dragHandle.style.fontSize = "0.78rem";
        dragHandle.style.lineHeight = "1.4";
        dragHandle.style.borderRadius = "4px";
        dragHandle.style.background = "#4a4c6a";
        dragHandle.style.color = "#ffffff";
        dragHandle.style.touchAction = "none";
        dragHandle.textContent = isZh ? "\u62d6\u52a8" : "Drag";
        headerButtons.appendChild(dragHandle);

        const toggleButton = document.createElement("button");
        toggleButton.textContent = entry.collapsed
            ? (isZh ? "展开" : "Expand")
            : (isZh ? "折叠" : "Collapse");
        toggleButton.style.background = "#4a4c6a";
        toggleButton.style.color = "#ffffff";
        toggleButton.style.border = "none";
        toggleButton.style.borderRadius = "4px";
        toggleButton.style.padding = "4px 8px";
        toggleButton.style.cursor = "pointer";
        toggleButton.textContent = entry.collapsed
            ? (isZh ? "\u5c55\u5f00" : "Expand")
            : (isZh ? "\u6298\u53e0" : "Collapse");
        toggleButton.addEventListener("click", () => {
            entry.collapsed = !entry.collapsed;
            saveTimeCalculatorData(false);
            if (card.isConnected) {
                card.replaceWith(createTimeCalculatorEntryCard(entry));
                return;
            }
            rerenderTimeCalculatorPanel();
        });
        headerButtons.appendChild(toggleButton);

        const removeButton = document.createElement("button");
        removeButton.textContent = isZh ? "删除" : "Remove";
        removeButton.style.background = "#b33939";
        removeButton.style.color = "#ffffff";
        removeButton.style.border = "none";
        removeButton.style.borderRadius = "4px";
        removeButton.style.padding = "4px 8px";
        removeButton.style.cursor = "pointer";
        removeButton.textContent = isZh ? "\u5220\u9664" : "Remove";
        removeButton.addEventListener("click", () => {
            state.timeCalculatorEntries = state.timeCalculatorEntries.filter((candidate) => candidate.id !== entry.id);
            saveTimeCalculatorData();
            rerenderTimeCalculatorPanel();
        });
        headerButtons.appendChild(removeButton);

        const collapsedSummary = document.createElement("div");
        collapsedSummary.style.marginTop = "8px";
        collapsedSummary.style.fontSize = "0.82rem";
        collapsedSummary.style.lineHeight = "1.35";
        collapsedSummary.style.textAlign = "left";
        collapsedSummary.textContent = summary.itemType === "combat_drop"
            ? `${isZh ? "获得一个耗时" : "Time per item"}：${formatAutoDuration(summary.secondsPerChest)}`
            : `${isZh ? "获得一个耗时" : "Time per chest"}：${formatAutoDuration(summary.secondsPerChest)}`;
        card.appendChild(collapsedSummary);
        /*
        collapsedSummary.textContent = summary.itemType === "combat_drop"
            ? `${isZh ? "鑾峰緱涓€涓€楁椂" : "Time per item"}锛?{formatAutoDuration(summary.secondsPerChest)}`
            : summary.itemType === "refinement_chest"
                ? `${isZh ? "鑾峰緱涓€涓簿鐐煎疂绠辨椂闂? : "Time per refinement chest"}锛?{formatAutoDuration(summary.secondsPerChest)}`
                : `${isZh ? "鑾峰緱涓€涓€楁椂" : "Time per chest"}锛?{formatAutoDuration(summary.secondsPerChest)}`;

        */
        collapsedSummary.textContent = summary.itemType === "combat_drop"
            ? `Time per item: ${formatAutoDuration(summary.secondsPerChest)}`
            : summary.itemType === "refinement_chest"
                ? `Time per refinement chest: ${formatAutoDuration(summary.secondsPerChest)}`
                : `Time per chest: ${formatAutoDuration(summary.secondsPerChest)}`;
        collapsedSummary.textContent = summary.itemType === "combat_drop"
            ? `${isZh ? "\u5355\u4e2a\u8017\u65f6" : "Time per item"}: ${formatAutoDuration(summary.secondsPerChest)}`
            : summary.itemType === "refinement_chest"
                ? `${isZh ? "\u83b7\u5f97\u4e00\u4e2a\u7cbe\u70bc\u7bb1\u5b50\u8017\u65f6" : "Time per refinement chest"}: ${formatAutoDuration(summary.secondsPerChest)}`
                : `${isZh ? "\u83b7\u5f97\u4e00\u4e2a\u5b9d\u7bb1\u8017\u65f6" : "Time per chest"}: ${formatAutoDuration(summary.secondsPerChest)}`;
        if (summary.failureReason) collapsedSummary.textContent = summary.failureReason;

        if (entry.collapsed) {
            return card;
        }

        const timeRow = document.createElement("div");
        timeRow.style.display = "flex";
        timeRow.style.alignItems = "center";
        timeRow.style.gap = "6px";
        timeRow.style.marginTop = "8px";
        timeRow.style.textAlign = "left";
        card.appendChild(timeRow);

        const timeLabel = document.createElement("div");
        timeLabel.textContent = summary.itemType === "combat_drop"
            ? (isZh ? "24小时产量" : "24h yield")
            : (isZh ? "单次地牢时间(分钟)" : "Dungeon time (min)");
        timeLabel.textContent = summary.itemType === "combat_drop"
            ? (isZh ? "24\u5c0f\u65f6\u4ea7\u91cf" : "24h yield")
            : (isZh ? "\u5355\u6b21\u5730\u7262\u65f6\u95f4(\u5206\u949f)" : "Dungeon time (min)");
        timeLabel.style.flex = "1";
        timeRow.appendChild(timeLabel);

        const timeInput = document.createElement("input");
        timeInput.type = "number";
        timeInput.min = "0";
        timeInput.step = "any";
        timeInput.inputMode = "decimal";
        timeInput.value = String(parseNonNegativeDecimal(summary.itemType === "combat_drop" ? entry.quantityPer24h || 0 : entry.runMinutes || 0));
        timeInput.style.background = "#dde2f8";
        timeInput.style.color = "#000000";
        timeInput.style.border = "none";
        timeInput.style.borderRadius = "4px";
        timeInput.style.padding = "4px";
        timeInput.style.width = "96px";
        let lastCommittedTimeValue = timeInput.value;
        const commitTimeInput = () => {
            if (summary.itemType === "combat_drop") {
                entry.quantityPer24h = parseNonNegativeDecimal(timeInput.value);
            } else {
                entry.runMinutes = parseNonNegativeDecimal(timeInput.value);
            }
            timeInput.value = String(summary.itemType === "combat_drop" ? entry.quantityPer24h : entry.runMinutes);
            lastCommittedTimeValue = timeInput.value;
            saveTimeCalculatorData();
            if (document.activeElement === timeInput) {
                state.timeCalculatorRefreshPending = true;
            } else {
                rerenderTimeCalculatorPanel();
            }
        };
        timeInput.addEventListener("input", commitTimeInput);
        timeInput.addEventListener("change", () => {
            commitTimeInput();
            rerenderTimeCalculatorPanel();
        });
        timeInput.addEventListener("blur", () => {
            commitTimeInput();
            rerenderTimeCalculatorPanel();
        });
        timeInput.addEventListener("keydown", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                timeInput.blur();
            }
        });
        timeRow.appendChild(timeInput);

        if (summary.itemType === "chest" || summary.itemType === "refinement_chest") {
            const partyRow = document.createElement("div");
            partyRow.style.display = "flex";
            partyRow.style.alignItems = "center";
            partyRow.style.gap = "6px";
            partyRow.style.marginTop = "8px";
            partyRow.style.textAlign = "left";
            card.appendChild(partyRow);

            const partyLabel = document.createElement("div");
            partyLabel.textContent = isZh ? "\u4eba\u6570" : "Party size";
            partyLabel.style.flex = "1";
            partyRow.appendChild(partyLabel);

            const partySelect = document.createElement("select");
            partySelect.style.background = "#dde2f8";
            partySelect.style.color = "#000000";
            partySelect.style.border = "none";
            partySelect.style.borderRadius = "4px";
            partySelect.style.padding = "4px";
            for (let count = 1; count <= 5; count += 1) {
                const option = document.createElement("option");
                option.value = String(count);
                option.textContent = String(count);
                partySelect.appendChild(option);
            }
            partySelect.value = String(normalizeDungeonPartyCount(entry.partyCount || 5));
            partySelect.addEventListener("change", () => {
                entry.partyCount = normalizeDungeonPartyCount(partySelect.value || 5);
                saveTimeCalculatorData();
                rerenderTimeCalculatorPanel();
            });
            partyRow.appendChild(partySelect);
        }

        if (summary.itemType === "refinement_chest") {
            const tierRow = document.createElement("div");
            tierRow.style.display = "flex";
            tierRow.style.alignItems = "center";
            tierRow.style.gap = "6px";
            tierRow.style.marginTop = "8px";
            tierRow.style.textAlign = "left";
            card.appendChild(tierRow);

            const tierLabel = document.createElement("div");
            tierLabel.textContent = isZh ? "\u5730\u7262T\u7b49\u7ea7" : "Dungeon tier";
            tierLabel.style.flex = "1";
            tierRow.appendChild(tierLabel);

            const tierSelect = document.createElement("select");
            tierSelect.style.background = "#dde2f8";
            tierSelect.style.color = "#000000";
            tierSelect.style.border = "none";
            tierSelect.style.borderRadius = "4px";
            tierSelect.style.padding = "4px";
            [
                { value: "1", label: "T1" },
                { value: "2", label: "T2" },
            ].forEach((optionConfig) => {
                const option = document.createElement("option");
                option.value = optionConfig.value;
                option.textContent = optionConfig.label;
                tierSelect.appendChild(option);
            });
            tierSelect.value = String(normalizeDungeonTier(entry.dungeonTier || 1) || 1);
            tierSelect.addEventListener("change", () => {
                entry.dungeonTier = normalizeDungeonTier(tierSelect.value || 1);
                saveTimeCalculatorData();
                rerenderTimeCalculatorPanel();
            });
            tierRow.appendChild(tierSelect);
        }

        const summaryBlock = document.createElement("div");
        summaryBlock.style.marginTop = "8px";
        summaryBlock.style.fontSize = "0.78rem";
        summaryBlock.style.lineHeight = "1.35";
        summaryBlock.style.textAlign = "left";
        summaryBlock.innerHTML = summary.itemType === "combat_drop"
            ? [
                `${isZh ? "单碎片时间" : "Time/item"}：${formatAutoDuration(summary.secondsPerChest)}`,
                `${isZh ? "食物时间" : "Food time"}：${formatAutoDuration(summary.foodSeconds)}`,
                `${isZh ? "饮料时间" : "Drink time"}：${formatAutoDuration(summary.drinkSeconds)}`,
            ].join("<br>")
            : [
                `${isZh ? "单次总时间" : "Total/run"}：${formatAutoDuration(summary.totalSeconds)}`,
                `${isZh ? "单箱时间" : "Time/chest"}：${formatAutoDuration(summary.secondsPerChest)}`,
                `${isZh ? "地牢钥匙时间" : "Entry key time"}：${formatAutoDuration(summary.dungeonEntryKeySeconds)}`,
                `${isZh ? "食物时间" : "Food time"}：${formatAutoDuration(summary.foodSeconds)}`,
                `${isZh ? "饮料时间" : "Drink time"}：${formatAutoDuration(summary.drinkSeconds)}`,
            ].join("<br>");
        card.appendChild(summaryBlock);
        summaryBlock.innerHTML = summary.itemType === "combat_drop"
            ? [
                `${isZh ? "\u5355\u4e2a\u8017\u65f6" : "Time/item"}: ${formatAutoDuration(summary.secondsPerChest)}`,
                `${isZh ? "\u98df\u7269\u65f6\u95f4" : "Food time"}: ${formatAutoDuration(summary.foodSeconds)}`,
                `${isZh ? "\u996e\u6599\u65f6\u95f4" : "Drink time"}: ${formatAutoDuration(summary.drinkSeconds)}`,
            ].join("<br>")
            : [
                `${isZh ? "\u5730\u7262\u94a5\u5319\u65f6\u95f4" : "Entry key time"}: ${formatAutoDuration(summary.dungeonEntryKeyContributionSeconds || 0)}`,
                `${isZh ? "\u98df\u7269\u65f6\u95f4" : "Food time"}: ${formatAutoDuration(summary.foodContributionSeconds || 0)}`,
                `${isZh ? "\u996e\u6599\u65f6\u95f4" : "Drink time"}: ${formatAutoDuration(summary.drinkContributionSeconds || 0)}`,
            ].join("<br>");
        if (summary.itemType !== "combat_drop") {
            summaryBlock.innerHTML = [
                `${isZh ? "鍦扮墷閽ュ寵鏃堕棿" : "Entry key time"}锛?{formatAutoDuration(summary.dungeonEntryKeyContributionSeconds || 0)}`,
                `${isZh ? "椋熺墿鏃堕棿" : "Food time"}锛?{formatAutoDuration(summary.foodContributionSeconds || 0)}`,
                `${isZh ? "楗枡鏃堕棿" : "Drink time"}锛?{formatAutoDuration(summary.drinkContributionSeconds || 0)}`,
            ].join("<br>");
        }

        summaryBlock.innerHTML = summary.itemType === "combat_drop"
            ? [
                `${isZh ? "\u5355\u4e2a\u8017\u65f6" : "Time/item"}: ${formatAutoDuration(summary.secondsPerChest)}`,
                `${isZh ? "\u98df\u7269\u65f6\u95f4" : "Food time"}: ${formatAutoDuration(summary.foodSeconds)}`,
                `${isZh ? "\u996e\u6599\u65f6\u95f4" : "Drink time"}: ${formatAutoDuration(summary.drinkSeconds)}`,
            ].join("<br>")
            : [
                `${isZh ? "\u5730\u7262\u94a5\u5319\u65f6\u95f4" : "Entry key time"}: ${formatAutoDuration(summary.dungeonEntryKeyContributionSeconds || 0)}`,
                `${isZh ? "\u98df\u7269\u65f6\u95f4" : "Food time"}: ${formatAutoDuration(summary.foodContributionSeconds || 0)}`,
                `${isZh ? "\u996e\u6599\u65f6\u95f4" : "Drink time"}: ${formatAutoDuration(summary.drinkContributionSeconds || 0)}`,
            ].join("<br>");

        const consumableSection = document.createElement("div");
        consumableSection.style.marginTop = "10px";
        consumableSection.style.textAlign = "left";
        card.appendChild(consumableSection);

        const consumableHeader = document.createElement("div");
        consumableHeader.textContent = isZh ? "消耗品（每小时消耗）" : "Consumables (per hour)";
        consumableHeader.style.fontWeight = "bold";
        consumableHeader.textContent = isZh ? "\u6d88\u8017\u54c1\uff08\u6bcf\u5c0f\u65f6\u6d88\u8017\uff09" : "Consumables (per hour)";
        consumableSection.appendChild(consumableHeader);

        const consumableControls = document.createElement("div");
        consumableControls.style.marginTop = "4px";
        consumableSection.appendChild(consumableControls);

        consumableControls.appendChild(createTimeCalculatorSearchControl(
            getTimeCalculatorConsumableOptions(),
            isZh ? "搜索食物或饮料..." : "Search food or drink...",
            isZh ? "加入消耗品" : "Add consumable",
            (itemHrid) => {
                const option = getTimeCalculatorConsumableOptions().find((candidate) => candidate.itemHrid === itemHrid);
                if (!option) {
                    return;
                }
                const targetKey = option.kind === "food" ? "foods" : "drinks";
                const existing = [...(entry.foods || []), ...(entry.drinks || [])].find((item) => item.itemHrid === itemHrid);
                if (!existing) {
                    entry[targetKey].push({
                        id: `${targetKey.slice(0, -1)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                        itemHrid,
                        perHour: 0,
                    });
                }
                saveTimeCalculatorData();
                rerenderTimeCalculatorPanel();
            },
            {
                getDraftValue: () => state.timeCalculatorDrafts?.consumableQueryByEntryId?.[entry.id] || "",
                setDraftValue: (value) => {
                    if (!state.timeCalculatorDrafts) {
                        state.timeCalculatorDrafts = { addItemQuery: "", consumableQueryByEntryId: {} };
                    }
                    if (!state.timeCalculatorDrafts.consumableQueryByEntryId) {
                        state.timeCalculatorDrafts.consumableQueryByEntryId = {};
                    }
                    state.timeCalculatorDrafts.consumableQueryByEntryId[entry.id] = String(value || "");
                },
            }
        ));

        const consumableSearchInput = consumableControls.querySelector("input");
        if (consumableSearchInput) {
            consumableSearchInput.placeholder = isZh ? "\u641c\u7d22\u98df\u7269\u6216\u996e\u6599..." : "Search food or drink...";
        }
        const consumableSearchButton = consumableControls.querySelector("button");
        if (consumableSearchButton) {
            consumableSearchButton.textContent = isZh ? "\u52a0\u5165\u6d88\u8017\u54c1" : "Add consumable";
        }

        for (const item of entry.foods || []) {
            consumableSection.appendChild(makeTimeCalculatorItemRow(entry, "foods", item));
        }
        for (const item of entry.drinks || []) {
            consumableSection.appendChild(makeTimeCalculatorItemRow(entry, "drinks", item));
        }

        return card;
    }

    function renderTimeCalculatorPanel() {
        if (isMissingDerivedRuntimeState()) {
            ensureRuntimeStateFresh();
        }
        if (!state.itemDetailMap) {
            loadCachedClientData();
        }
        const container = state.timeCalculatorContainer;
        if (!container) {
            return;
        }
        loadTimeCalculatorData();
        state.timeCalculatorRefreshPending = false;
        container.innerHTML = "";

        const addSection = document.createElement("div");
        addSection.style.background = "#2c2e45";
        addSection.style.borderRadius = "6px";
        addSection.style.padding = "8px";
        addSection.style.marginBottom = "8px";
        addSection.style.position = "relative";
        container.appendChild(addSection);

        const headerRow = document.createElement("div");
        headerRow.style.display = "flex";
        headerRow.style.alignItems = "center";
        headerRow.style.justifyContent = "space-between";
        headerRow.style.gap = "8px";
        addSection.appendChild(headerRow);

        const addTitle = document.createElement("div");
        addTitle.textContent = isZh ? "添加物品" : "Add item";
        addTitle.style.fontWeight = "bold";
        addTitle.textContent = isZh ? "\u6dfb\u52a0\u7269\u54c1" : "Add item";
        headerRow.appendChild(addTitle);

        const headerActions = document.createElement("div");
        headerActions.style.display = "flex";
        headerActions.style.alignItems = "center";
        headerActions.style.gap = "6px";
        headerRow.appendChild(headerActions);

        const refreshButton = document.createElement("button");
        refreshButton.type = "button";
        refreshButton.dataset.ictimeTimeCalcRefreshButton = "true";
        refreshButton.textContent = "\u21bb";
        refreshButton.title = isZh ? "\u5237\u65b0\u65f6\u95f4\u8ba1\u7b97" : "Refresh time calculator";
        refreshButton.setAttribute("aria-label", isZh ? "\u5237\u65b0\u65f6\u95f4\u8ba1\u7b97" : "Refresh time calculator");
        refreshButton.style.width = "22px";
        refreshButton.style.height = "22px";
        refreshButton.style.padding = "0";
        refreshButton.style.border = "none";
        refreshButton.style.borderRadius = "999px";
        refreshButton.style.cursor = "pointer";
        refreshButton.style.fontSize = "13px";
        refreshButton.style.lineHeight = "1";
        refreshButton.style.color = "#ffffff";
        refreshButton.style.boxShadow = "0 0 1px rgba(0, 0, 0, 0.8)";
        refreshButton.style.background = "#56628a";
        refreshButton.addEventListener("click", () => {
            clearCaches();
            rerenderTimeCalculatorPanel();
        });
        headerActions.appendChild(refreshButton);

        const settingsButton = document.createElement("button");
        settingsButton.type = "button";
        settingsButton.dataset.ictimeTimeCalcSettingsButton = "true";
        settingsButton.textContent = "\u2699";
        settingsButton.title = isZh ? "\u8bbe\u7f6e" : "Settings";
        settingsButton.setAttribute("aria-label", isZh ? "\u8bbe\u7f6e" : "Settings");
        settingsButton.style.width = "22px";
        settingsButton.style.height = "22px";
        settingsButton.style.padding = "0";
        settingsButton.style.border = "none";
        settingsButton.style.borderRadius = "999px";
        settingsButton.style.cursor = "pointer";
        settingsButton.style.fontSize = "13px";
        settingsButton.style.lineHeight = "1";
        settingsButton.style.color = "#ffffff";
        settingsButton.style.boxShadow = "0 0 1px rgba(0, 0, 0, 0.8)";
        settingsButton.style.background = isTimeCalculatorSettingsOpen() ? "#7682b6" : "#56628a";
        settingsButton.addEventListener("click", () => {
            setTimeCalculatorSettingsOpen(!isTimeCalculatorSettingsOpen());
        });
        headerActions.appendChild(settingsButton);

        const jsonSection = document.createElement("div");
        jsonSection.style.marginTop = "8px";
        jsonSection.style.display = "flex";
        jsonSection.style.flexDirection = "column";
        jsonSection.style.gap = "6px";
        addSection.appendChild(jsonSection);

        const jsonActions = document.createElement("div");
        jsonActions.style.display = "flex";
        jsonActions.style.alignItems = "center";
        jsonActions.style.gap = "6px";
        jsonActions.style.flexWrap = "wrap";
        jsonSection.appendChild(jsonActions);

        const makeJsonButton = (text, background) => {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = text;
            button.style.background = background;
            button.style.color = "#ffffff";
            button.style.border = "none";
            button.style.borderRadius = "4px";
            button.style.padding = "4px 10px";
            button.style.cursor = "pointer";
            button.style.fontSize = "0.82rem";
            return button;
        };

        const exportJsonButton = makeJsonButton(isZh ? "导出JSON" : "Export JSON", "#3f6f9f");
        exportJsonButton.addEventListener("click", async () => {
            const json = JSON.stringify(serializeTimeCalculatorEntriesForJson(), null, 2);
            try {
                await navigator.clipboard.writeText(json);
                alert(isZh ? "时间面板JSON已复制到剪贴板。" : "Time calculator JSON copied to clipboard.");
            } catch (_error) {
                state.timeCalculatorJsonPanelOpen = true;
                rerenderTimeCalculatorPanel();
                requestAnimationFrame(() => {
                    const textarea = state.timeCalculatorContainer?.querySelector("[data-ictime-time-calc-json-input]");
                    if (textarea instanceof HTMLTextAreaElement) {
                        textarea.value = json;
                        textarea.focus();
                        textarea.select();
                    }
                });
            }
        });
        jsonActions.appendChild(exportJsonButton);

        const toggleJsonButton = makeJsonButton(
            state.timeCalculatorJsonPanelOpen
                ? (isZh ? "收起导入" : "Hide import")
                : (isZh ? "导入JSON" : "Import JSON"),
            "#7b5ca5"
        );
        toggleJsonButton.addEventListener("click", () => {
            state.timeCalculatorJsonPanelOpen = !state.timeCalculatorJsonPanelOpen;
            rerenderTimeCalculatorPanel();
        });
        jsonActions.appendChild(toggleJsonButton);

        if (state.timeCalculatorJsonPanelOpen) {
            const jsonInput = document.createElement("textarea");
            jsonInput.dataset.ictimeTimeCalcJsonInput = "true";
            jsonInput.placeholder = isZh
                ? "粘贴时间面板JSON。导入会整体替换当前碎片/箱子数据。"
                : "Paste time calculator JSON. Import replaces current fragment/chest entries.";
            jsonInput.style.width = "100%";
            jsonInput.style.boxSizing = "border-box";
            jsonInput.style.minHeight = "96px";
            jsonInput.style.resize = "vertical";
            jsonInput.style.padding = "6px";
            jsonInput.style.borderRadius = "4px";
            jsonInput.style.border = "1px solid rgba(255, 255, 255, 0.2)";
            jsonInput.style.background = "#1e2032";
            jsonInput.style.color = "#ffffff";
            jsonInput.style.fontSize = "0.78rem";
            jsonInput.style.fontFamily = "monospace";
            jsonSection.appendChild(jsonInput);

            const importJsonButton = makeJsonButton(isZh ? "确认导入JSON" : "Import JSON", "#7b5ca5");
            importJsonButton.addEventListener("click", () => {
                const result = importTimeCalculatorEntriesFromJson(jsonInput.value);
                alert(result.message);
            });
            jsonSection.appendChild(importJsonButton);
        }

        const settingsPanel = document.createElement("div");
        settingsPanel.dataset.ictimeTimeCalcSettingsPanel = "true";
        settingsPanel.style.position = "absolute";
        settingsPanel.style.top = "36px";
        settingsPanel.style.right = "8px";
        settingsPanel.style.width = "min(420px, calc(100% - 16px))";
        settingsPanel.style.maxWidth = "calc(100% - 16px)";
        settingsPanel.style.maxHeight = "min(640px, 70vh)";
        settingsPanel.style.boxSizing = "border-box";
        settingsPanel.style.padding = "10px";
        settingsPanel.style.borderRadius = "8px";
        settingsPanel.style.background = "#1c202f";
        settingsPanel.style.border = "1.5px solid rgba(214, 222, 255, 0.24)";
        settingsPanel.style.boxShadow = "0 0 5px 1px rgba(0, 0, 0, 0.65)";
        settingsPanel.style.zIndex = "3";
        settingsPanel.style.display = isTimeCalculatorSettingsOpen() ? "flex" : "none";
        settingsPanel.style.flexDirection = "column";
        settingsPanel.style.gap = "10px";
        addSection.appendChild(settingsPanel);

        const settingsPanelHeader = document.createElement("div");
        settingsPanelHeader.style.display = "flex";
        settingsPanelHeader.style.alignItems = "center";
        settingsPanelHeader.style.justifyContent = "space-between";
        settingsPanelHeader.style.gap = "8px";
        settingsPanel.appendChild(settingsPanelHeader);

        const settingsPanelTitle = document.createElement("div");
        settingsPanelTitle.textContent = isZh ? "\u8bbe\u7f6e" : "Settings";
        settingsPanelTitle.style.fontWeight = "bold";
        settingsPanelTitle.style.fontSize = "0.95rem";
        settingsPanelHeader.appendChild(settingsPanelTitle);

        const settingsCloseButton = document.createElement("button");
        settingsCloseButton.type = "button";
        settingsCloseButton.textContent = "\u00d7";
        settingsCloseButton.title = isZh ? "\u5173\u95ed" : "Close";
        settingsCloseButton.setAttribute("aria-label", isZh ? "\u5173\u95ed" : "Close");
        settingsCloseButton.style.width = "20px";
        settingsCloseButton.style.height = "20px";
        settingsCloseButton.style.padding = "0";
        settingsCloseButton.style.border = "none";
        settingsCloseButton.style.borderRadius = "999px";
        settingsCloseButton.style.cursor = "pointer";
        settingsCloseButton.style.fontSize = "14px";
        settingsCloseButton.style.lineHeight = "1";
        settingsCloseButton.style.color = "#ffffff";
        settingsCloseButton.style.background = "#bb5e5e";
        settingsCloseButton.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!state.timeCalculatorSettingsOpen) {
                return false;
            }
            state.timeCalculatorSettingsOpen = false;
            rerenderTimeCalculatorPanel();
            return false;
        };
        settingsPanelHeader.appendChild(settingsCloseButton);

        const settingsPanelContent = document.createElement("div");
        settingsPanelContent.style.display = "flex";
        settingsPanelContent.style.flexDirection = "column";
        settingsPanelContent.style.gap = "8px";
        settingsPanelContent.style.minHeight = "0";
        settingsPanelContent.style.overflowY = "auto";
        settingsPanel.appendChild(settingsPanelContent);

        const addSettingsGroup = (titleText) => {
            const group = document.createElement("fieldset");
            group.style.cssText = "display:grid;gap:7px;min-inline-size:0;margin:0;padding:8px;border:1px solid rgba(214,222,255,.20);border-radius:5px";
            const title = document.createElement("legend");
            title.textContent = titleText;
            title.style.cssText = "padding:0 4px;color:#bdc5d8;font-size:.8rem;font-weight:bold";
            group.appendChild(title);
            settingsPanelContent.appendChild(group);
            return group;
        };
        const displayGroup = addSettingsGroup(isZh ? "显示" : "Display");
        const bonusGroup = addSettingsGroup(isZh ? "卷轴与任务" : "Scrolls and tasks");
        const materialGroup = addSettingsGroup(isZh ? "材料来源" : "Material sources");
        const mirrorSection = addSettingsGroup(isZh ? "迷宫与保护之镜" : "Labyrinth and Mirror of Protection");

        const autoShowRow = document.createElement("label");
        autoShowRow.style.display = "flex";
        autoShowRow.style.alignItems = "center";
        autoShowRow.style.gap = "6px";
        autoShowRow.style.cursor = "pointer";
        autoShowRow.style.flexWrap = "wrap";
        const autoShowInput = document.createElement("input");
        autoShowInput.type = "checkbox";
        autoShowInput.dataset.ictimeAutoShowTimePanel = "true";
        autoShowInput.checked = isAutoShowTimePanelEnabled();
        autoShowInput.addEventListener("change", () => setAutoShowTimePanelEnabled(autoShowInput.checked));
        const autoShowText = document.createElement("span");
        autoShowText.textContent = isZh ? "自动显示时间面板" : "Automatically show time panel";
        autoShowText.style.fontSize = "0.82rem";
        autoShowRow.append(autoShowInput, autoShowText);
        displayGroup.appendChild(autoShowRow);

        const gourmetPermanentRow = document.createElement("label");
        gourmetPermanentRow.style.display = "flex";
        gourmetPermanentRow.style.alignItems = "center";
        gourmetPermanentRow.style.gap = "6px";
        gourmetPermanentRow.style.cursor = "pointer";
        gourmetPermanentRow.style.flexWrap = "wrap";
        const gourmetPermanentInput = document.createElement("input");
        gourmetPermanentInput.type = "checkbox";
        gourmetPermanentInput.dataset.ictimeGourmetScrollPermanent = "true";
        gourmetPermanentInput.checked = isGourmetScrollPermanentEnabled();
        gourmetPermanentInput.addEventListener("change", () => setGourmetScrollPermanentEnabled(gourmetPermanentInput.checked));
        const gourmetPermanentText = document.createElement("span");
        gourmetPermanentText.textContent = isZh ? "美食卷轴常驻" : "Keep Gourmet Scroll active";
        gourmetPermanentText.style.fontSize = "0.82rem";
        gourmetPermanentRow.append(gourmetPermanentInput, gourmetPermanentText);
        bonusGroup.appendChild(gourmetPermanentRow);

        for (const [setting, labelText] of [
            ["radiantFabricThreadSource", isZh ? "专精之线按光辉袍服计算" : "Calculate Thread of Expertise time using Radiant Robe Top"],
            ["newGatheringRareScrollCoverage", isZh ? "稀有卷轴常驻：永恒神圣奶牛、远古奥秘树" : "Keep Rare Find Scroll active for Eternal Holy Cow and Ancient Arcane Tree"],
            ["newGatheringTaskCoverage", isZh ? "任务覆盖：永恒神圣奶牛、远古奥秘树" : "Apply task bonuses to Eternal Holy Cow and Ancient Arcane Tree"],
        ]) {
            const row = document.createElement("label");
            row.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;font-size:.82rem";
            const input = document.createElement("input");
            input.type = "checkbox";
            input.checked = state[setting];
            input.addEventListener("change", () => {
                state[setting] = input.checked;
                saveTimeCalculatorData();
                rerenderTimeCalculatorPanel();
                hideIctimeDetailPanel();
                refreshOpenTooltips();
                updateBattleLootTimePanels();
                renderAlchemyTransmuteInference();
            });
            row.append(input, labelText);
            const group = setting === "radiantFabricThreadSource" ? materialGroup : bonusGroup;
            group.appendChild(row);
        }

        const panelScaleRow = document.createElement("label");
        panelScaleRow.style.display = "flex";
        panelScaleRow.style.alignItems = "center";
        panelScaleRow.style.gap = "8px";
        panelScaleRow.style.flexWrap = "wrap";
        const panelScaleText = document.createElement("span");
        panelScaleText.textContent = isZh ? "面板缩放" : "Panel scale";
        panelScaleText.style.fontSize = "0.82rem";
        const panelScaleSelect = document.createElement("select");
        panelScaleSelect.dataset.ictimeDetailPanelScale = "true";
        panelScaleSelect.style.cssText = "min-width:92px;padding:4px 6px;border-radius:4px;border:1px solid rgba(255,255,255,.18);background:#1e2032;color:#fff";
        for (let percent = 50; percent <= 150; percent += 10) {
            const option = document.createElement("option");
            option.value = String(percent);
            option.textContent = `${percent}%`;
            panelScaleSelect.appendChild(option);
        }
        panelScaleSelect.value = String(getDetailPanelScalePercent());
        panelScaleSelect.addEventListener("change", () => setDetailPanelScalePercent(panelScaleSelect.value));
        panelScaleRow.append(panelScaleText, panelScaleSelect);
        displayGroup.appendChild(panelScaleRow);

        const mirrorSettings = getMirrorTimeSettings();
        const labyrinthInputs = document.createElement("div");
        labyrinthInputs.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,125px),1fr));gap:8px";
        const makeMirrorInput = (labelText, value, dataName, step) => {
            const label = document.createElement("label");
            label.style.cssText = "display:flex;flex-direction:column;gap:3px;font-size:.76rem;color:#bdc5d8";
            label.textContent = labelText;
            const input = document.createElement("input");
            input.type = "number";
            input.min = "0";
            input.step = step;
            input.value = String(value || 0);
            input.dataset[dataName] = "true";
            input.style.cssText = "min-width:0;width:100%;box-sizing:border-box;padding:4px 6px;border-radius:4px;border:1px solid rgba(255,255,255,.18);background:#1e2032;color:#fff";
            label.appendChild(input);
            return { label, input };
        };
        const hoursField = makeMirrorInput(isZh ? "迷宫总耗时（小时）" : "Labyrinth time (hours)", mirrorSettings.labyrinthHours, "ictimeMirrorLabyrinthHours", "0.01");
        const floorField = makeMirrorInput(isZh ? "到达层数（未通关）" : "Reached floor (not cleared)", mirrorSettings.labyrinthFloor, "ictimeMirrorLabyrinthFloor", "1");
        labyrinthInputs.append(hoursField.label, floorField.label);
        mirrorSection.appendChild(labyrinthInputs);
        hoursField.input.addEventListener("change", () => {
            setMirrorTimeSettings({ ...getMirrorTimeSettings(), labyrinthHours: hoursField.input.value });
        });
        floorField.input.addEventListener("change", () => {
            setMirrorTimeSettings({ ...getMirrorTimeSettings(), labyrinthFloor: floorField.input.value });
        });

        const essenceSourceConfigs = [
            {
                essenceHrid: "/items/brewing_essence",
                label: isZh ? "\u51b2\u6ce1\u7cbe\u534e\u5206\u89e3\u8336\u53f6" : "Brewing essence leaf",
            },
            {
                essenceHrid: "/items/tailoring_essence",
                label: isZh ? "\u88c1\u7f1d\u7cbe\u534e\u5206\u89e3\u76ae" : "Tailoring essence hide",
            },
        ];
        for (const config of essenceSourceConfigs) {
            const sourceRow = document.createElement("label");
            sourceRow.style.display = "flex";
            sourceRow.style.alignItems = "center";
            sourceRow.style.gap = "8px";
            sourceRow.style.flexWrap = "wrap";

            const sourceLabel = document.createElement("span");
            sourceLabel.textContent = config.label;
            sourceLabel.style.fontSize = "0.82rem";
            sourceLabel.style.minWidth = "120px";
            sourceRow.appendChild(sourceLabel);

            const sourceSelect = document.createElement("select");
            sourceSelect.dataset.ictimeTimeCalcEssenceSource = config.essenceHrid;
            sourceSelect.style.flex = "1";
            sourceSelect.style.minWidth = "min(100%, 140px)";
            sourceSelect.style.padding = "4px 6px";
            sourceSelect.style.borderRadius = "4px";
            sourceSelect.style.border = "1px solid rgba(255, 255, 255, 0.18)";
            sourceSelect.style.background = "#1e2032";
            sourceSelect.style.color = "#ffffff";

            const options = getTimeCalculatorEssenceSourceOptions(config.essenceHrid);
            const selectedSourceItemHrid = getConfiguredEssenceDecomposeSourceItemHrid(config.essenceHrid);
            const optionMap = new Map(options.map((option) => [option.itemHrid, option]));
            if (selectedSourceItemHrid && !optionMap.has(selectedSourceItemHrid)) {
                optionMap.set(selectedSourceItemHrid, {
                    itemHrid: selectedSourceItemHrid,
                    itemName: getLocalizedItemName(
                        selectedSourceItemHrid,
                        state.itemDetailMap?.[selectedSourceItemHrid]?.name || selectedSourceItemHrid
                    ),
                });
            }
            for (const option of Array.from(optionMap.values())) {
                const optionNode = document.createElement("option");
                optionNode.value = option.itemHrid;
                optionNode.textContent = option.itemName;
                sourceSelect.appendChild(optionNode);
            }
            sourceSelect.value = selectedSourceItemHrid;
            sourceSelect.addEventListener("change", () => {
                setTimeCalculatorEssenceSourceItemHrid(config.essenceHrid, sourceSelect.value);
            });
            sourceRow.appendChild(sourceSelect);
            materialGroup.appendChild(sourceRow);
        }

        const importButton = document.createElement("button");
        importButton.textContent = isZh ? "模拟器导入" : "Import Simulator";
        importButton.style.background = "#1770b3";
        importButton.style.color = "#ffffff";
        importButton.style.border = "none";
        importButton.style.borderRadius = "4px";
        importButton.style.padding = "4px 10px";
        importButton.style.cursor = "pointer";
        importButton.style.marginTop = "6px";
        importButton.textContent = isZh ? "\u6a21\u62df\u5668\u5bfc\u5165" : "Import Simulator";
        importButton.addEventListener("click", async () => {
            const ok = await importFromSimulatorSnapshot();
            alert(ok
                ? (isZh ? "\u6a21\u62df\u5668\u6570\u636e\u5bfc\u5165\u5b8c\u6210\u3002" : "Simulator data imported.")
                : (isZh ? "\u6a21\u62df\u5668\u5bfc\u5165\u5931\u8d25\uff0c\u8bf7\u786e\u8ba4\u6a21\u62df\u5668\u5df2\u8fd0\u884c\u3001\u5df2\u6709\u6a21\u62df\u7ed3\u679c\uff0c\u4e14\u89d2\u8272\u4e00\u81f4\u3002" : "Simulator import failed. Confirm the simulator is running, has results, and uses the same character."));
        });
        addSection.appendChild(importButton);

        const addControls = document.createElement("div");
        addControls.style.marginTop = "6px";
        addSection.appendChild(addControls);

        addControls.appendChild(createTimeCalculatorSearchControl(
            getTimeCalculatorItemOptions(),
            isZh ? "搜索宝箱或钥匙碎片..." : "Search chests or combat drops...",
            isZh ? "加入" : "Add",
            (itemHrid) => {
                if (state.timeCalculatorEntries.some((entry) => entry.itemHrid === itemHrid)) {
                    return;
                }
                state.timeCalculatorEntries.push({
                    id: `chest-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    itemHrid,
                    collapsed: false,
                    dungeonTier: getTimeCalculatorEntryType(itemHrid) === "refinement_chest" ? 1 : 0,
                    partyCount: 5,
                    runMinutes: 0,
                    quantityPer24h: 0,
                    foods: [],
                    drinks: [],
                });
                saveTimeCalculatorData();
                rerenderTimeCalculatorPanel();
            },
            {
                getDraftValue: () => state.timeCalculatorDrafts?.addItemQuery || "",
                setDraftValue: (value) => {
                    if (!state.timeCalculatorDrafts) {
                        state.timeCalculatorDrafts = { addItemQuery: "", consumableQueryByEntryId: {} };
                    }
                    state.timeCalculatorDrafts.addItemQuery = String(value || "");
                },
            }
        ));

        const addSearchInput = addControls.querySelector("input");
        if (addSearchInput) {
            addSearchInput.placeholder = isZh ? "\u641c\u7d22\u5b9d\u7bb1\u6216\u6218\u6597\u6389\u843d..." : "Search chests or combat drops...";
        }
        const addSearchButton = addControls.querySelector("button");
        if (addSearchButton) {
            addSearchButton.textContent = isZh ? "\u52a0\u5165" : "Add";
        }

        const entriesHost = document.createElement("div");
        entriesHost.className = "ictime-timecalc-entries";
        entriesHost.style.display = "flex";
        entriesHost.style.flexDirection = "column";
        container.appendChild(entriesHost);
        for (const entry of state.timeCalculatorEntries) {
            if (isTimeCalculatorSupportedItem(entry.itemHrid)) {
                entriesHost.appendChild(createTimeCalculatorEntryCard(entry));
            }
        }
        enableTimeCalculatorPointerSort(entriesHost);
    }

    function ensureTimeCalculatorUI() {
        if (state.isShutDown || !state.itemDetailMap) {
            return;
        }
        const { tabsContainer, tabPanelsContainer } = getTimeCalculatorPanelRoots();
        if (!tabsContainer || !tabPanelsContainer) {
            return;
        }
        syncTimeCalculatorPanelHiddenState(tabPanelsContainer);

        if (!state.timeCalculatorTabButton || !state.timeCalculatorTabButton.isConnected) {
            const oldTabButtons = tabsContainer.querySelectorAll("button");
            if (oldTabButtons.length < 2) {
                return;
            }
            const tabButton = oldTabButtons[1].cloneNode(true);
            if (tabButton.children[0]) {
                tabButton.children[0].textContent = isZh ? "时间计算" : "Time Calc";
            } else {
                tabButton.textContent = isZh ? "时间计算" : "Time Calc";
            }
            if (tabButton.children[0]) {
                tabButton.children[0].textContent = isZh ? "\u65f6\u95f4\u8ba1\u7b97" : "Time Calc";
            } else {
                tabButton.textContent = isZh ? "\u65f6\u95f4\u8ba1\u7b97" : "Time Calc";
            }
            tabButton.dataset.ictimeTimeCalc = "button";
            oldTabButtons[0].parentElement.appendChild(tabButton);
            state.timeCalculatorTabButton = tabButton;
        }

        if (!state.timeCalculatorTabPanel || !state.timeCalculatorTabPanel.isConnected) {
            const oldTabPanels = Array.from(tabPanelsContainer.children).filter((panelNode) =>
                Array.from(panelNode.classList).some((name) => name.startsWith("TabPanel_tabPanel__")));
            if (oldTabPanels.length < 2) {
                return;
            }
            const tabPanel = oldTabPanels[1].cloneNode(false);
            tabPanel.dataset.ictimeTimeCalc = "panel";
            tabPanel.classList.add("TabPanel_hidden__26UM3");
            tabPanel.hidden = true;
            oldTabPanels[0].parentElement.appendChild(tabPanel);
            state.timeCalculatorTabPanel = tabPanel;

            const panel = document.createElement("div");
            panel.className = "ictime-timecalc-container";
            panel.style.padding = "6px";
            panel.style.color = "#ffffff";
            panel.addEventListener("focusout", () => {
                setTimeout(() => {
                    flushPendingTimeCalculatorRefresh();
                }, 0);
            }, true);
            tabPanel.appendChild(panel);
            state.timeCalculatorContainer = panel;

            const tabList = state.timeCalculatorTabButton.parentElement;
            const getSourceTabs = () => Array.from(tabList.children).filter((button) => button !== state.timeCalculatorTabButton);
            const getSourcePanels = () => Array.from(tabPanelsContainer.children).filter((panelNode) => panelNode !== state.timeCalculatorTabPanel);
            tabList.addEventListener("click", (event) => {
                const button = event.target instanceof Element ? event.target.closest("button") : null;
                if (!button || button.parentElement !== tabList || button === state.timeCalculatorTabButton || !state.timeCalculatorTabPanel) {
                    return;
                }
                const sourceButtons = getSourceTabs();
                const sourcePanels = getSourcePanels();
                const index = sourceButtons.indexOf(button);
                if (index < 0) {
                    return;
                }
                state.timeCalculatorTabPanel.hidden = true;
                state.timeCalculatorTabPanel.classList.add("TabPanel_hidden__26UM3");
                state.timeCalculatorTabButton.classList.remove("Mui-selected");
                state.timeCalculatorTabButton.setAttribute("aria-selected", "false");
                state.timeCalculatorTabButton.tabIndex = -1;
                sourceButtons.forEach((sourceButton, sourceIndex) => {
                    const selected = sourceIndex === index;
                    sourceButton.classList.toggle("Mui-selected", selected);
                    sourceButton.setAttribute("aria-selected", String(selected));
                    sourceButton.tabIndex = selected ? 0 : -1;
                });
                sourcePanels.forEach((panelNode, panelIndex) => {
                    const selected = panelIndex === index;
                    panelNode.classList.toggle("TabPanel_hidden__26UM3", !selected);
                    panelNode.hidden = !selected;
                    if (selected && panelNode.style.display === "none") {
                        panelNode.style.removeProperty("display");
                    }
                });
                requestAnimationFrame(() => syncTimeCalculatorPanelHiddenState(tabPanelsContainer));
            }, true);
            state.timeCalculatorTabButton.addEventListener("click", () => {
                const sourceButtons = getSourceTabs();
                const sourcePanels = getSourcePanels();
                sourceButtons.forEach((button) => {
                    button.classList.remove("Mui-selected");
                    button.setAttribute("aria-selected", "false");
                    button.tabIndex = -1;
                });
                sourcePanels.forEach((panelNode) => {
                    panelNode.hidden = true;
                    panelNode.classList.add("TabPanel_hidden__26UM3");
                });
                state.timeCalculatorTabButton.classList.add("Mui-selected");
                state.timeCalculatorTabButton.setAttribute("aria-selected", "true");
                state.timeCalculatorTabButton.tabIndex = 0;
                state.timeCalculatorTabPanel.classList.remove("TabPanel_hidden__26UM3");
                state.timeCalculatorTabPanel.hidden = false;
                // Other injected tabs may have hidden this panel with an inline style.
                if (state.timeCalculatorTabPanel.style.display === "none") {
                    state.timeCalculatorTabPanel.style.removeProperty("display");
                }
                syncTimeCalculatorPanelHiddenState(tabPanelsContainer);
            }, true);
        }

        renderTimeCalculatorPanel();
    }

    function queueTimeCalculatorRefresh() {
        if (state.isShutDown) {
            return;
        }
        if (shouldDeferTimeCalculatorRefresh()) {
            state.timeCalculatorRefreshPending = true;
            return;
        }
        if (state.timeCalculatorRefreshQueued) {
            return;
        }
        state.timeCalculatorRefreshQueued = true;
        requestAnimationFrame(() => {
            state.timeCalculatorRefreshQueued = false;
            if (shouldDeferTimeCalculatorRefresh()) {
                state.timeCalculatorRefreshPending = true;
                return;
            }
            state.timeCalculatorRefreshPending = false;
            ensureTimeCalculatorUI();
        });
    }

    function getConsumableValueDetail(itemHrid, itemSeconds) {
        const itemDetail = state.itemDetailMap?.[itemHrid];
        const consumable = itemDetail?.consumableDetail;
        if (!consumable) {
            return null;
        }
        const hp = Math.max(0, Number(consumable.hitpointRestore || 0));
        const mp = Math.max(0, Number(consumable.manapointRestore || 0));
        if (!hp && !mp) {
            return null;
        }
        const divisorSeconds = Number(itemSeconds || 0);
        if (!Number.isFinite(divisorSeconds) || divisorSeconds <= 0) {
            return null;
        }

        const buildValueParts = (seconds) => {
            if (!Number.isFinite(seconds) || seconds <= 0) {
                return [];
            }
            const parts = [];
            if (hp > 0) {
                parts.push(isZh ? `回血性价比${formatNumber(hp / seconds)}` : `hp/value ${formatNumber(hp / seconds)}`);
            }
            if (mp > 0) {
                parts.push(isZh ? `回蓝性价比${formatNumber(mp / seconds)}` : `mp/value ${formatNumber(mp / seconds)}`);
            }
            return parts;
        };

        const baseParts = buildValueParts(divisorSeconds);
        if (!baseParts.length) {
            return null;
        }

        const savings = getConsumableAttachedRareTimeSavings(itemHrid);
        let adjustedText = "";
        const adjustedSeconds = divisorSeconds - Number(savings.totalSeconds || 0);
        if (Number.isFinite(adjustedSeconds) && adjustedSeconds > 0 && Number(savings.totalSeconds || 0) > 0) {
            const adjustedParts = buildValueParts(adjustedSeconds);
            if (adjustedParts.length) {
                adjustedText = isZh
                    ? `扣附带油线时间后：${adjustedParts.join(" | ")}`
                    : `After oil/thread deduction: ${adjustedParts.join(" | ")}`;
            }
        }

        return {
            baseText: baseParts.join(" | "),
            adjustedText,
            hp,
            mp,
            baseSeconds: divisorSeconds,
            adjustedSeconds: Number.isFinite(adjustedSeconds) && adjustedSeconds > 0 ? adjustedSeconds : 0,
            baseHpPerSecond: hp > 0 ? hp / divisorSeconds : 0,
            baseMpPerSecond: mp > 0 ? mp / divisorSeconds : 0,
            adjustedHpPerSecond: hp > 0 && adjustedSeconds > 0 ? hp / adjustedSeconds : 0,
            adjustedMpPerSecond: mp > 0 && adjustedSeconds > 0 ? mp / adjustedSeconds : 0,
            attachedRareSavingsSeconds: Number(savings.totalSeconds || 0),
            attachedRareSavings: savings.breakdown || [],
        };
    }

    function getConsumableValueDetailNormalized(itemHrid, itemSeconds) {
        const itemDetail = state.itemDetailMap?.[itemHrid];
        const consumable = itemDetail?.consumableDetail;
        if (!consumable) {
            return null;
        }
        const hp = Math.max(0, Number(consumable.hitpointRestore || 0));
        const mp = Math.max(0, Number(consumable.manapointRestore || 0));
        if (!hp && !mp) {
            return null;
        }
        const divisorSeconds = Number(itemSeconds || 0);
        if (!Number.isFinite(divisorSeconds) || divisorSeconds <= 0) {
            return null;
        }

        const buildValueParts = (seconds) => {
            if (!Number.isFinite(seconds) || seconds <= 0) {
                return [];
            }
            const parts = [];
            if (hp > 0) {
                parts.push(isZh ? `\u56de\u8840\u6027\u4ef7\u6bd4${formatNumber(hp / seconds)}` : `hp/value ${formatNumber(hp / seconds)}`);
            }
            if (mp > 0) {
                parts.push(isZh ? `\u56de\u84dd\u6027\u4ef7\u6bd4${formatNumber(mp / seconds)}` : `mp/value ${formatNumber(mp / seconds)}`);
            }
            return parts;
        };

        const baseParts = buildValueParts(divisorSeconds);
        if (!baseParts.length) {
            return null;
        }

        const savings = getConsumableAttachedRareTimeSavings(itemHrid);
        let adjustedText = "";
        const adjustedSeconds = divisorSeconds - Number(savings.totalSeconds || 0);
        if (Number.isFinite(adjustedSeconds) && adjustedSeconds > 0 && Number(savings.totalSeconds || 0) > 0) {
            const adjustedParts = buildValueParts(adjustedSeconds);
            if (adjustedParts.length) {
                adjustedText = isZh
                    ? `\u6263\u9644\u5e26\u6cb9\u7ebf\u65f6\u95f4\u540e\uff1a${adjustedParts.join(" | ")}`
                    : `After oil/thread deduction: ${adjustedParts.join(" | ")}`;
            }
        }

        return {
            baseText: baseParts.join(" | "),
            adjustedText,
            hp,
            mp,
            baseSeconds: divisorSeconds,
            adjustedSeconds: Number.isFinite(adjustedSeconds) && adjustedSeconds > 0 ? adjustedSeconds : 0,
            baseHpPerSecond: hp > 0 ? hp / divisorSeconds : 0,
            baseMpPerSecond: mp > 0 ? mp / divisorSeconds : 0,
            adjustedHpPerSecond: hp > 0 && adjustedSeconds > 0 ? hp / adjustedSeconds : 0,
            adjustedMpPerSecond: mp > 0 && adjustedSeconds > 0 ? mp / adjustedSeconds : 0,
            attachedRareSavingsSeconds: Number(savings.totalSeconds || 0),
            attachedRareSavings: savings.breakdown || [],
        };
    }

    function normalizeScrollDurationSeconds(value) {
        const numericValue = Number(value || 0);
        if (!Number.isFinite(numericValue) || numericValue <= 0) {
            return 0;
        }
        if (numericValue >= 1e10) {
            return numericValue / 1e9;
        }
        if (numericValue >= 1e6) {
            return numericValue / 1000;
        }
        return numericValue;
    }

    function tryExtractDurationSecondsFromText(text) {
        const rawText = String(text || "").trim();
        if (!rawText) {
            return 0;
        }
        let match = rawText.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours|\u5c0f\u65f6)/i);
        if (match) {
            return Number(match[1]) * 3600;
        }
        match = rawText.match(/(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes|\u5206\u949f)/i);
        if (match) {
            return Number(match[1]) * 60;
        }
        return 0;
    }

    function isSkillingScrollItem(itemDetailOrHrid) {
        const itemDetail = itemDetailOrHrid && typeof itemDetailOrHrid === "object"
            ? itemDetailOrHrid
            : state.itemDetailMap?.[itemDetailOrHrid];
        const hrid = String(itemDetail?.hrid || itemDetailOrHrid || "");
        if (!hrid) {
            return false;
        }
        return hrid.includes("_scroll") ||
            hrid.startsWith("/items/seal_of_") ||
            itemDetail?.categoryHrid === "/item_categories/scroll" ||
            Boolean(itemDetail?.scrollDetail?.personalBuffTypeHrid);
    }

    function getSkillingScrollValueConfig(itemDetailOrHrid) {
        const itemDetail = itemDetailOrHrid && typeof itemDetailOrHrid === "object"
            ? itemDetailOrHrid
            : state.itemDetailMap?.[itemDetailOrHrid];
        const hrid = String(itemDetail?.hrid || itemDetailOrHrid || "");
        if (!hrid) {
            return null;
        }
        const config = SKILLING_SCROLL_VALUE_CONFIGS[hrid];
        return config ? { ...config, itemHrid: hrid } : null;
    }

    function getSkillingScrollDurationSeconds(itemDetail) {
        if (!itemDetail) {
            return 0;
        }
        if (!itemDetail?.consumableDetail) {
            return isSkillingScrollItem(itemDetail) ? SKILLING_SCROLL_DEFAULT_DURATION_SECONDS : 0;
        }
        const consumable = itemDetail.consumableDetail;
        const durationCandidates = [
            consumable.duration,
            consumable.durationSeconds,
            consumable.effectDuration,
            consumable.effectDurationSeconds,
            consumable.buffDuration,
            consumable.buffDurationSeconds,
            consumable.activeDuration,
            consumable.activeDurationSeconds,
        ];
        for (const buff of consumable.buffs || []) {
            durationCandidates.push(
                buff?.duration,
                buff?.durationSeconds,
                buff?.effectDuration,
                buff?.effectDurationSeconds,
                buff?.buffDuration,
                buff?.buffDurationSeconds
            );
        }
        for (const candidate of durationCandidates) {
            const seconds = normalizeScrollDurationSeconds(candidate);
            if (seconds > 0) {
                return seconds;
            }
        }

        const textCandidates = [
            itemDetail.name,
            itemDetail.itemName,
            itemDetail.description,
            itemDetail.itemDescription,
            itemDetail.consumableDetail?.description,
        ];
        for (const candidate of textCandidates) {
            const seconds = tryExtractDurationSecondsFromText(candidate);
            if (seconds > 0) {
                return seconds;
            }
        }

        const cooldownSeconds = normalizeScrollDurationSeconds(consumable.cooldownDuration);
        if (cooldownSeconds > 0) {
            return cooldownSeconds;
        }
        return isSkillingScrollItem(itemDetail) ? SKILLING_SCROLL_DEFAULT_DURATION_SECONDS : 0;
    }

    function isSkillingScrollBuffRelevantToHolyMilk(buffTypeHrid) {
        if (!buffTypeHrid || typeof buffTypeHrid !== "string") {
            return false;
        }
        return buffTypeHrid === "/buff_types/gathering" ||
            buffTypeHrid === "/buff_types/efficiency" ||
            buffTypeHrid === "/buff_types/action_speed" ||
            buffTypeHrid === "/buff_types/action_level" ||
            buffTypeHrid === "/buff_types/milking_level";
    }

    function getSkillingScrollBuffs(itemDetail) {
        if (!isSkillingScrollItem(itemDetail)) {
            return [];
        }
        const config = getSkillingScrollValueConfig(itemDetail);
        if (config?.buff?.typeHrid) {
            return [{
                ...config.buff,
                flatBoost: Number(config.buff.flatBoost || 0),
            }];
        }
        if (Array.isArray(itemDetail?.consumableDetail?.buffs) && itemDetail.consumableDetail.buffs.length) {
            return itemDetail.consumableDetail.buffs
                .filter((buff) => isSkillingScrollBuffRelevantToHolyMilk(buff?.typeHrid))
                .map((buff) => ({
                    ...buff,
                    flatBoost: Number(buff?.flatBoost || 0),
                }));
        }
        return [];
    }

    function withTemporaryActionBuffs(actionTypeHrid, extraBuffs, computeFn) {
        if (!Array.isArray(extraBuffs) || !extraBuffs.length || typeof computeFn !== "function") {
            return computeFn();
        }
        if (!state.communityActionTypeBuffsDict) {
            state.communityActionTypeBuffsDict = {};
        }
        const originalBuffs = Array.isArray(state.communityActionTypeBuffsDict[actionTypeHrid])
            ? state.communityActionTypeBuffsDict[actionTypeHrid]
            : [];
        const previousBuffKey = state.temporaryActionBuffKey;
        // Unique buff IDs are labels. The calculations consume type and numeric amount.
        state.temporaryActionBuffKey = JSON.stringify([
            previousBuffKey, actionTypeHrid, extraBuffs.map((buff) => [buff.typeHrid, getBuffAmount(buff)]),
        ]);
        state.communityActionTypeBuffsDict[actionTypeHrid] = [
            ...originalBuffs,
            ...extraBuffs.map((buff) => ({ ...buff })),
        ];
        try {
            return useIsolatedCalculationCaches(computeFn, { isolateRequests: true });
        } finally {
            state.temporaryActionBuffKey = previousBuffKey;
            if (originalBuffs.length > 0) {
                state.communityActionTypeBuffsDict[actionTypeHrid] = originalBuffs;
            } else {
                delete state.communityActionTypeBuffsDict[actionTypeHrid];
            }
        }
    }

    function buildSkillingScrollSavingsResult(config, durationSeconds, baseRate, buffedRate) {
        const baseSecondsPerItem = calculateItemSeconds(config.baseItemHrid);
        if (!Number.isFinite(baseSecondsPerItem) || baseSecondsPerItem <= 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
            return null;
        }
        const baseItemName = ATTACHED_RARE_TARGET_ITEM_HRID_SET.has(config.baseItemHrid)
            ? getAttachedRareLabel(config.baseItemHrid)
            : getLocalizedItemName(
                config.baseItemHrid,
                state.itemDetailMap?.[config.baseItemHrid]?.name || config.baseItemHrid
            );
        const extraItemCount = Math.max(0, durationSeconds * (Math.max(0, Number(buffedRate || 0)) - Math.max(0, Number(baseRate || 0))));
        const savedSeconds = Math.max(0, extraItemCount * baseSecondsPerItem);
        return {
            itemHrid: config.itemHrid,
            durationSeconds,
            baseItemHrid: config.baseItemHrid,
            baseItemName,
            baseSecondsPerItem,
            buffedSecondsPerItem: Number(buffedRate || 0) > 0 ? (1 / Number(buffedRate || 0)) : 0,
            extraItemCount,
            savedSeconds,
        };
    }

    function getRateBasedSkillingScrollTimeSavings(config, durationSeconds, extraBuffs) {
        const sourceAction = findActionForItem(config.baseItemHrid);
        if (config.itemHrid === "/items/seal_of_gourmet") {
            if (!sourceAction) return null;
            const getOutputRate = () => {
                const summary = getActionSummary(sourceAction);
                const outputCount = getEffectiveOutputCountPerAction(sourceAction, config.baseItemHrid, summary);
                return summary?.seconds > 0 && outputCount > 0 ? outputCount / summary.seconds : 0;
            };
            loadTimeCalculatorData();
            const previousPermanent = state.gourmetScrollPermanent;
            state.gourmetScrollPermanent = false;
            try {
                return useIsolatedCalculationCaches(() => {
                    const baseRate = getOutputRate();
                    const buffedRate = withTemporaryActionBuffs(config.baseActionTypeHrid, extraBuffs, getOutputRate);
                    if (!(baseRate > 0) || !(buffedRate > 0)) return null;
                    const result = buildSkillingScrollSavingsResult(config, durationSeconds, baseRate, buffedRate);
                    if (!result) return null;
                    return {
                        ...result,
                        comparisonMode: "gourmet_extra_output",
                        baseOutputCount: durationSeconds * baseRate,
                        buffedOutputCount: durationSeconds * buffedRate,
                        outputSavings: [{
                            itemHrid: result.baseItemHrid,
                            itemName: result.baseItemName,
                            extraItemCount: result.extraItemCount,
                            secondsPerItem: result.baseSecondsPerItem,
                            savedSeconds: result.savedSeconds,
                        }],
                    };
                }, { isolateRequests: previousPermanent });
            } finally {
                state.gourmetScrollPermanent = previousPermanent;
            }
        }
        const baseSecondsPerItem = calculateItemSeconds(config.baseItemHrid);
        if (!Number.isFinite(baseSecondsPerItem) || baseSecondsPerItem <= 0) return null;
        const getRates = () => {
            if (!sourceAction) return null;
            const summary = getActionSummary(sourceAction);
            if (!(summary?.seconds > 0)) return null;
            const sourceCount = getEffectiveOutputCountPerAction(sourceAction, config.baseItemHrid, summary);
            return {
                sourceRate: Math.max(0, Number(sourceCount || 0)) / summary.seconds,
            };
        };
        const baseRates = getRates();
        const buffedRates = withTemporaryActionBuffs(config.baseActionTypeHrid, extraBuffs, getRates);
        if (!baseRates || !buffedRates) return null;
        const targetOutputCount = durationSeconds * baseRates.sourceRate;
        const buffedSeconds = buffedRates.sourceRate > 0 ? targetOutputCount / buffedRates.sourceRate : 0;
        const savedSeconds = durationSeconds - buffedSeconds;
        return savedSeconds > 0 ? {
            itemHrid: config.itemHrid,
            durationSeconds,
            baseItemHrid: config.baseItemHrid,
            baseItemName: getLocalizedItemName(config.baseItemHrid, state.itemDetailMap?.[config.baseItemHrid]?.name || config.baseItemHrid),
            baseSecondsPerItem,
            buffedSecondsPerItem: buffedRates.sourceRate > 0 ? 1 / buffedRates.sourceRate : 0,
            extraItemCount: 0,
            savedSeconds,
            comparisonMode: "equal_output",
            targetOutputCount,
            baseActionCount: 0,
            buffedActionCount: 0,
            baseTotalSeconds: durationSeconds,
            buffedTotalSeconds: buffedSeconds,
            baseCosts: { inputs: [] },
            buffedCosts: { inputs: [] },
            outputSavings: [],
        } : null;
    }

    function getProcessingScrollTimeSavings(config, durationSeconds, extraBuffs) {
        const sourceAction = state.actionDetailMap?.[config.sourceActionHrid];
        if (!sourceAction) {
            return null;
        }
        const baseSecondsPerProcessedItem = calculateItemSeconds(config.baseItemHrid);
        const baseSecondsPerSourceItem = calculateItemSeconds(config.sourceItemHrid);
        if (!Number.isFinite(baseSecondsPerProcessedItem) || baseSecondsPerProcessedItem <= 0) {
            return null;
        }
        if (!Number.isFinite(baseSecondsPerSourceItem) || baseSecondsPerSourceItem <= 0) {
            return null;
        }
        const getRates = () => {
            const summary = getActionSummary(sourceAction);
            if (!Number.isFinite(summary?.seconds) || summary.seconds <= 0) {
                return null;
            }
            const processedCount = getEffectiveOutputCountPerAction(sourceAction, config.baseItemHrid, summary);
            const sourceCount = getEffectiveOutputCountPerAction(sourceAction, config.sourceItemHrid, summary);
            return {
                processedRate: Number.isFinite(processedCount) && processedCount > 0 ? processedCount / summary.seconds : 0,
                sourceRate: Number.isFinite(sourceCount) && sourceCount > 0 ? sourceCount / summary.seconds : 0,
            };
        };
        const baseRates = getRates();
        const buffedRates = withTemporaryActionBuffs(config.baseActionTypeHrid, extraBuffs, getRates);
        if (!baseRates || !buffedRates) {
            return null;
        }

        const extraProcessedRate = Math.max(0, Number(buffedRates.processedRate || 0) - Number(baseRates.processedRate || 0));
        const lostSourceRate = Math.max(0, Number(baseRates.sourceRate || 0) - Number(buffedRates.sourceRate || 0));
        const savedSeconds = Math.max(
            0,
            durationSeconds * (
                extraProcessedRate * baseSecondsPerProcessedItem -
                lostSourceRate * baseSecondsPerSourceItem
            )
        );
        const baseItemName = getLocalizedItemName(
            config.baseItemHrid,
            state.itemDetailMap?.[config.baseItemHrid]?.name || config.baseItemHrid
        );
        return {
            itemHrid: config.itemHrid,
            durationSeconds,
            baseItemHrid: config.baseItemHrid,
            baseItemName,
            baseSecondsPerItem: baseSecondsPerProcessedItem,
            buffedSecondsPerItem: 0,
            extraItemCount: savedSeconds / baseSecondsPerProcessedItem,
            savedSeconds,
            outputSavings: [{
                itemHrid: config.sourceItemHrid,
                itemName: getLocalizedItemName(config.sourceItemHrid, state.itemDetailMap?.[config.sourceItemHrid]?.name || config.sourceItemHrid),
                extraItemCount: -durationSeconds * lostSourceRate,
                secondsPerItem: baseSecondsPerSourceItem,
                savedSeconds: -durationSeconds * lostSourceRate * baseSecondsPerSourceItem,
            }, {
                itemHrid: config.baseItemHrid,
                itemName: baseItemName,
                extraItemCount: durationSeconds * extraProcessedRate,
                secondsPerItem: baseSecondsPerProcessedItem,
                savedSeconds: durationSeconds * extraProcessedRate * baseSecondsPerProcessedItem,
            }].filter((entry) => Math.abs(entry.extraItemCount) > 1e-12),
        };
    }

    function getRareFindActionScrollSavings(action, durationSeconds, boost, targetItemHrid) {
        if (!(durationSeconds > 0) || !(boost > 0)) return null;
        if (COVERED_GATHERING_ACTION_HRIDS.has(action.hrid)) {
            loadTimeCalculatorData();
            if (state.newGatheringRareScrollCoverage) return null;
        }
        const bonusTarget = SPECIAL_GATHERING_BYPRODUCTS[targetItemHrid] ? targetItemHrid : "";
        const drops = (action.rareDropTable || []).filter((drop) =>
            drop.itemHrid === bonusTarget || CRATE_MIRROR_SOURCE_HRIDS.has(drop.itemHrid) || METEORITE_CACHE_HRIDS.has(drop.itemHrid));
        if (!drops.length) return null;
        const summary = getActionSummary(action);
        const opportunities = durationSeconds / summary.seconds * (1 + Math.max(0, summary.efficiencyFraction));
        const baseMultiplier = Math.max(0, 1 + summary.rareFindFraction);
        const extraByItem = new Map();
        for (const drop of drops) {
            const extraRate = clamp01(drop.dropRate * (baseMultiplier + boost)) - clamp01(drop.dropRate * baseMultiplier);
            const extra = getExpectedDropCount({ ...drop, dropRate: extraRate }) * opportunities;
            extraByItem.set(drop.itemHrid, (extraByItem.get(drop.itemHrid) || 0) + extra);
        }
        const outputSavings = [];
        let savedSeconds = 0;
        for (const [itemHrid, extraItemCount] of extraByItem) {
            if (!(extraItemCount > 0)) continue;
            const secondsPerItem = calculateItemSeconds(itemHrid);
            if (!(secondsPerItem > 0) || !Number.isFinite(secondsPerItem)) continue;
            const outputSavedSeconds = extraItemCount * secondsPerItem;
            savedSeconds += outputSavedSeconds;
            outputSavings.push({ itemHrid, extraItemCount, secondsPerItem, savedSeconds: outputSavedSeconds });
        }
        return savedSeconds > 0 ? { scrollItemHrid: "/items/seal_of_rare_find", durationSeconds, outputSavings, savedSeconds } : null;
    }

    function getRareFindScrollTimeSavings(durationSeconds, extraBuffs) {
        const action = state.actionDetailMap?.["/actions/milking/eternal_holy_cow"];
        if (!action) return null;
        const sourceHrid = "/items/eternal_milk";
        const boost = sumBuffsByType(extraBuffs, "/buff_types/rare_find");
        loadTimeCalculatorData();
        const previousCoverage = state.newGatheringRareScrollCoverage;
        try {
            // The scroll's own tooltip values one use against the unbuffed baseline.
            state.newGatheringRareScrollCoverage = false;
            const result = useIsolatedCalculationCaches(() =>
                getRareFindActionScrollSavings(action, durationSeconds, boost, sourceHrid));
            return result ? { durationSeconds, routes: [{ ...result, category: "gathering", sourceHrid }] } : null;
        } finally {
            state.newGatheringRareScrollCoverage = previousCoverage;
        }
    }

    function getSkillingScrollTimeSavings(itemHrid) {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(`scroll:${itemHrid}`, () => getSkillingScrollTimeSavings(itemHrid));
        }
        if (!itemHrid) {
            return null;
        }
        if (state.skillingScrollTimeSavingsCache.has(itemHrid)) {
            return state.skillingScrollTimeSavingsCache.get(itemHrid);
        }
        const itemDetail = state.itemDetailMap?.[itemHrid];
        const config = getSkillingScrollValueConfig(itemDetail || itemHrid);
        const extraBuffs = getSkillingScrollBuffs(itemDetail);
        if (!isSkillingScrollItem(itemDetail) || !config || !extraBuffs.length) {
            state.skillingScrollTimeSavingsCache.set(itemHrid, null);
            return null;
        }

        const durationSeconds = getSkillingScrollDurationSeconds(itemDetail);
        if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
            state.skillingScrollTimeSavingsCache.set(itemHrid, null);
            return null;
        }
        let result = null;
        if (config.mode === "processing") {
            result = getProcessingScrollTimeSavings(config, durationSeconds, extraBuffs);
        } else if (config.mode === "rare_find") {
            result = getRareFindScrollTimeSavings(durationSeconds, extraBuffs);
        } else {
            result = getRateBasedSkillingScrollTimeSavings(config, durationSeconds, extraBuffs);
        }
        state.skillingScrollTimeSavingsCache.set(itemHrid, result);
        return result;
    }

    function getScrollDurationSecondsByHrid(scrollItemHrid) {
        const itemDetail = state.itemDetailMap?.[scrollItemHrid];
        return getSkillingScrollDurationSeconds(itemDetail || { hrid: scrollItemHrid });
    }

    function formatScrollValueMinutes(savedSeconds) {
        const minutes = Math.max(0, Number(savedSeconds || 0)) / 60;
        return `${minutes.toFixed(1)}${isZh ? "分" : " min"}`;
    }

    function getScrollShortName(scrollItemHrid) {
        const names = {
            "/items/seal_of_gathering": isZh ? "\u91c7\u96c6" : "Gathering",
            "/items/seal_of_efficiency": isZh ? "\u6548\u7387" : "Efficiency",
            "/items/seal_of_action_speed": isZh ? "\u884c\u52a8\u901f\u5ea6" : "Action speed",
            "/items/seal_of_gourmet": isZh ? "\u7f8e\u98df" : "Gourmet",
            "/items/seal_of_processing": isZh ? "\u52a0\u5de5" : "Processing",
            "/items/seal_of_rare_find": isZh ? "稀有卷轴" : "Rare Find Scroll",
        };
        return names[scrollItemHrid] || getLocalizedItemName(scrollItemHrid, state.itemDetailMap?.[scrollItemHrid]?.name || scrollItemHrid);
    }

    function isBasicProcessedItem(itemHrid) {
        return BASIC_PROCESSED_ITEM_HRIDS.has(itemHrid);
    }

    function getGenericRateScrollValueForItem(itemHrid, action, scrollItemHrid) {
        const config = SKILLING_SCROLL_VALUE_CONFIGS[scrollItemHrid];
        if (!config?.buff?.typeHrid || !action) {
            return null;
        }
        const durationSeconds = getScrollDurationSecondsByHrid(scrollItemHrid);
        if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
            return null;
        }
        const buff = {
            ...config.buff,
            uniqueHrid: `${config.buff.uniqueHrid || scrollItemHrid}_${itemHrid}`,
            flatBoost: Number(config.buff.flatBoost || 0),
        };
        const isProduction = isProductionAction(action);
        if (isProduction) {
            const getProductionState = () => {
                const summary = getActionSummary(action);
                const outputCount = getEffectiveOutputCountPerAction(action, itemHrid, summary);
                if (!(summary?.seconds > 0) || !(outputCount > 0)) return null;
                const costs = getPerActionCostBreakdown(itemHrid, action, summary);
                return {
                    summary,
                    outputCount,
                    totalSecondsPerAction: Number(summary.seconds || 0) + Number(costs.inputSecondsTotal || 0) + Number(costs.teaSecondsTotal || 0),
                    costs,
                };
            };
            const baseState = getProductionState();
            const buffedState = withTemporaryActionBuffs(action.type, [buff], getProductionState);
            if (!baseState || !buffedState) return null;
            const isGourmetScroll = scrollItemHrid === "/items/seal_of_gourmet";
            if (isGourmetScroll) {
                const baseOutputCount = durationSeconds / baseState.summary.seconds * baseState.outputCount;
                const buffedOutputCount = durationSeconds / buffedState.summary.seconds * buffedState.outputCount;
                const extraItemCount = Math.max(0, buffedOutputCount - baseOutputCount);
                const secondsPerItem = calculateItemSeconds(itemHrid);
                const savedSeconds = Number.isFinite(secondsPerItem) && secondsPerItem > 0
                    ? extraItemCount * secondsPerItem
                    : 0;
                return savedSeconds > 0 ? {
                    scrollItemHrid,
                    savedSeconds,
                    durationSeconds,
                    comparisonMode: "gourmet_extra_output",
                    baseOutputCount,
                    buffedOutputCount,
                    extraItemCount,
                    secondsPerItem,
                    outputSavings: [{
                        itemHrid,
                        itemName: getLocalizedItemName(itemHrid, state.itemDetailMap?.[itemHrid]?.name || itemHrid),
                        extraItemCount,
                        secondsPerItem,
                        savedSeconds,
                    }],
                } : null;
            }
            const targetOutputCount = durationSeconds / baseState.summary.seconds * baseState.outputCount;
            const baseActionCount = targetOutputCount / baseState.outputCount;
            const buffedActionCount = targetOutputCount / buffedState.outputCount;
            const baseTotalSeconds = baseActionCount * baseState.summary.seconds;
            const buffedTotalSeconds = buffedActionCount * buffedState.summary.seconds;
            const savedSeconds = baseTotalSeconds - buffedTotalSeconds;
            if (!(savedSeconds > 0)) return null;
            const getScaledCosts = (productionState, actionCount) => ({
                actionSeconds: actionCount * productionState.summary.seconds,
                inputSeconds: actionCount * productionState.costs.inputSecondsTotal,
                teaSeconds: actionCount * productionState.costs.teaSecondsTotal,
                inputs: productionState.costs.inputs.map((entry) => ({
                    itemHrid: entry.itemHrid,
                    itemName: getLocalizedItemName(entry.itemHrid, state.itemDetailMap?.[entry.itemHrid]?.name || entry.itemHrid),
                    count: actionCount * entry.count,
                    seconds: actionCount * entry.totalSeconds,
                })),
            });
            return {
                scrollItemHrid,
                savedSeconds,
                durationSeconds,
                comparisonMode: "equal_output",
                targetOutputCount,
                baseActionCount,
                buffedActionCount,
                baseTotalSeconds,
                buffedTotalSeconds,
                baseCosts: getScaledCosts(baseState, baseActionCount),
                buffedCosts: getScaledCosts(buffedState, buffedActionCount),
                outputSavings: [],
            };
        }
        const usesEqualOutputComparison = scrollItemHrid === "/items/seal_of_gathering" ||
            scrollItemHrid === "/items/seal_of_efficiency" ||
            scrollItemHrid === "/items/seal_of_action_speed";
        if (usesEqualOutputComparison) {
            const getGatheringState = () => {
                const summary = getActionSummary(action);
                const outputCount = getEffectiveOutputCountPerAction(action, itemHrid, summary);
                return summary?.seconds > 0 && outputCount > 0 ? { summary, outputCount } : null;
            };
            const baseState = getGatheringState();
            const buffedState = withTemporaryActionBuffs(action.type, [buff], getGatheringState);
            if (!baseState || !buffedState) return null;
            const targetOutputCount = durationSeconds / baseState.summary.seconds * baseState.outputCount;
            const baseActionCount = targetOutputCount / baseState.outputCount;
            const buffedActionCount = targetOutputCount / buffedState.outputCount;
            const baseTotalSeconds = baseActionCount * baseState.summary.seconds;
            const buffedTotalSeconds = buffedActionCount * buffedState.summary.seconds;
            const savedSeconds = baseTotalSeconds - buffedTotalSeconds;
            return savedSeconds > 0 ? {
                scrollItemHrid,
                savedSeconds,
                durationSeconds,
                comparisonMode: "equal_output",
                targetOutputCount,
                baseActionCount,
                buffedActionCount,
                baseTotalSeconds,
                buffedTotalSeconds,
                baseCosts: { inputs: [] },
                buffedCosts: { inputs: [] },
                outputSavings: [],
            } : null;
        }
        const outputItemHrids = new Set([itemHrid]);
        if (PROCESSABLE_ITEM_MAP.has(itemHrid)) outputItemHrids.add(PROCESSABLE_ITEM_MAP.get(itemHrid));
        const getRates = () => {
            const summary = getActionSummary(action);
            if (!(summary?.seconds > 0)) return null;
            return Array.from(outputItemHrids).map((outputItemHrid) => ({
                itemHrid: outputItemHrid,
                rate: Math.max(0, Number(getEffectiveOutputCountPerAction(action, outputItemHrid, summary) || 0)) / summary.seconds,
            }));
        };
        const baseRates = getRates();
        const buffedRates = withTemporaryActionBuffs(action.type, [buff], getRates);
        if (!baseRates || !buffedRates) return null;
        const outputSavings = [];
        let savedSeconds = 0;
        for (const baseEntry of baseRates) {
            const buffedEntry = buffedRates.find((entry) => entry.itemHrid === baseEntry.itemHrid);
            const secondsPerItem = calculateItemSeconds(baseEntry.itemHrid);
            if (!Number.isFinite(secondsPerItem) || secondsPerItem <= 0) continue;
            const extraItemCount = durationSeconds * (Number(buffedEntry?.rate || 0) - baseEntry.rate);
            const outputSavedSeconds = extraItemCount * secondsPerItem;
            savedSeconds += outputSavedSeconds;
            if (Math.abs(extraItemCount) > 1e-12) outputSavings.push({
                itemHrid: baseEntry.itemHrid,
                itemName: getLocalizedItemName(baseEntry.itemHrid, state.itemDetailMap?.[baseEntry.itemHrid]?.name || baseEntry.itemHrid),
                extraItemCount,
                secondsPerItem,
                savedSeconds: outputSavedSeconds,
            });
        }
        return savedSeconds > 0 ? { scrollItemHrid, savedSeconds, outputSavings, durationSeconds } : null;
    }

    function getProcessingScrollValueForSourceItem(itemHrid, action) {
        const processedItemHrid = PROCESSABLE_ITEM_MAP.get(itemHrid);
        if (!processedItemHrid || !action || !GATHERING_ACTION_TYPE_HRIDS.has(action.type)) {
            return null;
        }
        const scrollItemHrid = "/items/seal_of_processing";
        const config = SKILLING_SCROLL_VALUE_CONFIGS[scrollItemHrid];
        if (!config?.buff?.typeHrid) {
            return null;
        }
        const durationSeconds = getScrollDurationSecondsByHrid(scrollItemHrid);
        const savings = getProcessingScrollTimeSavings({
            ...config,
            itemHrid: scrollItemHrid,
            baseItemHrid: processedItemHrid,
            sourceItemHrid: itemHrid,
            sourceActionHrid: action.hrid,
            baseActionTypeHrid: action.type,
        }, durationSeconds, [{
            ...config.buff,
            uniqueHrid: `${config.buff.uniqueHrid || scrollItemHrid}_${itemHrid}`,
            flatBoost: Number(config.buff.flatBoost || 0),
        }]);
        return savings?.savedSeconds > 0 ? {
            scrollItemHrid,
            savedSeconds: savings.savedSeconds,
            outputSavings: savings.outputSavings || [],
            durationSeconds,
        } : null;
    }

    function getItemScrollValueEntries(itemHrid) {
        if (!state.calculationScopeDepth) {
            return runCalculationRequest(`item-scrolls:${itemHrid}`, () => getItemScrollValueEntries(itemHrid));
        }
        if (!itemHrid || isSkillingScrollItem(itemHrid)) {
            return [];
        }
        const action = findActionForItem(itemHrid);
        if (!action || !SUPPORTED_ACTION_TYPES.has(action.type)) {
            return [];
        }
        const scrollItemHrids = [];
        if (GATHERING_ACTION_TYPE_HRIDS.has(action.type)) {
            scrollItemHrids.push("/items/seal_of_gathering", "/items/seal_of_efficiency", "/items/seal_of_action_speed");
        } else if (PROCESSING_ACTION_TYPE_HRIDS.has(action.type)) {
            if (isBasicProcessedItem(itemHrid)) scrollItemHrids.push("/items/seal_of_efficiency", "/items/seal_of_action_speed");
        } else if (GOURMET_ACTION_TYPE_HRIDS.has(action.type)) {
            scrollItemHrids.push("/items/seal_of_gourmet", "/items/seal_of_efficiency", "/items/seal_of_action_speed");
        } else {
            return [];
        }
        const entries = [];
        for (const scrollItemHrid of scrollItemHrids) {
            const entry = getGenericRateScrollValueForItem(itemHrid, action, scrollItemHrid);
            if (entry) {
                entries.push(entry);
            }
        }
        const processingEntry = getProcessingScrollValueForSourceItem(itemHrid, action);
        if (processingEntry) {
            entries.push(processingEntry);
        }
        const rareScrollHrid = "/items/seal_of_rare_find";
        const rareEntry = getRareFindActionScrollSavings(action, getScrollDurationSecondsByHrid(rareScrollHrid),
            SKILLING_SCROLL_VALUE_CONFIGS[rareScrollHrid].buff.flatBoost, itemHrid);
        if (rareEntry) entries.push(rareEntry);
        return entries;
    }

    function shouldShowScrollValueEntry(entry) {
        return Boolean(entry) && !(state.gourmetScrollPermanent === true && entry.scrollItemHrid === "/items/seal_of_gourmet");
    }

    function getVisibleItemScrollValueEntries(itemHrid) {
        return getItemScrollValueEntries(itemHrid).filter(shouldShowScrollValueEntry);
    }

    function getItemScrollValueTooltipText(itemHrid) {
        if (!isItemScrollValueEnabled()) {
            return "";
        }
        const entries = getVisibleItemScrollValueEntries(itemHrid);
        if (!entries.length) {
            return "";
        }
        if (entries.length === 1) {
            const entry = entries[0];
            return isZh
                ? `${getScrollShortName(entry.scrollItemHrid)}\u5377\u8f74\u4ef7\u503c\uff1a${formatScrollValueMinutes(entry.savedSeconds)}`
                : `${getScrollShortName(entry.scrollItemHrid)} scroll value: ${formatScrollValueMinutes(entry.savedSeconds)}`;
        }
        const parts = entries.map((entry) => `${getScrollShortName(entry.scrollItemHrid)} ${formatScrollValueMinutes(entry.savedSeconds)}`);
        return isZh
            ? `\u5377\u8f74\u4ef7\u503c\uff1a${parts.join("\uff0c")}`
            : `Scroll value: ${parts.join(", ")}`;
    }

    function getSkillingScrollTooltipText(itemHrid) {
        const savings = getSkillingScrollTimeSavings(itemHrid);
        if (!savings) {
            return "";
        }
        if (savings.routes) {
            return savings.routes.map((route) => {
                const name = route.sourceHrid ? getSafePanelItemName(route.sourceHrid) : route.actionName;
                return `${name} · ${formatAutoDuration(route.savedSeconds)}`;
            }).join("\n");
        }
        const prefix = isZh ? `\u4ee5${savings.baseItemName}\u4e3a\u57fa\u51c6` : `Based on ${savings.baseItemName}`;
        const durationText = formatAutoDuration(savings.durationSeconds);
        const savedText = formatAutoDuration(savings.savedSeconds);
        const extraItemText = formatNumber(savings.extraItemCount);
        const line1 = isZh
            ? `${prefix}\uff1a${durationText}\u5377\u8f74\u7701\u65f6${savedText}`
            : `${prefix}: save ${savedText} over ${durationText}`;
        const line2 = isZh
            ? `\u7b49\u6548\u591a\u4ea7${extraItemText}\u4e2a${savings.baseItemName}`
            : `Equivalent extra ${extraItemText} ${savings.baseItemName}`;
        return `${line1}\n${line2}`;
    }

    function getGuildCreditExchangeTooltipLines(itemHrid, itemSeconds) {
        if (isGuildCreditDisabled()) {
            return [];
        }
        const itemDetail = state.itemDetailMap?.[itemHrid];
        const conversions = itemDetail?.guildCreditConversions;
        const baseSeconds = Number(itemSeconds || 0);
        if (!Array.isArray(conversions) || conversions.length === 0 || !Number.isFinite(baseSeconds) || baseSeconds <= 0) {
            return [];
        }

        const lines = [];
        for (const conversion of conversions) {
            const itemCount = Number(conversion?.itemCount || 0);
            const creditCount = Number(conversion?.creditCount || 0);
            const creditItemHrid = conversion?.creditItemHrid;
            if (!creditItemHrid || !Number.isFinite(itemCount) || !Number.isFinite(creditCount) || itemCount <= 0 || creditCount <= 0) {
                continue;
            }
            const secondsPerCredit = baseSeconds * itemCount / creditCount;
            if (!Number.isFinite(secondsPerCredit) || secondsPerCredit <= 0) {
                continue;
            }
            const creditName = getGuildCreditDisplayName(creditItemHrid);
            lines.push(isZh
                ? `1${creditName}\u8017\u65f6\uff1a${formatGuildCreditDuration(secondsPerCredit)}`
                : `Time per 1 ${creditName}: ${formatGuildCreditDuration(secondsPerCredit)}`);
        }
        return lines;
    }

    function getGuildCreditDisplayName(creditItemHrid) {
        const zhNames = {
            "/items/green_guild_credit": "\u7eff\u8272\u4fe1\u7528\u70b9",
            "/items/brown_guild_credit": "\u68d5\u8272\u4fe1\u7528\u70b9",
            "/items/white_guild_credit": "\u767d\u8272\u4fe1\u7528\u70b9",
            "/items/blue_guild_credit": "\u84dd\u8272\u4fe1\u7528\u70b9",
            "/items/purple_guild_credit": "\u7d2b\u8272\u4fe1\u7528\u70b9",
            "/items/red_guild_credit": "\u7ea2\u8272\u4fe1\u7528\u70b9",
            "/items/silver_guild_credit": "\u94f6\u8272\u4fe1\u7528\u70b9",
            "/items/gold_guild_credit": "\u91d1\u8272\u4fe1\u7528\u70b9",
        };
        if (isZh && zhNames[creditItemHrid]) {
            return zhNames[creditItemHrid];
        }
        const fallback = state.itemDetailMap?.[creditItemHrid]?.name || creditItemHrid;
        const localized = getLocalizedItemName(creditItemHrid, fallback);
        if (localized && localized.length <= 32) {
            return localized;
        }
        return fallback;
    }

    function getGuildCreditExchangeTooltipText(itemHrid, itemSeconds) {
        return getGuildCreditExchangeTooltipLines(itemHrid, itemSeconds).join("\n");
    }

    function getGuildCreditConversion(itemHrid, creditItemHrid) {
        const conversions = state.itemDetailMap?.[itemHrid]?.guildCreditConversions;
        if (!Array.isArray(conversions)) {
            return null;
        }
        return conversions.find((conversion) => conversion?.creditItemHrid === creditItemHrid) || null;
    }

    function getGuildCreditSecondsFromSourceItem(sourceItemHrid, creditItemHrid) {
        const conversion = getGuildCreditConversion(sourceItemHrid, creditItemHrid);
        if (!conversion) {
            return null;
        }
        const itemCount = Number(conversion.itemCount || 0);
        const creditCount = Number(conversion.creditCount || 0);
        if (!Number.isFinite(itemCount) || !Number.isFinite(creditCount) || itemCount <= 0 || creditCount <= 0) {
            return null;
        }
        const sourceSeconds = calculateItemSeconds(sourceItemHrid);
        if (!Number.isFinite(sourceSeconds) || sourceSeconds == null || sourceSeconds < 0) {
            return null;
        }
        return sourceSeconds * itemCount / creditCount;
    }

    function getGuildTokenTooltipLines() {
        const lines = [];
        for (const entry of GUILD_TOKEN_REFERENCE_CREDIT_SOURCES) {
            const tokenConversion = getGuildCreditConversion(GUILD_TOKEN_ITEM_HRID, entry.creditItemHrid);
            if (!tokenConversion) {
                continue;
            }
            const tokenItemCount = Number(tokenConversion.itemCount || 0);
            const tokenCreditCount = Number(tokenConversion.creditCount || 0);
            if (!Number.isFinite(tokenItemCount) || !Number.isFinite(tokenCreditCount) || tokenItemCount <= 0 || tokenCreditCount <= 0) {
                continue;
            }
            const secondsPerCredit = getGuildCreditSecondsFromSourceItem(entry.sourceItemHrid, entry.creditItemHrid);
            if (!Number.isFinite(secondsPerCredit) || secondsPerCredit == null || secondsPerCredit < 0) {
                continue;
            }
            const secondsPerToken = secondsPerCredit * tokenCreditCount / tokenItemCount;
            if (!Number.isFinite(secondsPerToken) || secondsPerToken < 0) {
                continue;
            }
            lines.push(isZh
                ? `1\u4ee3\u5e01\uff08${entry.labelZh}\uff09\u62b5\u6263\u65f6\u95f4\uff1a${formatGuildCreditDuration(secondsPerToken)}`
                : `1 token (${entry.labelEn}) offset time: ${formatGuildCreditDuration(secondsPerToken)}`);
        }
        return lines;
    }

    function getGuildTokenBreakdownEntries() {
        const entries = [];
        for (const entry of GUILD_TOKEN_REFERENCE_CREDIT_SOURCES) {
            const tokenConversion = getGuildCreditConversion(GUILD_TOKEN_ITEM_HRID, entry.creditItemHrid);
            if (!tokenConversion) continue;
            const tokenItemCount = Number(tokenConversion.itemCount || 0);
            const tokenCreditCount = Number(tokenConversion.creditCount || 0);
            const secondsPerCredit = getGuildCreditSecondsFromSourceItem(entry.sourceItemHrid, entry.creditItemHrid);
            if (!(tokenItemCount > 0) || !(tokenCreditCount > 0) || !(secondsPerCredit >= 0)) continue;
            const secondsPerToken = secondsPerCredit * tokenCreditCount / tokenItemCount;
            if (!Number.isFinite(secondsPerToken) || secondsPerToken < 0) continue;
            entries.push({ ...entry, tokenItemCount, tokenCreditCount, secondsPerCredit, secondsPerToken });
        }
        return entries;
    }

    function formatGuildCreditDuration(seconds) {
        const safeSeconds = Number(seconds || 0);
        if (Number.isFinite(safeSeconds) && safeSeconds > 0 && safeSeconds < 0.01) {
            return "<0.01 s";
        }
        return formatAutoDuration(safeSeconds);
    }

    function isGuildCreditItemHrid(itemHrid) {
        return GUILD_CREDIT_ITEM_HRIDS.has(itemHrid);
    }

    function getTooltipRenderData(itemHrid, enhancementLevel = 0) {
        if (!itemHrid) {
            return null;
        }
        const cacheKey = `${itemHrid}#${Math.max(0, Number(enhancementLevel || 0))}`;
        if (state.itemTooltipDataCache.has(cacheKey)) {
            return state.itemTooltipDataCache.get(cacheKey);
        }
        if (!state.calculationScopeDepth) {
            const revision = state.calculationRevision;
            const data = runCalculationRequest(null, () => getTooltipRenderData(itemHrid, enhancementLevel));
            if (revision === state.calculationRevision) state.itemTooltipDataCache.set(cacheKey, data);
            return data;
        }
        if (MIRROR_TIME_SOURCE_ITEM_HRIDS.has(itemHrid)) {
            const info = getLabyrinthRefinementTimeInfo();
            const seconds = itemHrid === "/items/labyrinth_refinement_chest" ? info?.refinementChestSeconds
                : info?.shardSeconds;
            if (Number.isFinite(seconds) && seconds > 0) {
                const sourceText = isZh ? `迷宫 ${formatAutoDuration(info.labyrinthSeconds)} · 到达第${info.labyrinthFloor}层未通关（累计第6–${info.completedFloor}层） · ${formatNumber(info.refinementChestCount)}精炼箱 · ${formatNumber(info.refinementShardCount)}精炼碎片` : `Labyrinth ${formatAutoDuration(info.labyrinthSeconds)} · cumulative floors 6-${info.completedFloor}`;
                const data = {
                    itemHrid,
                    seconds,
                    detailText: sourceText,
                    loadoutText: sourceText,
                    attachedRareText: "",
                    consumableText: "",
                    consumableAdjustedText: "",
                    scrollText: "",
                    extraText: "",
                    guildCreditText: "",
                    isEssence: false,
                    structuredBreakdown: {
                        kind: "labyrinth_source",
                        itemType: itemHrid === "/items/labyrinth_refinement_chest" ? "chest" : "shard",
                        unitSeconds: seconds,
                        rawLabyrinthSeconds: Number(info.rawLabyrinthSeconds || info.labyrinthSeconds || 0),
                        consumableSeconds: Number(info.labyrinthConsumableSeconds || 0),
                        consumables: info.labyrinthConsumables || [],
                        labyrinthSeconds: Number(info.labyrinthSeconds || 0),
                        reachedFloor: Number(info.labyrinthFloor || 0),
                        completedFloor: Number(info.completedFloor || 0),
                        floorRows: info.refinementChestByFloor || [],
                        chestCount: Number(info.refinementChestCount || 0),
                        chestSeconds: Number(info.refinementChestSeconds || 0),
                        shardsPerChest: 1.875,
                        shardCount: Number(info.refinementShardCount || 0),
                        shardSeconds: Number(info.shardSeconds || 0),
                    },
                };
                state.itemTooltipDataCache.set(cacheKey, data);
                return data;
            }
        }
        if (enhancementLevel > 0) {
            const recommendation = getEnhancingRecommendationForItem(itemHrid, enhancementLevel);
            if (!recommendation) {
                const failureReason = state.itemFailureReasonCache.get(itemHrid) || (isZh ? "强化信息无法计算" : "Enhancing data unavailable");
                const data = {
                    itemHrid,
                    enhancementLevel,
                    unavailable: true,
                    failureReason,
                    isEnhancedEquipment: true,
                };
                state.itemTooltipDataCache.set(cacheKey, data);
                return data;
            }
            const protectText = recommendation.mirrorMerge
                ? (isZh ? `贤者之镜合成 × ${recommendation.mirrorMerge.mirrorCount}` : `Philosopher's Mirror × ${recommendation.mirrorMerge.mirrorCount}`)
                : recommendation.recommendProtectAt > 0
                ? `${isZh ? "推荐保护等级" : "Recommended protect"}：${recommendation.recommendProtectAt}${isZh ? "级" : ""}`
                : `${isZh ? "推荐保护等级" : "Recommended protect"}：${isZh ? "无需" : "None"}`;
            const totalText = `${isZh ? "总时间消耗" : "Total time"}：${formatAutoDuration(recommendation.totalSeconds || 0)}`;
            const enhancingSeconds = Math.max(
                0,
                Number(recommendation.totalSeconds || 0) - Number(recommendation.baseItemSeconds || 0)
            );
            const enhancingTimeText = `${isZh ? "强化时间消耗" : "Enhancing time"}：${formatAutoDuration(enhancingSeconds)}`;
            const essenceInfo = getEnhancedEquipmentEssenceInfo(itemHrid, enhancementLevel, recommendation);
            const decompositionCatalystInfo = getEnhancedEquipmentEssenceInfo(
                itemHrid,
                enhancementLevel,
                recommendation,
                "/items/catalyst_of_decomposition"
            );
            const primeCatalystInfo = getEnhancedEquipmentEssenceInfo(
                itemHrid,
                enhancementLevel,
                recommendation,
                "/items/prime_catalyst"
            );
            const essenceText = Number.isFinite(essenceInfo?.secondsPerEssence) && essenceInfo.secondsPerEssence > 0
                ? `${isZh ? "强化精华时间" : "Enhancing essence time"}：${formatAutoDuration(essenceInfo.secondsPerEssence)}`
                : "";
            const extraParts = [];
            if (false && Number.isFinite(essenceInfo?.essenceOutputCount) && essenceInfo.essenceOutputCount > 0) {
                extraParts.push(
                    `${isZh ? "分解精华数量" : "Essence count"}：${formatNumber(essenceInfo.essenceOutputCount)}`
                );
            }
            if (false && Number.isFinite(decompositionCatalystInfo?.secondsPerEssence) && decompositionCatalystInfo.secondsPerEssence > 0) {
                extraParts.push(
                    `${isZh ? "分解催化剂强化精华时间" : "Decomp catalyst essence time"}：${formatAutoDuration(decompositionCatalystInfo.secondsPerEssence)}`
                );
            }
            if (false && Number.isFinite(primeCatalystInfo?.secondsPerEssence) && primeCatalystInfo.secondsPerEssence > 0) {
                extraParts.push(
                    `${isZh ? "至高催化剂强化精华时间" : "Prime catalyst essence time"}：${formatAutoDuration(primeCatalystInfo.secondsPerEssence)}`
                );
            }
            const guildCreditLines = getGuildCreditExchangeTooltipLines(itemHrid, recommendation.totalSeconds || 0);
            extraParts.push(...guildCreditLines);
            const data = {
                itemHrid,
                enhancementLevel,
                isEnhancedEquipment: true,
                seconds: recommendation.totalSeconds || 0,
                enhancingSeconds,
                detailText: protectText,
                attachedRareText: "",
                loadoutText: `${totalText}\n${enhancingTimeText}`,
                consumableText: "",
                consumableAdjustedText: "",
                scrollText: "",
                extraText: extraParts.join("\n"),
                guildCreditText: guildCreditLines.join("\n"),
                isEssence: false,
                structuredBreakdown: {
                    kind: "enhancing",
                    unitSeconds: recommendation.totalSeconds || 0,
                    itemHrid,
                    targetLevel: enhancementLevel,
                    mirrorMerge: recommendation.mirrorMerge,
                    recommendProtectAt: Number(recommendation.recommendProtectAt || 0),
                    protectionItemHrid: recommendation.recommendMaterialHrid || "",
                    attempts: Number(recommendation.attempts || 0),
                    protects: Number(recommendation.protects || 0),
                    attemptSeconds: Number(recommendation.attemptSeconds || 0),
                    perAttemptSeconds: Number(recommendation.perAttemptSeconds || 0),
                    baseItemSeconds: Number(recommendation.baseItemSeconds || 0),
                    actionTotalSeconds: Number(recommendation.attemptSeconds || 0) * Number(recommendation.attempts || 0),
                    materialTotalSeconds: Number(recommendation.enhancementMaterialSecondsPerAttempt || 0) * Number(recommendation.attempts || 0),
                    teaTotalSeconds: Number(recommendation.teaSecondsPerAttempt || 0) * Number(recommendation.attempts || 0),
                    protectionTotalSeconds: Number(recommendation.protectionSecondsPerItem || 0) * Number(recommendation.protects || 0),
                    enhancingSeconds,
                    materials: (recommendation.enhancementMaterialCounts || []).map((entry) => ({
                        itemHrid: entry.itemHrid,
                        countPerAttempt: Number(entry.countPerAttempt || 0),
                        totalCount: Number(entry.countPerAttempt || 0) * Number(recommendation.attempts || 0),
                        secondsPerItem: Number(entry.secondsPerItem || 0),
                        canConvertTime: Boolean(entry.canConvertTime),
                    })),
                },
            };
            state.itemTooltipDataCache.set(cacheKey, data);
            return data;
        }
        const fixedAttachedRareTooltipPlan = getFixedAttachedRareTooltipPlan(itemHrid);
        if (fixedAttachedRareTooltipPlan) {
            const consumableDetail = getConsumableValueDetailNormalized(itemHrid, fixedAttachedRareTooltipPlan.totalSeconds);
            const guildCreditText = getGuildCreditExchangeTooltipText(itemHrid, fixedAttachedRareTooltipPlan.totalSeconds);
            const structuredBreakdown = getStructuredSpecialBreakdown(itemHrid, true);
            const data = {
                itemHrid,
                seconds: fixedAttachedRareTooltipPlan.totalSeconds,
                detailText: getItemCalculationDetail(itemHrid),
                attachedRareText: "",
                loadoutText: getItemLoadoutDetail(itemHrid),
                consumableText: consumableDetail?.baseText || "",
                consumableAdjustedText: consumableDetail?.adjustedText || "",
                consumableBreakdown: consumableDetail,
                scrollText: "",
                extraText: guildCreditText,
                guildCreditText,
                isEssence: false,
                structuredBreakdown,
            };
            state.itemTooltipDataCache.set(cacheKey, data);
            return data;
        }
        const skillingScrollText = getSkillingScrollTooltipText(itemHrid);
        const itemScrollValueText = getItemScrollValueTooltipText(itemHrid);
        if (itemHrid === "/items/coin" && isCoinTimeEnabled()) {
            const coinTimeInfo = getCoinificationTimeInfo();
            const coinFailureReason = state.itemFailureReasonCache.get("/items/coin") || "";
            const coinTimeText = coinTimeInfo
                ? (isZh
                    ? `1M\u91d1\u5e01\u8017\u65f6\uff1a${formatAutoDuration(coinTimeInfo.secondsPerMillion)}`
                    : `1M coins time: ${formatAutoDuration(coinTimeInfo.secondsPerMillion)}`)
                : (isZh
                    ? `\u91d1\u5e01\u65f6\u95f4\u4e0d\u53ef\u7528${coinFailureReason ? `\uff1a${coinFailureReason}` : ""}`
                    : `Coin time unavailable${coinFailureReason ? `: ${coinFailureReason}` : ""}`);
            console.debug("[ICTime] coin tooltip", {
                version: window.__ICTIME_VERSION__,
                coinTimeText,
                coinTimeInfo,
                failureReason: coinFailureReason,
                enabled: isCoinTimeEnabled(),
            });
            const data = {
                itemHrid,
                seconds: 0,
                isCoinTime: true,
                detailText: coinTimeText,
                attachedRareText: "",
                loadoutText: "",
                consumableText: "",
                consumableAdjustedText: "",
                scrollText: "",
                itemScrollValueText: "",
                extraText: coinTimeText,
                guildCreditText: "",
                isEssence: false,
                coinificationBreakdown: coinTimeInfo ? {
                    sourceItemHrid: coinTimeInfo.sourceItemHrid,
                    successChance: Number(coinTimeInfo.successChance || 0),
                    efficiencyMultiplier: Number(coinTimeInfo.efficiencyMultiplier || 1),
                    outputCount: Number(coinTimeInfo.outputCount || 0),
                    expectedCoinCount: Number(coinTimeInfo.expectedCoinCount || 0),
                    sourceSeconds: Number(coinTimeInfo.sourceItemSeconds || 0),
                    actionSeconds: Number(coinTimeInfo.actionSeconds || 0),
                    teaSecondsTotal: Number(coinTimeInfo.teaSecondsTotal || 0),
                    totalSeconds: Number(coinTimeInfo.totalSeconds || 0),
                    secondsPerMillion: Number(coinTimeInfo.secondsPerMillion || 0),
                } : null,
            };
            state.itemTooltipDataCache.set(cacheKey, data);
            return data;
        }
        if (itemHrid === GUILD_TOKEN_ITEM_HRID) {
            const guildTokenText = getGuildTokenTooltipLines().join("\n");
            const guildTokenBreakdown = getGuildTokenBreakdownEntries();
            if (guildTokenText || guildTokenBreakdown.length) {
                const data = {
                    itemHrid,
                    seconds: 0,
                    isGuildToken: true,
                    detailText: guildTokenText,
                    attachedRareText: "",
                    loadoutText: "",
                    consumableText: "",
                    consumableAdjustedText: "",
                    scrollText: "",
                    itemScrollValueText: "",
                    extraText: guildTokenText,
                    guildCreditText: "",
                    isEssence: false,
                    guildTokenBreakdown,
                };
                state.itemTooltipDataCache.set(cacheKey, data);
                return data;
            }
        }
        const seconds = calculateItemSeconds(itemHrid);
        const zeroTimeDungeonMaterial = seconds === 0 && getDungeonTimeCatalog().materials.has(itemHrid) &&
            !ZERO_TIME_COMBAT_ESSENCE_HRIDS.has(itemHrid) ? getStructuredDungeonMaterialBreakdown(itemHrid) : null;
        const zeroTimeTransmute = seconds === 0 && !zeroTimeDungeonMaterial && !findActionForItem(itemHrid)
            ? getCombatMaterialTransmuteTimePlan(itemHrid) : null;
        if (zeroTimeTransmute?.unitSeconds === 0) {
            const data = { itemHrid, seconds, structuredBreakdown: zeroTimeTransmute };
            state.itemTooltipDataCache.set(cacheKey, data);
            return data;
        }
        if (!zeroTimeDungeonMaterial && (!Number.isFinite(seconds) || seconds <= 0)) {
            let data = null;
            if (skillingScrollText) {
                const skillingScrollBreakdown = getSkillingScrollTimeSavings(itemHrid);
                data = {
                    itemHrid,
                    isSkillingScroll: true,
                    detailText: "",
                    attachedRareText: "",
                    loadoutText: "",
                    consumableText: "",
                    consumableAdjustedText: "",
                    scrollText: skillingScrollText,
                    itemScrollValueText,
                    isEssence: false,
                    skillingScrollBreakdown,
                };
            } else {
                const failureReason = state.itemFailureReasonCache.get(itemHrid) || "";
                data = failureReason ? {
                    itemHrid,
                    unavailable: true,
                    failureReason,
                } : null;
            }
            state.itemTooltipDataCache.set(cacheKey, data);
            return data;
        }
        const consumableDetail = getConsumableValueDetailNormalized(itemHrid, seconds);
        const guildCreditText = getGuildCreditExchangeTooltipText(itemHrid, seconds);
        const structuredBreakdown = zeroTimeDungeonMaterial || getStructuredTooltipBreakdown(itemHrid);
        const data = {
            itemHrid,
            seconds,
            detailText: getItemCalculationDetail(itemHrid, structuredBreakdown?.kind === "action" ? structuredBreakdown : null),
            attachedRareText: getAttachedRareTooltipLines(itemHrid).join("\n"),
            loadoutText: getItemLoadoutDetail(itemHrid),
            consumableText: consumableDetail?.baseText || "",
            consumableAdjustedText: consumableDetail?.adjustedText || "",
            consumableBreakdown: consumableDetail,
            scrollText: [skillingScrollText, itemScrollValueText].filter(Boolean).join("\n"),
            itemScrollValueText,
            extraText: guildCreditText,
            lifeEquipmentPaybackText: getLifeEquipmentPaybackText(itemHrid),
            structuredBreakdown,
            guildCreditText,
            isSkillingScroll: Boolean(skillingScrollText),
            isEssence: Boolean(itemHrid === ENHANCING_ESSENCE_HRID || getEssenceDecomposePlan(itemHrid)),
        };
        state.itemTooltipDataCache.set(cacheKey, data);
        return data;
    }

    function ensureTooltipLabel(contentContainer, className, fontSize) {
        let label = contentContainer.querySelector(`.${className}`);
        if (!label) {
            label = document.createElement("div");
            label.className = className;
            label.dataset.ictimeOwner = instanceId;
            label.style.color = "#000000";
            label.style.fontSize = fontSize;
            label.style.lineHeight = "1.2";
            label.style.marginTop = "2px";
            contentContainer.appendChild(label);
        }
        label.dataset.ictimeOwner = instanceId;
        return label;
    }

    function hideIctimeDetailPanel() {
        if (state.detailVisibilityFrame) {
            cancelAnimationFrame(state.detailVisibilityFrame);
            state.detailVisibilityFrame = 0;
        }
        state.detailPanelRequestId += 1;
        state.detailPanel?.remove();
        state.detailPanel = null;
        state.activeDetailTooltip = null;
        state.activeBattleLootItemHrid = "";
    }

    function getVisibleIctimeTooltipRect(tooltip) {
        if (!tooltip?.isConnected) return null;
        const rect = tooltip.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const style = getComputedStyle(tooltip);
        const opacity = Number.parseFloat(style.opacity);
        if (style.visibility === "hidden" || (Number.isFinite(opacity) && opacity <= 0.01)) return null;
        return rect;
    }

    function isIctimeTooltipVisible(tooltip) {
        return Boolean(getVisibleIctimeTooltipRect(tooltip));
    }

    function closeStaleAutoDetailPanel() {
        if (!isAutoShowTimePanelEnabled() || state.detailShortcutHeld || !state.detailPanel) return;
        if (!isIctimeTooltipVisible(state.activeDetailTooltip)) hideIctimeDetailPanel();
    }

    function queueIctimeDetailVisibilityCheck() {
        if (state.detailVisibilityFrame || !state.detailPanel || state.detailShortcutHeld || !isAutoShowTimePanelEnabled()) return;
        state.detailVisibilityFrame = requestAnimationFrame(() => {
            state.detailVisibilityFrame = 0;
            closeStaleAutoDetailPanel();
        });
    }

    function positionIctimeDetailPanel(panel, tooltip) {
        if (!panel?.isConnected) return false;
        const rect = getVisibleIctimeTooltipRect(tooltip);
        if (!rect || rect.left <= 1 && rect.top <= 1) return false;
        const gap = 10;
        const columnCount = Math.max(1, Number(panel.dataset.ictimeColumnCount || (panel.dataset.ictimeWide === "true" ? 2 : 1)) || 1);
        const desiredWidth = columnCount >= 3 ? 1170 : columnCount === 2 ? 780 : 390;
        const width = Math.min(desiredWidth, Math.max(390, window.innerWidth - 24));
        const scale = getDetailPanelScalePercent() / 100;
        panel.style.width = `${width}px`;
        panel.style.transform = `scale(${scale})`;
        panel.style.transformOrigin = "top left";
        const measuredHeight = Math.min((panel.scrollHeight || 360) * scale, window.innerHeight - 24);
        const visualWidth = width * scale;
        const left = rect.right + gap + visualWidth <= window.innerWidth - 12
            ? rect.right + gap
            : Math.max(12, rect.left - visualWidth - gap);
        const top = Math.max(12, Math.min(rect.top, window.innerHeight - measuredHeight - 12));
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
        return true;
    }

    function appendIctimeDetailSection(panel, title, text, accent = "#8aa4ff") {
        if (!text) return;
        const section = document.createElement("section");
        section.style.padding = "10px 12px";
        section.style.borderTop = "1px solid rgba(151, 165, 210, 0.16)";
        const heading = document.createElement("div");
        heading.textContent = title;
        heading.style.marginBottom = "5px";
        heading.style.color = accent;
        heading.style.fontSize = "11px";
        heading.style.fontWeight = "700";
        heading.style.letterSpacing = "0.06em";
        const content = document.createElement("div");
        content.textContent = text;
        content.style.color = "#eef1ff";
        content.style.fontSize = "12px";
        content.style.lineHeight = "1.5";
        content.style.whiteSpace = "pre-line";
        content.style.overflowWrap = "anywhere";
        section.append(heading, content);
        panel.appendChild(section);
    }

    function makeIctimeItemIcon(itemHrid, size = 24) {
        const frame = document.createElement("div");
        frame.style.cssText = `display:grid;width:${size + 6}px;height:${size + 6}px;flex:0 0 ${size + 6}px;place-items:center;overflow:hidden;border:1px solid rgba(154,174,255,.22);border-radius:6px;background:rgba(16,20,35,.72)`;
        if (itemHrid) frame.appendChild(createIconSvg(getIconHrefByItemHrid(itemHrid), size));
        else { frame.textContent = "◷"; frame.style.color = "#9db2ff"; }
        return frame;
    }

    const TIME_VALUE_BREAKDOWN_KINDS = new Set([
        "artisan_crate",
        "combat_material_transmute",
        "gem_transmute",
        "labyrinth_token",
        "loot_container",
        "protection_shard",
        "shop_purchase",
        "star_fragment",
        "sunstone",
        "task_shop",
    ]);

    function isInferredTimeValue(breakdown) {
        return TIME_VALUE_BREAKDOWN_KINDS.has(breakdown?.kind);
    }

    function appendIctimeMetricGrid(panel, breakdown) {
        if (!(breakdown.unitSeconds > 0)) return;
        const card = document.createElement("div");
        card.className = "ictime-primary-metric-card";
        card.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;margin:10px 12px;padding:11px 12px;border:1px solid rgba(129,156,255,.32);border-radius:9px;background:linear-gradient(135deg,rgba(83,105,187,.24),rgba(49,59,99,.16))";
        const labelNode = document.createElement("div");
        labelNode.textContent = isInferredTimeValue(breakdown)
            ? (isZh ? "单个时间价值" : "Time value per item")
            : (isZh ? "单个耗时" : "Time per item");
        labelNode.style.cssText = "color:#b8c4ea;font-size:11px;font-weight:650";
        const valueNode = document.createElement("div");
        valueNode.textContent = formatAutoDuration(breakdown.unitSeconds);
        valueNode.style.cssText = "color:#fff;font:800 20px/1.1 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:nowrap";
        card.append(labelNode, valueNode);
        panel.appendChild(card);
    }

    function appendIctimeQuantityTotalCard(panel, unitSeconds, quantity, breakdown) {
        const safeUnitSeconds = Number(unitSeconds || 0);
        const safeQuantity = Number(quantity || 0);
        if (!(safeUnitSeconds > 0) || !(safeQuantity > 0)) return;
        const totalSeconds = safeUnitSeconds * safeQuantity;
        if (!(Number.isFinite(totalSeconds) && totalSeconds > 0)) return;
        const card = document.createElement("div");
        card.className = "ictime-quantity-total-card";
        card.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 12px 10px;padding:9px 12px;border:1px solid rgba(113,215,160,.3);border-radius:8px;background:linear-gradient(135deg,rgba(55,131,102,.2),rgba(38,74,67,.16))";
        const copy = document.createElement("div");
        copy.style.cssText = "min-width:0";
        const labelNode = document.createElement("div");
        labelNode.textContent = isInferredTimeValue(breakdown)
            ? (isZh ? "当前数量总时间价值" : "Total time value for current quantity")
            : (isZh ? "当前数量总耗时" : "Total time for current quantity");
        labelNode.style.cssText = "color:#b9e8cc;font-size:11px;font-weight:700";
        const formulaNode = document.createElement("div");
        formulaNode.textContent = `${formatQuantityValue(safeQuantity)} × ${formatAutoDuration(safeUnitSeconds)}`;
        formulaNode.style.cssText = "margin-top:2px;color:#93b9a8;font-size:10px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
        copy.append(labelNode, formulaNode);
        const valueNode = document.createElement("div");
        valueNode.textContent = formatAutoDuration(totalSeconds);
        valueNode.style.cssText = "color:#eafff1;font:800 16px/1.1 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:nowrap";
        card.append(copy, valueNode);
        const primaryMetric = panel.querySelector(".ictime-primary-metric-card");
        if (primaryMetric?.parentElement) {
            primaryMetric.parentElement.insertBefore(card, primaryMetric.nextSibling);
        } else {
            panel.insertBefore(card, panel.querySelector(".ictime-detail-columns"));
        }
    }

    function appendIctimeRowsSection(panel, title, rows, accent = "#8aa4ff") {
        if (!rows?.length) return;
        const section = document.createElement("section");
        section.style.cssText = "padding:9px 12px 11px;border-top:1px solid rgba(151,165,210,.16)";
        const heading = document.createElement("div");
        heading.textContent = title;
        heading.style.cssText = `margin-bottom:7px;color:${accent};font-size:11px;font-weight:700;letter-spacing:.05em`;
        section.appendChild(heading);
        const list = document.createElement("div");
        list.style.cssText = "display:grid;gap:5px";
        for (const row of rows) {
            const node = document.createElement("div");
            node.style.cssText = "display:grid;grid-template-columns:32px minmax(0,1fr) auto;align-items:center;gap:8px;min-height:38px;padding:4px 6px;border:1px solid rgba(141,158,207,.13);border-radius:7px;background:rgba(45,52,80,.24)";
            if (row.iconHref) {
                const iconFrame = document.createElement("div");
                iconFrame.style.cssText = "display:grid;width:28px;height:28px;flex:0 0 28px;place-items:center;overflow:hidden;border:1px solid rgba(154,174,255,.22);border-radius:6px;background:rgba(16,20,35,.72)";
                iconFrame.appendChild(createIconSvg(row.iconHref, 22));
                node.appendChild(iconFrame);
            } else {
                node.appendChild(makeIctimeItemIcon(row.itemHrid, 22));
            }
            const copy = document.createElement("div");
            copy.style.minWidth = "0";
            const name = document.createElement("div");
            name.textContent = row.name;
            name.title = row.name;
            name.style.cssText = "overflow:hidden;color:#eef1ff;font-size:11px;font-weight:650;text-overflow:ellipsis;white-space:nowrap";
            const sub = document.createElement("div");
            sub.textContent = row.sub || "";
            sub.style.cssText = "margin-top:2px;color:#929dbd;font-size:9px;line-height:1.45;white-space:pre-line";
            copy.append(name, sub);
            const value = document.createElement("div");
            value.textContent = row.value;
            value.style.cssText = `max-width:150px;color:${row.color || "#9fb5ff"};font:700 11px/1.25 ui-monospace,SFMono-Regular,Consolas,monospace;text-align:right;white-space:normal`;
            node.append(copy, value);
            list.appendChild(node);
        }
        section.appendChild(list);
        panel.appendChild(section);
    }

    function createIctimePanelColumn(className) {
        const column = document.createElement("div");
        column.className = className;
        column.style.cssText = "min-width:0;align-self:start";
        return column;
    }

    function appendIctimeTimeShareSection(panel, itemHrid, enhancementLevel = 0) {
        const breakdown = getItemTimeShareBreakdown(itemHrid, enhancementLevel);
        if (!breakdown?.entries?.length) return false;
        const visibleEntries = breakdown.entries.filter((entry) => entry.percent >= 0.1 || breakdown.entries.length === 1);
        const rows = visibleEntries.map((entry) => ({
            iconHref: getIconHrefByTimeShareSkill(entry.skillKey),
            name: entry.name,
            sub: isZh ? `贡献 ${formatAutoDuration(entry.seconds)}` : `Contribution ${formatAutoDuration(entry.seconds)}`,
            value: formatPercent(entry.percent, 1),
            color: entry.skillKey === "combat" ? "#ff9f8f" : "#8ed7c7",
        }));
        appendIctimeRowsSection(panel, isZh ? "时间占比" : "Time share", rows, "#8ed7c7");
        return true;
    }

    function formatTeaBenefit(savedSeconds, hasTeaCost = true) {
        const label = hasTeaCost ? (isZh ? "茶收益" : "Tea benefit") : (isZh ? "茶加成" : "Tea effect");
        if (!Number.isFinite(savedSeconds)) {
            return `${label} · ${isZh ? "去掉后无法折算" : "Unavailable without this tea"}`;
        }
        const magnitude = Math.abs(savedSeconds);
        if (magnitude < 1e-8) return `${label} · ${isZh ? "单件耗时无变化" : "No change per item"}`;
        const time = magnitude < 0.01
            ? `${formatPreciseNumber(magnitude)}${isZh ? "秒" : " s"}`
            : formatAutoDuration(magnitude);
        return isZh
            ? `${label} · ${savedSeconds > 0 ? "单件加速" : "单件增加耗时"} ${time}`
            : `${label} · ${time} ${savedSeconds > 0 ? "saved" : "added"} per item`;
    }

    function renderIctimeStructuredBreakdown(panel, breakdown) {
        if (!breakdown) return false;
        if (breakdown.kind === "labyrinth_source") return renderIctimeLabyrinthSourceBreakdown(panel, breakdown);
        if (breakdown.kind === "dungeon") return renderIctimeDungeonBreakdown(panel, breakdown);
        if (breakdown.kind === "dungeon_material") return renderIctimeDungeonMaterialBreakdown(panel, breakdown);
        if (breakdown.kind === "enhancing") return renderIctimeEnhancingBreakdown(panel, breakdown);
        if (breakdown.kind === "alchemy") return renderIctimeAlchemyBreakdown(panel, breakdown);
        if (breakdown.kind === "labyrinth_token") {
            appendIctimeMetricGrid(panel, breakdown);
            appendIctimeRowsSection(panel, isZh ? "迷宫商店折算" : "Labyrinth shop equivalent", [{
                itemHrid: breakdown.scrollHrid,
                name: getSafePanelItemName(breakdown.scrollHrid),
                sub: `${formatAutoDuration(breakdown.scrollSeconds)} ÷ ${formatPreciseNumber(breakdown.tokenCost)} ${getSafePanelItemName(LABYRINTH_TOKEN_HRID)}`,
                value: formatAutoDuration(breakdown.unitSeconds),
            }], "#8aa4ff");
            return true;
        }
        if (breakdown.kind === "loot_container") {
            appendIctimeMetricGrid(panel, breakdown);
            const rows = breakdown.rewards.filter((reward) => reward.secondsPerItem > 0).map((reward) => ({
                itemHrid: reward.itemHrid,
                name: getSafePanelItemName(reward.itemHrid),
                sub: `${formatPreciseNumber(reward.expectedCount)} × ${formatPreciseNumber(reward.secondsPerItem)} ${isZh ? "秒" : "s"}`,
                value: formatAutoDuration(reward.totalSeconds),
            }));
            if (breakdown.repeatExpected > 0) {
                rows.push({
                    itemHrid: breakdown.itemHrid,
                    name: isZh ? "计入同款容器返还" : "Including repeat loot",
                    sub: `${formatAutoDuration(breakdown.directSeconds)} ÷ (1 − ${formatPreciseNumber(breakdown.repeatExpected)})`,
                    value: formatAutoDuration(breakdown.unitSeconds),
                });
            }
            const unpricedNames = breakdown.rewards.filter((reward) => !reward.secondsPerItem).map((reward) => getSafePanelItemName(reward.itemHrid));
            if (unpricedNames.length) rows.push({ name: isZh ? "未折算时间价值" : "Unpriced loot", sub: unpricedNames.join(isZh ? "、" : ", "), value: "—" });
            appendIctimeRowsSection(panel, isZh ? "开箱期望时间价值" : "Expected loot time value", rows, "#8aa4ff");
            return true;
        }
        if (breakdown.kind === "task_shop") {
            appendIctimeMetricGrid(panel, breakdown);
            const tokenName = getSafePanelItemName(breakdown.tokenHrid);
            appendIctimeRowsSection(panel, isZh ? "任务商店折算" : "Task shop equivalent", [{
                itemHrid: breakdown.cacheHrid,
                name: getSafePanelItemName(breakdown.cacheHrid),
                sub: `${formatNumber(breakdown.cacheTokenCost)} ${tokenName}`,
                value: formatAutoDuration(breakdown.cacheSeconds),
            }, {
                itemHrid: breakdown.itemHrid,
                name: getSafePanelItemName(breakdown.itemHrid),
                sub: `${formatAutoDuration(breakdown.cacheSeconds)} ÷ ${breakdown.cacheTokenCost} × ${breakdown.tokenCost}`,
                value: formatAutoDuration(breakdown.unitSeconds),
            }], "#8aa4ff");
            return true;
        }
        if (breakdown.kind === "combat_material_transmute") {
            appendIctimeMetricGrid(panel, breakdown);
            if (breakdown.netSeconds <= 0) {
                const lostSeconds = -breakdown.netSeconds;
                const lossTime = lostSeconds > 0 && lostSeconds < 0.01
                    ? `${formatPreciseNumber(lostSeconds)}${isZh ? "秒" : " s"}`
                    : formatAutoDuration(lostSeconds);
                appendIctimeRowsSection(panel, lostSeconds > 0
                    ? (isZh ? "转化会亏损时间" : "Transmutation loses time")
                    : (isZh ? "转化无净收益" : "Transmutation breaks even"), [{
                    name: lostSeconds > 0
                        ? (isZh ? "每个材料净亏损" : "Net time lost per item")
                        : (isZh ? "每个材料净收益" : "Net gain per item"),
                    value: lossTime,
                    color: "#ffbc7d",
                }], "#ffbc7d");
            }
            const sourceName = getSafePanelItemName(breakdown.sourceHrid);
            const output = breakdown.poolOutput;
            const targetName = output
                ? output.rewards.map(({ itemHrid }) => getSafePanelItemName(itemHrid)).join(" / ") ||
                    (isZh ? "同组材料" : "Materials in the same pool")
                : getSafePanelItemName(breakdown.targetHrid);
            const catalystName = breakdown.catalystHrid
                ? getSafePanelItemName(breakdown.catalystHrid)
                : (isZh ? "无催化剂" : "No catalyst");
            appendIctimeRowsSection(panel, isZh ? "折算路线" : "Valuation route", [{
                itemHrid: breakdown.sourceHrid,
                name: breakdown.crafted
                    ? (isZh ? `制作${sourceName} → ${targetName}` : `Craft ${sourceName} → ${targetName}`)
                    : (isZh ? `直接转化 → ${targetName}` : `Transmute directly → ${targetName}`),
                sub: [
                    breakdown.crafted ? (isZh ? "单件制作、单件转化" : "Craft and transmute one at a time") : "",
                    catalystName,
                    `${isZh ? "成功率" : "Success"} ${formatPercent(breakdown.success * 100, 2)}`,
                ].filter(Boolean).join(" · "),
                value: breakdown.unitSeconds > 0 ? formatAutoDuration(breakdown.unitSeconds) : "",
            }], "#71d7a0");
            if (output) {
                const makeOutputRow = ({ itemHrid, count, unitSeconds }, recycled) => {
                    const expectedCount = breakdown.success * count;
                    const name = getSafePanelItemName(itemHrid);
                    return {
                        itemHrid,
                        name: recycled
                            ? (isZh ? `期望返还 ${name}` : `Expected return of ${name}`)
                            : (isZh ? `${name}期望` : `Expected ${name}`),
                        sub: `${formatPreciseNumber(expectedCount)} × ${formatAutoDuration(unitSeconds)}`,
                        value: formatAutoDuration(expectedCount * unitSeconds),
                    };
                };
                const rows = [
                    ...output.rewards.map((reward) => makeOutputRow(reward, false)),
                    ...output.recycled.map((reward) => makeOutputRow(reward, true)),
                    {
                        itemHrid: breakdown.catalystHrid,
                        name: isZh ? "转化耗时（含茶和催化剂）" : "Transmutation time (including tea and catalyst)",
                        value: formatAutoDuration(output.knownSeconds),
                    },
                ];
                appendIctimeRowsSection(panel, isZh ? "每份转化消耗与产出" : "Transmutation per input batch", rows, "#8aa4ff");
            }
            return true;
        }
        if (breakdown.kind === "sunstone") {
            appendIctimeMetricGrid(panel, breakdown);
            appendIctimeRowsSection(panel, isZh ? "转化产出" : "Transmutation output", [
                ...breakdown.rewards.map((reward) => ({
                    itemHrid: reward.itemHrid,
                    name: getSafePanelItemName(reward.itemHrid),
                    sub: `${formatPreciseNumber(reward.count)} × ${formatAutoDuration(reward.seconds)}`,
                    value: formatAutoDuration(reward.totalSeconds),
                })),
                { name: isZh ? "每批转化耗时（含茶）" : "Time per batch (including tea)", value: formatAutoDuration(breakdown.actionSeconds) },
            ], "#71d7a0");
            appendIctimeRowsSection(panel, isZh ? "转化方案" : "Transmutation plan", [{
                itemHrid: breakdown.catalystHrid,
                name: getSafePanelItemName(breakdown.catalystHrid),
                sub: `${isZh ? "成功率" : "Success"} ${formatPercent(breakdown.success * 100, 2)}`,
                value: formatAutoDuration(breakdown.catalystSeconds),
            }], "#8aa4ff");
            return true;
        }
        if (breakdown.kind === "gem_transmute") {
            appendIctimeMetricGrid(panel, breakdown);
            appendIctimeRowsSection(panel, isZh ? "转化折算（不用催化剂）" : "Transmutation (no catalyst)", [{
                itemHrid: SUNSTONE_HRID,
                name: isZh ? "单个宝石等效太阳石" : "Sunstone equivalent per gem",
                sub: `${formatAutoDuration(breakdown.unitSeconds)} ÷ ${formatAutoDuration(breakdown.sunstoneSeconds)}`,
                value: formatPreciseNumber(breakdown.sunstoneEquivalent),
            }, {
                itemHrid: SUNSTONE_HRID,
                name: isZh ? "直接产出的太阳石期望" : "Expected Sunstones per batch",
                sub: `${isZh ? "转化成功率" : "Success"} ${formatPercent(breakdown.success * 100, 2)}`,
                value: formatPreciseNumber(breakdown.solar),
            }, {
                itemHrid: STAR_FRAGMENT_HRID,
                name: isZh ? "星光碎片产出" : "Star Fragment yield",
                value: formatAutoDuration(breakdown.rewards.find((reward) => reward.itemHrid === STAR_FRAGMENT_HRID)?.totalSeconds || 0),
            }, {
                name: isZh ? "其余宝石继续转化的价值" : "Value of recycling other gem drops",
                value: formatAutoDuration(breakdown.recycledGemSeconds),
            }, {
                name: isZh ? "每批转化耗时（含茶）" : "Time per batch (including tea)",
                value: formatAutoDuration(breakdown.actionSeconds),
            }], "#8aa4ff");
            return true;
        }
        if (breakdown.kind === "protection_shard") {
            appendIctimeMetricGrid(panel, breakdown);
            appendIctimeRowsSection(panel, isZh ? "按制作配方倒推" : "Inferred from crafting", [{
                itemHrid: breakdown.mirrorHrid,
                name: getSafePanelItemName(breakdown.mirrorHrid),
                sub: `${formatPreciseNumber(breakdown.mirrorsPerCraft)} × ${formatAutoDuration(breakdown.mirrorSeconds)}`,
                value: formatAutoDuration(breakdown.mirrorOutputSeconds),
            }, {
                name: isZh ? "合成耗时（含茶）" : "Crafting time (including tea)",
                value: formatAutoDuration(breakdown.craftSeconds),
            }, {
                itemHrid: PROTECTION_SHARD_HRID,
                name: isZh ? "每个保护碎片的时间价值" : "Time value per Shard of Protection",
                sub: `(${formatAutoDuration(breakdown.mirrorOutputSeconds)} − ${formatAutoDuration(breakdown.craftSeconds)}) ÷ ${formatPreciseNumber(breakdown.shardsPerCraft)}`,
                value: formatAutoDuration(breakdown.unitSeconds),
            }], "#8aa4ff");
            return true;
        }
        if (breakdown.kind === "star_fragment") {
            appendIctimeMetricGrid(panel, breakdown);
            const returns = breakdown.mirrorReturns.reduce((sum, reward) => sum + reward.totalSeconds, 0);
            const cost = breakdown.mirrorInput * breakdown.mirrorSeconds + breakdown.actionSeconds + breakdown.teaSeconds + breakdown.catalystSeconds;
            appendIctimeRowsSection(panel, isZh ? "保护之镜转化" : "Mirror transmutation", [{
                itemHrid: breakdown.mirrorHrid,
                name: getSafePanelItemName(breakdown.mirrorHrid),
                sub: `${formatPreciseNumber(breakdown.mirrorInput)} × ${formatAutoDuration(breakdown.mirrorSeconds)}`,
                value: formatAutoDuration(breakdown.mirrorInput * breakdown.mirrorSeconds),
            }, {
                itemHrid: breakdown.catalystHrid,
                name: isZh ? "炼金动作、茶与催化剂" : "Alchemy action, tea and catalyst",
                sub: `${isZh ? "转化成功率" : "Success chance"} ${formatPercent(breakdown.success * 100, 2)}`,
                value: formatAutoDuration(breakdown.actionSeconds + breakdown.teaSeconds + breakdown.catalystSeconds),
            }, ...breakdown.mirrorReturns.map((reward) => ({
                itemHrid: reward.itemHrid,
                name: getSafePanelItemName(reward.itemHrid),
                sub: `${isZh ? "返还抵扣" : "Return offset"} · ${formatPreciseNumber(reward.count)} × ${formatAutoDuration(reward.seconds)}`,
                value: `−${formatAutoDuration(reward.totalSeconds)}`,
            })), {
                name: isZh ? "单个星光碎片时间价值" : "Time value per Star Fragment",
                sub: `(${formatAutoDuration(cost)} − ${formatAutoDuration(returns)}) ÷ ${formatPreciseNumber(breakdown.fragments)}`,
                value: formatAutoDuration(breakdown.unitSeconds),
            }], "#8aa4ff");
            return true;
        }
        if (breakdown.kind === "artisan_crate") {
            appendIctimeMetricGrid(panel, breakdown);
            const sectionTitle = isZh ? "每箱期望" : "Expected per crate";
            appendIctimeRowsSection(panel, sectionTitle, [{
                itemHrid: breakdown.mirrorHrid,
                name: getSafePanelItemName(breakdown.mirrorHrid),
                sub: isZh ? "直接掉落" : "Direct drop",
                value: formatPreciseNumber(breakdown.directMirrors),
            }, {
                itemHrid: breakdown.shardHrid,
                name: getSafePanelItemName(breakdown.shardHrid),
                sub: isZh
                    ? `每 ${formatPreciseNumber(breakdown.shardsPerMirror)} 个折合 1 面镜子（工匠节约 ${formatPercent(breakdown.resourceSavingFraction * 100, 2)}）`
                    : `${formatPreciseNumber(breakdown.shardsPerMirror)} shards per mirror (Artisan saving ${formatPercent(breakdown.resourceSavingFraction * 100, 2)})`,
                value: formatPreciseNumber(breakdown.shards),
            }, {
                itemHrid: breakdown.mirrorHrid,
                name: isZh ? "折合时间价值" : "Equivalent time value",
                sub: `${formatPreciseNumber(breakdown.mirrorEquivalents)} × ${formatAutoDuration(breakdown.mirrorSeconds)}`,
                value: formatAutoDuration(breakdown.unitSeconds),
            }], "#71d7a0");
            return true;
        }
        if (breakdown.kind === "shop_purchase") {
            appendIctimeMetricGrid(panel, breakdown);
            appendIctimeRowsSection(panel, isZh ? "商店购买" : "Shop purchase", [{
                itemHrid: "/items/coin",
                name: getSafePanelItemName("/items/coin"),
                sub: `${formatPreciseNumber(breakdown.coinCost)} × ${formatPreciseNumber(breakdown.secondsPerCoin)} ${isZh ? "秒" : "s"}`,
                value: formatAutoDuration(breakdown.unitSeconds),
                color: "#9fb5ff",
            }], "#8aa4ff");
            return true;
        }
        appendIctimeMetricGrid(panel, breakdown);
        const outputRows = (breakdown.outputs || []).map((entry) => ({
            itemHrid: entry.itemHrid,
            name: getSafePanelItemName(entry.itemHrid),
            sub: entry.label,
            value: entry.effectiveCount !== entry.count ? `${formatNumber(entry.count)} → ${formatNumber(entry.effectiveCount)}` : formatNumber(entry.count),
            color: "#71d7a0",
        }));
        if (outputRows.length && breakdown.kind === "action" && !breakdown.rareCount) {
            const formulaParts = [];
            if (breakdown.recipeBaseCount > 0) formulaParts.push(`${isZh ? "配方基础" : "Recipe"} ${formatNumber(breakdown.recipeBaseCount)}`);
            else formulaParts.push(`${isZh ? "掉落期望" : "Drop expectation"} ${formatNumber(breakdown.directOutputCount)}`);
            if (breakdown.quantityFraction) formulaParts.push(`${isZh ? "数量加成" : "Quantity"} ×${formatNumber(1 + breakdown.quantityFraction)}`);
            if (breakdown.additionalProcessedOutputCount > 0) formulaParts.push(`${isZh ? "输入加工附带" : "Input processing"} +${formatNumber(breakdown.additionalProcessedOutputCount)}`);
            formulaParts.push(`${isZh ? "效率" : "Efficiency"} ×${formatNumber(1 + breakdown.efficiencyFraction)}`);
            outputRows[0].sub = formulaParts.join(" · ");
            outputRows[0].value = `${formatNumber(breakdown.displayOutputCount)} × ${formatNumber(1 + breakdown.efficiencyFraction)} = ${formatNumber(breakdown.effectiveOutputCount)}`;
        }
        appendIctimeRowsSection(panel, isZh ? "每次行动产出" : "Output per action", outputRows, "#71d7a0");
        const speedMultiplier = 1 + Number(breakdown.actionSpeedFraction || 0);
        const taskSpeedFraction = Number(breakdown.taskSpeedFraction || 0);
        const taskSpeedDivisor = taskSpeedFraction > 0
            ? ` ÷ ${formatNumber(1 + taskSpeedFraction)} (${isZh ? "任务" : "Task"})`
            : "";
        const rateSub = breakdown.baseActionSeconds > 0
            ? `${formatAutoDuration(breakdown.baseActionSeconds)} ÷ ${formatNumber(speedMultiplier)}${taskSpeedDivisor} = ${formatAutoDuration(breakdown.actionSeconds)}`
            : `${isZh ? "速度倍率" : "Speed"} ×${formatNumber(speedMultiplier)}`;
        const costRows = [{ itemHrid: "", name: isZh ? "动作耗时" : "Action time", sub: rateSub, value: formatAutoDuration(breakdown.actionSeconds), color: "#9fb5ff" }];
        for (const input of breakdown.inputs || []) {
            const saving = input.resourceSavingFraction || 0;
            const multipliers = [];
            if (breakdown.kind === "action") {
                if (breakdown.efficiencyFraction) multipliers.push(1 + breakdown.efficiencyFraction);
                if (saving > 0) multipliers.push(1 - saving);
            }
            const inputFormula = multipliers.length > 0
                ? `${[input.baseCount, ...multipliers].map((value) => formatNumber(value)).join(" × ")} = ${formatNumber(input.count)}`
                : formatNumber(input.count);
            const savingLabel = input.inherited
                ? (isZh ? " · 继承装备" : " · Inherited equipment")
                : saving > 0 ? ` · ${isZh ? "节约资源" : "Resource saving"} ${formatPercent(saving * 100, 2)}`
                : "";
            const processingLabel = input.includesProcessingCredit
                ? (isZh ? " · 单价含附产抵扣" : " · Unit price includes processing credit")
                : "";
            costRows.push({ itemHrid: input.itemHrid, name: getSafePanelItemName(input.itemHrid), sub: `${isZh ? "数量" : "Qty"} ${inputFormula}${savingLabel}${processingLabel}\n${formatNumber(input.count)} × ${formatAutoDuration(input.secondsPerItem)} = ${formatAutoDuration(input.totalSeconds)}`, value: formatAutoDuration(input.totalSeconds), color: "#9fb5ff" });
        }
        const teaBenefits = new Map((breakdown.teaBenefits || []).map((tea) => [tea.itemHrid, tea]));
        const describeTeaBenefit = (itemHrid) => {
            const benefit = teaBenefits.get(itemHrid);
            return benefit ? formatTeaBenefit(benefit.savedSeconds) : "";
        };
        for (const tea of breakdown.teas || []) {
            const benefit = describeTeaBenefit(tea.itemHrid);
            const sub = isZh ? "本次行动茶成本" : "Tea cost for this action";
            costRows.push({ itemHrid: tea.itemHrid, name: getSafePanelItemName(tea.itemHrid), sub: benefit ? `${sub}\n${benefit}` : sub, value: formatAutoDuration(tea.totalSeconds), color: "#c9a4ff" });
        }
        if (breakdown.teaSecondsTotal > 0 && !(breakdown.teas || []).length) costRows.push({ itemHrid: "", name: isZh ? "茶成本合计" : "Total tea cost", sub: "", value: formatAutoDuration(breakdown.teaSecondsTotal), color: "#c9a4ff" });
        if (breakdown.catalyst) costRows.push({ itemHrid: breakdown.catalyst.itemHrid, name: getSafePanelItemName(breakdown.catalyst.itemHrid), sub: isZh ? "催化剂" : "Catalyst", value: formatAutoDuration(breakdown.catalyst.totalSeconds), color: "#9fb5ff" });
        for (const offset of breakdown.processingOffsets || []) {
            costRows.push({
                itemHrid: offset.itemHrid,
                name: isZh ? "加工产出抵扣" : "Processed output credit",
                sub: `${getSafePanelItemName(offset.itemHrid)} · ${formatPreciseNumber(offset.count)} × ${formatAutoDuration(offset.unitSeconds)}`,
                value: `−${formatAutoDuration(offset.totalSeconds)}`,
                color: "#ffb36b",
            });
        }
        if (breakdown.offsetSecondsTotal > 0 && !breakdown.processingOffsets?.length) costRows.push({ itemHrid: "", name: isZh ? "副产物抵扣" : "Byproduct offset", sub: "", value: `−${formatAutoDuration(breakdown.offsetSecondsTotal)}`, color: "#ffb36b" });
        const netSeconds = Math.max(0, breakdown.positiveSecondsTotal - breakdown.offsetSecondsTotal);
        const netOutputCount = breakdown.netOutputCount ?? breakdown.effectiveOutputCount;
        if (netOutputCount < breakdown.effectiveOutputCount) {
            costRows.push({
                itemHrid: breakdown.outputs?.[0]?.itemHrid || "",
                name: isZh ? "自产自用茶" : "Self-consumed tea",
                sub: [
                    isZh ? "本次行动从产出扣除" : "Deducted from this action's output",
                    describeTeaBenefit(breakdown.outputs?.[0]?.itemHrid),
                ].filter(Boolean).join("\n"),
                value: formatPreciseNumber(breakdown.effectiveOutputCount - netOutputCount),
                color: "#c9a4ff",
            });
        }
        const outputDivisor = netOutputCount < breakdown.effectiveOutputCount
            ? `(${formatPreciseNumber(breakdown.effectiveOutputCount)} − ${formatPreciseNumber(breakdown.effectiveOutputCount - netOutputCount)} ${isZh ? "自用" : "self-use"})`
            : formatPreciseNumber(netOutputCount);
        costRows.push({ itemHrid: "", name: isZh ? "单件耗时" : "Time per item", sub: netOutputCount > 0 ? `${formatAutoDuration(netSeconds)} ÷ ${outputDivisor}` : "", value: breakdown.unitSeconds > 0 ? formatAutoDuration(breakdown.unitSeconds) : formatAutoDuration(netSeconds), color: "#f4f6ff" });
        appendIctimeRowsSection(panel, isZh ? "耗时构成" : "Time composition", costRows, "#8aa4ff");
        return true;
    }

    function renderIctimeDungeonMaterialBreakdown(panel, breakdown) {
        appendIctimeMetricGrid(panel, breakdown);
        const conversion = breakdown.conversion;
        const sourceRows = [{
            itemHrid: breakdown.chestItemHrid,
            name: breakdown.chestName || getSafePanelItemName(breakdown.chestItemHrid),
            sub: breakdown.isRefinementShard ? (isZh ? "开启精炼宝箱获得" : "Obtained from refinement chest") : (isZh ? "开启普通宝箱获得" : "Obtained from chest"),
            value: formatAutoDuration(breakdown.chestSeconds),
            color: "#9fb5ff",
        }];
        if (breakdown.keyItemHrid) sourceRows.push({
            itemHrid: breakdown.keyItemHrid,
            name: breakdown.keyName || getSafePanelItemName(breakdown.keyItemHrid),
            sub: breakdown.returnedKeyCount > 0
                ? isZh
                    ? `消耗 1 个 · 期望返还 ${formatPreciseNumber(breakdown.returnedKeyCount)} 个\n净消耗 ${formatPreciseNumber(breakdown.netKeyCount)} × ${formatAutoDuration(breakdown.keySeconds)}`
                    : `1 key spent · ${formatPreciseNumber(breakdown.returnedKeyCount)} expected back\nNet ${formatPreciseNumber(breakdown.netKeyCount)} × ${formatAutoDuration(breakdown.keySeconds)}`
                : (isZh ? "每次开箱消耗 1 个" : "One key per opening"),
            value: formatAutoDuration(breakdown.netKeySeconds),
            color: "#ffd27d",
        });
        if (conversion?.costSeconds > 0) sourceRows.push({
            itemHrid: "",
            name: isZh ? "转化耗时" : "Transmutation time",
            sub: isZh ? "每箱期望 · 含动作、茶和催化剂" : "Expected per chest · includes actions, tea and catalysts",
            value: formatAutoDuration(conversion.costSeconds),
            color: "#ffd27d",
        });
        appendIctimeRowsSection(panel, isZh ? "来源与消耗" : "Source and costs", sourceRows, "#9fb5ff");

        const outputRows = [];
        if (breakdown.directExpected > 0) outputRows.push({
            itemHrid: breakdown.itemHrid,
            name: isZh ? "直接掉落期望" : "Direct drop expectation",
            sub: isZh ? "单次开箱直接获得" : "Directly obtained per opening",
            value: formatNumber(breakdown.directExpected),
            color: "#71d7a0",
        });
        if (breakdown.tokenExpected > 0) outputRows.push({
            itemHrid: breakdown.tokenItemHrid,
            name: isZh ? "代币掉落期望" : "Token expectation",
            sub: breakdown.tokenCost > 0 ? `${formatNumber(breakdown.tokenExpected)} ÷ ${formatNumber(breakdown.tokenCost)}${isZh ? "代币/个" : " tokens/item"}` : "",
            value: formatNumber(breakdown.tokenExpected),
            color: "#d6a8ff",
        });
        if (breakdown.shopExpected > 0) outputRows.push({
            itemHrid: breakdown.itemHrid,
            name: isZh ? "代币兑换折算" : "Token exchange equivalent",
            sub: `${formatNumber(breakdown.tokenExpected)} ÷ ${formatNumber(breakdown.tokenCost)}`,
            value: formatNumber(breakdown.shopExpected),
            color: "#d6a8ff",
        });
        if (conversion?.targetCount > 0) outputRows.push({
            itemHrid: breakdown.itemHrid,
            name: isZh ? "转化额外产出" : "Extra output from transmutation",
            sub: isZh ? "其他掉落材料转化后的每箱期望" : "Expected per chest from transmuting other materials",
            value: formatPreciseNumber(conversion.targetCount),
            color: "#71d7a0",
        });
        outputRows.push({
            itemHrid: breakdown.itemHrid,
            name: isZh ? "每箱总期望" : "Total expected per chest",
            sub: [breakdown.directExpected, breakdown.shopExpected, ...(conversion?.targetCount > 0 ? [conversion.targetCount] : [])]
                .map((count) => formatPreciseNumber(count)).join(" + "),
            value: formatNumber(breakdown.totalExpected),
            color: "#71d7a0",
        });
        appendIctimeRowsSection(panel, isZh ? "每次开箱产出" : "Output per opening", outputRows, "#71d7a0");

        const deductions = [breakdown.gemOffsetSeconds, breakdown.treasureChestOffsetSeconds, conversion?.sageOffsetSeconds]
            .filter((seconds) => seconds > 0)
            .map((seconds) => ` − ${formatAutoDuration(seconds)}`).join("");
        const conversionCost = conversion?.costSeconds > 0 ? ` + ${formatAutoDuration(conversion.costSeconds)}` : "";
        appendIctimeRowsSection(panel, isZh ? "耗时构成" : "Time composition", [{
            itemHrid: "",
            name: conversion ? (isZh ? "开箱与转化净耗时" : "Net opening and transmutation time")
                : (isZh ? "单次开箱总时间" : "Total time per opening"),
            sub: `${formatAutoDuration(breakdown.chestSeconds)} + ${formatAutoDuration(breakdown.netKeySeconds)}${conversionCost}${deductions}`,
            value: formatAutoDuration(breakdown.totalSecondsPerOpen),
            color: "#9fb5ff",
        }, {
            itemHrid: breakdown.itemHrid,
            name: isZh ? "单个材料耗时" : "Time per material",
            sub: `${formatAutoDuration(breakdown.totalSecondsPerOpen)} ÷ ${formatPreciseNumber(breakdown.totalExpected)}`,
            value: formatAutoDuration(breakdown.unitSeconds),
            color: "#f4f6ff",
        }], "#8aa4ff");
        if (conversion) {
            for (const section of panel.querySelectorAll(":scope > section")) {
                section.style.paddingBlock = "7px 9px";
            }
        }
        return true;
    }

    function appendIctimeDungeonCreditRows(panel, breakdown) {
        const conversionDrops = breakdown.conversion?.sageDrops.filter((drop) => drop.totalSeconds > 0) || [];
        const rows = [...breakdown.gemDrops, ...breakdown.treasureChestDrops, ...conversionDrops].map((drop) => ({
            itemHrid: drop.itemHrid,
            name: getSafePanelItemName(drop.itemHrid),
            sub: `${formatPreciseNumber(drop.expectedCount ?? drop.count)} × ${formatAutoDuration(drop.unitSeconds)}`,
            value: formatAutoDuration(drop.totalSeconds),
        }));
        appendIctimeRowsSection(panel, isZh ? "开箱掉落抵扣" : "Loot credit", rows, "#71d7a0");
    }

    function renderIctimeLabyrinthSourceBreakdown(panel, breakdown) {
        appendIctimeMetricGrid(panel, breakdown);
        const floorRows = (breakdown.floorRows || []).map((entry) => ({
            itemHrid: "/items/labyrinth_refinement_chest",
            name: `${isZh ? "第" : "Floor "}${entry.floor}${isZh ? "层" : ""}`,
            sub: `${isZh ? "该层精炼箱期望" : "Expected refinement chests"} = (${entry.floor} - 4) ÷ 2`,
            value: formatNumber(entry.count),
            color: "#71d7a0",
        }));
        appendIctimeRowsSection(panel, isZh ? "逐层精炼箱" : "Refinement chests by floor", floorRows, "#71d7a0");
        const totalRows = [{
            itemHrid: "/items/labyrinth_refinement_chest",
            name: isZh ? "精炼箱合计" : "Total refinement chests",
            sub: `${isZh ? `到达第${breakdown.reachedFloor}层未通关 · 累计第6–${breakdown.completedFloor}层` : `Reached ${breakdown.reachedFloor}, cumulative floors 6-${breakdown.completedFloor}`}`,
            value: formatNumber(breakdown.chestCount),
            color: "#71d7a0",
        }];
        if (breakdown.itemType === "shard") totalRows.push({
            itemHrid: "/items/labyrinth_refinement_shard",
            name: isZh ? "精炼碎片期望" : "Expected refinement shards",
            sub: `${formatNumber(breakdown.chestCount)}${isZh ? "箱" : " chests"} × ${formatNumber(breakdown.shardsPerChest)}`,
            value: formatNumber(breakdown.shardCount),
            color: "#71d7a0",
        });
        appendIctimeRowsSection(panel, isZh ? "迷宫产出" : "Labyrinth output", totalRows, "#71d7a0");
        const timeRows = [{
            itemHrid: "",
            name: isZh ? "玩家填写耗时" : "Entered labyrinth time",
            sub: isZh ? "设置中填写的迷宫行动耗时" : "Configured labyrinth action time",
            value: formatAutoDuration(breakdown.rawLabyrinthSeconds || breakdown.labyrinthSeconds),
            color: "#9fb5ff",
        }];
        for (const item of breakdown.consumables || []) {
            timeRows.push({
                itemHrid: item.itemHrid,
                name: item.itemName || getSafePanelItemName(item.itemHrid),
                sub: item.canConvertTime ? `${isZh ? "迷宫配置 · 视为全部消耗" : "Labyrinth setting · fully consumed"} ${formatNumber(item.count)}${isZh ? "个" : ""}\n${formatNumber(item.count)} × ${formatAutoDuration(item.secondsPerItem)}` : (isZh ? `迷宫配置 ${formatNumber(item.count)}个 · 时间无法计算` : `Labyrinth setting ${formatNumber(item.count)} · time unavailable`),
                value: item.canConvertTime ? formatAutoDuration(item.totalSeconds) : "—",
                color: item.canConvertTime ? "#c9a4ff" : "#ffbc7d",
            });
        }
        timeRows.push({
            itemHrid: "",
            name: isZh ? "迷宫成本合计" : "Total labyrinth cost",
            sub: `${formatAutoDuration(breakdown.rawLabyrinthSeconds || breakdown.labyrinthSeconds)} + ${formatAutoDuration(breakdown.consumableSeconds || 0)}`,
            value: formatAutoDuration(breakdown.labyrinthSeconds),
            color: "#f4f6ff",
        }, {
            itemHrid: "/items/labyrinth_refinement_chest",
            name: isZh ? "单个精炼箱" : "Per refinement chest",
            sub: `${formatAutoDuration(breakdown.labyrinthSeconds)} ÷ ${formatNumber(breakdown.chestCount)}`,
            value: formatAutoDuration(breakdown.chestSeconds),
            color: "#9fb5ff",
        });
        if (breakdown.itemType === "shard") timeRows.push({
            itemHrid: "/items/labyrinth_refinement_shard",
            name: isZh ? "单个精炼碎片" : "Per refinement shard",
            sub: `${formatAutoDuration(breakdown.labyrinthSeconds)} ÷ ${formatNumber(breakdown.shardCount)}`,
            value: formatAutoDuration(breakdown.shardSeconds),
            color: "#f4f6ff",
        });
        appendIctimeRowsSection(panel, isZh ? "耗时构成" : "Time composition", timeRows, "#8aa4ff");
        return true;
    }

    function renderIctimeEnhancingBreakdown(panel, breakdown) {
        appendIctimeMetricGrid(panel, breakdown);
        if (breakdown.mirrorMerge) {
            const merge = breakdown.mirrorMerge;
            const rows = merge.equipment.map((input) => ({
                itemHrid: input.itemHrid,
                name: `+${input.level} ${getSafePanelItemName(input.itemHrid)}`,
                sub: `${input.count} × ${formatAutoDuration(input.seconds)}`,
                value: formatAutoDuration(input.count * input.seconds),
            }));
            rows.push({
                itemHrid: PHILOSOPHERS_MIRROR_HRID,
                name: getSafePanelItemName(PHILOSOPHERS_MIRROR_HRID),
                sub: `${merge.mirrorCount} × ${formatAutoDuration(merge.mirrorSeconds)}`,
                value: formatAutoDuration(merge.mirrorCount * merge.mirrorSeconds),
            }, {
                name: isZh ? "合成动作和茶耗" : "Merge actions and tea",
                value: formatAutoDuration(merge.actionSeconds + merge.teaSeconds),
            });
            appendIctimeRowsSection(panel, isZh ? "贤者之镜合成" : "Philosopher's Mirror route", rows, "#d6a8ff");
            return true;
        }
        if (breakdown.equivalentItemHrid) {
            appendIctimeRowsSection(panel, isZh ? "等效来源" : "Equivalent source", [{
                itemHrid: breakdown.equivalentItemHrid,
                name: "+" + breakdown.targetLevel + " " + getSafePanelItemName(breakdown.equivalentItemHrid),
                sub: isZh ? "一面保护之镜按此装备总耗时折算" : "One mirror equals this item's total enhancing time",
                value: formatAutoDuration(breakdown.unitSeconds),
                color: "#9fb5ff",
            }], "#9fb5ff");
        }
        const formatEnhancingMaterialCount = (entry, count) => {
            const numeric = Math.max(0, Number(count || 0));
            if (numeric >= 1000000) return `${(numeric / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
            if (numeric >= 1000) return `${(numeric / 1000).toFixed(1).replace(/\.0$/, "")}K`;
            return formatNumber(numeric);
        };
        const planRows = [{
            itemHrid: breakdown.protectionItemHrid,
            name: breakdown.recommendProtectAt > 0 ? `${breakdown.recommendProtectAt}${isZh ? "保" : " protect"}` : (isZh ? "无需保护" : "No protection"),
            sub: `${isZh ? "目标" : "Target"} +${breakdown.targetLevel} · ${isZh ? "期望强化" : "Expected attempts"} ${formatNumber(breakdown.attempts)}${isZh ? "次" : ""}`,
            value: breakdown.protects > 0 ? `${formatNumber(breakdown.protects)}${isZh ? "个" : ""}` : "—",
            color: "#d6a8ff",
        }];
        appendIctimeRowsSection(panel, isZh ? "强化方案" : "Enhancing plan", planRows, "#d6a8ff");
        const materialRows = (breakdown.materials || []).map((entry) => ({
            itemHrid: entry.itemHrid,
            name: getSafePanelItemName(entry.itemHrid),
            sub: `${isZh ? "每次" : "Per attempt"} ${formatNumber(entry.countPerAttempt)} × ${formatNumber(breakdown.attempts)}${isZh ? "次强化" : " attempts"}${entry.canConvertTime ? ` · ${formatAutoDuration(entry.secondsPerItem)}/${isZh ? "个" : "item"}` : ` · ${isZh ? "不折算时间" : "time unavailable"}`}`,
            value: formatEnhancingMaterialCount(entry, entry.totalCount),
            color: entry.canConvertTime ? "#9fb5ff" : "#ffd27d",
        }));
        if (breakdown.protectionItemHrid && breakdown.protects > 0) materialRows.push({ itemHrid: breakdown.protectionItemHrid, name: getSafePanelItemName(breakdown.protectionItemHrid), sub: isZh ? "保护触发期望消耗" : "Expected protection consumption", value: formatNumber(breakdown.protects), color: "#d6a8ff" });
        appendIctimeRowsSection(panel, isZh ? "材料消耗" : "Material consumption", materialRows, "#9fb5ff");
        const materialTimeRows = (breakdown.materials || [])
            .filter((entry) => (
                entry?.canConvertTime &&
                Number(entry.secondsPerItem || 0) > 0 &&
                Number(entry.totalCount || 0) > 0
            ))
            .map((entry) => {
                const totalCount = Number(entry.totalCount || 0);
                const secondsPerItem = Number(entry.secondsPerItem || 0);
                return {
                    itemHrid: entry.itemHrid,
                    name: `${isZh ? "强化材料" : "Enhancement material"} · ${getSafePanelItemName(entry.itemHrid)}`,
                    sub: `${formatEnhancingMaterialCount(entry, totalCount)}${isZh ? "个" : " items"} × ${formatAutoDuration(secondsPerItem)}${isZh ? "/个" : "/item"}`,
                    value: formatAutoDuration(totalCount * secondsPerItem),
                    color: "#9fb5ff",
                };
            });
        const timeRows = [
            { itemHrid: breakdown.itemHrid, name: isZh ? "本体时间" : "Base item time", sub: isZh ? "未强化装备的时间成本" : "Unenhanced equipment time cost", value: formatAutoDuration(breakdown.baseItemSeconds), color: "#9fb5ff" },
            { itemHrid: "", name: isZh ? "强化材料时间" : "Enhancement material time", sub: `${isZh ? "可折算材料" : "Convertible materials"} × ${formatNumber(breakdown.attempts)}${isZh ? "次" : " attempts"}`, value: formatAutoDuration(breakdown.materialTotalSeconds), color: "#9fb5ff" },
            { itemHrid: breakdown.protectionItemHrid, name: isZh ? "保护消耗时间" : "Protection time", sub: `${formatNumber(breakdown.protects)}${isZh ? "次保护期望消耗" : " expected protections"}`, value: formatAutoDuration(breakdown.protectionTotalSeconds), color: "#d6a8ff" },
            { itemHrid: "", name: isZh ? "动作总时间" : "Total action time", sub: `${formatAutoDuration(breakdown.attemptSeconds)} × ${formatNumber(breakdown.attempts)}${breakdown.teaTotalSeconds > 0 ? ` · ${isZh ? "另含茶" : "plus tea"} ${formatAutoDuration(breakdown.teaTotalSeconds)}` : ""}`, value: formatAutoDuration(breakdown.actionTotalSeconds + breakdown.teaTotalSeconds), color: "#9fb5ff" },
            { itemHrid: "", name: isZh ? "总耗时" : "Total time", sub: isZh ? "以上可折算时间合计" : "Sum of convertible time above", value: formatAutoDuration(breakdown.unitSeconds), color: "#f4f6ff" },
        ];
        timeRows.splice(2, 0, ...materialTimeRows);
        appendIctimeRowsSection(panel, isZh ? "耗时构成" : "Time composition", timeRows, "#8aa4ff");
        return true;
    }

    function renderIctimeAlchemyBreakdown(panel, breakdown) {
        appendIctimeMetricGrid(panel, breakdown);
        const modeName = breakdown.alchemyMode === "transmute" ? (isZh ? "转化" : "Transmute") : (isZh ? "分解" : "Decompose");
        const outputRows = [{
            itemHrid: "",
            name: isZh ? "期望产出" : "Expected output",
            sub: breakdown.attachedRareOutput
                ? `${isZh ? "直接转化" : "Direct"} ${formatPreciseNumber(breakdown.attachedRareOutput.direct)} + ${isZh ? "原料附带" : "From input"} ${formatPreciseNumber(breakdown.attachedRareOutput.fromInput)} − ${isZh ? "其他产出附带" : "From other outputs"} ${formatPreciseNumber(breakdown.attachedRareOutput.fromOtherOutputs)}`
                : `${isZh ? "基础" : "Base"} ${formatNumber(breakdown.baseOutputCount)} × ${isZh ? "成功率" : "success"} ${formatPercent(Number(breakdown.successChance || 0) * 100, 2)} × ${isZh ? "效率" : "efficiency"} ${formatNumber(1 + Number(breakdown.efficiencyFraction || 0))}`,
            value: formatPreciseNumber(breakdown.expectedOutputCount),
            color: "#71d7a0",
        }];
        appendIctimeRowsSection(panel, `${modeName}${isZh ? "结果" : " result"}`, outputRows, "#71d7a0");
        const costRows = [];
        if (breakdown.sourceItemHrid) costRows.push({
            itemHrid: breakdown.sourceItemHrid,
            name: `${getSafePanelItemName(breakdown.sourceItemHrid)}${breakdown.sourceEnhancementLevel ? ` +${breakdown.sourceEnhancementLevel}` : ""}`,
            sub: breakdown.sourceSecondsPerItem > 0 ? `${isZh ? "数量" : "Qty"} ${formatPreciseNumber(breakdown.sourceCount || 1)} × ${formatAutoDuration(breakdown.sourceSecondsPerItem)}${breakdown.efficiencyFraction && !breakdown.sourceCountIncludesEfficiency ? ` × ${formatNumber(1 + breakdown.efficiencyFraction)}` : ""}` : (isZh ? "炼金原料" : "Alchemy input"),
            value: formatAutoDuration(breakdown.sourceTotalSeconds),
            color: "#9fb5ff",
        });
        costRows.push({ itemHrid: "", name: `${modeName}${isZh ? "动作" : " action"}`, sub: isZh ? "单次炼金动作耗时" : "Alchemy action time", value: formatAutoDuration(breakdown.actionSeconds), color: "#9fb5ff" });
        const teaRows = breakdown.teaBenefits?.length ? breakdown.teaBenefits : breakdown.teas || [];
        for (const tea of teaRows) {
            const hasTeaCost = Number.isFinite(tea.totalSeconds);
            const costLabel = hasTeaCost
                ? (isZh ? "本次行动茶成本" : "Tea cost for this action")
                : (isZh ? "此路线未折算这杯茶的成本" : "Tea cost unavailable for this route");
            const benefit = Object.hasOwn(tea, "savedSeconds") ? formatTeaBenefit(tea.savedSeconds, hasTeaCost) : "";
            costRows.push({
                itemHrid: tea.itemHrid, name: getSafePanelItemName(tea.itemHrid),
                sub: benefit ? `${costLabel}\n${benefit}` : costLabel,
                value: hasTeaCost ? formatAutoDuration(tea.totalSeconds) : "—", color: "#c9a4ff",
            });
        }
        if (breakdown.teaSecondsTotal > 0 && !teaRows.some((tea) => Number.isFinite(tea.totalSeconds))) costRows.push({ itemHrid: "", name: isZh ? "炼金茶" : "Alchemy tea", sub: isZh ? "本次行动茶成本合计" : "Tea cost for this action", value: formatAutoDuration(breakdown.teaSecondsTotal), color: "#c9a4ff" });
        if (breakdown.catalyst) costRows.push({ itemHrid: breakdown.catalyst.itemHrid, name: getSafePanelItemName(breakdown.catalyst.itemHrid), sub: breakdown.catalyst.count > 0 ? `${isZh ? "期望消耗" : "Expected consumption"} ${formatNumber(breakdown.catalyst.count)}` : (isZh ? "催化剂" : "Catalyst"), value: formatAutoDuration(breakdown.catalyst.totalSeconds), color: "#d6a8ff" });
        const starOffset = breakdown.starFragmentOffset;
        if (starOffset?.expectedSeconds > 0) {
            costRows.push({
                itemHrid: starOffset.itemHrid,
                name: isZh ? "星光碎片抵扣" : "Star Fragment offset",
                sub: `${formatPreciseNumber(starOffset.expectedCount)} × ${formatAutoDuration(starOffset.outputSeconds)}`,
                value: `−${formatAutoDuration(starOffset.expectedSeconds)}`,
                color: "#ffb36b",
            });
        }
        const otherOffsetSeconds = Number(breakdown.offsetSecondsTotal || 0) - (starOffset?.expectedSeconds || 0);
        if (otherOffsetSeconds > 0) costRows.push({ itemHrid: "", name: isZh ? "其他产出抵扣" : "Other output offset", sub: isZh ? "副产物时间价值" : "Byproduct time value", value: `−${formatAutoDuration(otherOffsetSeconds)}`, color: "#ffb36b" });
        const positive = Number(breakdown.actionSeconds || 0) + Number(breakdown.sourceTotalSeconds || 0) + Number(breakdown.teaSecondsTotal || 0) + Number(breakdown.catalyst?.totalSeconds || 0);
        const net = Math.max(0, positive - Number(breakdown.offsetSecondsTotal || 0));
        costRows.push({ itemHrid: "", name: isZh ? "单件耗时" : "Time per item", sub: `${formatAutoDuration(net)} ÷ ${formatPreciseNumber(breakdown.expectedOutputCount)}`, value: formatAutoDuration(breakdown.unitSeconds), color: "#f4f6ff" });
        appendIctimeRowsSection(panel, isZh ? "材料与耗时" : "Materials and time", costRows, "#8aa4ff");
        return true;
    }

    function renderIctimeDungeonBreakdown(panel, breakdown) {
        appendIctimeMetricGrid(panel, breakdown);
        const outputLabel = breakdown.itemType === "combat_drop" ? (isZh ? "24小时期望数量" : "Expected per 24h") : (isZh ? "每轮期望数量" : "Expected per run");
        appendIctimeRowsSection(panel, isZh ? "地牢产出" : "Dungeon output", [{
            itemHrid: "",
            name: outputLabel,
            sub: breakdown.itemType === "combat_drop"
                ? (isZh ? "时间计算器中配置的每日数量" : "Configured daily quantity")
                : `${isZh ? "队伍" : "Party"} ${breakdown.partyCount}${isZh ? "人" : ""} · ${isZh ? "宝箱倍率" : "Chest multiplier"} ×${formatNumber(breakdown.chestQuantityMultiplier)}`,
            value: formatNumber(breakdown.expectedCount),
            color: "#71d7a0",
        }], "#71d7a0");
        const rows = [];
        rows.push({ itemHrid: "", name: breakdown.itemType === "combat_drop" ? (isZh ? "统计周期" : "Period") : (isZh ? "地牢用时" : "Dungeon time"), sub: breakdown.itemType === "combat_drop" ? (isZh ? "固定按24小时" : "Fixed 24 hours") : "", value: formatAutoDuration(breakdown.runSeconds || 86400), color: "#9fb5ff" });
        if (breakdown.entryKey) rows.push({ itemHrid: breakdown.entryKey.itemHrid, name: getSafePanelItemName(breakdown.entryKey.itemHrid), sub: isZh ? "入场钥匙成本 · 已计入宝箱倍率" : "Entry key cost · chest multiplier included", value: formatAutoDuration(breakdown.entryKey.totalSeconds), color: "#9fb5ff" });
        for (const item of breakdown.consumables || []) {
            const typeLabel = item.type === "food" ? (isZh ? "食物" : "Food") : (isZh ? "饮料" : "Drink");
            rows.push({ itemHrid: item.itemHrid, name: getSafePanelItemName(item.itemHrid), sub: `${typeLabel} · ${formatNumber(item.perHour)}/${isZh ? "小时" : "h"} × ${formatNumber(item.count / Math.max(item.perHour, 0.0001))}${isZh ? "小时" : "h"} = ${formatNumber(item.count)}${isZh ? "个" : ""}\n${formatNumber(item.count)} × ${formatAutoDuration(item.secondsPerItem)}`, value: formatAutoDuration(item.totalSeconds), color: item.type === "food" ? "#ffd27d" : "#c9a4ff" });
        }
        if (breakdown.itemType === "refinement_chest") {
            rows.push({ itemHrid: "", name: isZh ? "每普通箱总耗时" : "Total per normal chest", sub: `${formatAutoDuration(breakdown.totalSeconds)} ÷ ${formatNumber(breakdown.chestQuantityMultiplier)}`, value: formatAutoDuration(breakdown.totalSecondsPerNormalChest), color: "#9fb5ff" });
            rows.push({ itemHrid: "", name: isZh ? "普通箱耗时抵扣" : "Normal chest deduction", sub: isZh ? "扣除同地牢普通箱的完整耗时" : "Deduct full normal chest time", value: `−${formatAutoDuration(breakdown.normalChestSecondsPerChest)}`, color: "#ffb36b" });
            const remainder = Math.max(0, breakdown.totalSecondsPerNormalChest - breakdown.normalChestSecondsPerChest);
            rows.push({ itemHrid: "", name: isZh ? "精炼箱剩余耗时" : "Refinement remainder", sub: `${formatAutoDuration(remainder)} ÷ ${formatNumber(breakdown.refinementExpectedCountPerNormalChest)}${isZh ? "个精炼箱" : " refinement chests"}`, value: formatAutoDuration(breakdown.unitSeconds), color: "#f4f6ff" });
        } else {
            rows.push({ itemHrid: "", name: isZh ? "本轮合计" : "Total", sub: `${formatAutoDuration(breakdown.totalSeconds)} ÷ ${formatNumber(breakdown.expectedCount)}`, value: formatAutoDuration(breakdown.unitSeconds), color: "#f4f6ff" });
        }
        appendIctimeRowsSection(panel, isZh ? "耗时构成" : "Time composition", rows, "#8aa4ff");
        return true;
    }

    function renderIctimeConsumableBreakdown(panel, itemHrid, detail) {
        if (!detail) return false;
        const rows = [];
        if (detail.hp > 0) rows.push({ itemHrid, name: isZh ? "回血性价比" : "HP value", sub: `${formatNumber(detail.hp)} HP ÷ ${formatAutoDuration(detail.baseSeconds)}`, value: `${formatNumber(detail.baseHpPerSecond)} HP/${isZh ? "秒" : "s"}`, color: "#71d7a0" });
        if (detail.mp > 0) rows.push({ itemHrid, name: isZh ? "回蓝性价比" : "MP value", sub: `${formatNumber(detail.mp)} MP ÷ ${formatAutoDuration(detail.baseSeconds)}`, value: `${formatNumber(detail.baseMpPerSecond)} MP/${isZh ? "秒" : "s"}`, color: "#79b9ff" });
        for (const saving of detail.attachedRareSavings || []) rows.push({ itemHrid: saving.itemHrid, name: getSafePanelItemName(saving.itemHrid), sub: `${isZh ? "附带期望" : "Attached expectation"} ${formatNumber(saving.attachedCount)} × ${formatAutoDuration(saving.targetSeconds)}`, value: `−${formatAutoDuration(saving.savedSeconds)}`, color: "#ffb36b" });
        if (detail.adjustedSeconds > 0 && detail.attachedRareSavingsSeconds > 0) {
            const adjustedValues = [];
            if (detail.adjustedHpPerSecond > 0) adjustedValues.push(`${formatNumber(detail.adjustedHpPerSecond)} HP/${isZh ? "秒" : "s"}`);
            if (detail.adjustedMpPerSecond > 0) adjustedValues.push(`${formatNumber(detail.adjustedMpPerSecond)} MP/${isZh ? "秒" : "s"}`);
            rows.push({ itemHrid, name: isZh ? "扣除附带收益后" : "After attached savings", sub: `${formatAutoDuration(detail.baseSeconds)} − ${formatAutoDuration(detail.attachedRareSavingsSeconds)} = ${formatAutoDuration(detail.adjustedSeconds)}`, value: adjustedValues.join(" · "), color: "#76d7bf" });
        }
        appendIctimeRowsSection(panel, isZh ? "消耗品性价比" : "Consumable value", rows, "#76d7bf");
        return rows.length > 0;
    }

    function renderIctimeSpecialValueBreakdown(panel, itemHrid, renderData) {
        if (renderData.coinificationBreakdown) {
            const detail = renderData.coinificationBreakdown;
            appendIctimeRowsSection(panel, isZh ? "点金产出" : "Coinification output", [{
                itemHrid: "/items/coin",
                name: isZh ? "期望金币" : "Expected coins",
                sub: `${isZh ? "基础产出" : "Base output"} ${formatNumber(detail.outputCount)} · ${isZh ? "效率" : "Efficiency"} ×${formatNumber(detail.efficiencyMultiplier)} · ${isZh ? "成功率" : "Success"} ${formatPercent(detail.successChance * 100, 2)}`,
                value: formatNumber(detail.expectedCoinCount),
                color: "#ffd27d",
            }], "#ffd27d");
            appendIctimeRowsSection(panel, isZh ? "耗时构成" : "Time composition", [{
                itemHrid: detail.sourceItemHrid,
                name: getSafePanelItemName(detail.sourceItemHrid),
                sub: isZh ? "点金来源 · 当前规则时间为 0" : "Coinification source · currently zero time",
                value: formatAutoDuration(detail.sourceSeconds),
                color: "#9fb5ff",
            }, {
                itemHrid: "",
                name: isZh ? "点金动作" : "Coinification action",
                sub: isZh ? "单次动作耗时" : "Time per action",
                value: formatAutoDuration(detail.actionSeconds),
                color: "#9fb5ff",
            }, ...(detail.teaSecondsTotal > 0 ? [{
                itemHrid: "",
                name: isZh ? "炼金茶" : "Alchemy tea",
                sub: isZh ? "本次行动茶成本合计" : "Tea cost for this action",
                value: formatAutoDuration(detail.teaSecondsTotal),
                color: "#c9a4ff",
            }] : []), {
                itemHrid: "/items/coin",
                name: isZh ? "100万金币" : "1M coins",
                sub: `${formatAutoDuration(detail.totalSeconds)} ÷ ${formatNumber(detail.expectedCoinCount)} × 1M`,
                value: formatAutoDuration(detail.secondsPerMillion),
                color: "#f4f6ff",
            }], "#8aa4ff");
            return true;
        }
        if (renderData.guildTokenBreakdown?.length) {
            const rows = renderData.guildTokenBreakdown.map((entry) => ({
                itemHrid: entry.creditItemHrid,
                name: `${isZh ? "1代币" : "1 token"}（${isZh ? entry.labelZh : entry.labelEn}）`,
                sub: `${getSafePanelItemName(entry.sourceItemHrid)} → ${getGuildCreditDisplayName(entry.creditItemHrid)}`,
                value: formatGuildCreditDuration(entry.secondsPerToken),
                color: "#8ed7c7",
            }));
            appendIctimeRowsSection(panel, isZh ? "公会代币折算" : "Guild token value", rows, "#8ed7c7");
            return true;
        }
        if (renderData.skillingScrollBreakdown) {
            const detail = renderData.skillingScrollBreakdown;
            if (detail.routes) {
                for (const route of detail.routes) {
                    const category = route.category === "gathering"
                        ? (isZh ? "采集" : "Gathering")
                        : (isZh ? "制作" : "Production");
                    const sourceName = route.sourceHrid ? getSafePanelItemName(route.sourceHrid) : route.actionName;
                    const rows = route.outputSavings.map((entry) => ({
                        itemHrid: entry.itemHrid,
                        name: getSafePanelItemName(entry.itemHrid),
                        sub: `+${formatPreciseNumber(entry.extraItemCount)} × ${formatAutoDuration(entry.secondsPerItem)}`,
                        value: formatAutoDuration(entry.savedSeconds),
                        color: "#71d7a0",
                    }));
                    rows.push({
                        name: isZh ? "等效节省时间" : "Equivalent time saved",
                        sub: formatAutoDuration(route.durationSeconds),
                        value: formatAutoDuration(route.savedSeconds),
                        color: "#ffd27d",
                    });
                    appendIctimeRowsSection(panel, `${category} · ${sourceName}`, rows, "#ffd27d");
                }
                return true;
            }
            if (detail.comparisonMode === "gourmet_extra_output") {
                appendIctimeRowsSection(panel, isZh ? "卷轴收益" : "Scroll value", [{
                    itemHrid: detail.baseItemHrid,
                    name: detail.baseItemName || getSafePanelItemName(detail.baseItemHrid),
                    sub: `${isZh ? "基准单件时间" : "Base time per item"} ${formatAutoDuration(detail.baseSecondsPerItem)}\n${formatAutoDuration(detail.durationSeconds)}${isZh ? "内产量" : " output"} ${formatNumber(detail.baseOutputCount)} → ${formatNumber(detail.buffedOutputCount)}\n${isZh ? "额外产出" : "Extra output"} ${formatNumber(detail.extraItemCount)} × ${formatAutoDuration(detail.baseSecondsPerItem)}`,
                    value: formatAutoDuration(detail.savedSeconds),
                    color: "#ffd27d",
                }], "#ffd27d");
                return true;
            }
            const rows = (detail.outputSavings || []).map((entry) => ({
                itemHrid: entry.itemHrid,
                name: entry.itemName || getSafePanelItemName(entry.itemHrid),
                sub: `${isZh ? "持续" : "Duration"} ${formatAutoDuration(detail.durationSeconds)} · ${formatNumber(Math.abs(entry.extraItemCount))} × ${formatAutoDuration(entry.secondsPerItem)}`,
                value: `${entry.extraItemCount >= 0 ? "+" : "−"}${formatNumber(Math.abs(entry.extraItemCount))} · ${entry.savedSeconds >= 0 ? "+" : "−"}${formatAutoDuration(Math.abs(entry.savedSeconds))}`,
                color: entry.savedSeconds >= 0 ? "#71d7a0" : "#ffb36b",
            }));
            if (!rows.length) rows.push({
                itemHrid: detail.baseItemHrid,
                name: detail.baseItemName || getSafePanelItemName(detail.baseItemHrid),
                sub: `${isZh ? "持续" : "Duration"} ${formatAutoDuration(detail.durationSeconds)} · ${isZh ? "基础单件" : "Base per item"} ${formatAutoDuration(detail.baseSecondsPerItem)}${detail.buffedSecondsPerItem > 0 ? ` → ${formatAutoDuration(detail.buffedSecondsPerItem)}` : ""}`,
                value: `+${formatNumber(detail.extraItemCount)}`,
                color: "#71d7a0",
            });
            rows.push({
                itemHrid,
                name: isZh ? "等效节省时间" : "Equivalent time saved",
                sub: isZh ? "所有直接产出与加工副产物合计" : "Total direct and processed outputs",
                value: formatAutoDuration(detail.savedSeconds),
                color: "#ffd27d",
            });
            appendIctimeRowsSection(panel, isZh ? "卷轴收益" : "Scroll value", rows, "#ffd27d");
            return true;
        }
        return false;
    }

    function appendIctimeSupplementRows(panel, itemHrid, renderData) {
        const formatCompactRareCount = (count) => {
            const numeric = Number(count || 0);
            if (numeric > 1000) {
                return `${(numeric / 1000).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}k`;
            }
            return formatAttachedRareNumber(numeric);
        };
        const rareRows = [];
        for (const targetRareHrid of ATTACHED_RARE_TARGET_ITEM_HRIDS) {
            const amount = getAttachedRareYieldPerItem(itemHrid, targetRareHrid);
            if (!(amount > 0)) continue;
            rareRows.push({ itemHrid: targetRareHrid, name: `1${getAttachedRareLabel(targetRareHrid)}`, sub: isZh ? "附加稀有材料" : "Attached rare", value: `${formatCompactRareCount(1 / amount)}${isZh ? "个产物" : " items"}`, color: "#d6a8ff" });
        }
        appendIctimeRowsSection(panel, isZh ? "附加稀有材料" : "Attached rares", rareRows, "#d6a8ff");

        const scrollRows = getVisibleItemScrollValueEntries(itemHrid).map((entry) => {
            if (entry.comparisonMode === "gourmet_extra_output") {
                return {
                    itemHrid: entry.scrollItemHrid,
                    name: getScrollShortName(entry.scrollItemHrid),
                    sub: `${formatAutoDuration(entry.durationSeconds)}${isZh ? "内" : ""} ${formatNumber(entry.baseOutputCount)} → ${formatNumber(entry.buffedOutputCount)}\n${isZh ? "额外产出" : "Extra output"} ${formatNumber(entry.extraItemCount)} × ${formatAutoDuration(entry.secondsPerItem)}`,
                    value: formatAutoDuration(entry.savedSeconds),
                    color: "#ffd27d",
                };
            }
            if (entry.comparisonMode === "equal_output") {
                const inputHrids = new Set([
                    ...(entry.baseCosts?.inputs || []).map((input) => input.itemHrid),
                    ...(entry.buffedCosts?.inputs || []).map((input) => input.itemHrid),
                ]);
                const materialParts = Array.from(inputHrids).map((inputHrid) => {
                    const baseInput = (entry.baseCosts?.inputs || []).find((input) => input.itemHrid === inputHrid);
                    const buffedInput = (entry.buffedCosts?.inputs || []).find((input) => input.itemHrid === inputHrid);
                    return `${baseInput?.itemName || buffedInput?.itemName || getSafePanelItemName(inputHrid)} ${formatNumber(baseInput?.count || 0)} → ${formatNumber(buffedInput?.count || 0)}`;
                });
                return {
                    itemHrid: entry.scrollItemHrid,
                    name: getScrollShortName(entry.scrollItemHrid),
                    sub: `${formatAutoDuration(entry.durationSeconds)}${isZh ? "无卷轴产量" : " base output"} ${formatNumber(entry.targetOutputCount)} · ${isZh ? "同量动作" : "equal-output actions"} ${formatNumber(entry.baseActionCount)} → ${formatNumber(entry.buffedActionCount)}\n${materialParts.join(" · ")}${materialParts.length ? "\n" : ""}${isZh ? "制作时间" : "Production time"} ${formatAutoDuration(entry.baseTotalSeconds)} → ${formatAutoDuration(entry.buffedTotalSeconds)}`,
                    value: formatAutoDuration(entry.savedSeconds),
                    color: "#ffd27d",
                };
            }
            const outputParts = (entry.outputSavings || []).map((output) =>
                `${output.extraItemCount >= 0 ? "+" : "−"}${formatPreciseNumber(Math.abs(output.extraItemCount))} ${output.itemName || getSafePanelItemName(output.itemHrid)} = ${output.savedSeconds >= 0 ? "+" : "−"}${formatAutoDuration(Math.abs(output.savedSeconds))}`
            );
            return {
                itemHrid: entry.scrollItemHrid,
                name: getScrollShortName(entry.scrollItemHrid),
                sub: outputParts.length ? outputParts.join("\n") : (isZh ? "卷轴等效节省" : "Equivalent saving"),
                value: formatAutoDuration(entry.savedSeconds),
                color: "#ffd27d",
            };
        });
        appendIctimeRowsSection(panel, isZh ? "卷轴收益" : "Scroll value", scrollRows, "#ffd27d");

        const paybackInfo = getLifeEquipmentPaybackInfo(itemHrid);
        const paybackRows = [];
        if (paybackInfo) {
            const formatCount = (count) => {
                const rounded = Math.ceil(Number(count || 0));
                return rounded > 1000 ? `${(rounded / 1000).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}k` : String(rounded);
            };
            for (const entry of [...paybackInfo.rareEntries, paybackInfo.essenceEntry]) {
                const quantityFormula = entry.fixedSingle
                    ? (isZh ? "固定按 1 个材料计算" : "Fixed at 1 material")
                    : (isZh
                        ? `实际数量 = ${formatNumber(entry.baseCount)} × (1 − 工匠节约 ${formatPercent(entry.resourceSavingFraction * 100, 2)}) = ${formatNumber(entry.count)}`
                        : `Actual quantity = ${formatNumber(entry.baseCount)} × (1 − ${formatPercent(entry.resourceSavingFraction * 100, 2)} artisan saving) = ${formatNumber(entry.count)}`);
                const materialFormula = isZh
                    ? `材料时间 = ${formatNumber(entry.count)} × ${formatAutoDuration(entry.secondsPerItem)} = ${formatAutoDuration(entry.acquisitionSeconds)}`
                    : `Material time = ${formatNumber(entry.count)} × ${formatAutoDuration(entry.secondsPerItem)} = ${formatAutoDuration(entry.acquisitionSeconds)}`;
                const targetFormulas = entry.paybackTargets.flatMap((target) => [
                    isZh
                        ? `${target.itemName}单件节省 = ${formatAutoDuration(target.baselineSeconds)} − ${formatAutoDuration(target.improvedSeconds)} = ${formatAutoDuration(target.savedSeconds)}`
                        : `${target.itemName} saved per item = ${formatAutoDuration(target.baselineSeconds)} − ${formatAutoDuration(target.improvedSeconds)} = ${formatAutoDuration(target.savedSeconds)}`,
                    isZh
                        ? `回本 = ${formatAutoDuration(entry.acquisitionSeconds)} ÷ ${formatAutoDuration(target.savedSeconds)} = ${formatCount(target.count)}个${target.itemName}`
                        : `Payback = ${formatAutoDuration(entry.acquisitionSeconds)} ÷ ${formatAutoDuration(target.savedSeconds)} = ${formatCount(target.count)} ${target.itemName}`,
                ]);
                paybackRows.push({ itemHrid: entry.itemHrid, name: entry === paybackInfo.essenceEntry ? (isZh ? "全部精华" : "All essence") : `1${ATTACHED_RARE_LABEL_ZH[entry.itemHrid] || entry.itemName}`, sub: [quantityFormula, materialFormula, ...targetFormulas].join("\n"), value: entry.paybackTargets.map((target) => `${formatCount(target.count)} ${target.itemName}`).join(" / "), color: "#ffb27d" });
            }
        }
        appendIctimeRowsSection(panel, isZh ? "装备回本" : "Equipment payback", paybackRows, "#ffb27d");

        const nextEnhancementPayback = getNextEnhancementPaybackInfo(itemHrid);
        const nextEnhancementRows = [];
        if (nextEnhancementPayback) {
            const formatPaybackCount = (count) => {
                const rounded = Math.ceil(Math.max(0, Number(count || 0)));
                if (rounded >= 1000000) return `${(rounded / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
                if (rounded >= 1000) return `${(rounded / 1000).toFixed(1).replace(/\.0$/, "")}K`;
                return String(rounded);
            };
            for (const entry of nextEnhancementPayback.entries) {
                for (const target of entry.targets) {
                    nextEnhancementRows.push({
                        itemHrid: target.itemHrid,
                        name: target.itemName,
                        sub: isZh
                            ? `+${entry.currentLevel} → +${entry.nextLevel} · 强化边际耗时 ${formatAutoDuration(entry.marginalSeconds)}\n单件节省 = ${formatAutoDuration(target.baselineSeconds)} − ${formatAutoDuration(target.improvedSeconds)} = ${formatAutoDuration(target.savedSeconds)}\n回本 = ${formatAutoDuration(entry.marginalSeconds)} ÷ ${formatAutoDuration(target.savedSeconds)} = ${formatPaybackCount(target.count)}${target.itemHrid ? `个${target.itemName}` : "次"}`
                            : `+${entry.currentLevel} → +${entry.nextLevel} · Marginal enhancement time ${formatAutoDuration(entry.marginalSeconds)}\nSaved per item = ${formatAutoDuration(target.baselineSeconds)} − ${formatAutoDuration(target.improvedSeconds)} = ${formatAutoDuration(target.savedSeconds)}\nPayback = ${formatAutoDuration(entry.marginalSeconds)} ÷ ${formatAutoDuration(target.savedSeconds)} = ${formatPaybackCount(target.count)}${target.itemHrid ? ` ${target.itemName}` : " attempts"}`,
                        value: `${formatPaybackCount(target.count)}${target.itemHrid ? "" : (isZh ? "次" : "")}`,
                        color: "#ffcf70",
                    });
                }
            }
        }
        appendIctimeRowsSection(panel, isZh ? "下一级强化回本" : "Next enhancement payback", nextEnhancementRows, "#ffcf70");

        const creditRows = [];
        const conversions = state.itemDetailMap?.[itemHrid]?.guildCreditConversions || [];
        for (const conversion of conversions) {
            const seconds = Number(renderData.seconds || 0) * Number(conversion.itemCount || 0) / Number(conversion.creditCount || 1);
            if (!(seconds > 0)) continue;
            creditRows.push({ itemHrid: conversion.creditItemHrid, name: `1${getGuildCreditDisplayName(conversion.creditItemHrid)}`, sub: isZh ? "兑换折算" : "Exchange value", value: formatGuildCreditDuration(seconds), color: "#8ed7c7" });
        }
        appendIctimeRowsSection(panel, isZh ? "信用点" : "Guild credit", creditRows, "#8ed7c7");

        if (renderData.loadoutText) appendIctimeRowsSection(panel, isZh ? "来源与配装" : "Source and loadout", [{ itemHrid, name: isZh ? "当前计算来源" : "Current source", sub: renderData.loadoutText, value: "", color: "#9fb5ff" }], "#9fb5ff");
    }

    function appendIctimeTeaRecommendation(panel, itemHrid, breakdown) {
        const recommendation = getItemTeaRecommendation(itemHrid, breakdown);
        if (!recommendation) return false;
        const rows = recommendation.itemHrids.map((hrid) => ({
            itemHrid: hrid, name: getSafePanelItemName(hrid),
        }));
        const saved = recommendation.savedSeconds;
        const savedTime = saved < 0.01
            ? `${formatPreciseNumber(saved)}${isZh ? "秒" : " s"}`
            : formatAutoDuration(saved);
        const current = formatAutoDuration(recommendation.currentSeconds);
        const proposed = formatAutoDuration(recommendation.unitSeconds);
        let comparison = `${current} → ${proposed}`;
        if (current === proposed) {
            const precision = Math.max(0, 1 - Math.floor(Math.log10(saved)));
            comparison = `${recommendation.currentSeconds.toFixed(precision)} → ${recommendation.unitSeconds.toFixed(precision)}${isZh ? "秒" : " s"}`;
        }
        rows.push({
            name: isZh ? "单件净耗时" : "Net time per item",
            sub: comparison,
            value: isZh ? `省 ${savedTime}` : `${savedTime} saved`,
            color: "#71d7a0",
        });
        appendIctimeRowsSection(panel, isZh ? "推荐用茶" : "Recommended teas", rows, "#71d7a0");
        return true;
    }

    function renderIctimeDetailPanelContent(panel, itemHrid, renderData, displayedQuantity = 0) {
        panel.querySelectorAll("section, .ictime-detail-columns, .ictime-detail-page-tabs, .ictime-detail-pages, .ictime-quantity-total-card").forEach((section) => section.remove());
        panel.dataset.ictimeDisplayedQuantity = String(Number(displayedQuantity || 0));
        if (!renderData) {
            appendIctimeDetailSection(panel, isZh ? "状态" : "Status", isZh ? "无法计算此物品" : "Unable to calculate this item", "#ffbc7d");
            return;
        }
        if (renderData.unavailable) {
            appendIctimeDetailSection(panel, isZh ? "状态" : "Status", renderData.failureReason || (isZh ? "计算不可用" : "Unavailable"), "#ffbc7d");
            return;
        }
        const columns = document.createElement("div");
        columns.className = "ictime-detail-columns";
        columns.style.cssText = "display:grid;grid-template-columns:minmax(0,1fr);align-items:start";
        panel.appendChild(columns);
        const mainColumn = createIctimePanelColumn("ictime-detail-main");
        const supplementColumn = createIctimePanelColumn("ictime-detail-supplement");
        columns.append(mainColumn, supplementColumn);
        const usedStructuredBreakdown = renderIctimeStructuredBreakdown(mainColumn, renderData.structuredBreakdown) ||
            renderIctimeSpecialValueBreakdown(mainColumn, itemHrid, renderData);
        appendIctimeQuantityTotalCard(mainColumn, Number(renderData.seconds || renderData.structuredBreakdown?.unitSeconds || 0), displayedQuantity, renderData.structuredBreakdown);
        const timeText = Number.isFinite(renderData.seconds) && renderData.seconds > 0
            ? (renderData.isEssence ? `1个：${formatAutoDuration(renderData.seconds)}\n500个：${formatAutoDuration(renderData.seconds * 500)}` : `1个：${formatAutoDuration(renderData.seconds)}`)
            : "";
        if (!usedStructuredBreakdown) {
            appendIctimeDetailSection(mainColumn, isZh ? "时间" : "Time", timeText);
            appendIctimeDetailSection(mainColumn, isZh ? "耗时构成" : "Time composition", renderData.detailText);
        }
        const usedStructuredConsumable = renderIctimeConsumableBreakdown(supplementColumn, itemHrid, renderData.consumableBreakdown);
        if (!usedStructuredConsumable) appendIctimeDetailSection(supplementColumn, isZh ? "消耗品" : "Consumables", [renderData.consumableText, renderData.consumableAdjustedText].filter(Boolean).join("\n"), "#76d7bf");
        if (renderData.structuredBreakdown?.kind === "dungeon_material") {
            appendIctimeDungeonCreditRows(supplementColumn, renderData.structuredBreakdown);
        }
        appendIctimeSupplementRows(supplementColumn, itemHrid, renderData);
        if (!renderData.structuredBreakdown) appendIctimeDetailSection(supplementColumn, isZh ? "其他" : "Other", renderData.extraText);
        const timeShareColumn = createIctimePanelColumn("ictime-detail-time-share");
        const hasTeaRecommendation = appendIctimeTeaRecommendation(timeShareColumn, itemHrid, renderData.structuredBreakdown);
        const hasTimeShare = appendIctimeTimeShareSection(timeShareColumn, itemHrid, Number(renderData.enhancementLevel || 0));
        const hasThirdColumn = hasTeaRecommendation || hasTimeShare;
        const hasSupplements = hasTeaRecommendation || Boolean(supplementColumn.children.length);
        supplementColumn.style.display = hasSupplements ? "block" : "none";
        if (hasThirdColumn) columns.appendChild(timeShareColumn);
        const columnCount = 1 + (hasSupplements ? 1 : 0) + (hasThirdColumn ? 1 : 0);
        panel.dataset.ictimeWide = columnCount > 1 ? "true" : "false";
        panel.dataset.ictimeColumnCount = String(columnCount);
        columns.style.gridTemplateColumns = columnCount > 1 && window.innerWidth >= 920
            ? `repeat(${columnCount}, minmax(0,1fr))`
            : "minmax(0,1fr)";
        columns.style.borderTop = "1px solid rgba(151,165,210,.16)";
        if (columnCount > 1 && window.innerWidth >= 920) {
            Array.from(columns.children).slice(1).forEach((column) => {
                column.style.borderLeft = "1px solid rgba(151,165,210,.16)";
            });
        }
    }

    function updateIctimeDetailPanelQuantity(panel, displayedQuantity, renderData) {
        if (Number(panel.dataset.ictimeDisplayedQuantity || 0) === displayedQuantity) return;
        panel.dataset.ictimeDisplayedQuantity = String(displayedQuantity);
        panel.querySelector(".ictime-quantity-total-card")?.remove();
        if (renderData) {
            const column = panel.querySelector(".ictime-detail-main") || panel;
            appendIctimeQuantityTotalCard(column, Number(renderData.seconds || renderData.structuredBreakdown?.unitSeconds || 0), displayedQuantity, renderData.structuredBreakdown);
        }
    }

    function refreshIctimeDetailPanelContent(panel, tooltip, itemHrid, enhancementLevel, calculationRevision) {
        if (panel.dataset.ictimePendingRevision === calculationRevision) return;
        panel.dataset.ictimePendingRevision = calculationRevision;
        const requestId = ++state.detailPanelRequestId;
        setTimeout(() => {
            if (state.detailPanelRequestId !== requestId || !panel.isConnected) return;
            delete panel.dataset.ictimePendingRevision;
            if ((!state.detailShortcutHeld && !isAutoShowTimePanelEnabled()) || !isIctimeTooltipVisible(tooltip)) return;
            const renderData = getTooltipRenderData(itemHrid, enhancementLevel);
            if (state.detailPanelRequestId !== requestId || !panel.isConnected) return;
            renderIctimeDetailPanelContent(panel, itemHrid, renderData, getTooltipDisplayedQuantity(tooltip));
            panel.dataset.ictimeCalculationRevision = calculationRevision;
            if (positionIctimeDetailPanel(panel, tooltip)) panel.style.visibility = "visible";
        }, 30);
    }

    function showIctimeDetailPanel(tooltip) {
        if ((!state.detailShortcutHeld && !isAutoShowTimePanelEnabled()) || !tooltip?.isConnected) return;
        const tooltipHrid = tooltip.dataset.ictimeItemHrid || getItemHridFromTooltip(tooltip);
        const itemHrid = tooltipHrid || (isAutoShowTimePanelEnabled() && getRecentHoveredItemHrid(1200));
        if (!itemHrid) return;
        const isOtherItemHovered = () => {
            const hoveredHrid = getRecentHoveredItemHrid(1200);
            return isAutoShowTimePanelEnabled() && hoveredHrid && hoveredHrid !== itemHrid;
        };
        if (isOtherItemHovered()) return;
        const enhancementLevel = getItemEnhancementLevelFromTooltip(tooltip);
        const panelKey = `${itemHrid}#${Math.max(0, Number(enhancementLevel || 0))}`;
        const calculationRevision = String(state.calculationRevision);
        if (state.detailPanel?.isConnected && state.activeDetailTooltip === tooltip &&
            state.detailPanel.dataset.ictimePanelKey === panelKey) {
            const panel = state.detailPanel;
            if (panel.dataset.ictimeCalculationRevision !== calculationRevision) {
                refreshIctimeDetailPanelContent(panel, tooltip, itemHrid, enhancementLevel, calculationRevision);
            } else {
                updateIctimeDetailPanelQuantity(panel, getTooltipDisplayedQuantity(tooltip), state.itemTooltipDataCache.get(panelKey));
            }
            if (positionIctimeDetailPanel(panel, tooltip)) panel.style.visibility = "visible";
            return;
        }
        const cachedRenderData = state.itemTooltipDataCache.get(panelKey);
        // Keep the automatic preview light while the pointer crosses items.
        const hoverWait = !state.detailShortcutHeld && state.lastHoveredItemHrid === itemHrid
            ? Math.max(0, 160 - (Date.now() - state.lastHoveredItemAt))
            : 0;
        const tooltipItemName = Array.from(tooltip.querySelectorAll("div.ItemTooltipText_name__2JAHA span"))
            .map((node) => (node.textContent || "").trim())
            .find(Boolean) || "";
        hideIctimeDetailPanel();
        const requestId = ++state.detailPanelRequestId;
        const panel = document.createElement("aside");
        panel.className = "ictime-detail-panel";
        panel.dataset.ictimeOwner = instanceId;
        panel.dataset.ictimePanelKey = panelKey;
        panel.dataset.ictimeCalculationRevision = calculationRevision;
        panel.style.cssText = "position:fixed;left:-10000px;top:-10000px;visibility:hidden;z-index:2147483000;max-height:calc(100vh - 24px);overflow:hidden;box-sizing:border-box;border:1px solid rgba(142,160,220,.42);border-left:4px solid #758cff;border-radius:10px;background:linear-gradient(145deg,rgba(31,35,53,.985),rgba(17,20,33,.985));box-shadow:0 18px 48px rgba(0,0,0,.5),0 2px 8px rgba(0,0,0,.35);font-family:inherit;pointer-events:none";
        const header = document.createElement("header");
        header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 12px;background:rgba(83,99,157,.24)";
        const titleGroup = document.createElement("div");
        titleGroup.style.cssText = "display:flex;min-width:0;align-items:center;gap:9px";
        const iconFrame = document.createElement("div");
        iconFrame.style.cssText = "display:grid;width:28px;height:28px;flex:0 0 28px;place-items:center;overflow:hidden;border:1px solid rgba(154,174,255,.3);border-radius:6px;background:rgba(16,20,35,.72)";
        const iconHref = getIconHrefByItemHrid(itemHrid);
        if (iconHref) {
            iconFrame.appendChild(createIconSvg(iconHref, 24));
        } else {
            iconFrame.textContent = "?";
            iconFrame.style.color = "#b8c6ff";
            iconFrame.style.fontWeight = "700";
        }
        const title = document.createElement("strong");
        title.textContent = tooltipItemName || getLocalizedItemName(itemHrid, state.itemDetailMap?.[itemHrid]?.name || itemHrid);
        title.style.cssText = "min-width:0;overflow:hidden;color:#fff;font-size:14px;text-overflow:ellipsis;white-space:nowrap";
        const badge = document.createElement("span");
        badge.className = "ictime-detail-header-badge";
        badge.textContent = state.detailShortcutHeld ? "SHIFT" : "";
        badge.style.cssText = "flex:0 0 auto;padding:2px 6px;border:1px solid rgba(150,170,255,.55);border-radius:999px;color:#b8c6ff;font:700 9px/1.2 monospace";
        titleGroup.append(iconFrame, title);
        header.append(titleGroup, badge);
        panel.appendChild(header);
        appendIctimeDetailSection(panel, isZh ? "状态" : "Status", isZh ? "计算中…" : "Calculating…", "#ffd27d");
        document.body.appendChild(panel);
        state.detailPanel = panel;
        state.activeDetailTooltip = tooltip;
        state.activeBattleLootItemHrid = getBattleLootTooltipHrid(itemHrid);
        updateBattleLootPanelStatus(panel, itemHrid);
        const displayedQuantity = getTooltipDisplayedQuantity(tooltip);
        if (cachedRenderData !== undefined && !hoverWait) {
            renderIctimeDetailPanelContent(panel, itemHrid, cachedRenderData, displayedQuantity);
        }
        const revealWhenPositioned = (attempt = 0) => {
            if (state.detailPanelRequestId !== requestId || !panel.isConnected) return;
            if (positionIctimeDetailPanel(panel, tooltip)) {
                panel.style.visibility = "visible";
                return;
            }
            if (attempt < 8) requestAnimationFrame(() => revealWhenPositioned(attempt + 1));
        };
        requestAnimationFrame(() => revealWhenPositioned());
        if (cachedRenderData !== undefined && !hoverWait) return;
        setTimeout(() => {
            if ((!state.detailShortcutHeld && !isAutoShowTimePanelEnabled()) || state.detailPanelRequestId !== requestId || !panel.isConnected) return;
            if (isOtherItemHovered()) return;
            const renderData = cachedRenderData ?? getTooltipRenderData(itemHrid, enhancementLevel);
            if ((!state.detailShortcutHeld && !isAutoShowTimePanelEnabled()) || state.detailPanelRequestId !== requestId || !panel.isConnected) return;
            if (isOtherItemHovered()) return;
            renderIctimeDetailPanelContent(panel, itemHrid, renderData, getTooltipDisplayedQuantity(tooltip));
            if (positionIctimeDetailPanel(panel, tooltip)) panel.style.visibility = "visible";
        }, Math.max(cachedRenderData === undefined ? 30 : 0, hoverWait));
    }

    function decorateTooltip(tooltip) {
        runUiGuarded("decorateTooltip", () => {
            if (state.isShutDown || !tooltip?.isConnected) {
                return;
            }
            const contentContainer = getTooltipContentContainer(tooltip);
            const anchor = tooltip.querySelector('a[href*="#"]');
            const hasItemName = tooltip.querySelectorAll("div.ItemTooltipText_name__2JAHA span").length > 0;
            if (!contentContainer && !anchor && !hasItemName) {
                return;
            }
            const itemHrid = getItemHridFromTooltip(tooltip);
            if (!itemHrid) {
                console.debug("[ICTime] tooltip item not recognized", {
                    version: window.__ICTIME_VERSION__,
                    firstLine: (tooltip.innerText || "").split(/\n/u)[0]?.trim() || "",
                    text: (tooltip.innerText || "").slice(0, 300),
                    lastHoveredItemHrid: state.lastHoveredItemHrid || "",
                });
                return;
            }
            const enhancementLevel = getItemEnhancementLevelFromTooltip(tooltip);
            tooltip.dataset.ictimeItemHrid = itemHrid;
            tooltip.dataset.ictimeVersion = window.__ICTIME_VERSION__ || "";
            if (!contentContainer) {
                return;
            }
            contentContainer.querySelectorAll('[class^="ictime-"], [class*=" ictime-"]').forEach((node) => {
                if (!node.classList.contains("ictime-hold-hint")) node.remove();
            });
            const hintLabel = ensureTooltipLabel(contentContainer, "ictime-hold-hint", "0.72rem");
            const hintText = isAutoShowTimePanelEnabled()
                ? (isZh ? "ICTime 时间面板已自动显示" : "ICTime time panel is shown automatically")
                : (isZh ? "按住 Shift 查看 ICTime 详情" : "Hold Shift for ICTime details");
            if (hintLabel.textContent !== hintText) hintLabel.textContent = hintText;
            hintLabel.style.color = "#555c78";
            hintLabel.style.marginTop = "4px";
            if (!state.detailShortcutHeld && !isAutoShowTimePanelEnabled()) return;
            if (isMissingDerivedRuntimeState()) ensureRuntimeStateFresh();
            if (!state.actionDetailMap || !state.itemDetailMap) return;
            showIctimeDetailPanel(tooltip);
            return;
            const renderData = getTooltipRenderData(itemHrid, enhancementLevel);
            if (renderData.unavailable) {
                const label = ensureTooltipLabel(contentContainer, "ictime-label", "0.75rem");
                label.textContent = renderData.isEnhancedEquipment
                    ? (isZh ? "ICTime: 强化信息不可用" : "ICTime: Enhancing unavailable")
                    : (isZh ? "ICTime: 已截断" : "ICTime: Truncated");
                const detailLabel = ensureTooltipLabel(contentContainer, "ictime-detail", "0.72rem");
                detailLabel.textContent = renderData.isEnhancedEquipment ? "" : renderData.failureReason;
                detailLabel.style.display = detailLabel.textContent ? "" : "none";
                const attachedRareLabel = ensureTooltipLabel(contentContainer, "ictime-attached-rare", "0.72rem");
                attachedRareLabel.textContent = "";
                attachedRareLabel.style.display = "none";
                const loadoutLabel = ensureTooltipLabel(contentContainer, "ictime-loadout", "0.72rem");
                loadoutLabel.textContent = "";
                loadoutLabel.style.display = "none";
                const consumableLabel = ensureTooltipLabel(contentContainer, "ictime-consumable", "0.72rem");
                consumableLabel.textContent = "";
                consumableLabel.style.display = "none";
                const consumableAdjustedLabel = ensureTooltipLabel(contentContainer, "ictime-consumable-adjusted", "0.72rem");
                consumableAdjustedLabel.textContent = "";
                consumableAdjustedLabel.style.display = "none";
                const scrollLabel = ensureTooltipLabel(contentContainer, "ictime-scroll", "0.72rem");
                scrollLabel.textContent = "";
                scrollLabel.style.display = "none";
                const extraLabel = ensureTooltipLabel(contentContainer, "ictime-extra", "0.72rem");
                extraLabel.style.whiteSpace = "pre-line";
                extraLabel.textContent = "";
                extraLabel.style.display = "none";
                const paybackLabel = ensureTooltipLabel(contentContainer, "ictime-life-equipment-payback", "0.72rem");
                paybackLabel.textContent = "";
                paybackLabel.style.display = "none";
                return;
            }
            state.lastTooltipRender = {
                itemHrid,
                enhancementLevel,
                seconds: renderData.seconds,
                detailText: renderData.detailText,
                attachedRareText: renderData.attachedRareText,
                loadoutText: renderData.loadoutText,
                consumableText: renderData.consumableText,
                consumableAdjustedText: renderData.consumableAdjustedText,
                scrollText: renderData.scrollText,
                extraText: renderData.extraText,
                lifeEquipmentPaybackText: renderData.lifeEquipmentPaybackText,
                renderedAt: Date.now(),
                tooltipTextBefore: tooltip.innerText || "",
            };
            const compactMode = isTimeCalculatorCompactModeEnabled();

            const label = ensureTooltipLabel(contentContainer, "ictime-label", "0.75rem");
            label.textContent = renderData.isEnhancedEquipment
                ? (isZh ? `ICTime: 强化+${enhancementLevel}` : `ICTime: Enhance +${enhancementLevel}`)
                : renderData.isGuildCredit
                    ? (isZh ? "ICTime: \u516c\u4f1a\u4fe1\u7528\u70b9" : "ICTime: Guild credit")
                : renderData.isGuildToken
                    ? (isZh ? "ICTime: \u516c\u4f1a\u4ee3\u5e01" : "ICTime: Guild token")
                : renderData.isCoinTime
                    ? (isZh ? "ICTime: \u91d1\u5e01" : "ICTime: Coin")
                : renderData.isEssence
                    ? `Time: ${formatAutoDuration(renderData.seconds)} | Time500: ${formatAutoDuration(renderData.seconds * 500)}`
                    : `Time: ${formatAutoDuration(renderData.seconds)}`;

            if (renderData.isSkillingScroll) {
                label.textContent = isZh ? "ICTime: \u5377\u8f74\u4ef7\u503c" : "ICTime: Scroll value";
            }

            const detailLabel = ensureTooltipLabel(contentContainer, "ictime-detail", "0.72rem");
            detailLabel.textContent = renderData.isEnhancedEquipment
                ? (renderData.detailText || "")
                : (renderData.detailText || (isZh ? "战斗/其他来源暂未纳入计算" : "Combat/other sources not included"));
            if (renderData.isCoinTime && !detailLabel.textContent) {
                const coinTimeInfo = getCoinificationTimeInfo();
                const coinFailureReason = state.itemFailureReasonCache.get("/items/coin") || "";
                detailLabel.textContent = coinTimeInfo
                    ? (isZh
                        ? `1M\u91d1\u5e01\u8017\u65f6\uff1a${formatAutoDuration(coinTimeInfo.secondsPerMillion)}`
                        : `1M coins time: ${formatAutoDuration(coinTimeInfo.secondsPerMillion)}`)
                    : (isZh
                        ? `\u91d1\u5e01\u65f6\u95f4\u4e0d\u53ef\u7528${coinFailureReason ? `\uff1a${coinFailureReason}` : ""}`
                        : `Coin time unavailable${coinFailureReason ? `: ${coinFailureReason}` : ""}`);
            }

            if (renderData.isGuildCredit) {
                detailLabel.textContent = "";
            }
            if (renderData.isSkillingScroll) {
                detailLabel.textContent = "";
            }
            if (compactMode) {
                detailLabel.textContent = "";
            }
            detailLabel.style.display = detailLabel.textContent ? "" : "none";
            detailLabel.style.whiteSpace = "pre-line";

            const attachedRareLabel = ensureTooltipLabel(contentContainer, "ictime-attached-rare", "0.72rem");
            attachedRareLabel.style.whiteSpace = "pre-line";
            attachedRareLabel.textContent = renderData.attachedRareText || "";
            attachedRareLabel.style.display = renderData.attachedRareText ? "" : "none";

            const loadoutLabel = ensureTooltipLabel(contentContainer, "ictime-loadout", "0.72rem");
            loadoutLabel.style.whiteSpace = "pre-line";
            loadoutLabel.style.display = renderData.loadoutText ? "" : "none";
            loadoutLabel.textContent = renderData.loadoutText || "";

            const consumableLabel = ensureTooltipLabel(contentContainer, "ictime-consumable", "0.72rem");
            consumableLabel.textContent = renderData.consumableText || "";
            consumableLabel.style.display = renderData.consumableText ? "" : "none";

            if (compactMode && renderData.isEnhancedEquipment) {
                consumableLabel.textContent = "";
                consumableLabel.style.display = "none";
            }

            const consumableAdjustedLabel = ensureTooltipLabel(contentContainer, "ictime-consumable-adjusted", "0.72rem");
            consumableAdjustedLabel.textContent = renderData.consumableAdjustedText || "";
            consumableAdjustedLabel.style.display = renderData.consumableAdjustedText ? "" : "none";

            if (compactMode && renderData.isEnhancedEquipment) {
                consumableAdjustedLabel.textContent = "";
                consumableAdjustedLabel.style.display = "none";
            }

            const scrollLabel = ensureTooltipLabel(contentContainer, "ictime-scroll", "0.72rem");
            scrollLabel.style.whiteSpace = "pre-line";
            scrollLabel.textContent = renderData.scrollText || "";
            scrollLabel.style.display = renderData.scrollText ? "" : "none";

            const extraLabel = ensureTooltipLabel(contentContainer, "ictime-extra", "0.72rem");
            extraLabel.style.whiteSpace = "pre-line";
            extraLabel.textContent = renderData.extraText || "";
            extraLabel.style.display = renderData.extraText ? "" : "none";
            if (!compactMode && renderData.isCoinTime) {
                extraLabel.textContent = "";
                extraLabel.style.display = "none";
            }
            if (compactMode && !renderData.isGuildCredit && !renderData.isCoinTime && !renderData.isGuildToken) {
                const compactExtraText = renderData.guildCreditText || "";
                extraLabel.textContent = compactExtraText;
                extraLabel.style.display = compactExtraText ? "" : "none";
            }
            const paybackLabel = ensureTooltipLabel(contentContainer, "ictime-life-equipment-payback", "0.72rem");
            paybackLabel.style.whiteSpace = "pre-line";
            paybackLabel.textContent = renderData.lifeEquipmentPaybackText || "";
            paybackLabel.style.display = renderData.lifeEquipmentPaybackText ? "" : "none";
        });
    }

    function refreshOpenTooltips() {
        if (state.isShutDown || state.isRefreshingTooltips) {
            return;
        }
        state.isRefreshingTooltips = true;
        try {
            document.querySelectorAll(".MuiTooltip-popper").forEach((tooltip) => {
                runUiGuarded("refreshOpenTooltips", () => decorateTooltip(tooltip));
            });
        } finally {
            state.isRefreshingTooltips = false;
        }
    }

    function getBattleLootTooltipHrid(itemHrid) {
        const hoveredHrid = getHoveredBattleLootItemHrid();
        return hoveredHrid && hoveredHrid === itemHrid ? hoveredHrid : "";
    }

    function updateBattleLootPanelStatus(panel, itemHrid) {
        if (!panel) return;
        const badge = panel.querySelector(".ictime-detail-header-badge");
        if (!badge) return;
        badge.replaceChildren();
        badge.style.display = "none";
        if (!getBattleLootTooltipHrid(itemHrid)) {
            if (state.detailShortcutHeld) {
                badge.textContent = "SHIFT";
                badge.style.display = "";
            }
            return;
        }
        const automaticallyExcluded = isBattleLootTimeAutomaticallyExcluded(itemHrid);
        const excluded = automaticallyExcluded || isBattleLootTimeExcluded(itemHrid);
        const stateLabel = document.createElement("div");
        stateLabel.textContent = automaticallyExcluded
            ? (isZh ? "时间计算面板物品，不计入物资时间" : "Time calculator item, excluded from loot time")
            : excluded
            ? (isZh ? "已从物资耗时移除" : "Excluded from loot time")
            : (isZh ? "未从物资耗时移除" : "Included in loot time");
        stateLabel.style.cssText = `font-weight:700;color:${excluded ? "#ffb36b" : "#8ed7c7"};white-space:nowrap`;
        badge.appendChild(stateLabel);
        if (!automaticallyExcluded) {
            const hint = document.createElement("div");
            hint.textContent = isZh ? "使用 B 键进行移除/加入" : "Press B to exclude/include";
            hint.style.cssText = "margin-top:2px;color:#777f9c;font-size:10px;white-space:nowrap";
            badge.appendChild(hint);
        }
        badge.style.cssText = "display:block;flex:0 0 auto;padding:2px 0 2px 8px;text-align:right;font:700 9px/1.2 inherit";
    }

    function updateBattleLootTimePanels() {
        if (state.isShutDown) return;
        document.querySelectorAll('[class^="BattlePanel_battleUnitBattleInfo"]').forEach((battleInfo) => {
            const combatInfo = battleInfo.querySelector('[class^="BattlePanel_combatInfo"]');
            const lootSection = battleInfo.querySelector('[class^="BattlePanel_lootedItems"]');
            if (!combatInfo || !lootSection) return;
            let totalSeconds = 0;
            let calculableCount = 0;
            lootSection.querySelectorAll('[class*="Item_itemContainer"]').forEach((container) => {
                const itemHrid = extractItemHridFromElement(container.querySelector('[class*="Item_item"]') || container);
                const count = parseBattleLootCount(container.querySelector('[class*="Item_count"]')?.textContent || "");
                if (!itemHrid || !(count > 0) || isBattleLootTimeExcluded(itemHrid) || isBattleLootTimeAutomaticallyExcluded(itemHrid)) return;
                const secondsPerItem = Number(calculateItemSeconds(itemHrid) || 0);
                if (!(secondsPerItem > 0) || !Number.isFinite(secondsPerItem)) return;
                totalSeconds += count * secondsPerItem;
                calculableCount += 1;
            });
            let timeNode = battleInfo.querySelector(".ictime-battle-loot-time");
            if (!timeNode) {
                timeNode = document.createElement("div");
                timeNode.className = "ictime-battle-loot-time";
                timeNode.style.cssText = "margin-top:6px;padding:4px 8px;border-left:3px solid #8aa4ff;color:#b8c8ff;font-size:12px;line-height:1.35";
                combatInfo.insertAdjacentElement("afterend", timeNode);
            }
            timeNode.textContent = calculableCount > 0 && totalSeconds > 0
                ? `${isZh ? "物资时间" : "Loot time"}: ${formatAutoDuration(totalSeconds)}`
                : "";
            timeNode.style.display = calculableCount > 0 && totalSeconds > 0 ? "" : "none";
        });
    }

    function queueBattleLootTimeRefresh() {
        if (state.isShutDown || state.battleLootRefreshTimer) return;
        state.battleLootRefreshTimer = requestAnimationFrame(() => {
            state.battleLootRefreshTimer = 0;
            runUiGuarded("updateBattleLootTimePanels", updateBattleLootTimePanels);
        });
    }

    function observeBattleLootTime() {
        state.battleLootObserver?.disconnect();
        const observer = new MutationObserver((mutations) => {
            if (state.isShutDown) return;
            if (mutations.some((mutation) => {
                const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
                return !target?.closest(".ictime-battle-loot-time");
            })) queueBattleLootTimeRefresh();
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        state.battleLootObserver = observer;
        queueBattleLootTimeRefresh();
    }

    const TASK_LIST_SELECTOR = '[class*="TasksPanel_taskList__"]';
    const TASK_ROW_SELECTOR = '[class*="RandomTask_randomTask__"]';
    const TASK_DECORATION_SELECTOR = ".ictime-task-time, .mwi-personal-task-art, .mwi-personal-task-dungeons";

    function getTaskRowQuest(row) {
        const key = Reflect.ownKeys(row).find((name) => typeof name === "string" && name.startsWith("__reactFiber$"));
        let fiber = key ? row[key] : null;
        for (let depth = 0; fiber && depth < 6; depth += 1, fiber = fiber.return) {
            const quest = fiber.stateNode?.props?.characterQuest || fiber.memoizedProps?.characterQuest;
            if (quest) return quest;
        }
        return null;
    }

    function getTaskTokenReward(quest) {
        try {
            const rewards = JSON.parse(quest.itemRewardsJSON || "[]");
            if (!Array.isArray(rewards)) return 0;
            return rewards.reduce((count, reward) => count + (reward.itemHrid === "/items/task_token" ? Number(reward.count || 0) : 0), 0);
        } catch {
            return 0;
        }
    }

    function getExpectedTaskCycles(totalActions, efficiencyFraction) {
        const efficiency = Math.max(0, efficiencyFraction);
        const guaranteed = 1 + Math.floor(efficiency);
        const extraChance = efficiency % 1;
        if (!extraChance) return Math.ceil(totalActions / guaranteed);
        if (totalActions <= guaranteed) return totalActions > 0 ? 1 : 0;

        // The last cycle still takes a full timer, even if only one completion is needed.
        const cycles = new Float64Array(totalActions + 1);
        for (let goal = 1; goal <= totalActions; goal++) {
            cycles[goal] = 1
                + (1 - extraChance) * cycles[Math.max(0, goal - guaranteed)]
                + extraChance * cycles[Math.max(0, goal - guaranteed - 1)];
        }
        return cycles[totalActions];
    }

    function updateTaskTimeRows() {
        const rows = document.querySelectorAll(`${TASK_LIST_SELECTOR} ${TASK_ROW_SELECTOR}`);
        if (!rows.length || !state.actionDetailMap) return;
        const tokenSeconds = calculateItemSeconds("/items/task_token");
        const giftSeconds = calculateItemSeconds(PURPLES_GIFT_HRID);
        const pointsPerGift = 50;
        const costsByActionType = new Map();
        const timeText = (seconds) => seconds === null ? "—" : formatAutoDuration(seconds);
        for (const row of rows) {
            const quest = getTaskRowQuest(row);
            const taskInfo = row.querySelector('[class*="RandomTask_taskInfo__"]');
            if (!quest || !taskInfo) continue;
            let label = taskInfo.querySelector(".ictime-task-time");
            const totalActions = Math.max(0, Math.floor(Number(quest.goalCount) || 0));
            const action = state.actionDetailMap[quest.actionHrid];
            const isCombatTask = quest.type === "/quest_type/monster";
            let actionSavedSeconds = quest.type === "/quest_type/action" ? null : 0;
            if (action && quest.type === "/quest_type/action") {
                const summary = getActionSummary(action);
                if (!costsByActionType.has(action.type)) {
                    costsByActionType.set(action.type, {
                        taskSpeed: Number(getNoncombatLoadoutBonuses(action.type).totals.taskSpeed || 0),
                        teaSecondsPerSecond: getTeaCostSeconds(summary.teaBuffs, 1),
                    });
                }
                const { taskSpeed, teaSecondsPerSecond } = costsByActionType.get(action.type);
                const secondsBeforeFloor = summary.baseSeconds / (1 + summary.actionSpeedFraction);
                const expectedCycles = getExpectedTaskCycles(totalActions, summary.efficiencyFraction);
                const withoutTaskSeconds = expectedCycles * Math.max(3, secondsBeforeFloor);
                const withTaskSeconds = expectedCycles * Math.max(3, secondsBeforeFloor / (1 + taskSpeed));
                const withoutTaskTeaSeconds = withoutTaskSeconds * teaSecondsPerSecond;
                const withTaskTeaSeconds = withTaskSeconds * teaSecondsPerSecond;
                const withoutTaskCost = withoutTaskSeconds + withoutTaskTeaSeconds;
                const withTaskCost = withTaskSeconds + withTaskTeaSeconds;
                actionSavedSeconds = Math.max(0, withoutTaskCost - withTaskCost);
            }
            const tokens = getTaskTokenReward(quest);
            const rewardSeconds = tokens <= 0 ? 0 : tokenSeconds > 0 && giftSeconds > 0
                ? tokens * (tokenSeconds + giftSeconds / pointsPerGift)
                : null;
            if (!label) {
                label = document.createElement("div");
                label.className = "ictime-task-time";
                label.style.cssText = "margin-top:4px;color:#9fd6bf;font-size:.78rem;line-height:1.35;overflow-wrap:anywhere";
                label.append(document.createElement("div"), document.createElement("div"));
                taskInfo.appendChild(label);
            }
            const [actionLine, rewardLine] = label.children;
            const actionText = isZh ? `加速时间：${timeText(actionSavedSeconds)}` : `Time saved: ${timeText(actionSavedSeconds)}`;
            const rewardText = isZh ? `代币积分：${timeText(rewardSeconds)}` : `Tokens + points: ${timeText(rewardSeconds)}`;
            if (actionLine.hidden !== isCombatTask) actionLine.hidden = isCombatTask;
            if (actionLine.textContent !== actionText) actionLine.textContent = actionText;
            if (rewardLine.textContent !== rewardText) rewardLine.textContent = rewardText;
            rewardLine.title = isZh
                ? `任务奖励 ${tokens} 代币、${tokens} 积分，每 ${pointsPerGift} 积分折合 1 份小紫牛的礼物。`
                : `Reward: ${tokens} tokens and ${tokens} points, with one Purple's Gift per ${pointsPerGift} points.`;
        }
    }

    function queueTaskTimeRefresh() {
        if (state.isShutDown || state.taskTimeRefreshQueued) return;
        state.taskTimeRefreshQueued = true;
        queueMicrotask(() => {
            state.taskTimeRefreshQueued = false;
            if (!state.isShutDown) runUiGuarded("updateTaskTimeRows", updateTaskTimeRows);
        });
    }

    function observeTaskTime() {
        state.taskTimeObserver?.disconnect();
        const observer = new MutationObserver((mutations) => {
            if (mutations.some((mutation) => {
                const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
                if (target?.closest(TASK_DECORATION_SELECTOR)) return false;
                if (target?.closest(TASK_LIST_SELECTOR)) {
                    return mutation.type === "characterData" ||
                        [...mutation.addedNodes, ...mutation.removedNodes].some(node =>
                            node.nodeType === Node.TEXT_NODE || node instanceof Element &&
                            !node.matches(TASK_DECORATION_SELECTOR));
                }
                return Array.from(mutation.addedNodes).some((node) =>
                    node instanceof Element && (node.matches(TASK_LIST_SELECTOR) || node.querySelector(TASK_LIST_SELECTOR)));
            })) queueTaskTimeRefresh();
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        state.taskTimeObserver = observer;
        queueTaskTimeRefresh();
    }

    function observeTooltips() {
        if (state.tooltipObserver) {
            state.tooltipObserver.disconnect();
        }
        const observer = new MutationObserver((mutations) => {
            if (state.isShutDown) {
                return;
            }
            for (const mutation of mutations) {
                for (const addedNode of mutation.addedNodes) {
                    if (!(addedNode instanceof HTMLElement)) {
                        continue;
                    }
                    if (addedNode.classList.contains("MuiTooltip-popper")) {
                        runUiGuarded("observeTooltips", () => decorateTooltip(addedNode));
                    }
                }
            }
            queueIctimeDetailVisibilityCheck();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        state.tooltipObserver = observer;
    }

    function shouldObserveTimeCalculatorRootNode(node) {
        if (!(node instanceof HTMLElement)) {
            return false;
        }
        const selector = '[class^="CharacterManagement_tabsComponentContainer"], [class*="TabsComponent_tabsContainer"], [class*="TabsComponent_tabPanelsContainer"]';
        if (node.matches?.(selector)) {
            return true;
        }
        return Boolean(node.querySelector?.(selector));
    }

    function observeTimeCalculatorUI() {
        if (state.timeCalculatorUiObserver) {
            state.timeCalculatorUiObserver.disconnect();
        }
        const observer = new MutationObserver((mutations) => {
            if (state.isShutDown || state.timeCalculatorTabButton?.isConnected) {
                return;
            }
            for (const mutation of mutations) {
                for (const addedNode of mutation.addedNodes) {
                    if (shouldObserveTimeCalculatorRootNode(addedNode)) {
                        queueTimeCalculatorRefresh();
                        return;
                    }
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        state.timeCalculatorUiObserver = observer;
    }

    function shutdownInstance() {
        state.isShutDown = true;
        state.taskTimeObserver?.disconnect();
        state.taskTimeObserver = null;
        document.querySelectorAll(".ictime-task-time").forEach((node) => node.remove());
        state.tooltipObserver?.disconnect();
        state.tooltipObserver = null;
        state.battleLootObserver?.disconnect();
        state.battleLootObserver = null;
        if (state.battleLootRefreshTimer) {
            cancelAnimationFrame(state.battleLootRefreshTimer);
            state.battleLootRefreshTimer = 0;
        }
        if (state.simulatorFragmentTimeTimer) {
            clearInterval(state.simulatorFragmentTimeTimer);
            state.simulatorFragmentTimeTimer = 0;
        }
        state.timeCalculatorUiObserver?.disconnect();
        state.timeCalculatorUiObserver = null;
        if (state.tooltipRefreshTimer) {
            clearTimeout(state.tooltipRefreshTimer);
            state.tooltipRefreshTimer = 0;
        }
        state.alchemyInferenceObserver?.disconnect();
        state.alchemyInferenceObserver = null;
        state.alchemyObservedPanel = null;
        for (const timerId of state.alchemyInferenceDelayTimers) {
            clearTimeout(timerId);
        }
        state.alchemyInferenceDelayTimers = [];
        state.eventAbortController?.abort();
        state.eventAbortController = null;
        hideIctimeDetailPanel();
        state.timeCalculatorTabButton?.remove();
        state.timeCalculatorTabButton = null;
        state.timeCalculatorTabPanel?.remove();
        state.timeCalculatorTabPanel = null;
        state.timeCalculatorContainer = null;
        document.querySelectorAll(".ictime-alchemy-inference, .ictime-alchemy-inference-row").forEach((node) => node.remove());
    }

    function startWhenReady() {
        if (!document.body) {
            requestAnimationFrame(startWhenReady);
            return;
        }
        if (!state.actionDetailMap || !state.itemDetailMap) {
            loadCachedClientData();
        }
        if (isMissingDerivedRuntimeState()) {
            hydrateFromReactState();
        }
        if (!state.eventAbortController) {
            state.eventAbortController = new AbortController();
            window.addEventListener("storage", handleTimeCalculatorStorageChange, { signal: state.eventAbortController.signal });
            const enhancingEventHandler = (event) => {
                runUiGuarded("enhancingEventHandler", () => {
                    if (shouldRefreshEnhancingFromTarget(event.target)) {
                        queueEnhancingRefresh();
                    }
                    if (shouldRefreshAlchemyInferenceFromTarget(event.target)) {
                        queueAlchemyInferenceRefresh();
                        scheduleAlchemyInferenceRefreshBurst();
                    }
                });
            };
            document.addEventListener("mouseover", (event) => {
                runUiGuarded("trackHoveredItem", () => {
                    if (state.detailShortcutHeld && !event.shiftKey) {
                        state.detailShortcutHeld = false;
                        if (!isAutoShowTimePanelEnabled()) hideIctimeDetailPanel();
                    }
                    if (trackHoveredItem(event.target)) {
                        invalidateDetailPanelForHoveredItem(state.lastHoveredItemHrid);
                        queueTooltipRefresh();
                    }
                    queueIctimeDetailVisibilityCheck();
                });
            }, { capture: true, passive: true, signal: state.eventAbortController.signal });
            document.addEventListener("mouseout", queueIctimeDetailVisibilityCheck,
                { capture: true, passive: true, signal: state.eventAbortController.signal });
            document.addEventListener("input", enhancingEventHandler, { capture: true, signal: state.eventAbortController.signal });
            document.addEventListener("change", enhancingEventHandler, { capture: true, signal: state.eventAbortController.signal });
            document.addEventListener("click", enhancingEventHandler, { capture: true, signal: state.eventAbortController.signal });
            window.addEventListener("keydown", (event) => {
                if (event.key === "Escape") {
                    state.detailShortcutHeld = false;
                    hideIctimeDetailPanel();
                    return;
                }
                if ((event.key === "b" || event.key === "B") && !event.repeat) {
                    if (toggleBattleLootTimeExclusion()) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                    return;
                }
                if (event.key !== "Shift" || event.repeat) return;
                state.detailShortcutHeld = true;
                const tooltip = Array.from(document.querySelectorAll(".MuiTooltip-popper"))
                    .filter((node) => node.dataset.ictimeItemHrid && node.isConnected && node.getClientRects().length > 0)
                    .at(-1);
                if (tooltip) showIctimeDetailPanel(tooltip);
            }, { capture: true, signal: state.eventAbortController.signal });
            window.addEventListener("keyup", (event) => {
                if (event.key !== "Shift") return;
                state.detailShortcutHeld = false;
                if (!isAutoShowTimePanelEnabled()) hideIctimeDetailPanel();
            }, { capture: true, signal: state.eventAbortController.signal });
            window.addEventListener("pointermove", (event) => {
                if (state.detailShortcutHeld && !event.shiftKey) {
                    state.detailShortcutHeld = false;
                    if (!isAutoShowTimePanelEnabled()) hideIctimeDetailPanel();
                }
                queueIctimeDetailVisibilityCheck();
            }, { capture: true, passive: true, signal: state.eventAbortController.signal });
            window.addEventListener("blur", () => {
                state.detailShortcutHeld = false;
                if (!isAutoShowTimePanelEnabled()) hideIctimeDetailPanel();
            }, { signal: state.eventAbortController.signal });
        }
        observeTooltips();
        observeBattleLootTime();
        observeTaskTime();
        observeTimeCalculatorUI();
        if (!state.simulatorFragmentTimeTimer) {
            state.simulatorFragmentTimeTimer = setInterval(() => {
                void publishSimulatorFragmentTime().catch((error) =>
                    console.error("[ICTime] Failed to calculate simulator fragment time.", error));
            }, 2500);
        }
        refreshOpenTooltips();
        queueEnhancingRefresh();
        queueAlchemyInferenceRefresh();
        queueTimeCalculatorRefresh();
    }

    
    window.__ICTIME_OFFLINE__ = {
        state,
        updateClientData,
        updateCharacterData,
        clearCaches,
        findActionForItem,
        getActionSummary,
        getAdjustedInputs,
        getRecipeInputSeconds,
        getEffectiveOutputCountPerAction,
        calculateItemSeconds,
        getItemTimeShareContributionMap,
        getItemTimeShareBreakdown,
        getStructuredTooltipBreakdown,
        getItemCalculationDetail,
        getLocalizedItemName,
        resolveSkillingLoadout,
        getEquippedItems,
        getNoncombatLoadoutBonuses,
        getBuffAmount,
        getTeaBuffs,
        getSkillLevel,
        getToolSlotForActionType,
        getDungeonTimeCatalog,
        getTimeCalculatorEntryType,
        getTimeCalculatorItemDisplayName,
        getConfiguredTimeCalculatorEntryMap,
        normalizeTimeCalculatorEntry,
        getEnhancingRecommendationForItem,
        getOrdinaryEnhancingPlan,
        getEnhancingBaseItemSeconds,
        // 离线注入“时间计算”设置（地牢通关耗时 / 24 小时产量 / 迷宫设置 / 精华来源）
        applyTimeCalculator(cfg) {
            const c = cfg || {};
            state.timeCalculatorEntries = (c.entries || [])
                .map((entry, index) => normalizeTimeCalculatorEntry(entry, index))
                .filter(Boolean);
            state.mirrorTimeSettings = {
                ...MIRROR_TIME_DEFAULT_SETTINGS,
                ...(c.mirror || {}),
            };
            state.timeCalculatorEssenceSourceItemHrids = {
                ...TIME_CALCULATOR_DEFAULT_ESSENCE_SOURCE_ITEM_HRIDS,
                ...(c.essenceSources || {}),
            };
            state.timeCalculatorLoadedCharacterId = getCurrentCharacterId();
            clearCaches();
            return state.timeCalculatorEntries.length;
        },
    };
window.__ICTIME_DEBUG__ = {
        state,
        instanceId,
        findActionForItem,
        getActionSummary,
        getActionSummaryForLoadout,
        getEquipmentNoncombatStatsAtLevel,
        getEquipmentNoncombatStatDelta,
        getDisplayOutputCountPerAction,
        getEffectiveOutputCountPerAction,
        calculateItemSeconds,
        getItemTimeShareBreakdown,
        hydrateFromReactState,
        resolveSkillingLoadout,
        clearCaches,
        shutdownInstance,
        getEssenceDecomposePlan,
        getFixedTransmutePlan,
        getFixedAttachedRareTooltipPlan,
        getAttachedRareYieldPerItem,
        getItemSecondsLinearRelationToTarget,
        getSkillingScrollTimeSavings,
        getItemScrollValueEntries,
        getItemScrollValueTooltipText,
        isItemScrollValueEnabled,
        isAutoShowTimePanelEnabled,
        setAutoShowTimePanelEnabled,
        isGourmetScrollPermanentEnabled,
        setGourmetScrollPermanentEnabled,
        getDetailPanelScalePercent,
        setDetailPanelScalePercent,
        getGuildCreditExchangeTooltipLines,
        getGuildCreditExchangeTooltipText,
        getGuildTokenTooltipLines,
        isGuildCreditDisabled,
        isCoinTimeEnabled,
        getCoinificationTimeInfo,
        getCoinificationDebugInfo,
        getGeneralShopPurchaseTimeInfo,
        getCurrentAlchemyTransmuteInference,
        renderAlchemyTransmuteInference,
        getEnhancingRecommendationForItem,
        getLifeEquipmentPaybackInfo,
        getLifeEquipmentPaybackText,
        getNextEnhancementPaybackInfo,
        getNextEnhancementPaybackInfoForLoadout,
        getFixedLifeEquipmentPaybackActions,
        getLifePaybackUnitSecondsForLoadout,
        getMirrorTimeInfo,
        getMirrorTimeSettings,
        setMirrorTimeSettings,
        isDungeonEquipmentItemHrid,
        isLabyrinthShoeItemHrid,
        getItemCalculationDetail,
        getTooltipRenderData,
        getStructuredTooltipBreakdown,
        getItemTeaRecommendation,
        getConsumableValueDetailNormalized,
        getConfiguredTimeCalculatorEntry,
        showIctimeDetailPanel,
        getItemLoadoutDetail,
        getEnhancingRecommendation,
        renderEnhancingRecommendation,
        renderTimeCalculatorPanel,
        getTimeCalculatorEntrySummary,
        serializeTimeCalculatorEntriesForJson,
        importTimeCalculatorEntriesFromJson,
        importFromSimulatorSnapshot,
    };

    window.__ICTIME_CONTROLLER__ = {
        instanceId,
        shutdown: shutdownInstance,
    };
    window.__ICTIME_COIN_DEBUG__ = getCoinificationDebugInfo;

    loadCachedClientData();
    startWhenReady();
})();
