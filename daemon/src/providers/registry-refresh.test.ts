import { expect, spyOn, test } from "bun:test";
import { getProviderAdapters } from "./catalog";
import { getProvider, isKnownModel, refreshProviders } from "./registry";

test("a failed refresh cannot bring back a withdrawn OpenCode preview", async () => {
  let preview: "timeout" | "absent" | "available" = "timeout";
  const fetches = getProviderAdapters().map(({ id, models }) =>
    spyOn(models, "fetch").mockImplementation(async () => {
      if (id === "opencode") {
        if (preview === "timeout") throw new DOMException("Timed out", "TimeoutError");
        if (preview === "absent") return [];
      }
      return models.fallbackModels;
    }),
  );
  try {
    // Without any discovery result the bundled preview is still the fallback.
    await refreshProviders(true);
    expect(isKnownModel("opencode", "ox-alpha")).toBe(true);

    preview = "absent";
    expect(await refreshProviders(true)).toBe(true);
    expect(getProvider("opencode")?.models).toEqual([]);

    preview = "timeout";
    expect(await refreshProviders(true)).toBe(false);
    expect(isKnownModel("opencode", "ox-alpha")).toBe(false);

    preview = "available";
    expect(await refreshProviders(true)).toBe(true);
    expect(isKnownModel("opencode", "ox-alpha")).toBe(true);
  } finally {
    for (const fetch of fetches) fetch.mockRestore();
  }
});
