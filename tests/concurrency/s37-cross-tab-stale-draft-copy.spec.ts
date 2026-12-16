import { expect, test, request as apiRequest, type Page } from "@playwright/test";
import {
  authedRequest,
  fetchChapter,
  gotoVerse,
  mintToken,
  newUserContext,
  noteReadView,
  noteTextarea,
  openNoteEditor,
  saveNote,
} from "./helpers";

// Honor BE_BASE_URL so the suite runs on a relocated port (mirrors s36).
const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S37 — #1551: the draft store is shared by every tab of one browser, keyed
// per row. Tab A types into a row. Tab B opens the same row, restores A's
// draft and writes the same text back under its own draft generation. B is
// closed, then A saves. A's card goes clean, and the stored copy B left holds
// nothing the server lacks, so it must go. Before the fix it stayed: the
// unsaved-drafts list kept offering it, and once the row moved on, a remount
// showed the old text as unsaved.

type TqRow = { id: string; verse: number; ref_raw: string; version: number; question: string };
type Draft = { generation?: string; payload?: unknown } | null;

async function chapterTq(): Promise<TqRow[]> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "probe1551");
  const res = await ctx.get(`/api/chapters/ZEC/6`, { headers: { Authorization: `Bearer ${auth.token}` } });
  expect(res.ok()).toBe(true);
  const rows = ((await res.json()) as { tq: TqRow[] }).tq;
  await ctx.dispose();
  return rows;
}

// Save a row straight to the server, as another editor.
async function alicePatch(kind: "tq" | "tn", id: string, body: Record<string, unknown>, version: number) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice1551");
  const res = await authedRequest(ctx, auth.token, auth.csrf).patch(`/api/rows/${kind}/${id}?book=ZEC`, body, version);
  expect(res.status(), `PATCH failed: ${await res.text()}`).toBe(200);
  await ctx.dispose();
}

async function draftOf(page: Page, key: string): Promise<Draft> {
  return page.evaluate(
    (k) =>
      new Promise<Draft>((resolve) => {
        const req = indexedDB.open("bible-editor-drafts");
        req.onupgradeneeded = () => req.transaction?.abort();
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("drafts")) {
            db.close();
            resolve(null);
            return;
          }
          const get = db.transaction("drafts", "readonly").objectStore("drafts").get(k);
          get.onsuccess = () => {
            db.close();
            resolve(get.result ?? null);
          };
          get.onerror = () => {
            db.close();
            resolve(null);
          };
        };
      }),
    key,
  );
}

const tqCard = (p: Page, id: string) => p.locator(`[data-question-id="${id}"]`);
const questionBox = (p: Page, id: string) => tqCard(p, id).locator("textarea:not([aria-hidden])").first();
const tqSave = (p: Page, id: string) => tqCard(p, id).locator('button:has([data-testid="SaveIcon"])');

async function showTq(p: Page, row: TqRow) {
  await p.goto(`/#/ZEC/6/${row.verse}`);
  await p.getByRole("button", { name: /^Questions/ }).click({ timeout: 20_000 });
  await expect(tqCard(p, row.id)).toHaveCount(1, { timeout: 20_000 });
}

// Leave the chapter and come back, so every card of it unmounts and remounts.
async function remountChapter(p: Page, verse: number) {
  await p.evaluate(() => (location.hash = "#/ZEC/5"));
  await p.waitForTimeout(1_000);
  await p.evaluate((v) => (location.hash = v > 1 ? `#/ZEC/6/${v}` : "#/ZEC/6"), verse);
}

test("a question draft copied by a closed tab goes once this tab saves the same text (#1551)", async ({ browser }) => {
  test.setTimeout(90_000);
  const rows = (await chapterTq()).filter((r) => r.verse >= 1 && !r.ref_raw.includes("-"));
  expect(rows.length, "expected single-verse TQ rows on ZEC 6").toBeGreaterThan(6);
  const target = rows[6];
  const key = `row:tq:ZEC:${target.id}`;
  const { context } = await newUserContext(browser, "tabs1551");
  try {
    const tabA = await context.newPage();
    await showTq(tabA, target);
    const typed = `A tq typing ${Date.now()}`;
    await questionBox(tabA, target.id).fill(typed);
    await expect.poll(async () => JSON.stringify(await draftOf(tabA, key)), { timeout: 5_000 }).toContain(typed);
    const genA = (await draftOf(tabA, key))?.generation;

    // B opens the row: it shows A's typing as unsaved and re-writes the draft
    // under its own generation.
    const tabB = await context.newPage();
    await showTq(tabB, target);
    await expect(questionBox(tabB, target.id)).toHaveValue(typed, { timeout: 8_000 });
    await expect
      .poll(async () => (await draftOf(tabA, key))?.generation, { timeout: 5_000, message: "B did not re-write the draft" })
      .not.toBe(genA);
    expect(JSON.stringify(await draftOf(tabA, key))).toContain(typed);
    await tabB.close();

    await tqSave(tabA, target.id).click();
    await expect.poll(async () => (await chapterTq()).find((r) => r.id === target.id)?.question, { timeout: 10_000 }).toBe(typed);
    await expect(tqSave(tabA, target.id)).toHaveCount(0, { timeout: 8_000 });
    await expect
      .poll(async () => draftOf(tabA, key), { timeout: 6_000, message: "the copy B left behind stayed after A saved the same text" })
      .toBeNull();

    // The harm: the row moves on, and a remount must show the server's text,
    // not the old copy as unsaved typing.
    const now = (await chapterTq()).find((r) => r.id === target.id)!;
    const aliceText = `ALICE tq ${Date.now()}`;
    await alicePatch("tq", target.id, { question: aliceText }, now.version);
    await remountChapter(tabA, target.verse);
    await tabA.getByRole("button", { name: /^Questions/ }).click({ timeout: 20_000 });
    await expect(questionBox(tabA, target.id), "a remount showed the old copy").toHaveValue(aliceText, { timeout: 8_000 });
    await expect(tqSave(tabA, target.id), "the remounted card reads as unsaved").toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("a note draft copied by a closed tab goes once this tab saves the same text (#1551)", async ({ browser }) => {
  test.setTimeout(90_000);
  const probe = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(probe, "probe1551");
  const chapter = await fetchChapter(probe, auth.token, "ZEC", 6);
  const onVerse = chapter.tn.filter((r) => r.verse === 5);
  expect(onVerse.length, "expected a TN row on ZEC 6:5").toBeGreaterThan(0);
  const target = onVerse[0];
  const key = `row:tn:ZEC:${target.id}`;
  const serverNote = async () =>
    (await fetchChapter(probe, auth.token, "ZEC", 6)).tn.find((r) => r.id === target.id)!;
  const { context } = await newUserContext(browser, "tabs1551n");
  try {
    const tabA = await context.newPage();
    await gotoVerse(tabA, "ZEC", 6, target.verse);
    const typed = `A tn typing ${Date.now()}`;
    await (await openNoteEditor(tabA, target.id)).fill(typed);
    await expect.poll(async () => JSON.stringify(await draftOf(tabA, key)), { timeout: 5_000 }).toContain(typed);
    const genA = (await draftOf(tabA, key))?.generation;

    const tabB = await context.newPage();
    await gotoVerse(tabB, "ZEC", 6, target.verse);
    await expect(tabB.locator(`[data-note-id="${target.id}"]`)).toContainText(typed, { timeout: 8_000 });
    await expect
      .poll(async () => (await draftOf(tabA, key))?.generation, { timeout: 5_000, message: "B did not re-write the draft" })
      .not.toBe(genA);
    expect(JSON.stringify(await draftOf(tabA, key))).toContain(typed);
    await tabB.close();

    await saveNote(tabA, target.id);
    await expect.poll(async () => (await serverNote()).note, { timeout: 10_000 }).toBe(typed);
    await expect
      .poll(async () => draftOf(tabA, key), { timeout: 6_000, message: "the copy B left behind stayed after A saved the same text" })
      .toBeNull();

    const now = await serverNote();
    const aliceText = `ALICE tn ${Date.now()}`;
    await alicePatch("tn", target.id, { note: aliceText }, now.version);
    await remountChapter(tabA, target.verse);
    await expect(noteReadView(tabA, target.id)).toBeVisible({ timeout: 10_000 });
    await expect(await openNoteEditor(tabA, target.id), "a remount showed the old copy").toHaveValue(aliceText, { timeout: 8_000 });
    await expect(noteTextarea(tabA, target.id)).toHaveValue(aliceText);
  } finally {
    await probe.dispose();
    await context.close();
  }
});
