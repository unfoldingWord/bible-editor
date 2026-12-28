// One OpenRouter chat completion for quick note. Every failure becomes an
// OpenRouterError whose code the web client maps to a message
// (web/src/hooks/useAiDrafts.ts).

import type { QuickNoteModel } from "./quickNoteModel";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const TIMEOUT_MS = 90_000;
// Reasoning tokens count against this, so it is far above a note's length.
const MAX_TOKENS = 16_000;

export type OpenRouterErrorCode =
  | "ai_key_rejected"
  | "ai_budget_reached"
  | "rate_limited"
  | "model_timeout"
  | "model_no_draft"
  | "model_call_failed";

export class OpenRouterError extends Error {
  code: OpenRouterErrorCode;
  constructor(code: OpenRouterErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

interface Completion {
  error?: { code?: number; message?: string };
  choices?: { finish_reason?: string; error?: { message?: string }; message?: { content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
}

function codeForStatus(status: number, message: string): OpenRouterErrorCode {
  if (status === 401) return "ai_key_rejected";
  // 402 is an empty account; a key over its own spending cap is a 403, a
  // status OpenRouter also uses for a moderation refusal.
  if (status === 402 || (status === 403 && /limit/i.test(message))) return "ai_budget_reached";
  if (status === 429) return "rate_limited";
  if (status === 408) return "model_timeout";
  // Any other 4xx (moderation, a retired model id) fails the same way again.
  if (status >= 400 && status < 500) return "model_no_draft";
  return "model_call_failed";
}

export async function completeNote(opts: {
  apiKey: string;
  baseUrl?: string;
  model: QuickNoteModel;
  system: string;
  user: string;
}): Promise<{ text: string; usage: NonNullable<Completion["usage"]> }> {
  const { apiKey, baseUrl, model, system, user } = opts;
  let status: number;
  let raw: string;
  try {
    const res = await fetch(`${baseUrl || DEFAULT_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: model.id,
        max_tokens: MAX_TOKENS,
        reasoning: { effort: model.effort, exclude: true },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    // Read inside the try: the timeout can also fire while the body streams.
    raw = await res.text();
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new OpenRouterError("model_timeout", `no reply in ${TIMEOUT_MS / 1000}s`);
    }
    throw new OpenRouterError("model_call_failed", String(err));
  }

  let data: Completion | null;
  try {
    data = JSON.parse(raw) as Completion | null;
  } catch {
    throw new OpenRouterError(codeForStatus(status, ""), `HTTP ${status}, reply was not JSON`);
  }
  // OpenRouter can report a provider failure inside an HTTP 200.
  if (status !== 200 || !data || data.error) {
    const message = data?.error?.message ?? "";
    throw new OpenRouterError(
      codeForStatus(status !== 200 ? status : Number(data?.error?.code ?? 0), message),
      `HTTP ${status}: ${message.slice(0, 300)}`,
    );
  }

  const choice = data.choices?.[0];
  const text = (choice?.message?.content ?? "").trim();
  // Anything but a normal stop is a cut-off or refused note, never a draft.
  if (choice?.error || choice?.finish_reason !== "stop" || !text) {
    // Out of tokens or filtered will happen again, so don't invite a retry.
    const final = choice?.finish_reason === "length" || choice?.finish_reason === "content_filter";
    throw new OpenRouterError(
      final ? "model_no_draft" : "model_call_failed",
      `finish_reason=${choice?.finish_reason} chars=${text.length} ${choice?.error?.message ?? ""}`,
    );
  }
  return { text, usage: data.usage ?? {} };
}
