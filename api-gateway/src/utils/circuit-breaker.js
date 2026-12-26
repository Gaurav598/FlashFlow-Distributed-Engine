const STATE_NUM = { closed: 0, half_open: 1, open: 2 };

export function createCircuitBreaker(name, { failureThreshold = 5, resetTimeoutMs = 5000, gauge } = {}) {
  let state = "closed";
  let failures = 0;
  let openedAt = 0;

  function setState(next) {
    state = next;
    if (gauge) gauge.set({ target: name }, STATE_NUM[next]);
  }
  setState("closed");

  return {
    name,
    getState() {
      if (state === "open" && Date.now() - openedAt >= resetTimeoutMs) {
        setState("half_open");
      }
      return state;
    },
    canExecute() {
      const current = this.getState();
      return current !== "open";
    },
    recordSuccess() {
      failures = 0;
      if (state !== "closed") setState("closed");
    },
    recordFailure() {
      failures += 1;
      if (state === "half_open" || failures >= failureThreshold) {
        openedAt = Date.now();
        setState("open");
      }
    },
    snapshot() {
      return { target: name, state: this.getState(), failures };
    },
  };
}
