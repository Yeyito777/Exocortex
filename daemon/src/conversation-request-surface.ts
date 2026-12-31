import { OWNER_CHAT_TOOLS, runsOwnAgentLoop } from "@exocortex/shared/messages";
import { qualifiesForOwnerChat } from "./owner-chat";
import type { Conversation } from "./messages";
import { scopedSubagentPromptOptions } from "./subagent-policy";
import { buildAppAgentSystemPrompt, buildClaudeCodeSystemAppend, buildSystemPrompt } from "./system";
import { getConversationToolNames, getToolDefs } from "./tools/registry";
import { remoteToolsAlias } from "./provider-proxy/route";
import { getModelInfo } from "./providers/registry";
import { getAppRecord, type AppConversationRecord } from "./app-registry";
import { appToolSurfaceDefs, resolveAppBuiltinTools } from "./app-tools";
import type { ClaudeCodeAppSurface } from "./providers/types";
import { resolveAppSandbox, type ResolvedAppSandbox } from "./app-sandbox";
import { appSandboxTempDir, claudeProjectDir } from "./app-workspaces";

interface RequestSurfaceOptions {
  conversationId: string;
  workingDirectory: string;
  conversationInstructions?: string;
  subagentMaxDepth?: number | null;
}

/**
 * Build the cache-sensitive model surface for an ordinary conversation turn.
 *
 * Keeping this in one place ensures auxiliary branches such as `/btw` can send
 * byte-for-byte equivalent instructions and tool schemas for the shared prefix.
 */
export function buildConversationRequestSurface(
  conversation: Conversation,
  options: RequestSurfaceOptions,
) {
  const app = getAppRecord(options.conversationId);
  if (app) return buildAppRequestSurface(conversation, app, options);
  // The remote agent provides its own environment, instructions and tools.
  // Do not append this machine's system files or external tool manifests.
  if (remoteToolsAlias(conversation.provider)) return {
    system: options.conversationInstructions ?? "",
    tools: [],
    toolNames: [],
    claudeCodeApp: undefined,
    sandbox: undefined,
  };
  const subagentMaxDepth = options.subagentMaxDepth ?? conversation.subagentMaxDepth ?? null;
  const scopedPromptOptions = scopedSubagentPromptOptions(conversation, subagentMaxDepth);
  const chatOnly = getModelInfo(conversation.provider, conversation.model)?.supportsTools === false;
  // send_user_message and react_to_message are for conversations that talk to the owner (owner-chat.ts).
  const toolNames = chatOnly ? [] : getConversationToolNames(conversation.provider)
    .filter(name => !OWNER_CHAT_TOOLS.includes(name) || qualifiesForOwnerChat(options.conversationId, conversation));
  return {
    // Claude Code (anthropic) and the Antigravity CLI (gemini) keep their own prompt and tools; Exocortex only
    // appends its additions. State that changes during a conversation, such
    // as its goal, reaches the model as turn notices instead (turn-notices.ts).
    system: runsOwnAgentLoop(conversation.provider) ? buildClaudeCodeSystemAppend({
      conversationInstructions: options.conversationInstructions,
      ...(scopedPromptOptions ?? {}),
      includeExternalToolHints: !chatOnly,
    }) : buildSystemPrompt({
      conversationInstructions: options.conversationInstructions,
      conversationId: options.conversationId,
      workingDirectory: options.workingDirectory,
      subagentMaxDepth,
      ...(scopedPromptOptions ?? {}),
      toolNames,
      provider: conversation.provider,
      includeExternalToolHints: !chatOnly,
    }),
    tools: getToolDefs(toolNames, options.conversationId, conversation.provider),
    toolNames,
    claudeCodeApp: undefined as ClaudeCodeAppSurface | undefined,
    sandbox: undefined as ResolvedAppSandbox | undefined,
  };
}

/**
 * An app conversation's surface (docs/app-api.md): its own system prompt on
 * the base it chose, the built-in tools it chose mapped to its provider's,
 * and its own tools.
 */
function buildAppRequestSurface(conversation: Conversation, app: AppConversationRecord, options: RequestSurfaceOptions) {
  const provider = conversation.provider;
  const builtin = resolveAppBuiltinTools(app.builtin, provider, { ephemeral: app.lifetime === "ephemeral" });
  const builtinNames = builtin.exocortexTools;
  const appDefs = appToolSurfaceDefs(app.appTools);
  const toolNames = [...builtinNames, ...app.appTools.map(tool => tool.name)];
  const tools = [...getToolDefs(builtinNames, options.conversationId, provider), ...appDefs];
  const text = app.system.text;
  const base = app.system.base;
  let system: string;
  if (base === "full") {
    // Exactly an ordinary conversation's prompt, with the app's text as its instructions.
    const conversationInstructions = [text, options.conversationInstructions].filter(Boolean).join("\n\n") || undefined;
    // App conversations on OpenAI stay on the native provider (docs/codex-harness.md), never Codex's harness.
    system = provider === "anthropic" || provider === "gemini"
      ? buildClaudeCodeSystemAppend({ conversationInstructions, includeExternalToolHints: true })
      : buildSystemPrompt({
        conversationInstructions,
        conversationId: options.conversationId,
        workingDirectory: options.workingDirectory,
        subagentMaxDepth: null,
        toolNames: builtinNames,
        provider,
        includeExternalToolHints: true,
      });
  } else if (base === "agent" && provider !== "anthropic") {
    system = buildAppAgentSystemPrompt({
      conversationId: options.conversationId,
      workingDirectory: options.workingDirectory,
      toolNames: builtinNames,
      provider,
      text,
    });
  } else {
    // none, and agent under Claude Code (its preset supplies the rest).
    system = text;
  }
  // Claude Code enforces it itself; elsewhere the daemon's tool registry and shell runner do (app-sandbox-bwrap.ts).
  const sandbox = app.sandbox ? resolveAppSandbox(app.sandbox, options.workingDirectory, {
    tempDir: appSandboxTempDir(options.conversationId),
    ...(provider === "anthropic" ? { claudeProjectDir: claudeProjectDir(options.workingDirectory) } : {}),
  }) : undefined;
  const claudeCodeApp: ClaudeCodeAppSurface | undefined = provider === "anthropic" ? {
    base,
    ...(builtin.claudeCodeTools ? { tools: builtin.claudeCodeTools } : {}),
    appTools: appDefs,
    ephemeral: app.lifetime === "ephemeral",
    ...(sandbox ? { sandbox } : {}),
  } : undefined;
  return { system, tools, toolNames, claudeCodeApp, sandbox };
}
