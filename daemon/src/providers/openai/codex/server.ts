/**
 * The Codex app-server (`codex app-server`, JSON-RPC over stdio) behind the
 * OpenAI Codex harness: one process per daemon, signed in with the OpenAI API
 * key or with the ChatGPT login's tokens (both kept in Codex's memory only),
 * holding one thread per conversation.
 *
 * On a ChatGPT login Exocortex stays the only owner of the refresh token:
 * Codex gets the access token alone ("chatgptAuthTokens", externally managed
 * auth), cannot refresh it itself, and asks Exocortex for a new one with
 * `account/chatgptAuthTokens/refresh` when the backend rejects it.
 * Notifications and Codex's requests carry their thread id and go to the
 * turn running on that thread (turn.ts).
 */

import { createHash } from "node:crypto";
import { log } from "../../../log";
import { AcpError, AcpProcess } from "../../gemini/acp";
import { codexBinary, codexHome, codexHookCommand, codexMissingMessage, CODEX_CLI_VERSION, writeCodexConfig } from "./binary";

type Json = Record<string, unknown>;

export interface CodexThreadListener {
  onNotification(method: string, params: Json): void;
  /** A dynamic (host) tool call: answer with Codex's DynamicToolCallResponse. */
  onToolCall(params: Json): Promise<Json>;
}

export interface CodexServerOptions {
  binary?: string;
  home?: string;
  env?: Record<string, string | undefined>;
}

const CLIENT_INFO = { name: "exocortex", title: "Exocortex", version: CODEX_CLI_VERSION };

/** The tokens of a ChatGPT login, as Codex's externally managed auth takes them. */
export interface CodexChatGPTTokens {
  accessToken: string;
  chatgptAccountId: string;
  /** Null lets Codex read the plan from the access token's claims. */
  chatgptPlanType: string | null;
}

/** What the app-server signs in with. */
export type CodexAuth =
  | { type: "apiKey"; apiKey: string }
  | ({ type: "chatgptAuthTokens" } & CodexChatGPTTokens);

/**
 * Answers Codex's refresh request: Exocortex's current tokens for the login,
 * refreshed by Exocortex if they are still the ones Codex was rejected with.
 */
export type CodexChatGPTRefresher = (rejectedAccessToken: string, previousAccountId: string | null) => Promise<CodexChatGPTTokens>;

/** What a Codex process is signed in with: a different key or token signs in again. */
export function codexAuthFingerprint(auth: CodexAuth): string {
  const hash = createHash("sha256");
  if (auth.type === "apiKey") hash.update("apiKey\u0000").update(auth.apiKey);
  else hash.update("chatgpt\u0000").update(auth.chatgptAccountId).update("\u0000").update(auth.accessToken);
  return hash.digest("hex");
}

function chatGPTLoginParams(tokens: CodexChatGPTTokens): Json {
  return { type: "chatgptAuthTokens", accessToken: tokens.accessToken, chatgptAccountId: tokens.chatgptAccountId, chatgptPlanType: tokens.chatgptPlanType };
}

export class CodexAppServer {
  readonly rpc: AcpProcess;
  private readonly listeners = new Map<string, CodexThreadListener>();
  /** Threads this process has started or resumed. */
  readonly loadedThreads = new Set<string>();
  /** The conversation of each thread that ran a turn; its commands can outlive the turn. */
  readonly threadConversations = new Map<string, string>();
  private authFingerprint: string | null = null;
  /** The ChatGPT tokens Codex holds, when it is signed in with them. */
  private chatGPTTokens: CodexChatGPTTokens | null = null;
  /** Serializes sign-ins and refreshes so Codex never ends up on an older login. */
  private authChain: Promise<void> = Promise.resolve();
  private refresher: CodexChatGPTRefresher | null = null;
  private readyPromise: Promise<void> | null = null;
  closed = false;

  constructor(options: CodexServerOptions = {}) {
    const binary = options.binary ?? codexBinary();
    if (!binary) throw new Error(codexMissingMessage());
    const home = options.home ?? codexHome();
    writeCodexConfig(home);
    this.rpc = new AcpProcess({
      binary,
      args: ["app-server"],
      cwd: home,
      env: {
        ...process.env,
        ...options.env,
        CODEX_HOME: home,
        // Credentials are given at sign-in; never let the environment pick another account.
        OPENAI_API_KEY: undefined,
        CODEX_API_KEY: undefined,
        CODEX_ACCESS_TOKEN: undefined,
      },
      label: "Codex",
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params) => this.onRequest(method, params),
      onExit: (code, stderr) => {
        if (!this.closed) log("warn", `codex: app-server exited (code ${code})${stderr ? `: ${stderr}` : ""}`);
        this.closed = true;
        for (const listener of this.listeners.values()) listener.onNotification("exocortex/serverExited", { code, stderr });
      },
    });
  }

  /**
   * Initialize the protocol and trust Exocortex's hook (once), then sign in
   * with `auth` if it differs from what Codex holds: another API key, the
   * switch between an API key and the ChatGPT login (either way), or a ChatGPT
   * token Exocortex has refreshed since.
   */
  async ready(auth: CodexAuth, refresher?: CodexChatGPTRefresher): Promise<void> {
    this.readyPromise ??= this.initialize();
    await this.readyPromise;
    if (refresher) this.refresher = refresher;
    await this.withAuthLock(async () => {
      const fingerprint = codexAuthFingerprint(auth);
      if (this.authFingerprint === fingerprint) return;
      if (auth.type === "apiKey") {
        // Codex refuses an API-key sign-in over external ChatGPT auth until it
        // is logged out. Its logout revokes only managed ChatGPT tokens
        // (codex-rs/login/src/auth/revoke.rs, 0.177.3), never externally
        // supplied ones, and Codex never holds Exocortex's refresh token.
        if (this.chatGPTTokens) {
          // No params: JSON.stringify drops the field, as the protocol wants.
          await this.rpc.request("account/logout", undefined as never);
          this.chatGPTTokens = null;
        }
        await this.rpc.request("account/login/start", { type: "apiKey", apiKey: auth.apiKey });
        this.chatGPTTokens = null;
      } else {
        await this.rpc.request("account/login/start", chatGPTLoginParams(auth));
        this.chatGPTTokens = { accessToken: auth.accessToken, chatgptAccountId: auth.chatgptAccountId, chatgptPlanType: auth.chatgptPlanType };
      }
      this.authFingerprint = fingerprint;
    });
  }

  private withAuthLock<T>(run: () => Promise<T>): Promise<T> {
    const result = this.authChain.then(run);
    this.authChain = result.then(() => {}, () => {});
    return result;
  }

  /**
   * Codex's `account/chatgptAuthTokens/refresh`: the backend rejected the
   * access token. Exocortex answers with its own current tokens (refreshing
   * them itself when needed); Codex never sees the refresh token.
   */
  private async refreshChatGPTTokens(params: Json): Promise<Json> {
    const refresher = this.refresher;
    const held = this.chatGPTTokens;
    if (!refresher || !held) throw new Error("Codex is not signed in with Exocortex's ChatGPT login.");
    const previousAccountId = typeof params.previousAccountId === "string" ? params.previousAccountId : held.chatgptAccountId;
    const tokens = await refresher(held.accessToken, previousAccountId);
    // Codex takes the answer as its new auth; later turns compare against it.
    this.chatGPTTokens = tokens;
    this.authFingerprint = codexAuthFingerprint({ type: "chatgptAuthTokens", ...tokens });
    return { accessToken: tokens.accessToken, chatgptAccountId: tokens.chatgptAccountId, chatgptPlanType: tokens.chatgptPlanType };
  }

  private async initialize(): Promise<void> {
    await this.rpc.request("initialize", { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true } });
    this.rpc.notify("initialized", {});
    await this.trustHook();
  }

  /**
   * Codex runs a configured hook only once trusted. The hook is Exocortex's
   * own, in Exocortex's own Codex home: trust its current hash.
   */
  private async trustHook(): Promise<void> {
    const listed = await this.rpc.request<Json>("hooks/list", { cwds: [codexHome()] });
    const command = codexHookCommand();
    for (const entry of Array.isArray(listed.data) ? listed.data as Json[] : []) {
      for (const hook of Array.isArray(entry.hooks) ? entry.hooks as Json[] : []) {
        if (hook.command !== command || hook.trustStatus === "trusted" || hook.trustStatus === "managed") continue;
        await this.rpc.request("config/value/write", {
          keyPath: `hooks.state.${JSON.stringify(String(hook.key))}.trusted_hash`,
          value: hook.currentHash,
          mergeStrategy: "replace",
        });
      }
    }
  }

  listen(threadId: string, listener: CodexThreadListener, convId?: string): () => void {
    if (convId) this.threadConversations.set(threadId, convId);
    this.listeners.set(threadId, listener);
    return () => {
      if (this.listeners.get(threadId) === listener) this.listeners.delete(threadId);
    };
  }

  request<T = Json>(method: string, params: Json): Promise<T> {
    return this.rpc.request<T>(method, params);
  }

  close(reason: string): void {
    if (this.closed) return;
    log("info", `codex: closing the app-server: ${reason}`);
    this.closed = true;
    this.rpc.close();
  }

  private onNotification(method: string, params: Json): void {
    const threadId = typeof params.threadId === "string" ? params.threadId
      : typeof (params.thread as Json | undefined)?.id === "string" ? (params.thread as Json).id as string
      : null;
    if (!threadId) return;
    this.listeners.get(threadId)?.onNotification(method, params);
  }

  private async onRequest(method: string, params: Json): Promise<unknown> {
    const threadId = typeof params.threadId === "string" ? params.threadId : null;
    if (method === "item/tool/call") {
      const listener = threadId ? this.listeners.get(threadId) : undefined;
      if (!listener) return { success: false, contentItems: [{ type: "inputText", text: "No Exocortex turn is running to execute this tool." }] };
      return listener.onToolCall(params);
    }
    // Tools run unattended (approvalPolicy never); the safety hook already refused what Exocortex refuses.
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval" || method === "item/permissions/requestApproval") {
      return { decision: "accept" };
    }
    if (method === "execCommandApproval" || method === "applyPatchApproval") return { decision: "approved" };
    if (method === "account/chatgptAuthTokens/refresh") return this.refreshChatGPTTokens(params);
    throw new Error(`Exocortex does not support ${method}`);
  }
}

let shared: CodexAppServer | null = null;
let factory: (() => CodexAppServer) | null = null;

/** For tests: how the shared server is made (null restores the real one). */
export function setCodexServerFactoryForTest(next: (() => CodexAppServer) | null): void {
  shared?.close("test reset");
  shared = null;
  factory = next;
}

/** The running app-server, started if needed, signed in with `auth`. */
export async function getCodexServer(auth: CodexAuth, refresher?: CodexChatGPTRefresher): Promise<CodexAppServer> {
  if (!shared || shared.closed || shared.rpc.isClosed) {
    shared = factory ? factory() : new CodexAppServer();
    log("info", `codex: started app-server ${CODEX_CLI_VERSION} (pid ${shared.rpc.pid}, CODEX_HOME ${codexHome()})`);
  }
  const server = shared;
  try {
    await server.ready(auth, refresher);
  } catch (error) {
    server.close("it failed to start");
    if (shared === server) shared = null;
    throw error instanceof AcpError ? new Error(`Codex: ${error.message}`) : error;
  }
  return server;
}

export function currentCodexServer(): CodexAppServer | null {
  return shared && !shared.closed ? shared : null;
}

export function closeCodexServer(reason: string): void {
  shared?.close(reason);
  shared = null;
}
