// In-memory token buckets keyed by string (client address, grant family).
export function createLimiter({ perMinute, burst = perMinute, max = 10_000 }) {
  const buckets = new Map();
  const refill = perMinute / 60_000;
  return {
    // Returns 0 when allowed, otherwise the seconds to wait.
    take(key, now = Date.now()) {
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= max) buckets.delete(buckets.keys().next().value);
        b = { tokens: burst, at: now };
        buckets.set(key, b);
      }
      b.tokens = Math.min(burst, b.tokens + (now - b.at) * refill);
      b.at = now;
      if (b.tokens >= 1) { b.tokens -= 1; return 0; }
      return Math.ceil((1 - b.tokens) / refill / 1000);
    },
  };
}
