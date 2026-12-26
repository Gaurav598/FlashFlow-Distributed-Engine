import http from "k6/http";
import exec from "k6/execution";
import { SharedArray } from "k6/data";
import { Counter } from "k6/metrics";

const baseUrl = __ENV.BASE_URL || "http://load-balancer/api/v1";
const productId = __ENV.PRODUCT_ID;
const runId = __ENV.RUN_ID || String(Date.now());
const engineMode = __ENV.ENGINE_MODE || "fast";
const totalRequests = Number(__ENV.ITERATIONS || 1000);
const durationSec = Number(__ENV.DURATION_SEC || 0);
const vus = Number(__ENV.VUS || 200);
const tokenFile = __ENV.TOKEN_FILE || "/tmp/ff-sim-tokens.txt";
const summaryFile = __ENV.SUMMARY_FILE || "/tmp/ff-sim-summary.json";

const tokens = new SharedArray("sim_tokens", () =>
  open(tokenFile).trim().split("\n").filter(Boolean),
);

const confirmed = new Counter("orders_confirmed");
const rejected = new Counter("orders_rejected");
const rateLimited = new Counter("orders_rate_limited");
const pending = new Counter("orders_pending");
const unexpected = new Counter("orders_unexpected");

export const options = {
  scenarios: durationSec > 0
    ? {
        flash_sale: {
          executor: "constant-vus",
          vus,
          duration: `${durationSec}s`,
          gracefulStop: "5s",
        },
      }
    : {
        flash_sale: {
          executor: "shared-iterations",
          vus,
          iterations: totalRequests,
          maxDuration: "3m",
          gracefulStop: "5s",
        },
      },
  discardResponseBodies: engineMode === "fast",
  batchPerHost: 256,
  noConnectionReuse: false,
};

const payload = JSON.stringify({ productId, quantity: 1 });
const expectedCallback = http.expectedStatuses(200, 201, 202, 409, 429);

export default function () {
  const iter = exec.scenario.iterationInTest;
  const token = tokens[iter % tokens.length];
  const res = http.post(`${baseUrl}/orders`, payload, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": `sim-${runId}-${iter}`,
      "X-Engine-Mode": engineMode,
    },
    responseCallback: expectedCallback,
    timeout: "10s",
  });

  if (engineMode === "fast") {
    if (res.status === 202 || res.status === 201 || res.status === 200) confirmed.add(1);
    else if (res.status === 409) rejected.add(1);
    else if (res.status === 429) rateLimited.add(1);
    else unexpected.add(1);
  } else {
    let status = "";
    try {
      status = res.json("data.status") || "";
    } catch {}
    if (status === "confirmed") confirmed.add(1);
    else if (status === "rejected" || res.status === 409) rejected.add(1);
    else if (res.status === 429) rateLimited.add(1);
    else if (res.status === 202) pending.add(1);
    else unexpected.add(1);
  }
}

export function handleSummary(data) {
  return {
    [summaryFile]: JSON.stringify(data),
  };
}
