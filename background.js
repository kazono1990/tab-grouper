const GROUP_COLORS = [
  "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"
];

const EXCLUDED_SCHEMES = ["chrome:", "chrome-extension:", "about:", "edge:", "brave:"];

function extractDomain(url) {
  try {
    const parsed = new URL(url);
    if (EXCLUDED_SCHEMES.includes(parsed.protocol)) return null;
    return parsed.hostname;
  } catch {
    return null;
  }
}

// eTLD+1に正規化（例: mail.google.com → google.com）
function toEtld1(hostname) {
  const parts = hostname.split(".");
  if (parts.length <= 2) return hostname;
  // co.uk / com.au などの2段階TLDを考慮
  const commonSLDs = ["co", "com", "net", "org", "gov", "edu", "ac", "ne"];
  if (commonSLDs.includes(parts[parts.length - 2])) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

function getGroupKey(hostname, useEtld1) {
  return useEtld1 ? toEtld1(hostname) : hostname;
}

// グループタイトルを決定: 全タブが同一ホスト名ならそのまま、混在ならeTLD+1
function getGroupTitle(domainTabs, groupKey) {
  const hostnames = new Set(domainTabs.map(t => extractDomain(t.url)).filter(Boolean));
  return hostnames.size === 1 ? [...hostnames][0] : groupKey;
}

// ドラッグ中エラー時にリトライ
async function retryOnDragging(fn, retries = 5, delay = 300) {
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i < retries - 1 && e?.message?.includes('dragging')) {
        await new Promise(r => setTimeout(r, delay));
      } else {
        throw e;
      }
    }
  }
}

// --- ウィンドウごとのMutex ---
const windowLocks = new Map();

async function withWindowLock(windowId, fn) {
  const prev = windowLocks.get(windowId) ?? Promise.resolve();
  let release;
  const lock = new Promise(r => { release = r; });
  windowLocks.set(windowId, prev.then(() => lock));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

// --- デバウンス（ウィンドウごと）---
const debounceTimers = new Map();

function debounceByWindow(windowId, fn, ms) {
  clearTimeout(debounceTimers.get(windowId));
  debounceTimers.set(windowId, setTimeout(fn, ms));
}

// --- ストレージ ---
async function getSettings() {
  return chrome.storage.sync.get({
    autoGroup: true,
    collapseGroups: false,
    excludedDomains: [],
    useEtld1: false,
    domainColors: {},
  });
}

async function getColorForDomain(domain, domainColors) {
  if (domainColors[domain]) return domainColors[domain];

  const usedColors = Object.values(domainColors);
  const color = GROUP_COLORS.find(c => !usedColors.includes(c))
    ?? GROUP_COLORS[Object.keys(domainColors).length % GROUP_COLORS.length];
  domainColors[domain] = color;
  await chrome.storage.sync.set({ domainColors });
  return color;
}

// --- シングルトングループの解除 ---
async function cleanupSingletonGroups(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const groupCount = new Map();
  for (const tab of tabs) {
    if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
      groupCount.set(tab.groupId, (groupCount.get(tab.groupId) ?? 0) + 1);
    }
  }
  for (const tab of tabs) {
    if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && groupCount.get(tab.groupId) === 1) {
      await chrome.tabs.ungroup(tab.id).catch(() => {});
    }
  }
}

// --- 自動処理: 差分のみ処理 ---
async function placeTab(tabId, windowId) {
  await withWindowLock(windowId, async () => {
    const [allTabs, settings] = await Promise.all([
      chrome.tabs.query({ windowId }),
      getSettings(),
    ]);

    const tab = allTabs.find(t => t.id === tabId);
    if (!tab || tab.pinned) return;

    const hostname = extractDomain(tab.url);
    const groupKey = hostname ? getGroupKey(hostname, settings.useEtld1) : null;

    // ドメイン無効 or 除外 → グループから外す
    if (!groupKey || settings.excludedDomains.includes(groupKey)) {
      if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
        await chrome.tabs.ungroup(tabId).catch(() => {});
        await cleanupSingletonGroups(windowId);
      }
      return;
    }

    // 同グループキーの既存グループを探す
    const sameGroupTab = allTabs.find(t =>
      t.id !== tabId &&
      !t.pinned &&
      (() => { const h = extractDomain(t.url); return h && getGroupKey(h, settings.useEtld1) === groupKey; })() &&
      t.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE
    );

    if (sameGroupTab) {
      if (tab.groupId === sameGroupTab.groupId) return; // すでに同じグループ
      const oldGroupId = tab.groupId;
      await retryOnDragging(() =>
        chrome.tabs.group({ tabIds: [tabId], groupId: sameGroupTab.groupId })
      );
      // グループタイトルを再計算（サブドメイン混在状況が変わる可能性）
      const groupTabs = [...allTabs.filter(t => t.groupId === sameGroupTab.groupId), tab];
      const title = getGroupTitle(groupTabs, groupKey);
      await chrome.tabGroups.update(sameGroupTab.groupId, { title }).catch(() => {});
      if (oldGroupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
        await cleanupSingletonGroups(windowId);
      }
      return;
    }

    // 同グループキーのグループなし → 未グループの同キータブを集めて新規作成
    if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
      await chrome.tabs.ungroup(tabId).catch(() => {});
      await cleanupSingletonGroups(windowId);
    }

    const ungroupedSameKey = allTabs.filter(t =>
      t.id !== tabId &&
      !t.pinned &&
      (() => { const h = extractDomain(t.url); return h && getGroupKey(h, settings.useEtld1) === groupKey; })() &&
      t.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE
    );

    if (ungroupedSameKey.length > 0) {
      const newTabs = [tab, ...ungroupedSameKey].sort((a, b) => a.index - b.index);
      const tabIds = newTabs.map(t => t.id);
      try {
        const groupId = await retryOnDragging(() =>
          chrome.tabs.group({ tabIds, createProperties: { windowId } })
        );
        const color = await getColorForDomain(groupKey, settings.domainColors);
        const title = getGroupTitle(newTabs, groupKey);
        await chrome.tabGroups.update(groupId, { title, color, collapsed: settings.collapseGroups });
      } catch (e) {
        console.warn(`Failed to create group for ${groupKey}:`, e);
      }
    }
  });
}

// --- 手動整理: 全ウィンドウを再グループ化 ---
async function groupAllTabs() {
  const windows = await chrome.windows.getAll();
  for (const win of windows) {
    await withWindowLock(win.id, () => _groupWindowTabs(win.id));
  }
}

async function _groupWindowTabs(windowId) {
  const [allTabs, settings] = await Promise.all([
    chrome.tabs.query({ windowId }),
    getSettings(),
  ]);

  const activeDomain = (() => {
    const activeTab = allTabs.find(t => t.active);
    const h = activeTab ? extractDomain(activeTab.url) : null;
    return h ? (settings.useEtld1 ? toEtld1(h) : h) : null;
  })();

  const domainMap = new Map();
  for (const tab of allTabs) {
    if (tab.pinned) continue;
    const h = extractDomain(tab.url);
    if (!h) continue;
    const groupKey = getGroupKey(h, settings.useEtld1);
    if (settings.excludedDomains.includes(groupKey)) continue;
    if (!domainMap.has(groupKey)) domainMap.set(groupKey, []);
    domainMap.get(groupKey).push(tab);
  }

  const existingGroups = await chrome.tabGroups.query({ windowId });
  const collapsedByDomain = {};
  for (const group of existingGroups) {
    if (group.title) collapsedByDomain[group.title] = group.collapsed;
  }

  const tabsToUngroup = allTabs.filter(t => !t.pinned && t.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE);
  for (const tab of tabsToUngroup) {
    await chrome.tabs.ungroup(tab.id).catch(() => {});
  }

  for (const [groupKey, domainTabs] of domainMap) {
    if (domainTabs.length < 2) continue;
    const sorted = domainTabs.sort((a, b) => a.index - b.index);
    const tabIds = sorted.map(t => t.id);
    try {
      const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
      const color = await getColorForDomain(groupKey, settings.domainColors);
      const title = getGroupTitle(sorted, groupKey);
      const isActiveGroup = activeDomain === groupKey;
      const collapsed = isActiveGroup
        ? false
        : (title in collapsedByDomain ? collapsedByDomain[title] : settings.collapseGroups);
      await chrome.tabGroups.update(groupId, { title, color, collapsed });
    } catch (e) {
      console.warn(`Failed to group tabs for ${groupKey}:`, e);
    }
  }
}

// --- イベントリスナー ---
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url) return;
  const { autoGroup } = await chrome.storage.sync.get({ autoGroup: true });
  if (!autoGroup) return;
  debounceByWindow(tab.windowId, () => placeTab(tabId, tab.windowId), 300);
});

chrome.tabs.onRemoved.addListener(async (_tabId, removeInfo) => {
  const { autoGroup } = await chrome.storage.sync.get({ autoGroup: true });
  if (!autoGroup) return;
  debounceByWindow(removeInfo.windowId, () => cleanupSingletonGroups(removeInfo.windowId), 300);
});

// タブがウィンドウ間を移動したとき
chrome.tabs.onAttached.addListener(async (tabId, attachInfo) => {
  const { autoGroup } = await chrome.storage.sync.get({ autoGroup: true });
  if (!autoGroup) return;
  setTimeout(() => placeTab(tabId, attachInfo.newWindowId), 150);
});

chrome.tabs.onDetached.addListener(async (_tabId, detachInfo) => {
  const { autoGroup } = await chrome.storage.sync.get({ autoGroup: true });
  if (!autoGroup) return;
  cleanupSingletonGroups(detachInfo.oldWindowId);
});

// eTLD+1 OFF時: 複数ホスト名が混在するグループだけを分割
async function splitMixedGroups() {
  const windows = await chrome.windows.getAll();
  const settings = await getSettings();

  for (const win of windows) {
    await withWindowLock(win.id, async () => {
      const allTabs = await chrome.tabs.query({ windowId: win.id });
      const groups = await chrome.tabGroups.query({ windowId: win.id });

      for (const group of groups) {
        const groupTabs = allTabs.filter(t => t.groupId === group.id && !t.pinned);
        const hostnames = new Set(groupTabs.map(t => extractDomain(t.url)).filter(Boolean));
        if (hostnames.size <= 1) continue; // 混在なし → スキップ

        // 混在グループを解除して再分割
        for (const tab of groupTabs) {
          await chrome.tabs.ungroup(tab.id).catch(() => {});
        }

        const byHostname = new Map();
        for (const tab of groupTabs) {
          const h = extractDomain(tab.url);
          if (!h) continue;
          if (!byHostname.has(h)) byHostname.set(h, []);
          byHostname.get(h).push(tab);
        }

        for (const [hostname, tabs] of byHostname) {
          if (tabs.length < 2) continue;
          const tabIds = tabs.sort((a, b) => a.index - b.index).map(t => t.id);
          try {
            const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId: win.id } });
            const color = await getColorForDomain(hostname, settings.domainColors);
            await chrome.tabGroups.update(groupId, { title: hostname, color, collapsed: group.collapsed });
          } catch (e) {
            console.warn(`Failed to split group for ${hostname}:`, e);
          }
        }
      }
    });
  }
}

// eTLD+1 ON時: 同じeTLD+1を持つグループ同士を統合
async function mergeSameDomainGroups() {
  const windows = await chrome.windows.getAll();
  const settings = await getSettings();

  for (const win of windows) {
    await withWindowLock(win.id, async () => {
      const allTabs = await chrome.tabs.query({ windowId: win.id });
      const groups = await chrome.tabGroups.query({ windowId: win.id });

      // グループをeTLD+1でまとめる
      const etld1Map = new Map(); // etld1 → group[]
      for (const group of groups) {
        const groupTabs = allTabs.filter(t => t.groupId === group.id && !t.pinned);
        if (groupTabs.length === 0) continue;
        const h = extractDomain(groupTabs[0].url);
        if (!h) continue;
        const key = toEtld1(h);
        if (!etld1Map.has(key)) etld1Map.set(key, []);
        etld1Map.get(key).push({ group, tabs: groupTabs });
      }

      for (const [etld1Key, entries] of etld1Map) {
        if (entries.length <= 1) continue; // 統合不要

        // 全タブを解除して1つのグループに統合
        const allGroupTabs = entries.flatMap(e => e.tabs);
        for (const tab of allGroupTabs) {
          await chrome.tabs.ungroup(tab.id).catch(() => {});
        }

        const sorted = allGroupTabs.sort((a, b) => a.index - b.index);
        const tabIds = sorted.map(t => t.id);
        try {
          const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId: win.id } });
          const color = await getColorForDomain(etld1Key, settings.domainColors);
          const title = getGroupTitle(sorted, etld1Key);
          const wasCollapsed = entries.every(e => e.group.collapsed);
          await chrome.tabGroups.update(groupId, { title, color, collapsed: wasCollapsed });
        } catch (e) {
          console.warn(`Failed to merge groups for ${etld1Key}:`, e);
        }
      }
    });
  }
}

async function ungroupAllTabs() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.pinned && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
      await chrome.tabs.ungroup(tab.id).catch(() => {});
    }
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "GROUP_ALL") {
    groupAllTabs().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message.type === "UNGROUP_ALL") {
    ungroupAllTabs().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message.type === "ETLD1_CHANGED") {
    const fn = message.useEtld1 ? mergeSameDomainGroups : splitMixedGroups;
    fn().then(() => sendResponse({ ok: true }));
    return true;
  }
});
