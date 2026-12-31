/**
 * An untrusted proxy owns the whole remote turn. This is a deliberately small
 * app client, separate from both the TUI and ProviderProxyLink. Nothing the
 * peer sends is ever dispatched to a command handler or a local tool.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { APP_API_VERSION, type AppBuiltinTool } from "@exocortex/shared/app-api";
import type { AppRunCommand, ClientCapabilitiesCommand } from "@exocortex/shared/protocol";
import type { ProxyableProviderId } from "@exocortex/shared/provider-proxy";
import { sshTransportArgs, validateSshAlias, type SshProcess } from "@exocortex/shared/ssh-transport";
import { createAbortError, raceAbort } from "../abort";
import { getAppRecord } from "../app-registry";
import { proxySshEnv, REMOTE_ONLY_SSH_ARGS } from "./ssh";
import { LineSplitter } from "../line-splitter";
import type { ApiMessage, ImageAttachment, ModelId } from "../messages";
import { buildClaudeUserContent } from "../providers/anthropic/prompt";
import { NonRetryableProviderError } from "../providers/errors";
import type { StreamCallbacks, StreamOptions, StreamResult } from "../providers/types";

const APP = "isolated-proxy";
const CONNECTION_TIMEOUT = 30_000;
const SILENCE_TIMEOUT = 15 * 60_000;
const MAX_WIRE_BYTES = 128 * 1024 * 1024;
const MAX_TEXT_CHARS = 8 * 1024 * 1024;

function sshArgs(alias: string, workspace?: string): string[] {
  const invalid = validateSshAlias(alias);
  if (invalid) throw new NonRetryableProviderError(invalid);
  // app_run needs an existing absolute cwd. Only a hex digest goes into the
  // remote shell. Its reply is used exclusively as an app field on that peer.
  const key = workspace && createHash("sha256").update(workspace).digest("hex");
  const remote = key
    ? [`sh -c 'umask 077; dir="$HOME/.local/share/exocortex/isolated/${key}"; mkdir -p "$dir" && echo "$dir" && exec exocortexd proxy'`]
    : ["exocortexd", "proxy"];
  return [...REMOTE_ONLY_SSH_ARGS, ...sshTransportArgs(alias), ...remote];
}

function startSsh(args: string[]): SshProcess {
  return spawn("ssh", args, {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: proxySshEnv(),
  });
}

function promptData(messages: ApiMessage[]): Pick<AppRunCommand, "prompt" | "images"> {
  // Uses the standard cross-session handoff, including tool history as text
  // and recent images, without provider replay data, thinking or metadata.
  const images: ImageAttachment[] = [];
  let prompt = "";
  for (const block of buildClaudeUserContent(messages)) {
    if (block.type === "text") prompt += block.text;
    if (block.type !== "image" || block.source.type !== "base64") continue;
    const { media_type: mediaType, data } = block.source;
    images.push({ mediaType, base64: data, sizeBytes: Buffer.byteLength(data, "base64") });
    prompt += `[image ${images.length}]`;
  }
  return { prompt, ...(images.length ? { images } : {}) };
}

function plainText(text: string): string {
  // Leave ordinary whitespace intact. In particular, never pass terminal
  // control sequences through to the local display, even across chunks.
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

interface Turn {
  request: AppRunCommand;
  callbacks: StreamCallbacks;
  workspace?: string;
  silenceMs?: number;
}

export class IsolatedTransport {
  private readonly pending = new Set<() => void>();

  constructor(private readonly start: (args: string[]) => SshProcess = startSsh) {}

  shutdown(): void {
    for (const abort of this.pending) abort();
  }

  async probe(alias: string, provider: ProxyableProviderId, signal: AbortSignal): Promise<void> {
    await this.exchange(alias, provider, signal);
  }

  async stream(
    alias: string, provider: ProxyableProviderId, messages: ApiMessage[], model: ModelId,
    callbacks: StreamCallbacks, options: StreamOptions,
  ): Promise<StreamResult> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    this.pending.add(abort);
    try {
      if (signal.aborted) throw createAbortError();
      const id = options.tracking?.source === "conversation" ? options.tracking.conversationId : undefined;
      const chat = !!id && !getAppRecord(id);
      const builtin: AppBuiltinTool[] = chat ? ["bash", "read", "write", "edit", "glob", "grep", "web_fetch"] : [];
      if (chat && provider === "anthropic") builtin.push("web_search");
      const history = options.wholeHistory ? await raceAbort(options.wholeHistory(messages), signal) : messages;
      const request: AppRunCommand = {
        type: "app_run", reqId: randomUUID(), convId: `${Date.now()}-${randomUUID().slice(0, 6)}`,
        lifetime: "ephemeral", provider, model, effort: options.effort,
        system: { base: chat ? "agent" : "none", text: options.system },
        tools: { builtin }, route: { credits: "never", whenLimited: "error" },
        ...promptData(history),
      };
      const text = await this.exchange(alias, provider, signal, {
        request, callbacks, workspace: chat ? options.workingDirectory || id : undefined, silenceMs: options.maxSilenceMs,
      });
      return { text, thinking: "", stopReason: "stop", blocks: [{ type: "text", text }], toolCalls: [] };
    } finally {
      this.pending.delete(abort);
    }
  }

  private exchange(alias: string, provider: ProxyableProviderId, signal: AbortSignal, turn?: Turn): Promise<string> {
    if (signal.aborted) return Promise.reject(createAbortError());
    const args = sshArgs(alias, turn?.workspace);
    const ping = { type: "ping", reqId: randomUUID() };
    const hello: ClientCapabilitiesCommand = {
      type: "client_capabilities", capabilities: [], reqId: randomUUID(), app: { name: APP, reconnectGraceMs: 0 },
    };
    const failure = (why: string) => new NonRetryableProviderError(`Isolated ${provider} proxy on ${alias}: ${why}`);
    return new Promise((resolve, reject) => {
      const child = this.start(args);
      const lines = new LineSplitter();
      let state: "pong" | "status" | "welcome" | "running" = "pong";
      let received = 0;
      let streamed = "";
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const abort = () => finish(createAbortError());
      const timeout = () => finish(failure("timed out waiting for the remote daemon."));
      const disconnected = () => finish(failure("SSH connection closed before the daemon replied."));
      const finish = (error?: Error, text = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(abort);
        signal.removeEventListener("abort", abort);
        // Dropping the owner with zero reconnect grace ends its ephemeral
        // conversation, including an app_run still being created.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
        if (error) reject(error);
        else resolve(text);
      };
      const send = (command: object) => child.stdin.write(JSON.stringify(command) + "\n");
      const onLine = (line: string) => {
        if (settled || !line) return;
        if (turn?.workspace && !turn.request.cwd) {
          if (!line.startsWith("/") || line.length > 4096 || plainText(line) !== line) throw failure("invalid remote workspace.");
          turn.request.cwd = line;
          return;
        }
        // JSON is untrusted even when the type tag is familiar. In particular
        // never surface a remote error string as a local retry/routing signal.
        const event = JSON.parse(line);
        if (event?.type === "daemon_shutdown") throw failure("the remote daemon is shutting down.");
        if (event?.type === "error" && (event.reqId === ping.reqId || event.reqId === hello.reqId
          || (turn && event.reqId === turn.request.reqId))) throw failure("the remote daemon refused the request.");
        if (state === "pong") {
          if (event?.type === "pong" && event.reqId === ping.reqId) state = "status";
          return;
        }
        if (state === "status") {
          if (event?.type !== "tools_available") return;
          const auth = event.authInfoByProvider?.[provider];
          if (event.providerProxies?.some((route: unknown) => (route as { provider?: unknown } | null)?.provider === provider)
              || (typeof auth?.source === "string" && auth.source.startsWith("proxy:"))) {
            throw failure("this provider is itself proxied on the remote daemon.");
          }
          if (event.authByProvider?.[provider] !== true || (auth?.authenticated !== true && auth?.status !== "refreshable")) {
            throw failure("the remote provider is not signed in.");
          }
          state = "welcome";
          send(hello);
          return;
        }
        if (state === "welcome") {
          if (event?.type !== "app_welcome" || event.reqId !== hello.reqId) return;
          if (event.app !== APP || event.appApiVersion !== APP_API_VERSION) throw failure("incompatible remote app API.");
          if (!turn) return finish();
          state = "running";
          clearTimeout(timer);
          timer = setTimeout(timeout, turn.silenceMs ?? SILENCE_TIMEOUT);
          send(turn.request);
          return;
        }
        if (!turn || event?.convId !== turn.request.convId) return;
        // Progress can keep a remote job alive, never dispatch it as a local tool.
        if (event.type === "tool_call" || event.type === "tool_result" || event.type === "thinking_chunk") {
          timer.refresh();
          turn.callbacks.onActivity?.();
          return;
        }
        if (event.type === "text_chunk" && typeof event.text === "string" && event.text) {
          const text = plainText(event.text);
          if (!text) return;
          if (streamed.length + text.length > MAX_TEXT_CHARS) throw failure("remote response too large.");
          timer.refresh();
          streamed += text;
          turn.callbacks.onText(text);
        }
        if (event.type !== "turn_result" || event.reqId !== turn.request.reqId) return;
        if (event.stopReason === "aborted") return finish(createAbortError());
        if (event.stopReason !== "end_turn" || typeof event.text !== "string") {
          throw failure(event.limited ? "remote usage limit reached." : "remote turn failed.");
        }
        if (event.text.length > MAX_TEXT_CHARS) throw failure("remote response too large.");
        const text = plainText(event.text);
        if (text.startsWith(streamed)) {
          if (text.length > streamed.length) turn.callbacks.onText(text.slice(streamed.length));
        } else {
          // The result is the final reply. Earlier agent rounds may also
          // have streamed commentary before the remote used its tools.
          turn.callbacks.onBlocksUpdate?.([{ type: "text", text }]);
        }
        finish(undefined, text);
      };
      this.pending.add(abort);
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(timeout, CONNECTION_TIMEOUT);
      child.on("error", disconnected);
      child.on("close", disconnected);
      child.stdin.on("error", disconnected);
      child.stderr.on("error", disconnected);
      child.stderr.resume();
      child.stdout.on("error", disconnected);
      child.stdout.once("end", disconnected);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (settled) return;
        received += Buffer.byteLength(chunk);
        if (received > MAX_WIRE_BYTES) return finish(failure("remote response too large."));
        try { lines.push(chunk, onLine); }
        catch (error) { finish(error instanceof NonRetryableProviderError ? error : failure("invalid response from remote daemon.")); }
      });
      try { send(ping); } catch { disconnected(); }
    });
  }
}

const isolated = new IsolatedTransport();
export const streamIsolated = isolated.stream.bind(isolated);
export const probeIsolated = isolated.probe.bind(isolated);
export const shutdownIsolated = isolated.shutdown.bind(isolated);
