import { expect, test } from "bun:test";
import { ConnectivityMonitor } from "../connectivity";
import { FakeClock, flush, scriptedProbe } from "../connectivity-test-helpers";
import { getProviderAdapters } from "./catalog";
import * as registry from "./registry";

test("an offline boot refreshes the model picker once on reconnect without another client", async () => {
  const clock = new FakeClock();
  const probe = scriptedProbe(false);
  const monitor = new ConnectivityMonitor({ clock, probe });
  const adapters = getProviderAdapters();
  const originals = adapters.map(a => a.models.fetch);
  let broadcasts = 0;
  let attempts = 0;
  const stop = registry.watchProviderConnectivity(monitor, () => { broadcasts++; });
  try {
    for (const adapter of adapters) {
      adapter.models.fetch = async () => {
        if (adapter.id === "opencode" || adapter.id === "openai") {
          attempts++;
          if (!probe.reachable) throw new Error("getaddrinfo EAI_AGAIN example.test");
          if (adapter.id === "opencode") return []; // the preview ended
        }
        return adapter.models.fallbackModels;
      };
    }
    await registry.refreshProviders(true);
    expect(registry.isKnownModel("opencode", "ox-alpha")).toBe(true);
    expect(attempts).toBe(2);
    await clock.advance(3_000);
    expect(attempts).toBe(2);
    probe.reachable = true;
    await clock.advance(6_000);
    await flush();
    expect(registry.isKnownModel("opencode", "ox-alpha")).toBe(false);
    expect(attempts).toBe(4);
    expect(broadcasts).toBe(1);
    // Ordinary subsequent client connections still use the normal cache.
    await registry.refreshProviders();
    expect(attempts).toBe(4);
  } finally {
    stop();
    monitor.stop();
    adapters.forEach((adapter, i) => { adapter.models.fetch = originals[i]; });
  }
});

test("reconnect waits for the old catalog batch, and shutdown cancels the retry", async () => {
  for (const shutdown of [false, true]) {
    const monitor = new ConnectivityMonitor({ clock: new FakeClock(), probe: scriptedProbe(false) });
    const adapters = getProviderAdapters();
    const originals = adapters.map(a => a.models.fetch);
    let attempts = 0;
    let broadcasts = 0;
    const slow = Promise.withResolvers<void>();
    const stop = registry.watchProviderConnectivity(monitor, () => { broadcasts++; });
    try {
      for (const adapter of adapters) {
        adapter.models.fetch = async () => {
          if (adapter.id === "openai") {
            if (++attempts === 1) throw new Error("getaddrinfo EAI_AGAIN example.test");
            return [...adapter.models.fallbackModels, { ...adapter.models.fallbackModels[0], id: "extra" }];
          }
          if (adapter.id === "gemini") await slow.promise;
          return adapter.models.fallbackModels;
        };
      }
      const first = registry.refreshProviders(true);
      await flush();
      expect(monitor.isOnline()).toBe(false);
      monitor.reportSuccess();
      if (shutdown) stop();
      slow.resolve();
      await first;
      await flush();
      expect(attempts).toBe(shutdown ? 1 : 2);
      expect(broadcasts).toBe(shutdown ? 0 : 1);
    } finally {
      stop();
      monitor.stop();
      adapters.forEach((adapter, i) => { adapter.models.fetch = originals[i]; });
    }
  }
});

test.each([true, false])("a brief DNS failure gets one retry when the probe is already online (recovered=%s)", async recovered => {
  const monitor = new ConnectivityMonitor({ clock: new FakeClock(), probe: scriptedProbe(true) });
  const adapters = getProviderAdapters();
  const originals = adapters.map(a => a.models.fetch);
  let attempts = 0;
  const stop = registry.watchProviderConnectivity(monitor, () => {});
  try {
    for (const adapter of adapters) {
      adapter.models.fetch = async () => {
        if (adapter.id === "openai") {
          if (++attempts === 1 || !recovered) throw new Error("getaddrinfo EAI_AGAIN example.test");
          return [...adapter.models.fallbackModels, { ...adapter.models.fallbackModels[0], id: "quick-recovery" }];
        }
        return adapter.models.fallbackModels;
      };
    }
    await registry.refreshProviders(true);
    await flush();
    await flush();
    expect(attempts).toBe(2);
    expect(registry.isKnownModel("openai", "quick-recovery")).toBe(recovered);
  } finally {
    stop();
    monitor.stop();
    adapters.forEach((adapter, i) => { adapter.models.fetch = originals[i]; });
  }
});
