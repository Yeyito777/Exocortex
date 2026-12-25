import { invalidateGeminiSignIn } from "./auth";
import { RemoteAcp } from "./remote-acp";
import { listAgyModels } from "./models";
import { closeAllGeminiProcesses } from "./session";
import { resetGeminiUsageCache } from "./usage";
import { changeGeminiAlias, geminiProxyAlias } from "./transport";

export { configureGeminiProxyStatus, geminiProxyAlias } from "./transport";

/** Probe only the candidate, leaving a working route intact if the check fails. */
export async function probeGeminiProxy(alias: string): Promise<void> {
  try {
    const models = await listAgyModels(undefined, alias);
    if (!models.length) throw new Error("agy models returned no Gemini models.");
    // A working model list alone does not guarantee an ACP-capable install.
    // Initialize only: no session, conversation data or billed prompt.
    const remote = new RemoteAcp(alias, undefined, {
      onNotification: () => {},
      onRequest: () => ({ outcome: { outcome: "cancelled" } }),
    });
    const timeout = setTimeout(() => remote.acp.close(), 20_000);
    try {
      const result = await remote.acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      if (result.protocolVersion !== 1 || !remote.cwd) throw new Error("The remote CLI does not support ACP v1.");
    } finally {
      clearTimeout(timeout);
      remote.acp.close();
    }
  } catch (error) {
    throw new Error(`Gemini on ${alias}: ${error instanceof Error ? error.message : error}`);
  }
}

export function setGeminiProxy(alias: string | null): void {
  if (alias === geminiProxyAlias()) {
    // Re-selecting the same alias after signing in must clear a negative check.
    if (alias) invalidateGeminiSignIn();
    return;
  }
  changeGeminiAlias(alias);
  invalidateGeminiSignIn();
  resetGeminiUsageCache();
  closeAllGeminiProcesses("the Gemini SSH route changed");
}
