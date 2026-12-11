/**
 * A stand-in for an OpenAI-compatible chat endpoint (the DeepSeek provider's
 * baseUrl in the demo's private config), so the demo daemon runs real
 * streaming turns with no model behind them and no tool calls. It thinks for
 * HOLD seconds (a reasoning delta every 1.5 s), then answers in one line.
 * A prompt asking to "check the build" first runs a tool: a bash call that
 * sleeps TOOL seconds, so the turn sits at a tool boundary (steering).
 * "thanks" and a question about the quiz answer through the chat tools
 * (react_to_message, send_user_message with reply_to).
 *
 * --chat-delay S holds a chat tool call back S seconds (a message to him that
 * lands while he scrolls).
 *
 *   bun fake-model.ts --port 18734 [--hold 25] [--tool 30] [--chat-delay 0]
 */
const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1]! : fallback;
};
const port = Number(arg("--port", "18734"));
const holdMs = Number(arg("--hold", "25")) * 1000;
const toolSeconds = Number(arg("--tool", "30"));
const chatDelayMs = Number(arg("--chat-delay", "0")) * 1000;

/** The round runs the slow bash call: his "check the build" prompt, before its result is in. */
function wantsTool(body: any): boolean {
  const messages: any[] = body?.messages ?? [];
  const last = messages.at(-1);
  if (last?.role === "tool") return false;
  const user = [...messages].reverse().find((message: any) => message.role === "user");
  const text = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  return /check the build/i.test(text) && !messages.some((message: any) => message.role === "tool");
}

/**
 * Talking through tools (docs/owner-chat.md): "thanks" gets a 👍 on his
 * message, a question about the quiz gets a message quoting it, both read the
 * [msg:ID] line the daemon added. Null when the prompt asks for neither, or
 * the call's result is already in.
 */
function chatToolCall(body: any): { name: string; args: Record<string, unknown> } | null {
  const messages: any[] = body?.messages ?? [];
  if (messages.at(-1)?.role === "tool") return null;
  const user = [...messages].reverse().find((message: any) => message.role === "user");
  const text = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  const id = /\[msg:([a-z0-9]{5})\]\s*$/.exec(text)?.[1];
  if (!id) return null;
  if (/thanks/i.test(text)) return { name: "react_to_message", args: { message_id: id, emoji: "👍" } };
  if (/quiz/i.test(text)) return { name: "send_user_message", args: { message: "Chapters 3 and 4, Friday at 10.", reply_to: id } };
  return null;
}

function answerFor(body: any): string {
  const last = [...(body?.messages ?? [])].reverse().find((message: any) => message.role === "user");
  const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
  return /mail sweep|chrono|notification|delegation/i.test(text)
    ? "Mail sweep: two newsletters archived, nothing for him."
    : "Nothing else today. PS8 is in; tomorrow is the 10am tutorial and the 6pm gym session.";
}

const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;

Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: [{ id: "deepseek-v4-pro", object: "model" }, { id: "deepseek-v4-flash", object: "model" }] });
    }
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    const body = await req.json().catch(() => ({}));
    const answer = (body?.messages ?? []).at(-1)?.role === "tool" && !/check the build/i.test(JSON.stringify(body?.messages?.at(-1) ?? ""))
      ? "Work log: answered him with the tools."
      : answerFor(body);
    const tool = wantsTool(body);
    const chatTool = chatToolCall(body);
    const afterChatTool = (body?.messages ?? []).at(-1)?.role === "tool" && !wantsTool(body);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (text: string) => controller.enqueue(encoder.encode(text));
        if (tool) {
          send(chunk({ role: "assistant", content: "Running the build check." }));
          send(chunk({ tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: `sleep ${toolSeconds}; echo build ok` }) } }] }));
          send(`data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 } })}\n\n`);
          send("data: [DONE]\n\n");
          controller.close();
          return;
        }
        if (chatTool) {
          if (chatDelayMs > 0) await Bun.sleep(chatDelayMs);
          send(chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: chatTool.name, arguments: JSON.stringify(chatTool.args) } }] }));
          send(`data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 } })}\n\n`);
          send("data: [DONE]\n\n");
          controller.close();
          return;
        }
        const end = afterChatTool ? Date.now() + 1500 : Date.now() + holdMs;
        let step = 0;
        while (Date.now() < end) {
          send(chunk({ role: "assistant", reasoning_content: step === 0 ? "Checking the calendar and mail." : " …" }));
          step++;
          await Bun.sleep(1500);
        }
        send(chunk({ content: answer }));
        send(`data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 } })}\n\n`);
        send("data: [DONE]\n\n");
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  },
});
console.log(`fake model on 127.0.0.1:${port}, thinking ${holdMs / 1000}s per round`);
