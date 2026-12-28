// Which model quick note drafts with. The choices are fixed here; an admin
// picks one in the admin panel and it is stored in app_settings.

import type { Env } from "./index";

export interface QuickNoteModel {
  id: string; // OpenRouter model id
  label: string;
  // Reasoning effort sent with the request. All three spend output tokens on
  // reasoning before the note; DeepSeek offers no "medium".
  effort: "low" | "medium";
}

export const QUICK_NOTE_MODELS: readonly QuickNoteModel[] = [
  { id: "anthropic/claude-sonnet-5.6", label: "Claude Sonnet 5.6", effort: "medium" },
  { id: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol", effort: "medium" },
  { id: "deepseek/deepseek-v4-pro-0813", label: "DeepSeek V4 Pro", effort: "low" },
];

const DEFAULT_MODEL = QUICK_NOTE_MODELS[0];
const SETTING_KEY = "quick_note_model";

export function findQuickNoteModel(id: string): QuickNoteModel | undefined {
  return QUICK_NOTE_MODELS.find((m) => m.id === id);
}

/** The admin's choice, or the default when none is stored or it was since removed from the list. */
export async function getQuickNoteModel(env: Env): Promise<QuickNoteModel> {
  const row = await env.DB.prepare(`SELECT value FROM app_settings WHERE key = ?1`)
    .bind(SETTING_KEY)
    .first<{ value: string }>();
  return (row && findQuickNoteModel(row.value)) || DEFAULT_MODEL;
}

export async function setQuickNoteModel(env: Env, id: string, userId: number | null): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?1, ?2, ?3, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  )
    .bind(SETTING_KEY, id, userId)
    .run();
}
