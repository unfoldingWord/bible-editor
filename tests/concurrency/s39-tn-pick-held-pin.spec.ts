import { expect, test, request as apiRequest, type Page } from "@playwright/test";
import { collectBareWords } from "../../web/src/lib/highlight";
import { TCM } from "../../web/src/lib/noteTemplates";
import { authedRequest, fetchChapter, gotoVerse, mintToken, newUserContext, noteReadView, noteTextarea, openNoteEditor } from "./helpers";

// Honor BE_BASE_URL so the suite runs on a relocated port (mirrors s8).
const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S39 — #1554: the follow-up to #1545 item 5 for picks. While a note card's
// pin is held behind the cached row (Bob has unsaved text in a field another
// editor's save changed, and that save reached him by push), a template,
// support-reference or translate pick used to be written into the cached row
// at the newer version. A remount then captured the pick as the server's row,
// re-pinned onto it (local equals row), read as saved and dropped the draft,
// though the server still has the other editor's value. Each case holds the
// pin on the same field the pick then lands on.

const SR = (s: string) => `rc://*/ta/man/translate/${s}`;
const CATALOG = ["figs-metaphor", "figs-idiom", "figs-explicit", "figs-metonymy"].map(SR);

type ServerRow = { version: number; quote: string; note: string; support_reference: string | null; occurrence: number };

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
    data: { book: "ZEC", chapter: 6, verse: 1, ref_raw: "6:1", quote, occurrence: 1, note: `S39 seed ${Date.now()}` },
  });
  expect(created.status(), `POST failed: ${await created.text()}`).toBe(201);
  const row = (await created.json()) as { id: string; version: number; verse: number };
  await ctx.dispose();
  return row;
}

async function alicePatch(id: string, version: number, patch: Record<string, unknown>) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const res = await authedRequest(ctx, auth.token, auth.csrf).patch(`/api/rows/tn/${id}?book=ZEC`, patch, version);
  expect(res.status(), `PATCH failed: ${await res.text()}`).toBe(200);
  await ctx.dispose();
}

async function serverRow(id: string): Promise<ServerRow> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "verifier");
  const row = (await fetchChapter(ctx, auth.token, "ZEC", 6)).tn.find((r) => r.id === id) as unknown as ServerRow;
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

const card = (p: Page, id: string) => p.locator(`[data-note-id="${id}"]`);
const quoteBox = (p: Page, id: string) => card(p, id).locator('textarea:not([aria-hidden="true"])').first();
const versionChip = (p: Page, id: string, v: number) =>
  card(p, id).locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${v}\\*?$`) });
const srChip = (p: Page, id: string, label: string) =>
  card(p, id).locator(".MuiChip-root").filter({ hasText: new RegExp(`^${label.replace(/[+]/g, "\\+")}$`) });

async function highlighted(p: Page): Promise<string> {
  const marks = p.locator('[data-find-cell="6-1-ULT"]').first().locator("mark.be-hl");
  return (await marks.allTextContents()).join(" ").trim();
}

async function typeQuote(p: Page, id: string, quote: string): Promise<string> {
  await quoteBox(p, id).fill(quote);
  await p.waitForTimeout(600);
  const paint = await highlighted(p);
  expect(paint, `quote ${quote} painted nothing`).not.toBe("");
  return paint;
}

async function pickSupport(p: Page, id: string, from: string, to: string) {
  await srChip(p, id, from).click();
  // The open picker's input starts with the current pick's text.
  await p.keyboard.press("Control+A");
  await p.keyboard.type(to);
  await p.getByRole("option").filter({ hasText: new RegExp(`^${to}$`) }).first().click();
  await expect(srChip(p, id, to)).toBeVisible();
}

// Bob opens the note with /api/catalogs stubbed (the local catalog can be
// empty), so the support-reference picker has options.
async function openAsBob(browser: import("@playwright/test").Browser, id: string, verse: number) {
  const { context: bobCtx } = await newUserContext(browser, "bob");
  await bobCtx.route("**/api/catalogs", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ supportReferences: CATALOG, twLinks: [] }) }),
  );
  const bob = await bobCtx.newPage();
  await gotoVerse(bob, "ZEC", 6, verse);
  await openNoteEditor(bob, id);
  return { bobCtx, bob };
}

// Remount the card (next verse and back, no refetch), then check that the
// draft still holds the pick, the reopened card shows it, and Save goes to
// the conflict prompt instead of reading as saved.
async function remountKeepsPick(bob: Page, id: string, verse: number, draftHas: string) {
  await bob.waitForTimeout(800);
  await bob.evaluate((v) => {
    location.hash = `#/ZEC/6/${v + 1}`;
  }, verse);
  await expect(card(bob, id)).toHaveCount(0, { timeout: 5_000 });
  await bob.evaluate((v) => {
    location.hash = v > 1 ? `#/ZEC/6/${v}` : "#/ZEC/6";
  }, verse);
  await expect(noteReadView(bob, id)).toBeVisible({ timeout: 5_000 });
  await bob.waitForTimeout(1_500);
  expect(JSON.stringify(await draftOf(bob, id)), "the remount cleared Bob's unsaved pick").toContain(draftHas);
  await openNoteEditor(bob, id);
  const save = card(bob, id).locator('button:has([data-testid="SaveIcon"])');
  await expect(save, "the remounted card reads as saved").toBeVisible({ timeout: 3_000 });
  await save.click();
  await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
}

test("a template pick on a note held behind another editor's save keeps the draft across a remount (#1554)", async ({ browser }) => {
  const words = await uhbWords();
  const target = await createNote(words[0]);
  const { bobCtx, bob } = await openAsBob(browser, target.id, target.verse);
  try {
    await noteTextarea(bob, target.id).fill("Bob's own note");
    await bob.waitForTimeout(600);
    await alicePatch(target.id, target.version, { note: "Alice's note" });
    await expect(versionChip(bob, target.id, target.version + 1)).toBeVisible({ timeout: 5_000 });
    await expect(noteTextarea(bob, target.id)).toHaveValue("Bob's own note");

    await card(bob, target.id).locator(".MuiChip-root").filter({ hasText: /^TCM$/ }).click();
    await expect(noteTextarea(bob, target.id)).toHaveValue(TCM);
    await remountKeepsPick(bob, target.id, target.verse, "This could mean");
    await expect(noteTextarea(bob, target.id)).toHaveValue(TCM);
    expect((await serverRow(target.id)).note).toBe("Alice's note");
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

test("a support-reference pick held behind another editor's save keeps the draft across a remount (#1554)", async ({ browser }) => {
  const words = await uhbWords();
  const target = await createNote(words[0]);
  const { bobCtx, bob } = await openAsBob(browser, target.id, target.verse);
  try {
    await pickSupport(bob, target.id, "+ support ref", "figs-metaphor");
    await bob.waitForTimeout(600);
    await alicePatch(target.id, target.version, { support_reference: SR("figs-idiom") });
    await expect(versionChip(bob, target.id, target.version + 1)).toBeVisible({ timeout: 5_000 });
    await expect(srChip(bob, target.id, "figs-metaphor")).toBeVisible();

    await pickSupport(bob, target.id, "figs-metaphor", "figs-explicit");
    await remountKeepsPick(bob, target.id, target.verse, "figs-explicit");
    await expect(srChip(bob, target.id, "figs-explicit")).toBeVisible();
    expect((await serverRow(target.id)).support_reference).toBe(SR("figs-idiom"));
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

test("a translate pick on a quote held behind another editor's save keeps the draft and its highlight (#1554)", async ({ browser }) => {
  const words = await uhbWords();
  const target = await createNote(words[0]);
  const { bobCtx, bob } = await openAsBob(browser, target.id, target.verse);
  try {
    // The English words ZEC 6:1 aligns to words[5], measured in Bob's view.
    const english = await typeQuote(bob, target.id, words[5]);
    await typeQuote(bob, target.id, words[4]);
    await alicePatch(target.id, target.version, { quote: words[2] });
    await expect(versionChip(bob, target.id, target.version + 1)).toBeVisible({ timeout: 5_000 });
    await expect(quoteBox(bob, target.id)).toHaveValue(words[4]);

    await quoteBox(bob, target.id).fill(english);
    await bob.waitForTimeout(400);
    await card(bob, target.id).locator('button:has([data-testid="TranslateIcon"])').click();
    await expect(quoteBox(bob, target.id)).not.toHaveValue(english);
    const picked = await quoteBox(bob, target.id).inputValue();
    expect(picked, "translate gave nothing").not.toBe("");
    await expect.poll(() => highlighted(bob), { message: "the highlight does not follow the translate pick" }).toBe(english);
    await remountKeepsPick(bob, target.id, target.verse, picked);
    expect((await serverRow(target.id)).quote).toBe(words[2]);
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

// Control: the pin is held by the quote and the pick lands on another field,
// so the quote alone keeps the pin held across the remount.
test("a support-reference pick while the quote holds the pin keeps the draft across a remount (#1554 control)", async ({ browser }) => {
  const words = await uhbWords();
  const target = await createNote(words[0]);
  const { bobCtx, bob } = await openAsBob(browser, target.id, target.verse);
  try {
    await typeQuote(bob, target.id, words[4]);
    await alicePatch(target.id, target.version, { quote: words[2] });
    await expect(versionChip(bob, target.id, target.version + 1)).toBeVisible({ timeout: 5_000 });
    await pickSupport(bob, target.id, "+ support ref", "figs-metaphor");
    await remountKeepsPick(bob, target.id, target.verse, "figs-metaphor");
    const server = await serverRow(target.id);
    expect(server.quote).toBe(words[2]);
    expect(server.support_reference || null).toBeNull();
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});
