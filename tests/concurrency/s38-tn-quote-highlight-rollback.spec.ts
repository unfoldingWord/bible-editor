import { expect, test, request as apiRequest, type Page } from "@playwright/test";
import { collectBareWords } from "../../web/src/lib/highlight";
import { authedRequest, fetchChapter, gotoVerse, mintToken, newUserContext, noteReadView, openNoteEditor } from "./helpers";

// Honor BE_BASE_URL so the suite runs on a relocated port (mirrors s8).
const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S38 — #1545 item 5: the scripture highlight of the note being edited follows
// the text in its quote box. A save that ends in the conflict prompt or is
// discarded puts the server's quote back into the cached row (the rollback,
// #1542); the highlight used to read that cached quote and show the server's
// words while the box still held the editor's own, until the next keystroke.
// And after a conflict that moved the cached version forward, typing in the
// quote must not leave the card reading as saved after a remount.

async function uhbWords(): Promise<string[]> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "probe");
  const res = await ctx.get(`/api/chapters/ZEC/6`, { headers: { Authorization: `Bearer ${auth.token}` } });
  expect(res.ok()).toBe(true);
  const chapter = (await res.json()) as { verses: { UHB: Record<number, { content: { verseObjects: unknown[] } }> } };
  await ctx.dispose();
  return collectBareWords(chapter.verses.UHB[1].content.verseObjects).map((w) => w.text);
}

async function createNote(quote: string) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const created = await ctx.post(`/api/rows/tn`, {
    headers: { Authorization: `Bearer ${auth.token}`, "x-csrf-token": auth.csrf, "Content-Type": "application/json" },
    data: { book: "ZEC", chapter: 6, verse: 1, ref_raw: "6:1", quote, occurrence: 1, note: `S38 seed ${Date.now()}` },
  });
  expect(created.status(), `POST failed: ${await created.text()}`).toBe(201);
  const row = (await created.json()) as { id: string; version: number; verse: number };
  await ctx.dispose();
  return row;
}

async function serverRow(id: string) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "verifier");
  const row = (await fetchChapter(ctx, auth.token, "ZEC", 6)).tn.find((r) => r.id === id) as unknown as {
    version: number;
    quote: string;
  };
  await ctx.dispose();
  return row;
}

async function deleteNote(id: string) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const row = (await fetchChapter(ctx, auth.token, "ZEC", 6)).tn.find((r) => r.id === id);
  if (row) {
    const res = await ctx.delete(`/api/rows/tn/${id}?book=ZEC`, {
      headers: { Authorization: `Bearer ${auth.token}`, "x-csrf-token": auth.csrf, "If-Match": String(row.version) },
    });
    expect(res.status(), `cleanup DELETE failed: ${await res.text()}`).toBeLessThan(300);
  }
  await ctx.dispose();
}

async function draftOf(page: Page, id: string): Promise<unknown> {
  return page.evaluate(
    (key) =>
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
          const get = db.transaction("drafts", "readonly").objectStore("drafts").get(key);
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
    `row:tn:ZEC:${id}`,
  );
}

const quoteBox = (p: Page, id: string) =>
  p.locator(`[data-note-id="${id}"]`).locator('textarea:not([aria-hidden="true"])').first();

// The English words of ZEC 6:1 (ULT) painted as the active note's quote.
async function highlighted(p: Page): Promise<string> {
  const marks = p.locator('[data-find-cell="6-1-ULT"]').first().locator("mark.be-hl");
  return (await marks.allTextContents()).join(" ").trim();
}

// Set the quote box and wait for the highlight to paint it; returns the paint.
async function typeQuote(p: Page, id: string, quote: string): Promise<string> {
  await quoteBox(p, id).fill(quote);
  await p.waitForTimeout(600);
  const paint = await highlighted(p);
  expect(paint, `quote ${quote} painted nothing`).not.toBe("");
  return paint;
}

// Bob's chapter room is silenced, so his cache stays at v while Alice changes
// the quote to v+1. Bob's own quote Save then 409s into the conflict prompt
// and the rollback copies the server's v+1 (Alice's quote) into his cache.
async function conflictOnQuote(browser: import("@playwright/test").Browser) {
  const words = await uhbWords();
  expect(words.length, "ZEC 6:1 UHB has too few words").toBeGreaterThanOrEqual(6);
  const target = await createNote(words[0]);
  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  await bob.routeWebSocket(/\/api\/ws\/chapter\//, () => {});
  await gotoVerse(bob, "ZEC", 6, target.verse);
  await openNoteEditor(bob, target.id);

  // What Alice's quote would paint, measured in Bob's own view first.
  const alicePaint = await typeQuote(bob, target.id, words[2]);
  const bobPaint = await typeQuote(bob, target.id, words[4]);
  expect(bobPaint, "the two quotes paint the same words; pick others").not.toBe(alicePaint);

  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const r1 = await authedRequest(ctx, auth.token, auth.csrf).patch(
    `/api/rows/tn/${target.id}?book=ZEC`,
    { quote: words[2] },
    target.version,
  );
  expect(r1.status(), `PATCH failed: ${await r1.text()}`).toBe(200);
  await ctx.dispose();

  const card = bob.locator(`[data-note-id="${target.id}"]`);
  await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version}\\*?$`) })).toBeVisible();
  await card.locator('button:has([data-testid="SaveIcon"])').click();
  await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
  await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 1}\\*?$`) })).toBeVisible({
    timeout: 5_000,
  });
  await bob.waitForTimeout(800);
  expect((await serverRow(target.id)).quote).toBe(words[2]);
  return { words, target, bobCtx, bob, card, alicePaint, bobPaint };
}

test("after a quote conflict the highlight follows the quote box, and a remount keeps the draft (#1545)", async ({ browser }) => {
  const { words, target, bobCtx, bob, card, alicePaint, bobPaint } = await conflictOnQuote(browser);
  try {
    await expect(quoteBox(bob, target.id)).toHaveValue(words[4]);
    await expect.poll(() => highlighted(bob), { message: "the highlight shows the server's quote, not the box's" }).toBe(bobPaint);
    expect(await highlighted(bob)).not.toBe(alicePaint);

    // Bob keeps typing in the quote, then the card remounts (next verse and
    // back, no refetch). The conflict is still open: the card must still hold
    // his typing as unsaved, with Save off.
    const typedPaint = await typeQuote(bob, target.id, words[5]);
    await bob.waitForTimeout(800);
    await bob.evaluate((v) => {
      location.hash = `#/ZEC/6/${v + 1}`;
    }, target.verse);
    await expect(card).toHaveCount(0, { timeout: 5_000 });
    await bob.evaluate((v) => {
      location.hash = v > 1 ? `#/ZEC/6/${v}` : "#/ZEC/6";
    }, target.verse);
    await expect(noteReadView(bob, target.id)).toBeVisible({ timeout: 5_000 });
    await bob.waitForTimeout(1_500);
    expect(JSON.stringify(await draftOf(bob, target.id)), "the remount cleared Bob's unsaved quote").toContain(words[5]);
    await openNoteEditor(bob, target.id);
    await expect(quoteBox(bob, target.id)).toHaveValue(words[5]);
    await expect.poll(() => highlighted(bob), { message: "the remounted card paints the server's quote" }).toBe(typedPaint);
    const save = card.locator('button:has([data-testid="SaveIcon"])');
    await expect(save, "the remounted card reads as saved").toBeVisible({ timeout: 3_000 });
    await expect(save, "Save reopened while the conflict is still open").toBeDisabled();
    expect((await serverRow(target.id)).quote).toBe(words[2]);
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

test("after a discarded quote save the highlight follows the quote box (#1545)", async ({ browser }) => {
  const { words, target, bobCtx, bob } = await conflictOnQuote(browser);
  try {
    // Bob types on, then the conflicted op is discarded: the rollback puts the
    // server's quote back in the cache again.
    const typedPaint = await typeQuote(bob, target.id, words[5]);
    const dropped = await bob.evaluate(async (id) => {
      const { outbox } = await import("/src/sync/outbox.ts");
      const op = (await outbox.list()).find(
        (o) => o.status === "conflict" && o.target.kind === "row" && o.target.id === id,
      );
      if (!op) return false;
      await outbox.drop(op.id, { onlyIfStatus: "conflict" });
      return true;
    }, target.id);
    expect(dropped, "no conflicted op to discard").toBe(true);
    await bob.waitForTimeout(1_500);
    await expect(quoteBox(bob, target.id)).toHaveValue(words[5]);
    await expect.poll(() => highlighted(bob), { message: "the highlight shows the server's quote, not the box's" }).toBe(typedPaint);
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

// No Save at all: Alice's quote reaches Bob by push while he has typed his own,
// so his pin stays on the version he typed against. One more keystroke and a
// remount must not make the card read as saved: the cache held his typing at
// Alice's version, so the remounted card re-pinned onto it and dropped the
// draft, though the server still has Alice's quote.
test("typing on after another editor's quote arrives keeps the draft across a remount (#1545)", async ({ browser }) => {
  const words = await uhbWords();
  const target = await createNote(words[0]);
  const { context: bobCtx } = await newUserContext(browser, "bob");
  try {
    const bob = await bobCtx.newPage();
    await gotoVerse(bob, "ZEC", 6, target.verse);
    await openNoteEditor(bob, target.id);
    await typeQuote(bob, target.id, words[4]);

    const ctx = await apiRequest.newContext({ baseURL: BASE });
    const auth = await mintToken(ctx, "alice");
    const r1 = await authedRequest(ctx, auth.token, auth.csrf).patch(
      `/api/rows/tn/${target.id}?book=ZEC`,
      { quote: words[2] },
      target.version,
    );
    expect(r1.status(), `PATCH failed: ${await r1.text()}`).toBe(200);
    await ctx.dispose();
    const card = bob.locator(`[data-note-id="${target.id}"]`);
    await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 1}\\*?$`) })).toBeVisible({
      timeout: 5_000,
    });
    await expect(quoteBox(bob, target.id)).toHaveValue(words[4]);

    const typedPaint = await typeQuote(bob, target.id, words[5]);
    await bob.waitForTimeout(800);
    await bob.evaluate((v) => {
      location.hash = `#/ZEC/6/${v + 1}`;
    }, target.verse);
    await expect(card).toHaveCount(0, { timeout: 5_000 });
    await bob.evaluate((v) => {
      location.hash = v > 1 ? `#/ZEC/6/${v}` : "#/ZEC/6";
    }, target.verse);
    await expect(noteReadView(bob, target.id)).toBeVisible({ timeout: 5_000 });
    await bob.waitForTimeout(1_500);
    expect(JSON.stringify(await draftOf(bob, target.id)), "the remount cleared Bob's unsaved quote").toContain(words[5]);
    await openNoteEditor(bob, target.id);
    await expect(quoteBox(bob, target.id)).toHaveValue(words[5]);
    await expect.poll(() => highlighted(bob), { message: "the remounted card paints the server's quote" }).toBe(typedPaint);

    // Still held on the version Bob typed against: his Save goes to the
    // conflict prompt instead of over Alice's quote.
    await card.locator('button:has([data-testid="SaveIcon"])').click();
    await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
    expect((await serverRow(target.id)).quote).toBe(words[2]);
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});
