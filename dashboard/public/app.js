const state = {
  adminToken: sessionStorage.getItem("ff_admin_token") || "",
  productId: "phone-1",
  pollTimer: null,
  pollingInFlight: false,
  simTimer: null,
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
  }, 2800);
}

function setMetricText(id, value) {
  const el = $(id);
  const formatted = typeof value === "number" ? value.toLocaleString() : String(value);
  if (el.textContent !== formatted) el.textContent = formatted;
}

function clearWorkspaceUI() {
  $("healthGrid").innerHTML = "";
  $("eventsBody").innerHTML = '<tr><td colspan="4" class="muted">No events loaded yet.</td></tr>';
  for (const id of ["kpiConfirmed", "kpiRejected", "kpiPayments", "kpiPaymentsPending", "kpiOutbox", "kpiRateLimited"]) {
    $(id).textContent = "0";
  }
  for (const id of ["invInitial", "invAvailable", "invReserved", "invSold", "reconSold", "reconOutboxPending", "reconFastStreamLen", "reconPayStreamLen"]) {
    $(id).textContent = "—";
  }
  $("barSold").style.width = "0%";
  $("barReserved").style.width = "0%";
  $("barAvailable").style.width = "0%";
  $("invMsg").textContent = "";
  $("reconMsg").textContent = "";
  $("legacyNote").classList.add("hidden");
  $("simResultBoard").classList.add("hidden");
  $("simResultBoard").innerHTML = "";
  $("simOutput").textContent = "Ready. Launch a simulation to inspect live metrics.";
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function startPolling() {
  stopPolling();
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
    const cbHtml = cb
      ? `<span class="cb-badge cb-${esc(cb.state)}">CB:${esc(cb.state.toUpperCase())}</span>`
      : "";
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
  setMetricText("kpiRejected", d.ordersRejected);
  setMetricText("kpiPayments", d.paymentsCaptured);
  setMetricText("kpiPaymentsPending", d.paymentsPending);
  setMetricText("kpiOutbox", d.outboxPublished);
  setMetricText("kpiRateLimited", d.admissionRejected);
  $("admissionBadge").textContent = d.admissionEnabled ? "ON" : "OFF";

  setMetricText("reconOutboxPending", d.outboxPending);
  setMetricText("reconFastStreamLen", d.fastStreamLength ?? 0);
  setMetricText("reconPayStreamLen", d.paymentStreamLength);
  $("streamKeyBadge").textContent = `${d.streamKey} + fast + payments`;

  if (d.legacyConfirmed > 0) {
    $("legacyNote").textContent = `${d.legacyConfirmed.toLocaleString()} pre-upgrade legacy confirmed orders preserved in MongoDB (no paymentStatus field).`;
    $("legacyNote").classList.remove("hidden");
  } else {
    $("legacyNote").classList.add("hidden");
  }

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
            <td><button class="copy-btn" data-copy="${esc(orderId)}" title="Copy full Order ID"><code>${esc(orderId.slice(-10) || "—")}</code></button></td>
            <td><button class="copy-btn" data-copy="${esc(traceId)}" title="Copy Trace ID"><code>${esc(traceId.slice(0, 12) || "—")}</code></button></td>
            <td class="muted mono">${e.emittedAt ? esc(new Date(e.emittedAt).toLocaleTimeString()) : "—"}</td>
          </tr>
        `;
      }).join("")
    : '<tr><td colspan="4" class="muted">No events published yet.</td></tr>';
  return true;
}

async function refreshInventoryAndRecon() {
  const pid = encodeURIComponent(state.productId);
  $("rulesProductLabel").textContent = state.productId;
  $("queueProductLabel").textContent = state.productId;
  const [invRes, reconRes, saleRes] = await Promise.all([
    api(`/api/v1/stock/products/${pid}`),
    api(`/api/v1/orders/reconciliation/${pid}`),
    api(`/api/v1/stock/products/${pid}/sale`),
  ]);
  if (invRes.status === 401 || invRes.status === 403 || reconRes.status === 401 || reconRes.status === 403) {
    forceSignOut("Session expired or unauthorized. Please sign in as admin.");
    return false;
  }

  if (saleRes.status === 200 && saleRes.payload?.data) {
    const s = saleRes.payload.data;
    const phaseEl = $("salePhaseBadge");
    const tags = [s.phase.toUpperCase()];
    if (s.maxPerUser > 0) tags.push(`Max ${s.maxPerUser}/user`);
    if (s.queueRequired) tags.push("FIFO Queue ON");
    if (!s.configured) tags.push("No Limits");
    phaseEl.textContent = tags.join(" · ");
    phaseEl.className = `status-pill mono ${s.phase === "live" ? "status-ok" : s.phase === "scheduled" ? "status-locked" : "status-err"}`;
  }

  if (reconRes.status === 200 && reconRes.payload?.data) {
    setMetricText("reconSold", reconRes.payload.data.confirmedSoldQuantity);
  }

  const badge = $("invariantBadge");
  if (invRes.status !== 200 || !invRes.payload?.data) {
    $("invInitial").textContent = "—";
    $("invAvailable").textContent = "—";
    $("invReserved").textContent = "—";
    $("invSold").textContent = "—";
    $("barSold").style.width = "0%";
    $("barReserved").style.width = "0%";
    $("barAvailable").style.width = "0%";
    badge.textContent = invRes.status === 404 ? "Missing in Redis" : `HTTP ${invRes.status}`;
    badge.className = "status-pill status-locked";
    return true;
  }

  const { initial, available, reserved, sold } = invRes.payload.data;
  setMetricText("invInitial", initial);
  setMetricText("invAvailable", available);
  setMetricText("invReserved", reserved);
  setMetricText("invSold", sold);
  const total = Math.max(1, initial);
  $("barSold").style.width = `${(sold / total) * 100}%`;
  $("barReserved").style.width = `${(reserved / total) * 100}%`;
  $("barAvailable").style.width = `${(available / total) * 100}%`;

  const holds = initial === available + reserved + sold && available >= 0 && reserved >= 0 && sold >= 0;
  badge.textContent = holds ? "Invariant OK" : "VIOLATED";
  badge.className = `status-pill ${holds ? "status-ok" : "status-err"}`;
  return true;
}

// Guard prevents overlapping polls from ever queueing behind slow requests.
async function refreshAll() {
  if (!state.adminToken || state.pollingInFlight) return;
  state.pollingInFlight = true;
  try {
    await Promise.all([refreshHealth(), refreshTelemetryAndEvents(), refreshInventoryAndRecon()]);
  } finally {
    state.pollingInFlight = false;
  }
}

// Click-to-copy delegation for Event Feed IDs
$("eventsBody").addEventListener("click", async (e) => {
  const btn = e.target.closest(".copy-btn");
  if (!btn?.dataset.copy) return;
  try {
    await navigator.clipboard.writeText(btn.dataset.copy);
    toast(`Copied ${btn.dataset.copy.slice(0, 14)}…`);
  } catch {
    toast("Clipboard unavailable", "err");
  }
});

// Password visibility toggle
$("togglePwdBtn").addEventListener("click", () => {
  const input = $("adminPassword");
  const isPwd = input.type === "password";
  input.type = isPwd ? "text" : "password";
});

// Quick stock presets
document.querySelectorAll(".preset-chip[data-qty]").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("initQtyInput").value = btn.dataset.qty;
  });
});

// Quick simulator presets
document.querySelectorAll(".sim-preset").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("simBuyers").value = btn.dataset.b;
    $("simStock").value = btn.dataset.s;
    $("simUsers").value = btn.dataset.u;
    $("simDuration").value = btn.dataset.d ?? "0";
    if (btn.dataset.m !== undefined) $("simEngineMode").value = btn.dataset.m;
    $("simError").classList.add("hidden");
  });
});

// Dual-Mode Switch (Sync Saga <-> Async Fast-Path)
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
      toast(`Engine switched to ${mode === "fast" ? "Async Fast-Path (5k+ RPS)" : "Sync Saga"}`);
    } else {
      toast(payload?.message || "Failed to switch engine mode", "err");
    }
  });
}

// Flash Sale Scheduler Rules
$("saleRulesForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.adminToken) return;
  const maxPerUser = Number($("ruleMaxPerUser").value || 0);
  const startsIn = Number($("ruleStartsIn").value || 0);
  const endsIn = Number($("ruleEndsIn").value || 0);
  const queueRequired = $("ruleQueueRequired").checked;
  const now = Date.now();
  const { status, payload } = await api(`/api/v1/stock/products/${encodeURIComponent(state.productId)}/sale`, {
    method: "PUT",
    body: {
      maxPerUser,
      startsAt: startsIn > 0 ? now + startsIn * 1000 : 0,
      endsAt: endsIn > 0 ? now + endsIn * 1000 : 0,
      queueRequired,
    },
  });
  if (status === 200) {
    $("rulesMsg").textContent = `Rules saved for ${state.productId}.`;
    toast("Flash sale rules updated");
    await refreshInventoryAndRecon();
  } else {
    $("rulesMsg").textContent = payload?.message || `Failed (${status})`;
    toast(payload?.message || "Failed to save rules", "err");
  }
});

$("clearRulesBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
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
    toast("Sale rules reset");
    await refreshInventoryAndRecon();
  }
});

// Admit Waiting Room Batch
$("admitQueueBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
  const count = Number($("admitCountInput").value || 50);
  const passTtlSeconds = Number($("admitTtlInput").value || 120);
  const { status, payload } = await api(`/api/v1/queue/${encodeURIComponent(state.productId)}/admit`, {
    method: "POST",
    body: { count, passTtlSeconds },
  });
  if (status === 200 && payload?.data) {
    $("queueMsg").textContent = `Admitted ${payload.data.admittedCount} buyers (${payload.data.remaining} remaining in queue).`;
    toast(`Admitted ${payload.data.admittedCount} from waiting room`);
  } else {
    $("queueMsg").textContent = payload?.message || `Failed (${status})`;
    toast(payload?.message || "Admit failed", "err");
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
      errBox.textContent = "Administrator role required to access this control plane.";
      errBox.classList.remove("hidden");
      return;
    }
    state.adminToken = payload.data.accessToken;
    sessionStorage.setItem("ff_admin_token", state.adminToken);
    $("adminPassword").value = "";
    updateAuthUI();
    toast("Welcome back — control plane unlocked");
    await refreshAll();
    startPolling();
  } finally {
    submitBtn.disabled = false;
    label.textContent = "Unlock Control Plane";
    spinner.classList.add("hidden");
    arrow.classList.remove("hidden");
  }
});

$("signOutBtn").addEventListener("click", () => {
  forceSignOut();
  toast("Signed out securely");
});

$("loadProductBtn").addEventListener("click", async () => {
  state.productId = $("productIdInput").value.trim() || "phone-1";
  await refreshInventoryAndRecon();
  toast(`Inspecting ${state.productId}`);
});

$("initStockForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.adminToken) return;
  state.productId = $("productIdInput").value.trim() || "phone-1";
  const quantity = Number($("initQtyInput").value);
  const { status, payload } = await api(`/api/v1/stock/products/${encodeURIComponent(state.productId)}`, {
    method: "PUT",
    body: { quantity },
  });
  if (status === 200) {
    $("invMsg").textContent = `Updated ${state.productId} → ${quantity.toLocaleString()} units.`;
    toast(`Stock updated to ${quantity.toLocaleString()}`);
  } else {
    $("invMsg").textContent = `Error (${status}): ${payload?.message || "failed"}`;
    toast(payload?.message || "Stock update failed", "err");
  }
  await refreshInventoryAndRecon();
});

$("reconcileForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.adminToken) return;
  const totalQuantity = Number($("reconcileTotalInput").value);
  const { status, payload } = await api(`/api/v1/stock/products/${encodeURIComponent(state.productId)}/reconcile`, {
    method: "POST",
    body: { totalQuantity },
  });
  if (status === 200) {
    $("reconMsg").textContent = `Reconciled: available=${payload.data.available}, sold=${payload.data.sold}.`;
    toast("Redis key reconciled from MongoDB");
  } else {
    $("reconMsg").textContent = `Rejected (${status}): ${payload?.message || "failed"}`;
    toast(payload?.message || "Reconciliation rejected", "err");
  }
  await Promise.all([refreshInventoryAndRecon(), refreshTelemetryAndEvents()]);
});

$("refreshReconBtn").addEventListener("click", () => {
  refreshAll();
  toast("Telemetry refreshed");
});

function setSimRunning(running, text = "Running wave server-side…") {
  $("runSimBtn").disabled = running;
  $("runDupBtn").disabled = running;
  $("simRunningBar").classList.toggle("hidden", !running);
  $("simRunningText").textContent = text;
  if (running) {
    const start = performance.now();
    $("simTimer").textContent = "0.0s";
    state.simTimer = setInterval(() => {
      $("simTimer").textContent = `${((performance.now() - start) / 1000).toFixed(1)}s`;
    }, 100);
  } else if (state.simTimer) {
    clearInterval(state.simTimer);
    state.simTimer = null;
  }
}

function renderFlashResult(d) {
  const pass = d.zeroOversellInvariant === "PASS";
  $("simResultBoard").classList.remove("hidden");
  $("simResultBoard").innerHTML = `
    <div class="sim-res-head">
      <strong class="mono">${esc(d.productId)}</strong>
      <span class="status-pill ${pass ? "status-ok" : "status-err"}">${pass ? "ZERO OVERSELL PASS" : "CHECK INVARIANT"}</span>
    </div>
    <div class="sim-stats-grid">
      <div class="sim-stat"><span>Confirmed</span><strong class="mono" style="color:var(--green-bright)">${esc(d.counts.confirmed)}</strong></div>
      <div class="sim-stat"><span>Rejected</span><strong class="mono" style="color:var(--amber)">${esc(d.counts.rejected)}</strong></div>
      <div class="sim-stat"><span>Pending</span><strong class="mono" style="color:var(--cyan)">${esc(d.counts.pending)}</strong></div>
      <div class="sim-stat"><span>Errors</span><strong class="mono" style="color:${d.counts.unexpected ? "var(--rose)" : "var(--text-soft)"}">${esc(d.counts.unexpected)}</strong></div>
      <div class="sim-stat"><span>RPS</span><strong class="mono">${esc(d.rps)}</strong></div>
      <div class="sim-stat"><span>p50</span><strong class="mono">${esc(d.latency.p50Ms)}ms</strong></div>
      <div class="sim-stat"><span>p95</span><strong class="mono">${esc(d.latency.p95Ms)}ms</strong></div>
      <div class="sim-stat"><span>Duration</span><strong class="mono">${esc(d.durationMs)}ms</strong></div>
    </div>
  `;
  $("simOutput").textContent = JSON.stringify(d, null, 2);
}

function renderDupResult(d) {
  const pass = d.idempotencyCheck === "PASS";
  $("simResultBoard").classList.remove("hidden");
  $("simResultBoard").innerHTML = `
    <div class="sim-res-head">
      <strong class="mono">${esc(d.productId)}</strong>
      <span class="status-pill ${pass ? "status-ok" : "status-err"}">${pass ? "IDEMPOTENCY PASS" : "CHECK RESULT"}</span>
    </div>
    <div class="sim-stats-grid">
      <div class="sim-stat"><span>Sent</span><strong class="mono">${esc(d.requestsSent)}</strong></div>
      <div class="sim-stat"><span>Unique Orders</span><strong class="mono" style="color:var(--green-bright)">${esc(d.uniqueOrderIds.length)}</strong></div>
      <div class="sim-stat"><span>Units Sold</span><strong class="mono" style="color:var(--cyan)">${esc(d.soldUnits)}</strong></div>
      <div class="sim-stat"><span>Duration</span><strong class="mono">${esc(d.durationMs)}ms</strong></div>
    </div>
  `;
  $("simOutput").textContent = JSON.stringify(d, null, 2);
}

// Single-request server-side Flash Sale simulation (strict validation, optional timed mode)
$("runSimBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
  const errEl = $("simError");
  errEl.classList.add("hidden");

  const buyers = Number($("simBuyers").value);
  const stock = Number($("simStock").value);
  const userPool = Number($("simUsers").value);
  const durationSec = Number($("simDuration").value || 0);
  const engineMode = $("simEngineMode").value;
  const maxBuyers = engineMode === "fast" ? 25000 : 5000;

  if (!Number.isInteger(stock) || stock < 1 || stock > 100000) {
    errEl.textContent = "Stock must be an integer between 1 and 100,000.";
    errEl.classList.remove("hidden");
    return;
  }
  if (!Number.isInteger(userPool) || userPool < 1 || userPool > 50) {
    errEl.textContent = "User Pool must be an integer between 1 and 50.";
    errEl.classList.remove("hidden");
    return;
  }
  if (!Number.isInteger(durationSec) || (durationSec !== 0 && (durationSec < 5 || durationSec > 120))) {
    errEl.textContent = "Duration must be 0 (fixed buyers mode) or between 5 and 120 seconds.";
    errEl.classList.remove("hidden");
    return;
  }
  if (durationSec === 0 && (!Number.isInteger(buyers) || buyers < 5 || buyers > maxBuyers)) {
    errEl.textContent = `Buyers must be between 5 and ${maxBuyers.toLocaleString()} in ${engineMode || "default"} mode (use k6 in terminal for 600k+ requests).`;
    errEl.classList.remove("hidden");
    return;
  }

  const label = durationSec > 0
    ? `Running ${engineMode || "default"} timed ${durationSec}s wave vs ${stock.toLocaleString()} stock server-side…`
    : `Running ${engineMode || "default"} ${buyers.toLocaleString()} buyers vs ${stock.toLocaleString()} stock server-side…`;
  setSimRunning(true, label);
  try {
    const { status, payload } = await api("/dashboard/simulate/flash-sale", {
      method: "POST",
      body: { buyers, stock, userPool, durationSec, engineMode },
    });
    if (status === 401 || status === 403) {
      forceSignOut("Session expired. Please sign in again.");
      return;
    }
    if (status !== 200 || !payload?.data) {
      errEl.textContent = payload?.message || `Simulation failed (HTTP ${status})`;
      errEl.classList.remove("hidden");
      toast(payload?.message || `Simulation failed (${status})`, "err");
      return;
    }
    state.productId = payload.data.productId;
    $("productIdInput").value = payload.data.productId;
    renderFlashResult(payload.data);
    toast(`Done — ${payload.data.counts.confirmed.toLocaleString()} confirmed (${payload.data.rps} RPS)`);
    await refreshAll();
  } finally {
    setSimRunning(false);
  }
});

// Single-request server-side Duplicate Storm simulation
$("runDupBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
  setSimRunning(true, "Firing 20x duplicate Idempotency-Key storm server-side…");
  try {
    const { status, payload } = await api("/dashboard/simulate/duplicate-storm", {
      method: "POST",
    });
    if (status === 401 || status === 403) {
      forceSignOut("Session expired. Please sign in again.");
      return;
    }
    if (status !== 200 || !payload?.data) {
      toast(payload?.message || `Duplicate storm failed (${status})`, "err");
      return;
    }
    state.productId = payload.data.productId;
    $("productIdInput").value = payload.data.productId;
    renderDupResult(payload.data);
    toast(`Idempotency ${payload.data.idempotencyCheck} — ${payload.data.uniqueOrderIds.length} unique order`);
    await refreshAll();
  } finally {
    setSimRunning(false);
  }
});

updateAuthUI();
if (state.adminToken) {
  refreshAll();
  startPolling();
}
