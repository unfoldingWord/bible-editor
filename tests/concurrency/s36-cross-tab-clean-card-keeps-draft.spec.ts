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
} from "./helpers";

// Honor BE_BASE_URL so the suite runs on a relocated port (mirrors s35).
const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S36 — #1549: the draft store is shared by every tab of one browser, keyed
// per row. Tab A types into a row; tab B shows the same row with no typing.
// Another editor saves the row, so both tabs' cards follow the new version.
// B's clean card must not delete A's unsaved draft (before the fix it did, and
// A's typing was gone after a remount).

type TqRow = { id: string; verse: number; ref_raw: string; version: number; question: string };

async function chapterTq(): Promise<TqRow[]> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "probe1549");
  const res = await ctx.get(`/api/chapters/ZEC/6`, { headers: { Authorization: `Bearer ${auth.token}` } });
  expect(res.ok()).toBe(true);
  const rows = ((await res.json()) as { tq: TqRow[] }).tq;
  await ctx.dispose();
  return rows;
}

// Save a row straight to the server, as another editor.
async function alicePatch(kind: "tq" | "tn", id: string, body: Record<string, unknown>, version: number) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice1549");
  const res = await authedRequest(ctx, auth.token, auth.csrf).patch(`/api/rows/${kind}/${id}?book=ZEC`, body, version);
  expect(res.status(), `PATCH failed: ${await res.text()}`).toBe(200);
  await ctx.dispose();
}

async function draftOf(page: Page, key: string): Promise<unknown> {
  return page.evaluate(
    (k) =>
      new Promise((resolve) => {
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

test("a clean question card in another tab keeps this tab's unsaved typing when the row moves (#1549)", async ({ browser }) => {
  test.setTimeout(90_000);
  const rows = (await chapterTq()).filter((r) => r.verse >= 1 && !r.ref_raw.includes("-"));
  expect(rows.length, "expected single-verse TQ rows on ZEC 6").toBeGreaterThan(5);
  const target = rows[5];
  const key = `row:tq:ZEC:${target.id}`;
  const { context } = await newUserContext(browser, "tabs1549");
  try {
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await showTq(tabA, target);
    await showTq(tabB, target);

    const typed = `A tq typing ${Date.now()}`;
    await questionBox(tabA, target.id).fill(typed);
    await expect.poll(async () => JSON.stringify(await draftOf(tabA, key)), { timeout: 5_000 }).toContain(typed);
    await expect(questionBox(tabB, target.id)).toHaveValue(target.question);

    const aliceText = `ALICE tq ${Date.now()}`;
    await alicePatch("tq", target.id, { question: aliceText }, target.version);
    // B's clean card follows the server's new version.
    await expect(questionBox(tabB, target.id)).toHaveValue(aliceText, { timeout: 8_000 });
    await expect(questionBox(tabA, target.id)).toHaveValue(typed);
    await tabA.waitForTimeout(1_500);

    expect(JSON.stringify(await draftOf(tabA, key)), "B's clean card deleted A's draft").toContain(typed);
    await remountChapter(tabA, target.verse);
    await tabA.getByRole("button", { name: /^Questions/ }).click({ timeout: 20_000 });
    await expect(questionBox(tabA, target.id), "A's typing was lost after a remount").toHaveValue(typed, { timeout: 8_000 });

    // A's own Undo still clears A's draft, with B's card of the row open.
    await tqCard(tabA, target.id).getByRole("button", { name: "undo edits" }).click();
    await expect(questionBox(tabA, target.id)).toHaveValue(aliceText, { timeout: 5_000 });
    await expect.poll(async () => draftOf(tabA, key), { timeout: 5_000, message: "A's Undo left its draft behind" }).toBeNull();
  } finally {
    await context.close();
  }
});

test("a clean note card in another tab keeps this tab's unsaved typing when the note moves (#1549)", async ({ browser }) => {
  test.setTimeout(90_000);
  const probe = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(probe, "probe1549");
  const chapter = await fetchChapter(probe, auth.token, "ZEC", 6);
  await probe.dispose();
  const onVerse = chapter.tn.filter((r) => r.verse === 2);
  expect(onVerse.length, "expected a TN row on ZEC 6:2").toBeGreaterThan(0);
  const target = onVerse[0];
  const key = `row:tn:ZEC:${target.id}`;
  const { context } = await newUserContext(browser, "tabs1549n");
  try {
    const tabA = await context.newPage();
    const tabB = await context.newPage();
    await gotoVerse(tabA, "ZEC", 6, target.verse);
    await gotoVerse(tabB, "ZEC", 6, target.verse);
    await expect(noteReadView(tabB, target.id)).toBeVisible({ timeout: 10_000 });

    const typed = `A tn typing ${Date.now()}`;
    await (await openNoteEditor(tabA, target.id)).fill(typed);
    await expect.poll(async () => JSON.stringify(await draftOf(tabA, key)), { timeout: 5_000 }).toContain(typed);

    const aliceText = `ALICE tn ${Date.now()}`;
    await alicePatch("tn", target.id, { note: aliceText }, target.version);
    // B's clean card follows the server's new version.
    await expect(noteReadView(tabB, target.id)).toHaveText(aliceText, { timeout: 8_000 });
    await expect(noteTextarea(tabA, target.id)).toHaveValue(typed);
    await tabA.waitForTimeout(1_500);

    expect(JSON.stringify(await draftOf(tabA, key)), "B's clean card deleted A's draft").toContain(typed);
    await remountChapter(tabA, target.verse);
    await expect(noteReadView(tabA, target.id)).toBeVisible({ timeout: 10_000 });
    await expect(await openNoteEditor(tabA, target.id), "A's typing was lost after a remount").toHaveValue(typed, { timeout: 8_000 });
  } finally {
    await context.close();
  }
});
