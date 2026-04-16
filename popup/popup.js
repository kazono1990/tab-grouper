const autoGroupToggle = document.getElementById("autoGroupToggle");
const collapseToggle = document.getElementById("collapseToggle");
const etld1Toggle = document.getElementById("etld1Toggle");
const btn = document.getElementById("groupNowBtn");
const ungroupBtn = document.getElementById("ungroupAllBtn");
const excludeInput = document.getElementById("excludeInput");
const addExcludeBtn = document.getElementById("addExcludeBtn");
const excludeList = document.getElementById("excludeList");
const status = document.getElementById("status");

function showStatus(msg) {
  status.textContent = msg;
  setTimeout(() => { status.textContent = ""; }, 2000);
}

function renderExcludeList(domains) {
  excludeList.innerHTML = "";
  for (const domain of domains) {
    const li = document.createElement("li");
    li.className = "exclude-item";
    li.textContent = domain;
    const del = document.createElement("button");
    del.className = "delete";
    del.textContent = "×";
    del.addEventListener("click", () => removeDomain(domain));
    li.appendChild(del);
    excludeList.appendChild(li);
  }
}

async function removeDomain(domain) {
  const { excludedDomains } = await chrome.storage.sync.get({ excludedDomains: [] });
  const updated = excludedDomains.filter(d => d !== domain);
  await chrome.storage.sync.set({ excludedDomains: updated });
  renderExcludeList(updated);
}

// 初期値を反映
chrome.storage.sync.get(
  { autoGroup: true, collapseGroups: false, useEtld1: false, excludedDomains: [] },
  ({ autoGroup, collapseGroups, useEtld1, excludedDomains }) => {
    autoGroupToggle.checked = autoGroup;
    collapseToggle.checked = collapseGroups;
    etld1Toggle.checked = useEtld1;
    renderExcludeList(excludedDomains);
  }
);

autoGroupToggle.addEventListener("change", () => {
  chrome.storage.sync.set({ autoGroup: autoGroupToggle.checked });
  showStatus(autoGroupToggle.checked ? "自動グループ化: ON" : "自動グループ化: OFF");
});

collapseToggle.addEventListener("change", () => {
  chrome.storage.sync.set({ collapseGroups: collapseToggle.checked });
});

etld1Toggle.addEventListener("change", () => {
  chrome.storage.sync.set({ useEtld1: etld1Toggle.checked }, () => {
    chrome.runtime.sendMessage({ type: "ETLD1_CHANGED", useEtld1: etld1Toggle.checked });
  });
  showStatus(etld1Toggle.checked ? "サブドメインをまとめる: ON" : "サブドメインをまとめる: OFF");
});

addExcludeBtn.addEventListener("click", async () => {
  const domain = excludeInput.value.trim().toLowerCase();
  if (!domain) return;
  const { excludedDomains } = await chrome.storage.sync.get({ excludedDomains: [] });
  if (excludedDomains.includes(domain)) return;
  const updated = [...excludedDomains, domain];
  await chrome.storage.sync.set({ excludedDomains: updated });
  renderExcludeList(updated);
  excludeInput.value = "";
});

excludeInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addExcludeBtn.click();
});

btn.addEventListener("click", () => {
  btn.disabled = true;
  chrome.runtime.sendMessage({ type: "GROUP_ALL" }, () => {
    btn.disabled = false;
    showStatus("整理しました");
  });
});

ungroupBtn.addEventListener("click", () => {
  ungroupBtn.disabled = true;
  chrome.runtime.sendMessage({ type: "UNGROUP_ALL" }, () => {
    ungroupBtn.disabled = false;
    showStatus("グループを解除しました");
  });
});
