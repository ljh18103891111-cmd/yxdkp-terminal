const modeGroup = document.getElementById("modeGroup");
const proxyUrlInput = document.getElementById("proxyUrl");
const effectiveProxyEl = document.getElementById("effectiveProxy");
const dataDirTextEl = document.getElementById("dataDirText");
const versionBadgeEl = document.getElementById("versionBadge");
const testResultsEl = document.getElementById("testResults");
const statusMsgEl = document.getElementById("statusMsg");
const testBtn = document.getElementById("testBtn");
const saveBtn = document.getElementById("saveBtn");
const cancelBtn = document.getElementById("cancelBtn");
const openDataDirBtn = document.getElementById("openDataDirBtn");

const VALID_THEMES = new Set(["black-yellow", "black-red", "dark", "light"]);
let currentMode = "system";

function applyThemeSafe(theme) {
  const next = VALID_THEMES.has(theme) ? theme : "black-yellow";
  // Theme update ONLY changes data-theme attribute — never resets unsaved form fields or triggers save/test (B5.2)
  if (document.documentElement.dataset.theme !== next) {
    document.documentElement.dataset.theme = next;
  }
}

function setStatus(text, type = "") {
  statusMsgEl.textContent = text || "";
  statusMsgEl.className = type ? `msg ${type}` : "msg";
}

function updateModeUi(mode) {
  currentMode = mode;
  modeGroup.querySelectorAll(".radio-opt").forEach((el) => {
    const active = el.dataset.mode === mode;
    el.classList.toggle("active", active);
    const input = el.querySelector("input");
    if (input) input.checked = active;
  });
  proxyUrlInput.disabled = mode !== "manual";
}

function renderEffectiveProxy(info) {
  const sourceLabel = {
    system: "系统代理",
    env: "环境变量",
    manual: "手动指定",
    direct: "强制直连"
  }[info.effectiveSource] || info.effectiveSource || "";
  effectiveProxyEl.textContent = `${sourceLabel} · ${info.effectiveProxy || "DIRECT"}`;
}

function renderProbeResults(res) {
  testResultsEl.hidden = false;
  testResultsEl.replaceChildren();
  for (const item of res.results || []) {
    const row = document.createElement("div");
    row.className = "probe-row";
    const name = document.createElement("span");
    name.textContent = item.name;
    const badge = document.createElement("span");
    badge.className = item.ok ? "probe-ok" : "probe-err";
    badge.textContent = item.ok ? `OK · ${item.latencyMs}ms` : `失败 (${item.error || "超时"})`;
    row.append(name, badge);
    testResultsEl.appendChild(row);
  }
}

async function init() {
  try {
    const state = await window.yxdkpSettings.getState();
    applyThemeSafe(state.theme);
    versionBadgeEl.textContent = `v${state.version || "1.0.4"} · ${state.platform}/${state.arch}`;
    dataDirTextEl.textContent = state.dataDir || "";
    proxyUrlInput.value = state.proxyUrl || "";
    updateModeUi(state.proxyMode || "system");
    renderEffectiveProxy(state);
  } catch (err) {
    setStatus(err?.message || "读取设置失败", "err");
  }
}

modeGroup.addEventListener("click", (ev) => {
  const opt = ev.target.closest(".radio-opt");
  if (!opt) return;
  updateModeUi(opt.dataset.mode);
  if (opt.dataset.mode === "manual") proxyUrlInput.focus();
});

modeGroup.addEventListener("change", (ev) => {
  const input = ev.target.closest('input[name="proxyMode"]');
  if (!input) return;
  updateModeUi(input.value);
  if (input.value === "manual") proxyUrlInput.focus();
});

testBtn.addEventListener("click", async () => {
  testBtn.disabled = true;
  saveBtn.disabled = true;
  setStatus("正在检测行情与快讯数据源连通性…");
  try {
    const res = await window.yxdkpSettings.testProxy({
      proxyMode: currentMode,
      proxyUrl: proxyUrlInput.value.trim()
    });
    renderProbeResults(res);
    setStatus(
      res.ok ? `连通正常（路由：${res.effectiveProxy}）` : `部分或全部数据源不可达（路由：${res.effectiveProxy}）`,
      res.ok ? "ok" : "err"
    );
  } catch (err) {
    setStatus(err?.message || "测试失败", "err");
  } finally {
    testBtn.disabled = false;
    saveBtn.disabled = false;
  }
});

saveBtn.addEventListener("click", async () => {
  saveBtn.disabled = true;
  testBtn.disabled = true;
  setStatus("正在应用网络配置并重连行情…");
  try {
    const updated = await window.yxdkpSettings.saveProxy({
      proxyMode: currentMode,
      proxyUrl: proxyUrlInput.value.trim()
    });
    proxyUrlInput.value = updated.proxyUrl || "";
    renderEffectiveProxy(updated);
    setStatus("已保存并立即生效。", "ok");
  } catch (err) {
    setStatus(err?.message || "保存失败", "err");
  } finally {
    saveBtn.disabled = false;
    testBtn.disabled = false;
  }
});

openDataDirBtn.addEventListener("click", () => {
  window.yxdkpSettings.openDataDir().catch(() => {});
});

cancelBtn.addEventListener("click", () => {
  window.yxdkpSettings.closeWindow().catch(() => {});
});

window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !ev.isComposing) {
    window.yxdkpSettings.closeWindow().catch(() => {});
  }
});

init();
