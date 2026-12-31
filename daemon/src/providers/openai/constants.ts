export const CHATGPT_BASE_URL = (process.env.OPENAI_CHATGPT_BASE_URL?.trim() || "https://chatgpt.com").replace(/\/+$/, "");
/** The public OpenAI API, used when the openai provider is logged in with an API key. */
export const OPENAI_API_BASE_URL = (process.env.OPENAI_API_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
export const OPENAI_API_RESPONSES_URL = `${OPENAI_API_BASE_URL}/responses`;
export const OPENAI_API_MODELS_URL = `${OPENAI_API_BASE_URL}/models`;
export const OPENAI_API_TRANSCRIPTIONS_URL = `${OPENAI_API_BASE_URL}/audio/transcriptions`;
export const OPENAI_API_IMAGE_GENERATIONS_URL = `${OPENAI_API_BASE_URL}/images/generations`;
export const OPENAI_AUTH_ISSUER = "https://auth.openai.com";

export const OPENAI_AUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OPENAI_AUTH_URL = `${OPENAI_AUTH_ISSUER}/oauth/authorize`;
export const OPENAI_TOKEN_URL = `${OPENAI_AUTH_ISSUER}/oauth/token`;
export const OPENAI_USERINFO_URL = `${OPENAI_AUTH_ISSUER}/userinfo`;

export const OPENAI_CALLBACK_PORT = 1455;
export const OPENAI_CALLBACK_PATH = "/auth/callback";
export const OPENAI_DEVICE_AUTH_USER_CODE_URL = `${OPENAI_AUTH_ISSUER}/api/accounts/deviceauth/usercode`;
export const OPENAI_DEVICE_AUTH_TOKEN_URL = `${OPENAI_AUTH_ISSUER}/api/accounts/deviceauth/token`;
export const OPENAI_DEVICE_AUTH_VERIFICATION_URL = `${OPENAI_AUTH_ISSUER}/codex/device`;
export const OPENAI_DEVICE_AUTH_CALLBACK_URL = `${OPENAI_AUTH_ISSUER}/deviceauth/callback`;

export const MAX_OPENAI_INPUT_IMAGES = 5;
export const OMITTED_OLDER_IMAGE_TEXT = `[Older image omitted from replay; only the latest ${MAX_OPENAI_INPUT_IMAGES} images are sent to OpenAI.]`;

export const OPENAI_ORIGINATOR = "codex_cli_rs";
// The ChatGPT Codex model catalog is gated by client_version (docs/codex-models.md):
// GPT-6.3 Astra is listed from 0.177.1, GPT-6.2 from 0.166.0.
export const OPENAI_CODEX_CLIENT_VERSION = process.env.OPENAI_CODEX_CLIENT_VERSION?.trim() || "0.177.3";
export const OPENAI_RESPONSES_WEBSOCKETS_BETA = "responses_websockets=2026-02-06";
export const OPENAI_RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite";
export const OPENAI_RESPONSES_LITE_WS_METADATA_KEY = "ws_request_header_x_openai_internal_codex_responses_lite";
export const OPENAI_ACCOUNTS_URL = `${CHATGPT_BASE_URL}/backend-api/accounts`;
export const OPENAI_ACCOUNT_CHECK_URL = `${CHATGPT_BASE_URL}/backend-api/accounts/check/v4-2023-04-27`;
export const OPENAI_MODELS_URL = `${CHATGPT_BASE_URL}/backend-api/codex/models`;
export const OPENAI_CODEX_RESPONSES_URL = `${CHATGPT_BASE_URL}/backend-api/codex/responses`;
export const OPENAI_CODEX_RESPONSES_WS_URL = toWebSocketUrl(OPENAI_CODEX_RESPONSES_URL);
export const OPENAI_USAGE_URL = `${CHATGPT_BASE_URL}/backend-api/wham/usage`;
export const OPENAI_USAGE_RESET_CREDITS_URL = `${CHATGPT_BASE_URL}/backend-api/wham/rate-limit-reset-credits`;
export const OPENAI_USAGE_RESET_CONSUME_URL = `${OPENAI_USAGE_RESET_CREDITS_URL}/consume`;
export const OPENAI_TRANSCRIBE_URL = `${CHATGPT_BASE_URL}/backend-api/transcribe`;

function toWebSocketUrl(httpUrl: string): string {
  const url = new URL(httpUrl);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  return url.toString();
}
