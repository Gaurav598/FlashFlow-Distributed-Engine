const state = {
  adminToken: sessionStorage.getItem("ff_admin_token") || "",
  productId: "phone-1",
};

const $ = (id) => document.getElementById(id);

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

function updateAuthUI() {
  const signedIn = Boolean(state.adminToken);
  $("loginPanel").classList.toggle("hidden", signedIn);
  $("signOutBtn").classList.toggle("hidden", !signedIn);
  const badge = $("authStatus");
  badge.textContent = signedIn ? "Admin Connected" : "Admin Signed Out";
  badge.className = `chip ${signedIn ? "chip-ok" : "chip-warn"}`;
}

async function refreshHealth() {
  const { payload } = await api("/api/v1/system/health", { token: "" });
  const data = payload?.data;
  if (!data) return;
  const all = [data.gateway, ...(data.services || [])];
  $("healthGrid").innerHTML = all.map((svc) => `
    <div class="health-item">
      <div><span class="dot ${svc.ok ? "dot-ok" : "dot-err"}"></span><strong>${svc.name}</strong></div>
      <span class="muted">${svc.ok ? `${svc.latencyMs} ms` : "DOWN"}</span>
    </div>
  `).join("");
  $("lastRefresh").textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

async function refreshTelemetry() {
  const { payload } = await api("/dashboard/telemetry", { token: "" });
  const d = payload?.data;
  if (!d) return;
  $("kpiConfirmed").textContent = d.ordersConfirmed;
  $("kpiRejected").textContent = d.ordersRejected;
  $("kpiRateLimited").textContent = d.admissionRejected;
  $("kpiPayments").textContent = d.paymentsCaptured;
  $("kpiOutbox").textContent = d.outboxPublished;
}

async function refreshInventory() {
  if (!state.adminToken) return;
  const pid = encodeURIComponent(state.productId);
  const { status, payload } = await api(`/api/v1/stock/products/${pid}`);
  const badge = $("invariantBadge");
  if (status !== 200 || !payload?.data) {
    $("invInitial").textContent = "—";
    $("invAvailable").textContent = "—";
    $("invReserved").textContent = "—";
    $("invSold").textContent = "—";
    $("barSold").style.width = "0%";
    $("barReserved").style.width = "0%";
    $("barAvailable").style.width = "0%";
    badge.textContent = status === 404 ? "Missing in Redis" : `HTTP ${status}`;
    badge.className = "chip chip-warn";
    return;
  }
  const { initial, available, reserved, sold } = payload.data;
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

async function refreshEventsAndRecon() {
  if (!state.adminToken) return;
  const pid = encodeURIComponent(state.productId);
  const [reconRes, eventsRes] = await Promise.all([
    api(`/api/v1/orders/reconciliation/${pid}`),
    api("/api/v1/orders/events/stream"),
  ]);

  if (reconRes.status === 200 && reconRes.payload?.data) {
    $("reconSold").textContent = reconRes.payload.data.confirmedSoldQuantity;
  }
  if (eventsRes.status === 200 && eventsRes.payload?.data) {
    const ev = eventsRes.payload.data;
    $("streamKeyBadge").textContent = ev.streamKey;
    $("reconOutboxPending").textContent = ev.outboxCounts?.pending ?? 0;
    $("reconOutboxDead").textContent = ev.outboxCounts?.dead_letter ?? 0;
    $("reconStreamLen").textContent = ev.streamLength ?? 0;
    const rows = ev.recentEvents || [];
    $("eventsBody").innerHTML = rows.length
      ? rows.map((e) => `
          <tr>
            <td><span class="chip ${e.type.includes("captured") || e.type.includes("confirmed") ? "chip-ok" : e.type.includes("rejected") || e.type.includes("failed") ? "chip-err" : "chip-warn"}">${e.type}</span></td>
            <td><code>${(e.aggregateId || "").slice(-10)}</code></td>
            <td><code>${(e.traceId || "—").slice(0, 12)}</code></td>
            <td class="muted">${e.emittedAt ? new Date(e.emittedAt).toLocaleTimeString() : "—"}</td>
          </tr>
        `).join("")
      : `<tr><td colspan="4" class="muted">No events published yet.</td></tr>`;
  }
}

async function refreshAll() {
  await Promise.all([refreshHealth(), refreshTelemetry(), refreshInventory(), refreshEventsAndRecon()]);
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
  state.adminToken = payload.data.accessToken;
  sessionStorage.setItem("ff_admin_token", state.adminToken);
  $("adminPassword").value = "";
  updateAuthUI();
  await refreshAll();
});

$("signOutBtn").addEventListener("click", () => {
  state.adminToken = "";
  sessionStorage.removeItem("ff_admin_token");
  updateAuthUI();
});

$("loadProductBtn").addEventListener("click", async () => {
  state.productId = $("productIdInput").value.trim() || "phone-1";
  await Promise.all([refreshInventory(), refreshEventsAndRecon()]);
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
  await refreshInventory();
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
  await Promise.all([refreshInventory(), refreshEventsAndRecon()]);
});

$("refreshReconBtn").addEventListener("click", refreshEventsAndRecon);

async function createBuyerTokens(count, runId) {
  const password = "sim-buyer-password-123";
  const tokens = [];
  for (let i = 0; i < count; i += 1) {
    const email = `sim-${runId}-${i}@flashflow.local`;
    const username = `sim_${runId}_${i}`;
    await api("/api/v1/auth/register", { method: "POST", token: "", body: { email, username, password } });
    const login = await api("/api/v1/auth/login", { method: "POST", token: "", body: { email, password } });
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
      headers: { "Idempotency-Key": `sim-${runId}-${i}` },
      body: { productId: simProduct, quantity: 1 },
    })));
    const elapsedMs = Math.round(performance.now() - t0);

    const counts = { confirmed: 0, rejected: 0, rateLimited: 0, pending: 0, unexpected: 0 };
    for (const r of results) {
      if (r.status === 429) counts.rateLimited += 1;
      else if (r.payload?.data?.status === "confirmed") counts.confirmed += 1;
      else if (r.payload?.data?.status === "rejected") counts.rejected += 1;
      else if ([202].includes(r.status)) counts.pending += 1;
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
refreshAll();
setInterval(refreshAll, 3000);
