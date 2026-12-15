import { expect, test, request as apiRequest } from "@playwright/test";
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

// Honor BE_BASE_URL so the suite runs on a relocated port (mirrors s8).
const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S33 — #1540 (prod EZK 48:35 note f8vy): a translation-note Save must never
// silently put back text another editor just changed. Bob holds the note open
// at version v; Alice saves v+1; Bob's card must not send his older text with
// If-Match v+1. Untouched text follows the server; kept typing in the same
// field goes to the conflict prompt instead of landing.

// Alice patches the target, then a sibling note on the same verse. The chapter
// room delivers pushes in order, so once Bob's sibling card shows Alice's text
// his cache already holds the target's new version.
async function aliceSaves(
  target: { id: string; version: number },
  sentinel: { id: string; version: number },
  text: string,
) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const api = authedRequest(ctx, auth.token, auth.csrf);
  const r1 = await api.patch(`/api/rows/tn/${target.id}?book=ZEC`, { note: text }, target.version);
  expect(r1.status(), `target PATCH failed: ${await r1.text()}`).toBe(200);
  const r2 = await api.patch(`/api/rows/tn/${sentinel.id}?book=ZEC`, { note: `${text} sentinel` }, sentinel.version);
  expect(r2.status(), `sentinel PATCH failed: ${await r2.text()}`).toBe(200);
  await ctx.dispose();
  return `${text} sentinel`;
}

async function pickRows() {
  const probe = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(probe, "probe");
  const chapter = await fetchChapter(probe, auth.token, "ZEC", 6);
  const v1 = chapter.tn.filter((r) => r.verse === 1);
  expect(v1.length, "expected ≥2 TN rows on ZEC 6:1").toBeGreaterThanOrEqual(2);
  await probe.dispose();
  return { target: v1[0], sentinel: v1[1] };
}

async function serverNote(id: string) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "verifier");
  const row = (await fetchChapter(ctx, auth.token, "ZEC", 6)).tn.find((r) => r.id === id)!;
  await ctx.dispose();
  return row;
}

test("an open, untouched note follows another editor's save instead of restoring the old text", async ({ browser }) => {
  const { target, sentinel } = await pickRows();
  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  await gotoVerse(bob, "ZEC", 6, target.verse);
  const bobNote = await openNoteEditor(bob, target.id);
  const before = await bobNote.inputValue();
  await bob.waitForTimeout(500);

  const aliceText = `ALICE removed a word ${Date.now()}`;
  const sentinelText = await aliceSaves(target, sentinel, aliceText);
  await expect(noteReadView(bob, sentinel.id)).toHaveText(sentinelText, { timeout: 5_000 });

  // What Bob would do on prod: click Save if the card offers it.
  const saveBtn = bob.locator(`[data-note-id="${target.id}"]`).locator('button:has([data-testid="SaveIcon"])');
  if (await saveBtn.isVisible()) {
    await saveBtn.click();
    await bob.waitForTimeout(1_500);
  }

  const row = await serverNote(target.id);
  expect(row.note, `Bob's stale text (${JSON.stringify(before)}) overwrote Alice's save`).toBe(aliceText);
  expect(row.version).toBe(target.version + 1);
  await expect(noteTextarea(bob, target.id)).toHaveValue(aliceText);

  await bobCtx.close();
});

test("typing in a note another editor then changed goes to the conflict prompt, not over their text", async ({ browser }) => {
  const { target, sentinel } = await pickRows();
  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  await gotoVerse(bob, "ZEC", 6, target.verse);
  const bobNote = await openNoteEditor(bob, target.id);
  const bobText = `BOB typed ${Date.now()}`;
  await bobNote.fill(bobText);
  await bob.waitForTimeout(500);

  const aliceText = `ALICE changed it ${Date.now()}`;
  const sentinelText = await aliceSaves(target, sentinel, aliceText);
  await expect(noteReadView(bob, sentinel.id)).toHaveText(sentinelText, { timeout: 5_000 });

  // Bob's typing stays on screen; his Save goes out against the version he
  // typed against and 409s into the conflict prompt.
  await expect(noteTextarea(bob, target.id)).toHaveValue(bobText);
  await saveNote(bob, target.id);
  await bob.waitForTimeout(2_000);

  const row = await serverNote(target.id);
  expect(row.note, "Bob's save silently overwrote Alice's change").toBe(aliceText);
  expect(row.version).toBe(target.version + 1);
  await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });

  await bobCtx.close();
});

test("a draft restored after another editor changed the note keeps the version it was typed against", async ({ browser }) => {
  const { target } = await pickRows();
  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  await gotoVerse(bob, "ZEC", 6, target.verse);
  const bobNote = await openNoteEditor(bob, target.id);
  const bobText = `BOB draft ${Date.now()}`;
  await bobNote.fill(bobText);
  // Let the draft store write the typing (IndexedDB) before the tab goes away.
  await bob.waitForTimeout(1_000);
  await bob.goto("about:blank");

  // Alice saves while Bob's tab is gone.
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const aliceText = `ALICE while bob was away ${Date.now()}`;
  const res = await authedRequest(ctx, auth.token, auth.csrf).patch(
    `/api/rows/tn/${target.id}?book=ZEC`,
    { note: aliceText },
    target.version,
  );
  expect(res.status(), `PATCH failed: ${await res.text()}`).toBe(200);
  await ctx.dispose();

  // Bob comes back: his draft is restored over the newer row.
  await gotoVerse(bob, "ZEC", 6, target.verse);
  const restored = await openNoteEditor(bob, target.id);
  await expect(restored).toHaveValue(bobText);
  await saveNote(bob, target.id);
  await bob.waitForTimeout(2_000);

  const row = await serverNote(target.id);
  expect(row.note, "Bob's restored draft silently overwrote Alice's change").toBe(aliceText);
  await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });

  await bobCtx.close();
});

test("restoring the version a held note was typed against still saves it over the newer text", async ({ browser }) => {
  // A fresh note, so its history holds only this run's versions (the local
  // edit_log outlives the seed re-import of the fixture rows).
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const created = await ctx.post(`/api/rows/tn`, {
    headers: { Authorization: `Bearer ${auth.token}`, "x-csrf-token": auth.csrf, "Content-Type": "application/json" },
    data: { book: "ZEC", chapter: 6, verse: 1, ref_raw: "6:1", note: `S33 restore seed ${Date.now()}` },
  });
  expect(created.status(), `POST failed: ${await created.text()}`).toBe(201);
  const target = (await created.json()) as { id: string; version: number; verse: number };
  const alice = authedRequest(ctx, auth.token, auth.csrf);
  // v+1: the text Bob will type against (and later restore).
  const firstText = `ALICE first ${Date.now()}`;
  const r1 = await alice.patch(`/api/rows/tn/${target.id}?book=ZEC`, { note: firstText }, target.version);
  expect(r1.status(), `PATCH failed: ${await r1.text()}`).toBe(200);

  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  await gotoVerse(bob, "ZEC", 6, target.verse);
  const bobNote = await openNoteEditor(bob, target.id);
  await expect(bobNote).toHaveValue(firstText);
  await bobNote.fill(`BOB typed ${Date.now()}`);
  await bob.waitForTimeout(500);

  // v+2: Alice changes the same field, so Bob's pin stays at v+1.
  const secondText = `ALICE second ${Date.now()}`;
  const r2 = await alice.patch(`/api/rows/tn/${target.id}?book=ZEC`, { note: secondText }, target.version + 1);
  expect(r2.status(), `PATCH failed: ${await r2.text()}`).toBe(200);
  await ctx.dispose();
  const card = bob.locator(`[data-note-id="${target.id}"]`);
  const chip = card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 2}\\*?$`) });
  await expect(chip).toBeVisible({ timeout: 5_000 });

  // Bob restores v+1 from history: an explicit choice, so it must land.
  await chip.click();
  const dialog = bob.getByRole("dialog");
  await dialog.getByRole("button", { name: new RegExp(`^v${target.version + 1} `) }).click();
  await dialog.getByRole("button", { name: `Switch to v${target.version + 1}` }).click();
  await bob.waitForTimeout(2_000);

  const row = await serverNote(target.id);
  expect(row.note, "restoring the pinned version sent nothing").toBe(firstText);
  expect(row.version).toBe(target.version + 3);

  await bobCtx.close();
  // Leave the fixture verse as it was for the other specs.
  const cleanup = await apiRequest.newContext({ baseURL: BASE });
  const c = await mintToken(cleanup, "alice");
  await cleanup.delete(`/api/rows/tn/${target.id}?book=ZEC`, {
    headers: { Authorization: `Bearer ${c.token}`, "x-csrf-token": c.csrf, "If-Match": String(row.version) },
  });
  await cleanup.dispose();
});
