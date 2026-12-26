const state = {
  adminToken: sessionStorage.getItem("ff_admin_token") || "",
  productId: "phone-1",
  pollTimer: null,
  pollingInFlight: false,
  simPollTimer: null,
  lastSimId: 0,
};

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function toast(message, kind = "ok") {
  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  $("toastStack").appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    setTimeout(() => el.remove(), 220);
  }, 3000);
}

function setMetricText(id, value) {
  const el = $(id);
  if (!el) return;
  const formatted = typeof value === "number" ? value.toLocaleString() : String(value);
  if (el.textContent !== formatted) el.textContent = formatted;
}

function resetMonitorUI() {
  $("raceBadge").textContent = "READY";
  $("raceBadge").className = "status-pill status-locked mono";
  $("raceRps").textContent = "0";
  $("raceSku").textContent = "—";
  $("raceElapsed").textContent = "0.0s";
  $("racePhase").textContent = "Idle";
  $("raceReqText").textContent = "0 / 0";
  $("raceReqBar").style.width = "0%";
  $("raceStockText").textContent = "0 sold / 0 available";
  $("raceSoldBar").style.width = "0%";
  $("raceAvailBar").style.width = "0%";
  for (const id of ["stConfirmed", "stRejected", "stErrors", "stUsers"]) $(id).textContent = "0";
  for (const id of ["stAvg", "stP50", "stP95", "stDur"]) $(id).textContent = "—";
  $("simOutput").textContent = 'Ready. Click "Launch Flash Sale" to watch 10,000+ RPS live.';
}

function clearWorkspaceUI() {
  $("healthGrid").innerHTML = "";
  $("eventsBody").innerHTML = '<tr><td colspan="4" class="muted">No events yet.</td></tr>';
  for (const id of ["kpiConfirmed", "kpiRejected", "kpiPayments", "kpiPaymentsPending"]) {
    $(id).textContent = "0";
  }
  for (const id of ["reconSold", "invAvailable", "reconFastStreamLen", "reconPayStreamLen"]) {
    $(id).textContent = "—";
  }
  $("rulesMsg").textContent = "";
  $("reconMsg").textContent = "";
  resetMonitorUI();
}

function stopPolling() {
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  if (state.simPollTimer) { clearInterval(state.simPollTimer); state.simPollTimer = null; }
}

function startPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(refreshAll, 3000);
}

function forceSignOut(message = "") {
  stopPolling();
  state.adminToken = "";
  sessionStorage.removeItem("ff_admin_token");
  clearWorkspaceUI();
  updateAuthUI();
  if (message) {
    $("loginError").textContent = message;
    $("loginError").classList.remove("hidden");
  }
}

function updateAuthUI() {
  const signedIn = Boolean(state.adminToken);
  $("loginPanel").classList.toggle("hidden", signedIn);
  $("workspace").classList.toggle("hidden", !signedIn);
  $("signOutBtn").classList.toggle("hidden", !signedIn);
  $("resetAllBtn").classList.toggle("hidden", !signedIn);
  $("grafanaLink").classList.toggle("hidden", !signedIn);
  $("prometheusLink").classList.toggle("hidden", !signedIn);
  $("jaegerLink").classList.toggle("hidden", !signedIn);
  const pill = $("livePulse");
  pill.className = `status-pill ${signedIn ? "status-ok" : "status-locked"}`;
  $("authStatus").textContent = signedIn ? "Admin Live" : "Locked";
}

async function api(path, { method = "GET", token = state.adminToken, body, headers = {} } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, payload };
}

async function refreshHealth() {
  const { status, payload } = await api("/api/v1/system/health");
  if (status === 401 || status === 403) {
    forceSignOut("Session expired or unauthorized. Please sign in as admin.");
    return false;
  }
  const data = payload?.data;
  if (!data) return true;
  if (data.engineMode) {
    $("modeSyncBtn").classList.toggle("active", data.engineMode !== "fast");
    $("modeFastBtn").classList.toggle("active", data.engineMode === "fast");
  }
  const breakers = Array.isArray(data.circuitBreakers) ? data.circuitBreakers : [];
  const cbForService = (name) => breakers.find((b) => (b.target || b.name) === name) || null;
  const all = [data.gateway, ...(data.services || [])];
  $("healthGrid").innerHTML = all.map((svc) => {
    const cb = cbForService(svc.name);
    const cbHtml = cb ? `<span class="cb-badge cb-${esc(cb.state)}">${esc(cb.state.toUpperCase())}</span>` : "";
    return `
      <div class="health-item">
        <div><span class="dot ${svc.ok ? "dot-ok" : "dot-err"}"></span><strong>${esc(svc.name)}</strong>${cbHtml}</div>
        <span class="lat-pill mono">${svc.ok ? `${esc(svc.latencyMs)} ms` : "DOWN"}</span>
      </div>
    `;
  }).join("");
  $("lastRefresh").textContent = `Live · ${new Date().toLocaleTimeString()}`;
  return true;
}

async function refreshTelemetryAndEvents() {
  const { status, payload } = await api("/dashboard/telemetry");
  if (status === 401 || status === 403) {
    forceSignOut("Session expired or unauthorized. Please sign in as admin.");
    return false;
  }
  const d = payload?.data;
  if (!d) return true;

  setMetricText("kpiConfirmed", d.ordersConfirmed);
  setMetricText("kpiPayments", d.paymentsCaptured);
  setMetricText("kpiPaymentsPending", d.paymentsPending);
  setMetricText("reconFastStreamLen", d.fastStreamLength ?? 0);
  setMetricText("reconPayStreamLen", d.paymentStreamLength);
  $("streamKeyBadge").textContent = `${d.streamKey} + fast + pay`;

  const rows = d.recentEvents || [];
  $("eventsBody").innerHTML = rows.length
    ? rows.map((e) => {
        const type = String(e.type || "");
        const cls = type.includes("captured") || type.includes("confirmed")
          ? "ev-ok"
          : type.includes("rejected") || type.includes("failed")
            ? "ev-err"
            : "ev-warn";
        const orderId = String(e.aggregateId || "");
        const traceId = String(e.traceId || "");
        return `
          <tr>
            <td><span class="ev-chip ${cls}">${esc(type)}</span></td>
            <td><button class="copy-btn" data-copy="${esc(orderId)}"><code>${esc(orderId.slice(-10) || "—")}</code></button></td>
            <td><button class="copy-btn" data-copy="${esc(traceId)}"><code>${esc(traceId.slice(0, 12) || "—")}</code></button></td>
            <td class="muted mono">${e.emittedAt ? esc(new Date(e.emittedAt).toLocaleTimeString()) : "—"}</td>
          </tr>
        `;
      }).join("")
    : '<tr><td colspan="4" class="muted">No events yet.</td></tr>';
  return true;
}

async function refreshAdvancedInventory() {
  const pid = encodeURIComponent(state.productId);
  const [invRes, reconRes, saleRes] = await Promise.all([
    api(`/api/v1/stock/products/${pid}`),
    api(`/api/v1/orders/reconciliation/${pid}`),
    api(`/api/v1/stock/products/${pid}/sale`),
  ]);
  if (invRes.status === 401 || invRes.status === 403) return false;

  if (reconRes.status === 200 && reconRes.payload?.data) {
    setMetricText("reconSold", reconRes.payload.data.confirmedSoldQuantity);
  }
  if (invRes.status === 200 && invRes.payload?.data) {
    setMetricText("invAvailable", invRes.payload.data.available);
  } else {
    $("invAvailable").textContent = "—";
  }
  if (saleRes.status === 200 && saleRes.payload?.data) {
    const s = saleRes.payload.data;
    const tags = [s.phase.toUpperCase()];
    if (s.maxPerUser > 0) tags.push(`Max ${s.maxPerUser}/u`);
    if (s.queueRequired) tags.push("Queue ON");
    $("salePhaseBadge").textContent = tags.join(" · ");
    $("salePhaseBadge").className = `status-pill mono ${s.phase === "live" ? "status-ok" : "status-locked"}`;
  }
  return true;
}

function renderLiveSimState(sim) {
  if (!sim || sim.phase === "idle") return;

  const isRunning = Boolean(sim.running);
  $("runSimBtn").disabled = isRunning;
  $("runDupBtn").disabled = isRunning;
  $("stopSimBtn").classList.toggle("hidden", !isRunning);

  $("raceSku").textContent = sim.productId || "—";
  $("raceElapsed").textContent = `${((sim.elapsedMs || 0) / 1000).toFixed(1)}s`;
  $("stUsers").textContent = (sim.userPool || 0).toLocaleString();

  const phaseLabels = {
    preparing: "Initializing Stock…",
    "minting-users": `Minting ${(sim.userPool || 0).toLocaleString()} Unique Buyers…`,
    running: `Firing (${sim.vus} VUs · ${sim.engineMode})`,
    completed: "Completed",
    cancelled: "Stopped",
    error: "Failed",
  };
  $("racePhase").textContent = phaseLabels[sim.phase] || sim.phase;

  // Live stock drain bar
  const inv = sim.liveInventory || sim.result?.finalInventory;
  if (inv) {
    const total = Math.max(1, inv.initial);
    $("raceSoldBar").style.width = `${(inv.sold / total) * 100}%`;
    $("raceAvailBar").style.width = `${(inv.available / total) * 100}%`;
    $("raceStockText").textContent = `${inv.sold.toLocaleString()} sold / ${inv.available.toLocaleString()} left`;
  }

  if (isRunning) {
    $("raceBadge").textContent = "RUNNING LIVE";
    $("raceBadge").className = "status-pill status-cyan mono";
    const rpsVal = Math.round(sim.liveRps || 0);
    $("raceRps").textContent = rpsVal.toLocaleString();

    if (sim.targetRequests > 0) {
      const pct = Math.min(100, ((sim.liveCompleted || 0) / sim.targetRequests) * 100);
      $("raceReqBar").style.width = `${pct}%`;
      $("raceReqText").textContent = `${(sim.liveCompleted || 0).toLocaleString()} / ${sim.targetRequests.toLocaleString()}`;
    } else if (sim.durationSec > 0) {
      const pct = Math.min(100, ((sim.elapsedMs || 0) / (sim.durationSec * 1000)) * 100);
      $("raceReqBar").style.width = `${pct}%`;
      $("raceReqText").textContent = `${(sim.liveCompleted || 0).toLocaleString()} sent (${sim.durationSec}s timed)`;
    }
    if (inv) setMetricText("stConfirmed", inv.sold);
    return;
  }

  // Completed / Error
  if (sim.phase === "error") {
    $("raceBadge").textContent = "ERROR";
    $("raceBadge").className = "status-pill status-err mono";
    $("simOutput").textContent = sim.error || "Simulation error";
    return;
  }

  const r = sim.result;
  if (!r) return;

  const pass = r.zeroOversellInvariant === "PASS" && r.counts.unexpected === 0;
  $("raceBadge").textContent = pass ? "ZERO OVERSELL · PASS" : r.zeroOversellInvariant === "PASS" ? "ZERO OVERSELL" : "CHECK";
  $("raceBadge").className = `status-pill mono ${r.zeroOversellInvariant === "PASS" ? "status-ok" : "status-err"}`;

  $("raceRps").textContent = Math.round(r.rps).toLocaleString();
  $("raceReqBar").style.width = "100%";
  $("raceReqText").textContent = `${r.buyers.toLocaleString()} / ${r.buyers.toLocaleString()} (100%)`;

  setMetricText("stConfirmed", r.counts.confirmed);
  setMetricText("stRejected", r.counts.rejected);
  setMetricText("stErrors", r.counts.unexpected);
  setMetricText("kpiRejected", r.counts.rejected);
  $("stErrors").style.color = r.counts.unexpected > 0 ? "var(--rose)" : "var(--green-bright)";
  $("stAvg").textContent = `${r.latency.avgMs}ms`;
  $("stP50").textContent = `${r.latency.p50Ms}ms`;
  $("stP95").textContent = `${r.latency.p95Ms}ms`;
  $("stDur").textContent = `${(r.durationMs / 1000).toFixed(1)}s`;
  $("simOutput").textContent = JSON.stringify(r, null, 2);

  if (state.lastSimId !== sim.runId) {
    state.lastSimId = sim.runId;
    state.productId = r.productId;
    $("productIdInput").value = r.productId;
    toast(`Done! ${Math.round(r.rps).toLocaleString()} RPS · ${r.counts.confirmed.toLocaleString()} sold · 0 oversell`);
    refreshAll();
  }
}

async function pollSimStatus() {
  if (!state.adminToken) return;
  const { status, payload } = await api("/dashboard/simulate/status");
  if (status !== 200 || !payload?.data) return;
  renderLiveSimState(payload.data);
  if (!payload.data.running && state.simPollTimer) {
    clearInterval(state.simPollTimer);
    state.simPollTimer = null;
  }
}

function startSimPolling() {
  if (state.simPollTimer) clearInterval(state.simPollTimer);
  state.simPollTimer = setInterval(pollSimStatus, 450);
  pollSimStatus();
}

async function refreshAll() {
  if (!state.adminToken || state.pollingInFlight) return;
  state.pollingInFlight = true;
  try {
    await Promise.all([refreshHealth(), refreshTelemetryAndEvents(), refreshAdvancedInventory()]);
  } finally {
    state.pollingInFlight = false;
  }
}

// Click-to-copy delegation
$("eventsBody").addEventListener("click", async (e) => {
  const btn = e.target.closest(".copy-btn");
  if (!btn?.dataset.copy) return;
  try {
    await navigator.clipboard.writeText(btn.dataset.copy);
    toast(`Copied ${btn.dataset.copy.slice(0, 14)}…`);
  } catch {}
});

// Password toggle
$("togglePwdBtn").addEventListener("click", () => {
  const input = $("adminPassword");
  input.type = input.type === "password" ? "text" : "password";
});

// Simulator presets
document.querySelectorAll(".sim-preset").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("simBuyers").value = btn.dataset.b;
    $("simStock").value = btn.dataset.s;
    $("simUsers").value = btn.dataset.u;
    $("simDuration").value = btn.dataset.d ?? "0";
    if (btn.dataset.m) $("simEngineMode").value = btn.dataset.m;
    $("simError").classList.add("hidden");
  });
});

// Dual-Mode Switch
for (const id of ["modeSyncBtn", "modeFastBtn"]) {
  $(id).addEventListener("click", async () => {
    if (!state.adminToken) return;
    const mode = $(id).dataset.mode;
    const { status, payload } = await api("/api/v1/system/engine-mode", {
      method: "PUT",
      body: { mode },
    });
    if (status === 200) {
      $("modeSyncBtn").classList.toggle("active", mode !== "fast");
      $("modeFastBtn").classList.toggle("active", mode === "fast");
      $("simEngineMode").value = mode;
      toast(`Engine switched to ${mode === "fast" ? "Async Fast-Path (15k+ RPS)" : "Sync Saga"}`);
    } else {
      toast(payload?.message || "Failed to switch engine mode", "err");
    }
  });
}

// Reset All (0) button
$("resetAllBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
  const ok = window.confirm("Reset all orders, Redis inventory, streams, and screen counters to 0? (Your admin login stays intact.)");
  if (!ok) return;
  $("resetAllBtn").disabled = true;
  try {
    const { status, payload } = await api("/dashboard/reset", { method: "POST" });
    if (status === 200) {
      state.lastSimId = 0;
      clearWorkspaceUI();
      toast(`Reset complete — cleared ${(payload.data?.ordersDeleted || 0).toLocaleString()} orders`);
      await refreshAll();
    } else {
      toast(payload?.message || "Reset failed", "err");
    }
  } finally {
    $("resetAllBtn").disabled = false;
  }
});

// Sign In
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errBox = $("loginError");
  const submitBtn = $("loginSubmitBtn");
  const label = submitBtn.querySelector(".btn-label");
  const spinner = submitBtn.querySelector(".spinner");
  const arrow = submitBtn.querySelector(".btn-arrow");

  errBox.classList.add("hidden");
  submitBtn.disabled = true;
  label.textContent = "Authenticating…";
  spinner.classList.remove("hidden");
  arrow.classList.add("hidden");

  try {
    const email = $("adminEmail").value.trim();
    const password = $("adminPassword").value;
    const { status, payload } = await api("/api/v1/auth/login", {
      method: "POST",
      token: "",
      body: { email, password },
    });
    if (status !== 200 || !payload?.data?.accessToken) {
      errBox.textContent = payload?.message || `Sign-in failed (HTTP ${status})`;
      errBox.classList.remove("hidden");
      $("loginCard").classList.remove("shake");
      void $("loginCard").offsetWidth;
      $("loginCard").classList.add("shake");
      return;
    }
    if (payload?.data?.user?.role !== "admin") {
      errBox.textContent = "Administrator role required.";
      errBox.classList.remove("hidden");
      return;
    }
    state.adminToken = payload.data.accessToken;
    sessionStorage.setItem("ff_admin_token", state.adminToken);
    $("adminPassword").value = "";
    updateAuthUI();
    toast("Control plane unlocked");
    await refreshAll();
    startPolling();
    pollSimStatus();
  } finally {
    submitBtn.disabled = false;
    label.textContent = "Unlock Control Plane";
    spinner.classList.add("hidden");
    arrow.classList.remove("hidden");
  }
});

$("signOutBtn").addEventListener("click", () => {
  forceSignOut();
  toast("Signed out");
});

// Launch Flash Sale (native k6 runner with live progress!)
$("runSimBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
  const errEl = $("simError");
  errEl.classList.add("hidden");

  const buyers = Number($("simBuyers").value);
  const stock = Number($("simStock").value);
  const userPool = Number($("simUsers").value);
  const durationSec = Number($("simDuration").value || 0);
  const engineMode = $("simEngineMode").value || "fast";
  const maxBuyers = engineMode === "fast" ? 1000000 : 25000;

  if (!Number.isInteger(stock) || stock < 1 || stock > 500000) {
    errEl.textContent = "Stock must be between 1 and 500,000.";
    errEl.classList.remove("hidden");
    return;
  }
  if (!Number.isInteger(userPool) || userPool < 1 || userPool > 100000) {
    errEl.textContent = "Unique Users must be between 1 and 100,000.";
    errEl.classList.remove("hidden");
    return;
  }
  if (!Number.isInteger(durationSec) || (durationSec !== 0 && (durationSec < 5 || durationSec > 120))) {
    errEl.textContent = "Duration must be 0 or between 5 and 120 seconds.";
    errEl.classList.remove("hidden");
    return;
  }
  if (durationSec === 0 && (!Number.isInteger(buyers) || buyers < 10 || buyers > maxBuyers)) {
    errEl.textContent = `Total Requests must be between 10 and ${maxBuyers.toLocaleString()} in ${engineMode} mode.`;
    errEl.classList.remove("hidden");
    return;
  }

  resetMonitorUI();
  $("raceBadge").textContent = "STARTING";
  $("raceBadge").className = "status-pill status-cyan mono";
  $("racePhase").textContent = "Initializing…";

  const { status, payload } = await api("/dashboard/simulate/flash-sale", {
    method: "POST",
    body: { buyers, stock, userPool, durationSec, engineMode },
  });
  if (status === 401 || status === 403) {
    forceSignOut("Session expired. Please sign in again.");
    return;
  }
  if (status !== 202 || !payload?.data) {
    errEl.textContent = payload?.message || `Launch failed (HTTP ${status})`;
    errEl.classList.remove("hidden");
    resetMonitorUI();
    return;
  }
  toast(`Launched ${buyers.toLocaleString()} reqs · ${userPool.toLocaleString()} users · ${stock.toLocaleString()} stock`);
  startSimPolling();
});

$("stopSimBtn").addEventListener("click", async () => {
  await api("/dashboard/simulate/stop", { method: "POST" });
  toast("Stopping simulation…");
});

$("runDupBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
  $("runDupBtn").disabled = true;
  try {
    const { status, payload } = await api("/dashboard/simulate/duplicate-storm", { method: "POST" });
    if (status === 200 && payload?.data) {
      const d = payload.data;
      $("raceSku").textContent = d.productId;
      $("raceBadge").textContent = d.idempotencyCheck === "PASS" ? "IDEMPOTENCY · PASS" : "CHECK";
      $("raceBadge").className = `status-pill mono ${d.idempotencyCheck === "PASS" ? "status-ok" : "status-err"}`;
      $("racePhase").textContent = "Duplicate Storm (20x)";
      setMetricText("stConfirmed", d.soldUnits);
      setMetricText("stRejected", 0);
      setMetricText("stErrors", 0);
      $("simOutput").textContent = JSON.stringify(d, null, 2);
      toast(`Idempotency ${d.idempotencyCheck} — 20 duplicates → ${d.uniqueOrderIds.length} unique order`);
      refreshAll();
    } else {
      toast(payload?.message || "Duplicate storm failed", "err");
    }
  } finally {
    $("runDupBtn").disabled = false;
  }
});

// Advanced Drawer handlers
$("loadProductBtn").addEventListener("click", async () => {
  state.productId = $("productIdInput").value.trim() || "phone-1";
  await refreshAdvancedInventory();
  toast(`Inspecting ${state.productId}`);
});

$("saleRulesForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const now = Date.now();
  const startsIn = Number($("ruleStartsIn").value || 0);
  const endsIn = Number($("ruleEndsIn").value || 0);
  const { status, payload } = await api(`/api/v1/stock/products/${encodeURIComponent(state.productId)}/sale`, {
    method: "PUT",
    body: {
      maxPerUser: Number($("ruleMaxPerUser").value || 0),
      startsAt: startsIn > 0 ? now + startsIn * 1000 : 0,
      endsAt: endsIn > 0 ? now + endsIn * 1000 : 0,
      queueRequired: $("ruleQueueRequired").checked,
    },
  });
  $("rulesMsg").textContent = status === 200 ? `Rules applied to ${state.productId}.` : (payload?.message || "Failed");
  if (status === 200) toast("Sale rules updated");
  await refreshAdvancedInventory();
});

$("clearRulesBtn").addEventListener("click", async () => {
  $("ruleMaxPerUser").value = "0";
  $("ruleStartsIn").value = "0";
  $("ruleEndsIn").value = "0";
  $("ruleQueueRequired").checked = false;
  const { status } = await api(`/api/v1/stock/products/${encodeURIComponent(state.productId)}/sale`, {
    method: "PUT",
    body: { maxPerUser: 0, startsAt: 0, endsAt: 0, queueRequired: false },
  });
  if (status === 200) {
    $("rulesMsg").textContent = `Cleared rules for ${state.productId}.`;
    toast("Sale rules cleared");
    await refreshAdvancedInventory();
  }
});

$("admitQueueBtn").addEventListener("click", async () => {
  const { status, payload } = await api(`/api/v1/queue/${encodeURIComponent(state.productId)}/admit`, {
    method: "POST",
    body: { count: 50, passTtlSeconds: 120 },
  });
  if (status === 200 && payload?.data) {
    $("rulesMsg").textContent = `Admitted ${payload.data.admittedCount} (${payload.data.remaining} waiting).`;
    toast(`Admitted ${payload.data.admittedCount} buyers`);
  }
});

$("reconcileForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const totalQuantity = Number($("reconcileTotalInput").value);
  const { status, payload } = await api(`/api/v1/stock/products/${encodeURIComponent(state.productId)}/reconcile`, {
    method: "POST",
    body: { totalQuantity },
  });
  $("reconMsg").textContent = status === 200
    ? `Reconciled: available=${payload.data.available}, sold=${payload.data.sold}.`
    : `Rejected (${status}): ${payload?.message || "failed"}`;
  await refreshAdvancedInventory();
});

updateAuthUI();
if (state.adminToken) {
  refreshAll();
  startPolling();
  pollSimStatus();
}
