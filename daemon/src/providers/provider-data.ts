import type { AnthropicAssistantProviderData } from "./anthropic/types";
import type { OpenAIAssistantProviderData } from "./openai/types";
import type { GeminiAssistantProviderData } from "./gemini/types";
import type { CodexAssistantProviderData } from "./openai/codex/types";

export interface AssistantProviderData {
  openai?: OpenAIAssistantProviderData["openai"];
  anthropic?: AnthropicAssistantProviderData["anthropic"];
  gemini?: GeminiAssistantProviderData["gemini"];
  codex?: CodexAssistantProviderData["codex"];
}
