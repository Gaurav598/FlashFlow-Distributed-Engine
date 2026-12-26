const state = {
  adminToken: sessionStorage.getItem("ff_admin_token") || "",
  productId: "phone-1",
  pollTimer: null,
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

function clearWorkspaceUI() {
  $("healthGrid").innerHTML = "";
  $("eventsBody").innerHTML = '<tr><td colspan="4" class="muted">No events loaded yet.</td></tr>';
  for (const id of ["kpiConfirmed", "kpiRejected", "kpiPayments", "kpiPaymentsPending", "kpiOutbox", "kpiRateLimited"]) {
    $(id).textContent = "0";
  }
  for (const id of ["invInitial", "invAvailable", "invReserved", "invSold", "reconSold", "reconOutboxPending", "reconStreamLen", "reconPayStreamLen"]) {
    $(id).textContent = "—";
  }
  $("barSold").style.width = "0%";
  $("barReserved").style.width = "0%";
  $("barAvailable").style.width = "0%";
  $("invMsg").textContent = "";
  $("reconMsg").textContent = "";
  $("legacyNote").classList.add("hidden");
  $("simOutput").textContent = "Admin connected. Ready to run simulations.";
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
  const badge = $("authStatus");
  badge.textContent = signedIn ? "Admin Connected" : "Locked";
  badge.className = `chip ${signedIn ? "chip-ok" : "chip-warn"}`;
  if (signedIn && $("simOutput").textContent.includes("Sign in")) {
    $("simOutput").textContent = "Admin connected. Ready to run simulations.";
  }
}

async function api(path, { method = "GET", token = state.adminToken, body, headers = {}, includeAdminHeader = false } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(includeAdminHeader && state.adminToken ? { "X-Dashboard-Admin-Token": state.adminToken } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, payload };
}

async function refreshHealth() {
  if (!state.adminToken) return;
  const { status, payload } = await api("/api/v1/system/health");
  if (status === 401 || status === 403) {
    forceSignOut("Session expired or unauthorized. Please sign in as admin.");
    return;
  }
  const data = payload?.data;
  if (!data) return;
  const all = [data.gateway, ...(data.services || [])];
  $("healthGrid").innerHTML = all.map((svc) => `
    <div class="health-item">
      <div><span class="dot ${svc.ok ? "dot-ok" : "dot-err"}"></span><strong>${esc(svc.name)}</strong></div>
      <span class="muted">${svc.ok ? `${esc(svc.latencyMs)} ms` : "DOWN"}</span>
    </div>
  `).join("");
  $("lastRefresh").textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

async function refreshTelemetryAndEvents() {
  if (!state.adminToken) return;
  const { status, payload } = await api("/dashboard/telemetry");
  if (status === 401 || status === 403) {
    forceSignOut("Session expired or unauthorized. Please sign in as admin.");
    return;
  }
  const d = payload?.data;
  if (!d) return;

  $("kpiConfirmed").textContent = d.ordersConfirmed;
  $("kpiRejected").textContent = d.ordersRejected;
  $("kpiPayments").textContent = d.paymentsCaptured;
  $("kpiPaymentsPending").textContent = d.paymentsPending;
  $("kpiOutbox").textContent = d.outboxPublished;
  $("kpiRateLimited").textContent = d.admissionEnabled ? d.admissionRejected : `${d.admissionRejected} (Off)`;

  $("reconOutboxPending").textContent = d.outboxPending;
  $("reconStreamLen").textContent = d.streamLength;
  $("reconPayStreamLen").textContent = d.paymentStreamLength;
  $("streamKeyBadge").textContent = `${d.streamKey} + payments`;

  if (d.legacyConfirmed > 0) {
    $("legacyNote").textContent = `Note: ${d.legacyConfirmed.toLocaleString()} pre-upgrade legacy confirmed orders are preserved in MongoDB (no paymentStatus field).`;
    $("legacyNote").classList.remove("hidden");
  } else {
    $("legacyNote").classList.add("hidden");
  }

  const rows = d.recentEvents || [];
  $("eventsBody").innerHTML = rows.length
    ? rows.map((e) => {
        const type = String(e.type || "");
        const cls = type.includes("captured") || type.includes("confirmed")
          ? "chip-ok"
          : type.includes("rejected") || type.includes("failed")
            ? "chip-err"
            : "chip-warn";
        return `
          <tr>
            <td><span class="chip ${cls}">${esc(type)}</span></td>
            <td><code>${esc(String(e.aggregateId || "").slice(-10))}</code></td>
            <td><code>${esc(String(e.traceId || "—").slice(0, 12))}</code></td>
            <td class="muted">${e.emittedAt ? esc(new Date(e.emittedAt).toLocaleTimeString()) : "—"}</td>
          </tr>
        `;
      }).join("")
    : '<tr><td colspan="4" class="muted">No events published yet.</td></tr>';
}

async function refreshInventoryAndRecon() {
  if (!state.adminToken) return;
  const pid = encodeURIComponent(state.productId);
  const [invRes, reconRes] = await Promise.all([
    api(`/api/v1/stock/products/${pid}`),
    api(`/api/v1/orders/reconciliation/${pid}`),
  ]);
  if (invRes.status === 401 || invRes.status === 403 || reconRes.status === 401 || reconRes.status === 403) {
    forceSignOut("Session expired or unauthorized. Please sign in as admin.");
    return;
  }

  if (reconRes.status === 200 && reconRes.payload?.data) {
    $("reconSold").textContent = reconRes.payload.data.confirmedSoldQuantity;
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
    badge.className = "chip chip-warn";
    return;
  }

  const { initial, available, reserved, sold } = invRes.payload.data;
  $("invInitial").textContent = initial;
  $("invAvailable").textContent = available;
  $("invReserved").textContent = reserved;
  $("invSold").textContent = sold;
  const total = Math.max(1, initial);
  $("barSold").style.width = `${(sold / total) * 100}%`;
  $("barReserved").style.width = `${(reserved / total) * 100}%`;
  $("barAvailable").style.width = `${(available / total) * 100}%`;

  const holds = initial === available + reserved + sold && available >= 0 && reserved >= 0 && sold >= 0;
  badge.textContent = holds ? "Invariant OK" : "INVARIANT VIOLATED";
  badge.className = `chip ${holds ? "chip-ok" : "chip-err"}`;
}

async function refreshAll() {
  if (!state.adminToken) return;
  await Promise.all([refreshHealth(), refreshTelemetryAndEvents(), refreshInventoryAndRecon()]);
}

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginError").classList.add("hidden");
  const email = $("adminEmail").value.trim();
  const password = $("adminPassword").value;
  const { status, payload } = await api("/api/v1/auth/login", {
    method: "POST",
    token: "",
    body: { email, password },
  });
  if (status !== 200 || !payload?.data?.accessToken) {
    $("loginError").textContent = payload?.message || `Login failed (${status})`;
    $("loginError").classList.remove("hidden");
    return;
  }
  const role = payload?.data?.user?.role;
  if (role !== "admin") {
    $("loginError").textContent = "Administrator account required for this control plane.";
    $("loginError").classList.remove("hidden");
    return;
  }
  state.adminToken = payload.data.accessToken;
  sessionStorage.setItem("ff_admin_token", state.adminToken);
  $("adminPassword").value = "";
  updateAuthUI();
  await refreshAll();
  startPolling();
});

$("signOutBtn").addEventListener("click", () => forceSignOut());

$("loadProductBtn").addEventListener("click", async () => {
  state.productId = $("productIdInput").value.trim() || "phone-1";
  await refreshInventoryAndRecon();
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
  $("invMsg").textContent = status === 200
    ? `Initialized ${state.productId} to ${quantity} units.`
    : `Error (${status}): ${payload?.message || "failed"}`;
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
  $("reconMsg").textContent = status === 200
    ? `Reconciled ${state.productId}: available=${payload.data.available}, sold=${payload.data.sold}.`
    : `Rejected (${status}): ${payload?.message || "failed"}`;
  await Promise.all([refreshInventoryAndRecon(), refreshTelemetryAndEvents()]);
});

$("refreshReconBtn").addEventListener("click", refreshAll);

async function createBuyerTokens(count, runId) {
  const password = "sim-buyer-password-123";
  const tokens = [];
  for (let i = 0; i < count; i += 1) {
    const email = `sim-${runId}-${i}@flashflow.local`;
    const username = `sim_${runId}_${i}`;
    await api("/api/v1/auth/register", {
      method: "POST",
      token: state.adminToken,
      body: { email, username, password },
    });
    const login = await api("/api/v1/auth/login", {
      method: "POST",
      token: "",
      body: { email, password },
    });
    if (login.status === 200) tokens.push(login.payload.data.accessToken);
  }
  return tokens;
}

$("runSimBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
  const buyers = Number($("simBuyers").value) || 60;
  const stock = Number($("simStock").value) || 10;
  const userPool = Math.max(1, Math.min(25, Number($("simUsers").value) || 10));
  const out = $("simOutput");
  $("runSimBtn").disabled = true;
  try {
    const runId = Date.now();
    const simProduct = `flash-${runId}`;
    state.productId = simProduct;
    $("productIdInput").value = simProduct;
    out.textContent = `1/3 Initializing ${simProduct} with ${stock} units...`;
    await api(`/api/v1/stock/products/${simProduct}`, { method: "PUT", body: { quantity: stock } });

    out.textContent += `\n2/3 Provisioning ${userPool} buyer accounts...`;
    const tokens = await createBuyerTokens(userPool, runId);

    out.textContent += `\n3/3 Launching ${buyers} concurrent purchase requests...`;
    const t0 = performance.now();
    const results = await Promise.all(Array.from({ length: buyers }, (_, i) => api("/api/v1/orders", {
      method: "POST",
      token: tokens[i % tokens.length],
      includeAdminHeader: true,
      headers: { "Idempotency-Key": `sim-${runId}-${i}` },
      body: { productId: simProduct, quantity: 1 },
    })));
    const elapsedMs = Math.round(performance.now() - t0);

    const counts = { confirmed: 0, rejected: 0, rateLimited: 0, pending: 0, unexpected: 0 };
    for (const r of results) {
      if (r.status === 429) counts.rateLimited += 1;
      else if (r.payload?.data?.status === "confirmed") counts.confirmed += 1;
      else if (r.payload?.data?.status === "rejected") counts.rejected += 1;
      else if (r.status === 202) counts.pending += 1;
      else counts.unexpected += 1;
    }

    const inv = await api(`/api/v1/stock/products/${simProduct}`);
    const d = inv.payload?.data;
    const invariantOk = d && d.initial === d.available + d.reserved + d.sold && d.sold <= stock;

    out.textContent = JSON.stringify({
      productId: simProduct,
      durationMs: elapsedMs,
      counts,
      finalInventory: d ? { initial: d.initial, available: d.available, reserved: d.reserved, sold: d.sold } : null,
      zeroOversellInvariant: invariantOk ? "PASS" : "FAIL",
    }, null, 2);
    await refreshAll();
  } finally {
    $("runSimBtn").disabled = false;
  }
});

$("runDupBtn").addEventListener("click", async () => {
  if (!state.adminToken) return;
  const out = $("simOutput");
  $("runDupBtn").disabled = true;
  try {
    const runId = Date.now();
    const dupProduct = `dup-${runId}`;
    state.productId = dupProduct;
    $("productIdInput").value = dupProduct;
    await api(`/api/v1/stock/products/${dupProduct}`, { method: "PUT", body: { quantity: 5 } });
    const [token] = await createBuyerTokens(1, runId);
    const key = `dup-storm-${runId}`;
    const results = await Promise.all(Array.from({ length: 20 }, () => api("/api/v1/orders", {
      method: "POST",
      token,
      includeAdminHeader: true,
      headers: { "Idempotency-Key": key },
      body: { productId: dupProduct, quantity: 1 },
    })));
    const orderIds = [...new Set(results.map((r) => r.payload?.data?.id).filter(Boolean))];
    const statuses = results.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});
    const inv = await api(`/api/v1/stock/products/${dupProduct}`);
    out.textContent = JSON.stringify({
      productId: dupProduct,
      requestsSent: 20,
      uniqueOrderIds: orderIds,
      httpStatuses: statuses,
      soldUnits: inv.payload?.data?.sold,
      idempotencyCheck: orderIds.length === 1 && inv.payload?.data?.sold === 1 ? "PASS" : "FAIL",
    }, null, 2);
    await refreshAll();
  } finally {
    $("runDupBtn").disabled = false;
  }
});

updateAuthUI();
if (state.adminToken) {
  refreshAll();
  startPolling();
}
