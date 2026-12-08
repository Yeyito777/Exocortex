/**
 * An account whose organization refuses its Claude subscription (Dec 8 2026:
 * a declined renewal paused it, and every turn failed with "Your organization
 * has disabled Claude subscription access for Claude Code"): it sits out of
 * routing for a while and its turns go to another account or API credits.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { writeExocortexConfig } from "@exocortex/shared/config";
import { isUsageLimitError } from "../../usage-limit-wait";
import { classifyNetworkFailure } from "../errors";
import { addClaudeAccount, setClaudeAccountsFileForTests } from "./accounts";
import {
  apiCreditSwitchNotice,
  claudeAccountsInfo,
  noteAccountSubscriptionBlock,
  refreshClaudeAccountStatuses,
  routeClaudeTurn,
  setAssignmentsFileForTests,
  subscriptionBlockedMessage,
  touchConversationAccount,
} from "./account-pool";
import { refreshApiCreditSecrets, setApiCreditSecretsForTests, type ApiCreditSecrets } from "./api-credits";
import { claudeAccountBlock, noteClaudeAccountWorking, setClaudeAuthProbeForTests, SUBSCRIPTION_BLOCK_MS } from "./auth-cache";
import { ClaudeSubscriptionBlockedError, createClaudeStreamState, pushClaudeMessage } from "./stream";
import type { ClaudeAuthStatus } from "./types";
import { applyUsageHeaders, CLAUDE_ACCOUNT_HEADER, CLAUDE_RATE_LIMIT_HEADER, clearUsage } from "./usage";
import { createProxiedClaudeRouter } from "../../provider-proxy/claude-routing";

const SIGNED_IN: ClaudeAuthStatus = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" };
const MAIN_KEY = "ANTHROPIC_API_KEY_MAIN_CREDITS";
const H = 3_600;
/** Claude Code 2.1.339's words for it, from the failed turns' session files. */
const PAUSED = "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access";
const PAUSED_BODY = `{"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}}}`;

let dir: string;
let storeNames: string[];
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

const fakeSecrets: ApiCreditSecrets = {
  names: async () => storeNames,
  value: async name => storeNames.includes(name) ? `sk-test-${name}` : null,
  helperCommand: name => `/opt/secrets run --allow ${name} -- printenv ${name}`,
};

function configureCredits(enabled: boolean): void {
  writeExocortexConfig(enabled ? { providers: { anthropic: { apiCreditFallback: { enabled: true, keys: [{ secret: MAIN_KEY, label: "main", renewsOnDay: 11 }] } } } } : {});
}

function report(account: string, fiveHour: number, weekly: number): void {
  const now = Math.floor(Date.now() / 1000);
  applyUsageHeaders(new Headers({
    [CLAUDE_RATE_LIMIT_HEADER]: JSON.stringify({
      status: fiveHour >= 100 || weekly >= 100 ? "rejected" : "allowed",
      unifiedWindows: {
        five_hour: { utilization: fiveHour / 100, resetsAt: now + 2 * H },
        seven_day: { utilization: weekly / 100, resetsAt: now + 48 * H },
      },
    }),
    [CLAUDE_ACCOUNT_HEADER]: account,
  }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "exo-sub-block-"));
  mkdirSync(join(dir, "main"), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = join(dir, "main");
  setClaudeAccountsFileForTests(join(dir, "accounts.json"));
  setAssignmentsFileForTests(join(dir, "assignments.json"));
  // The login of a paused subscription still checks out as signed in.
  setClaudeAuthProbeForTests(async () => SIGNED_IN);
  storeNames = [MAIN_KEY];
  setApiCreditSecretsForTests(fakeSecrets, join(dir, "credit-state.json"));
  clearUsage("main");
  clearUsage("max2");
  configureCredits(false);
  await refreshClaudeAccountStatuses({ force: true });
});

afterEach(() => {
  setSystemTime();
  clearUsage("main");
  clearUsage("max2");
  writeExocortexConfig({});
  setApiCreditSecretsForTests(null);
  setClaudeAuthProbeForTests(null);
  setAssignmentsFileForTests(null);
  setClaudeAccountsFileForTests(null);
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("a turn refused because the account's subscription is paused", () => {
  const SESSION = "sess-paused";
  // As Claude Code sends it: a synthetic assistant message tagged with the error's kind, then an error result.
  const apiError = (kind: string | undefined, text = PAUSED) => ({
    type: "assistant", uuid: "err-1", session_id: SESSION, parent_tool_use_id: null, ...(kind ? { error: kind } : {}),
    message: { model: "<synthetic>", content: [{ type: "text", text }] },
  });
  const result = (text = PAUSED) => ({ type: "result", subtype: "success", is_error: true, result: text, session_id: SESSION });
  const CALLBACKS = { onText: () => {}, onThinking: () => {} };
  const thrown = (run: () => void): unknown => {
    try { run(); } catch (error) { return error; }
    return null;
  };

  test("ends as ClaudeSubscriptionBlockedError: by its kind, or its text alone; never as a usage limit or outage", () => {
    const state = createClaudeStreamState(CALLBACKS, "/work");
    pushClaudeMessage(state, apiError("oauth_org_not_allowed"));
    // Claude Code's message is not the model's words.
    expect(state.blocks).toEqual([]);
    const error = thrown(() => pushClaudeMessage(state, result()));
    expect(error).toBeInstanceOf(ClaudeSubscriptionBlockedError);
    expect((error as ClaudeSubscriptionBlockedError).kind).toBe("oauth_org_not_allowed");
    expect((error as Error).message).toBe(`Claude Code: ${PAUSED}`);
    expect(isUsageLimitError(error)).toBe(false);
    expect(classifyNetworkFailure(error)).toBeNull();

    // The kind alone, whatever the wording becomes; account_on_hold too.
    for (const kind of ["oauth_org_not_allowed", "account_on_hold"]) {
      const byKind = createClaudeStreamState(CALLBACKS, "/work");
      pushClaudeMessage(byKind, apiError(kind, "Reworded."));
      expect(thrown(() => pushClaudeMessage(byKind, result("Reworded.")))).toBeInstanceOf(ClaudeSubscriptionBlockedError);
    }
    // The result's text alone.
    expect(thrown(() => pushClaudeMessage(createClaudeStreamState(CALLBACKS, "/work"), result()))).toBeInstanceOf(ClaudeSubscriptionBlockedError);
    // Other errors stay as they were.
    const other = thrown(() => pushClaudeMessage(createClaudeStreamState(CALLBACKS, "/work"), result("Something else broke")));
    expect(other).not.toBeInstanceOf(ClaudeSubscriptionBlockedError);
  });

  test("on API credits it is not the subscription's refusal", () => {
    const state = createClaudeStreamState(CALLBACKS, "/work");
    state.apiCredit = true;
    pushClaudeMessage(state, apiError("oauth_org_not_allowed"));
    expect(thrown(() => pushClaudeMessage(state, result()))).not.toBeInstanceOf(ClaudeSubscriptionBlockedError);
  });
});

describe("routing around an account whose subscription is paused", () => {
  test("its warm conversations with a live process move to another account, until the block ends", async () => {
    setSystemTime(new Date("2026-12-08T18:01:46Z"));
    addClaudeAccount("max2", join(dir, "max2"));
    await refreshClaudeAccountStatuses({ force: true });
    report("main", 10, 20);
    // max2 is below the weekly floor (as on Dec 8), but it can take the turn.
    report("max2", 10, 95);
    touchConversationAccount("conv-1", "main");
    const live = { account: "main", open: true, backgroundWork: false };
    expect(await routeClaudeTurn("conv-1", live)).toMatchObject({ account: "main", reason: "live-process" });

    expect(noteAccountSubscriptionBlock("main", `Claude Code: ${PAUSED}`, "conv-1")).toBe(true);
    expect(claudeAccountBlock("main")).toMatchObject({ kind: "subscription" });
    expect(await routeClaudeTurn("conv-1", live)).toMatchObject({ account: "max2", movedFrom: "main", reason: "account-unavailable" });
    expect(await routeClaudeTurn("conv-2", null)).toMatchObject({ account: "max2" });
    // Its login still checks out: a sign-in check does not end the block.
    await refreshClaudeAccountStatuses({ force: true });
    expect(claudeAccountBlock("main")?.kind).toBe("subscription");
    const info = claudeAccountsInfo().accounts.find(account => account.id === "main");
    expect(info?.state).toBe("blocked");

    // After the block, main takes work again (a refused turn would block it again).
    setSystemTime(new Date(Date.now() + SUBSCRIPTION_BLOCK_MS + 1));
    expect(claudeAccountBlock("main")).toBeNull();
    expect(await routeClaudeTurn("conv-3", null)).toMatchObject({ account: "main" });
  });

  test("a request that goes through ends the block at once", () => {
    expect(noteAccountSubscriptionBlock("main", "paused")).toBe(false);
    expect(claudeAccountBlock("main")).not.toBeNull();
    noteClaudeAccountWorking("main");
    expect(claudeAccountBlock("main")).toBeNull();
  });

  test("background tasks still pin the conversation", async () => {
    addClaudeAccount("max2", join(dir, "max2"));
    await refreshClaudeAccountStatuses({ force: true });
    report("main", 10, 20);
    report("max2", 10, 20);
    noteAccountSubscriptionBlock("main", "paused", "conv-1");
    expect(await routeClaudeTurn("conv-1", { account: "main", open: true, backgroundWork: true })).toMatchObject({ account: "main", reason: "background-tasks" });
  });

  test("with one account, API credits take its turns; with none, the error names the account and why", async () => {
    report("main", 10, 20);
    // No credits: nothing else can take the turn.
    expect(noteAccountSubscriptionBlock("main", `Claude Code: ${PAUSED}`, "conv-1")).toBe(false);
    expect((await routeClaudeTurn("conv-1", null)).apiCredit).toBeNull();
    const message = subscriptionBlockedMessage("main", `Claude Code: ${PAUSED}`);
    expect(message).toContain(`Claude account "main"`);
    expect(message).toContain("subscription access is paused");
    expect(message).toContain("tries it again in about 20 minutes");
    expect(isUsageLimitError(new ClaudeSubscriptionBlockedError(message))).toBe(false);

    configureCredits(true);
    await refreshApiCreditSecrets({ force: true });
    expect(noteAccountSubscriptionBlock("main", `Claude Code: ${PAUSED}`, "conv-1")).toBe(true);
    const route = await routeClaudeTurn("conv-1", null);
    expect(route).toMatchObject({ account: "main", apiCredit: { id: MAIN_KEY } });
    expect(apiCreditSwitchNotice("conv-1", route)).toContain(`subscription access paused on "main"`);
  });

  test("with the other account at its limit, API credits take the turn", async () => {
    configureCredits(true);
    await refreshApiCreditSecrets({ force: true });
    addClaudeAccount("max2", join(dir, "max2"));
    await refreshClaudeAccountStatuses({ force: true });
    report("main", 10, 20);
    report("max2", 100, 60);
    expect(noteAccountSubscriptionBlock("main", "paused", "conv-1")).toBe(true);
    expect((await routeClaudeTurn("conv-1", null)).apiCredit?.id).toBe(MAIN_KEY);
    // An app conversation that never uses credits has nowhere to go.
    const { registerAppConversation, removeAppConversationRecord } = await import("../../app-registry");
    registerAppConversation({ convId: "app-never", app: "batch", lifetime: "ephemeral", createdAt: 0, lastActivityAt: 0, system: { text: "", base: "none" }, builtin: [], appTools: [], route: { credits: "never" } });
    try {
      expect(noteAccountSubscriptionBlock("main", "paused", "app-never")).toBe(false);
    } finally {
      removeAppConversationRecord("app-never");
    }
  });

  test("a proxied request refused with the paused 403 is retried on another account", async () => {
    addClaudeAccount("max2", join(dir, "max2"));
    await refreshClaudeAccountStatuses({ force: true });
    report("main", 10, 20);
    report("max2", 10, 60);
    const router = createProxiedClaudeRouter();
    const lease = await router.lease("proxy:mac/conv-1", undefined, { apiCredits: true });
    expect(lease.account).toBe("main");
    // Other 403s are not this.
    expect(lease.observe(403, new Headers(), `{"type":"error","error":{"type":"permission_error","message":"nope"}}`)).toBe(false);
    expect(claudeAccountBlock("main")).toBeNull();
    expect(lease.observe(403, new Headers(), PAUSED_BODY)).toBe(true);
    expect(claudeAccountBlock("main")?.kind).toBe("subscription");
    lease.release();
    const next = await router.lease("proxy:mac/conv-1", undefined, { apiCredits: true });
    expect(next.account).toBe("max2");
    next.release();
  });
});
