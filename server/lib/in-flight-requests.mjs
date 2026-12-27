export function createInFlightRequests() {
  const pending = new Map();
  return {
    run(key, load) {
      const current = pending.get(key);
      if (current) return current;
      const request = Promise.resolve().then(load).finally(() => {
        if (pending.get(key) === request) pending.delete(key);
      });
      pending.set(key, request);
      return request;
    },
    clear() {
      pending.clear();
    },
  };
}
