import { expect, test, request as apiRequest, type Page } from "@playwright/test";
import {
  authedRequest,
  fetchChapter,
  gotoVerse,
  mintToken,
  newUserContext,
  noteReadView,
  noteTextarea,
  saveNote,
  type TnRow,
} from "./helpers";

const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S33 — An open note card and another editor's save (#1540).
//
// Bob has a translation note open. Alice saves a change to it. Before the fix,
// Bob's card kept the old text on screen while its saved baseline moved to
// Alice's version, so the old text read as Bob's own unsaved edit (Save lit,
// orange border, an IndexedDB draft), and one Save click sent it with a valid
// If-Match and silently reverted Alice's change. Prod hit this six times in
// five weeks (EZK 48:35 f8vy and others).
//
// Now: a field Bob has not typed in follows Alice's save. A field Bob did type
// in, which Alice also changed, keeps Bob's text and saves against the version
// Bob typed on, so it 409s into the conflict path instead of overwriting.
//
// Uses ZEC 7 so it does not collide with the fixed-row edits in s1/s2/s6.

async function pickRows(): Promise<{ row: TnRow; other: TnRow }> {
  const probe = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(probe, "probe");
  const chap = await fetchChapter(probe, auth.token, "ZEC", 7);
  await probe.dispose();
  const byVerse = new Map<number, TnRow[]>();
  for (const r of chap.tn) {
    if (!r.note || r.note.trim().length < 10 || r.note.includes("\\n")) continue;
    byVerse.set(r.verse, [...(byVerse.get(r.verse) ?? []), r]);
  }
  for (const rows of byVerse.values()) {
    if (rows.length >= 2) return { row: rows[0], other: rows[1] };
  }
  throw new Error("no ZEC 7 verse with >=2 non-empty tn notes");
}

async function aliceEdit(row: TnRow, patch: Partial<TnRow>, ifMatch: number) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const api = authedRequest(ctx, auth.token, auth.csrf);
  const res = await api.patch(`/api/rows/tn/${row.id}?book=ZEC`, patch, ifMatch);
  const status = res.status();
  const body = await res.json().catch(() => null);
  await ctx.dispose();
  return { status, body };
}

async function serverRow(id: string): Promise<TnRow> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "probe");
  const chap = await fetchChapter(ctx, auth.token, "ZEC", 7);
  await ctx.dispose();
  return chap.tn.find((r) => r.id === id)!;
}

async function cardState(page: Page, id: string) {
  const card = page.locator(`[data-note-id="${id}"]`);
  const ta = noteTextarea(page, id);
  const textareaValue = (await ta.count()) ? await ta.inputValue() : null;
  const rv = noteReadView(page, id);
  const readView = (await rv.count()) ? await rv.innerText() : null;
  const saveBtn = card
    .locator('button:has([data-testid="SaveIcon"]), button:has([data-testid="SaveOutlinedIcon"])')
    .first();
  const saveEnabled = await saveBtn.isEnabled();
  const undoShown = (await card.locator('[data-testid="UndoIcon"]').count()) > 0;
  return { textareaValue, readView, saveEnabled, undoShown };
}

function trackRowPatches(page: Page) {
  const log: number[] = [];
  page.on("response", (r) => {
    if (r.url().includes("/api/rows/tn/") && r.request().method() === "PATCH") log.push(r.status());
  });
  return log;
}

async function openBob(browser: import("@playwright/test").Browser, row: TnRow) {
  const { context } = await newUserContext(browser, "bob");
  const bob = await context.newPage();
  await gotoVerse(bob, "ZEC", 7, row.verse);
  await noteReadView(bob, row.id).waitFor({ timeout: 10_000 });
  return { context, bob };
}

test("an open note Bob has not typed in follows Alice's save and stays clean", async ({ browser }) => {
  test.setTimeout(90_000);
  const { row, other } = await pickRows();
  const T1 = `${row.note} [ALICE ${Date.now()}]`;
  const { context, bob } = await openBob(browser, row);
  const patches = trackRowPatches(bob);

  await noteReadView(bob, row.id).click();
  await noteTextarea(bob, row.id).waitFor();
  await bob.waitForTimeout(800);
  expect((await cardState(bob, row.id)).saveEnabled).toBe(false);

  expect((await aliceEdit(row, { note: T1 }, row.version)).status).toBe(200);
  await expect(noteTextarea(bob, row.id)).toHaveValue(T1, { timeout: 5_000 });
  const open = await cardState(bob, row.id);
  expect(open.saveEnabled, "Alice's text must not read as Bob's unsaved edit").toBe(false);
  expect(open.undoShown).toBe(false);

  // Leaving the note and coming back must not resurrect the old text either.
  await noteReadView(bob, other.id).click();
  await expect(noteReadView(bob, row.id)).toHaveText(T1);
  expect((await cardState(bob, row.id)).saveEnabled).toBe(false);

  await context.close();
  expect(patches, "Bob sent no PATCH").toEqual([]);
  const final = await serverRow(row.id);
  expect(final.note).toBe(T1);
  expect(final.version).toBe(row.version + 1);
});

test("after a reload the open note still shows Alice's text, not a stale draft", async ({ browser }) => {
  test.setTimeout(90_000);
  const { row } = await pickRows();
  const T1 = `${row.note} [ALICE-RELOAD ${Date.now()}]`;
  const { context, bob } = await openBob(browser, row);
  await noteReadView(bob, row.id).click();
  await noteTextarea(bob, row.id).waitFor();
  await bob.waitForTimeout(800);
  expect((await aliceEdit(row, { note: T1 }, row.version)).status).toBe(200);
  await expect(noteTextarea(bob, row.id)).toHaveValue(T1, { timeout: 5_000 });

  await bob.reload();
  await bob.locator(`[data-note-id="${row.id}"]`).waitFor({ timeout: 10_000 });
  await bob.waitForTimeout(1_500);
  const after = await cardState(bob, row.id);
  await context.close();
  expect(after.textareaValue ?? after.readView).toBe(T1);
  expect(after.saveEnabled, "no stale draft after reload").toBe(false);
});

test("an inactive note follows Alice's save (control)", async ({ browser }) => {
  test.setTimeout(60_000);
  const { other: row } = await pickRows();
  const T1 = `${row.note} [ALICE-CTRL ${Date.now()}]`;
  const { context, bob } = await openBob(browser, row);
  await bob.waitForTimeout(800);
  expect((await aliceEdit(row, { note: T1 }, row.version)).status).toBe(200);
  await expect(noteReadView(bob, row.id)).toHaveText(T1, { timeout: 5_000 });
  expect((await cardState(bob, row.id)).saveEnabled).toBe(false);
  await context.close();
});

test("Bob's typing over Alice's change to the same note goes to the conflict path, not over Alice", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { row } = await pickRows();
  const T1 = `${row.note} [ALICE-SAME ${Date.now()}]`;
  const BOB = `${row.note} [BOB ${Date.now()}]`;
  const { context, bob } = await openBob(browser, row);
  const patches = trackRowPatches(bob);
  await noteReadView(bob, row.id).click();
  await noteTextarea(bob, row.id).fill(BOB);
  await bob.waitForTimeout(500);

  expect((await aliceEdit(row, { note: T1 }, row.version)).status).toBe(200);
  await bob.waitForTimeout(3_000);
  // Bob's typing stays on screen and stays unsaved.
  await expect(noteTextarea(bob, row.id)).toHaveValue(BOB);
  expect((await cardState(bob, row.id)).saveEnabled).toBe(true);

  await saveNote(bob, row.id);
  await expect.poll(() => patches.length, { timeout: 10_000 }).toBeGreaterThan(0);
  await bob.waitForTimeout(1_500);
  await context.close();
  expect(patches[0], "Bob's save must be refused as a version mismatch").toBe(409);
  const final = await serverRow(row.id);
  expect(final.note, "Alice's edit survives").toBe(T1);
});

test("Bob's typing in the note survives Alice's change to the quote, and his save keeps both", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { row } = await pickRows();
  const QUOTE = `${row.quote ?? ""} אַלִיס`.trim();
  const BOB = `${row.note} [BOB-NOTE ${Date.now()}]`;
  const { context, bob } = await openBob(browser, row);
  const patches = trackRowPatches(bob);
  await noteReadView(bob, row.id).click();
  await noteTextarea(bob, row.id).fill(BOB);
  await bob.waitForTimeout(500);

  expect((await aliceEdit(row, { quote: QUOTE }, row.version)).status).toBe(200);
  await bob.waitForTimeout(3_000);
  await expect(noteTextarea(bob, row.id)).toHaveValue(BOB);

  await saveNote(bob, row.id);
  await expect.poll(() => patches.length, { timeout: 10_000 }).toBeGreaterThan(0);
  await bob.waitForTimeout(1_500);
  await context.close();
  expect(patches[0]).toBe(200);
  const final = await serverRow(row.id);
  expect(final.note).toBe(BOB);
  expect(final.quote, "Alice's quote change survives Bob's save").toBe(QUOTE);
});

test("typing that continues while Bob's own save is in flight stays unsaved, then saves", async ({ browser }) => {
  test.setTimeout(90_000);
  const { row } = await pickRows();
  const FIRST = `${row.note} [BOB-1 ${Date.now()}]`;
  const SECOND = `${FIRST} [BOB-2]`;
  const { context, bob } = await openBob(browser, row);
  const patches = trackRowPatches(bob);
  await noteReadView(bob, row.id).click();
  const ta = noteTextarea(bob, row.id);
  await ta.fill(FIRST);
  await saveNote(bob, row.id);
  await ta.press("End");
  await ta.pressSequentially(" [BOB-2]");
  await expect.poll(() => patches.length, { timeout: 10_000 }).toBe(1);
  await bob.waitForTimeout(1_500);
  // Bob's own landed save must not wipe the typing that followed it.
  await expect(ta).toHaveValue(SECOND);
  expect((await cardState(bob, row.id)).saveEnabled).toBe(true);

  await saveNote(bob, row.id);
  await expect.poll(() => patches.length, { timeout: 10_000 }).toBe(2);
  await bob.waitForTimeout(1_000);
  await context.close();
  expect(patches).toEqual([200, 200]);
  expect((await serverRow(row.id)).note).toBe(SECOND);
});

// The Quote box propagates Bob's typing into the cached row at an unchanged
// version (for the scripture highlight). That optimistic text must not be
// mistaken for the server's when Alice's quote change arrives.
test("Bob's quote typing over Alice's quote change goes to the conflict path, even after it propagates", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { row } = await pickRows();
  const ALICE = `${row.quote ?? ""} אַלִיס`.trim();
  const BOB = `${row.quote ?? ""} בּוֹב`.trim();
  const { context, bob } = await openBob(browser, row);
  const patches = trackRowPatches(bob);
  await noteReadView(bob, row.id).click();
  const quoteBox = bob.locator(`[data-note-id="${row.id}"]`).locator('textarea:not([aria-hidden="true"])').nth(0);
  await quoteBox.fill(BOB);
  await bob.waitForTimeout(600); // past the 200 ms propagate timer

  expect((await aliceEdit(row, { quote: ALICE }, row.version)).status).toBe(200);
  await bob.waitForTimeout(3_000);
  await quoteBox.press("End");
  await quoteBox.pressSequentially(" ");
  await quoteBox.press("Backspace");
  await bob.waitForTimeout(600);
  await expect(quoteBox).toHaveValue(BOB);
  expect((await cardState(bob, row.id)).saveEnabled, "Bob's quote is still unsaved").toBe(true);

  await saveNote(bob, row.id);
  await expect.poll(() => patches.length, { timeout: 10_000 }).toBeGreaterThan(0);
  await bob.waitForTimeout(1_500);
  await context.close();
  expect(patches[0]).toBe(409);
  expect((await serverRow(row.id)).quote, "Alice's quote survives").toBe(ALICE);
});

test("Undo after a held conflict shows Alice's text as saved, not the old version", async ({ browser }) => {
  test.setTimeout(90_000);
  const { row } = await pickRows();
  const T1 = `${row.note} [ALICE-UNDO ${Date.now()}]`;
  const BOB = `${row.note} [BOB-UNDO]`;
  const { context, bob } = await openBob(browser, row);
  const patches = trackRowPatches(bob);
  await noteReadView(bob, row.id).click();
  await noteTextarea(bob, row.id).fill(BOB);
  await bob.waitForTimeout(500);
  expect((await aliceEdit(row, { note: T1 }, row.version)).status).toBe(200);
  await bob.waitForTimeout(3_000);
  await expect(noteTextarea(bob, row.id)).toHaveValue(BOB);

  await bob.locator(`[data-note-id="${row.id}"]`).locator('button:has([data-testid="UndoIcon"])').click();
  await expect(noteTextarea(bob, row.id)).toHaveValue(T1, { timeout: 5_000 });
  expect((await cardState(bob, row.id)).saveEnabled).toBe(false);
  await context.close();
  expect(patches).toEqual([]);
  expect((await serverRow(row.id)).note).toBe(T1);
});
