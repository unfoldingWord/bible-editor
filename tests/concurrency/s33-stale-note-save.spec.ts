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

// The note card's unsaved-typing record in IndexedDB (web/src/sync/drafts.ts),
// or null. Never creates the database: an open that would need an upgrade is
// aborted, so the app's own open still runs its schema setup.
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

// Wait until the card's typing is in the draft store, so it survives the tab
// going away or the card remounting.
async function waitForDraft(page: Page, id: string, text: string) {
  await expect
    .poll(async () => JSON.stringify(await draftOf(page, id)), { timeout: 5_000 })
    .toContain(JSON.stringify(text).slice(1, -1));
}

// A fresh note on ZEC 6:1 (empty quote), so a test owns its whole history.
async function createNote(text: string) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const created = await ctx.post(`/api/rows/tn`, {
    headers: { Authorization: `Bearer ${auth.token}`, "x-csrf-token": auth.csrf, "Content-Type": "application/json" },
    data: { book: "ZEC", chapter: 6, verse: 1, ref_raw: "6:1", note: text },
  });
  expect(created.status(), `POST failed: ${await created.text()}`).toBe(201);
  const row = (await created.json()) as { id: string; version: number; verse: number };
  await ctx.dispose();
  return row;
}

// Delete a note a test created, so the fixture verse stays as it was for the
// other specs.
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
  await waitForDraft(bob, target.id, bobText);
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
  const target = await createNote(`S33 restore seed ${Date.now()}`);
  const { context: bobCtx } = await newUserContext(browser, "bob");
  try {
    const ctx = await apiRequest.newContext({ baseURL: BASE });
    const auth = await mintToken(ctx, "alice");
    const alice = authedRequest(ctx, auth.token, auth.csrf);
    // v+1: the text Bob will type against (and later restore).
    const firstText = `ALICE first ${Date.now()}`;
    const r1 = await alice.patch(`/api/rows/tn/${target.id}?book=ZEC`, { note: firstText }, target.version);
    expect(r1.status(), `PATCH failed: ${await r1.text()}`).toBe(200);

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
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

test("a conflicted note keeps its unsaved typing when the card remounts (#1542)", async ({ browser }) => {
  const { target, sentinel } = await pickRows();
  const { context: bobCtx } = await newUserContext(browser, "bob");
  try {
    const bob = await bobCtx.newPage();
    await gotoVerse(bob, "ZEC", 6, target.verse);
    const bobNote = await openNoteEditor(bob, target.id);
    const bobText = `BOB conflicted ${Date.now()}`;
    await bobNote.fill(bobText);
    await waitForDraft(bob, target.id, bobText);

    const aliceText = `ALICE won the race ${Date.now()}`;
    const sentinelText = await aliceSaves(target, sentinel, aliceText);
    await expect(noteReadView(bob, sentinel.id)).toHaveText(sentinelText, { timeout: 5_000 });

    // Bob's Save 409s into the conflict prompt; the server keeps Alice's text.
    await saveNote(bob, target.id);
    await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
    expect((await serverNote(target.id)).note).toBe(aliceText);

    // The card remounts without a refetch (to the next verse of the same
    // chapter and back). Its cached row must not hold Bob's refused text as if
    // it were the server's: the card would re-pin onto it, read as saved and
    // clear the draft, though the server still has Alice's text.
    const card = bob.locator(`[data-note-id="${target.id}"]`);
    await bob.evaluate((v) => {
      location.hash = `#/ZEC/6/${v + 1}`;
    }, target.verse);
    await expect(card).toHaveCount(0, { timeout: 5_000 });
    await bob.evaluate((v) => {
      location.hash = v > 1 ? `#/ZEC/6/${v}` : "#/ZEC/6";
    }, target.verse);
    await expect(noteReadView(bob, target.id)).toBeVisible({ timeout: 5_000 });
    await bob.waitForTimeout(1_500);
    expect(JSON.stringify(await draftOf(bob, target.id)), "the remount cleared Bob's unsaved draft").toContain(bobText);
    await openNoteEditor(bob, target.id);
    await expect(noteTextarea(bob, target.id)).toHaveValue(bobText);
    await expect(
      card.locator('button:has([data-testid="SaveIcon"])'),
      "the remounted card reads as saved",
    ).toBeVisible({ timeout: 3_000 });

    // Bob resolves the conflict in his favour: his text lands and the card
    // then reads as saved, with its draft gone.
    await bob.getByRole("button", { name: /retry with current server version/ }).first().click();
    await expect.poll(async () => (await serverNote(target.id)).note, { timeout: 8_000 }).toBe(bobText);
    expect((await serverNote(target.id)).version).toBe(target.version + 2);
    await expect(card.locator('button:has([data-testid="SaveIcon"])')).toHaveCount(0, { timeout: 5_000 });
    await expect.poll(() => draftOf(bob, target.id), { timeout: 5_000 }).toBeNull();
  } finally {
    await bobCtx.close();
  }
});

test("a quote built while the note is held is not sent again with the next Save (#1542)", async ({ browser }) => {
  const target = await createNote(`S33 builder seed ${Date.now()}`);
  const { context: bobCtx } = await newUserContext(browser, "bob");
  try {
    const bob = await bobCtx.newPage();
    const patches: Record<string, unknown>[] = [];
    bob.on("request", (req) => {
      if (req.method() === "PATCH" && req.url().includes(`/api/rows/tn/${target.id}`)) {
        patches.push((req.postDataJSON() ?? {}) as Record<string, unknown>);
      }
    });
    await gotoVerse(bob, "ZEC", 6, target.verse);
    const bobNote = await openNoteEditor(bob, target.id);
    const bobText = `BOB typed ${Date.now()}`;
    await bobNote.fill(bobText);
    await waitForDraft(bob, target.id, bobText);

    // Alice changes the note, so Bob's pin stays at v (held on the note).
    const ctx = await apiRequest.newContext({ baseURL: BASE });
    const auth = await mintToken(ctx, "alice");
    const aliceText = `ALICE changed it ${Date.now()}`;
    const r1 = await authedRequest(ctx, auth.token, auth.csrf).patch(
      `/api/rows/tn/${target.id}?book=ZEC`,
      { note: aliceText },
      target.version,
    );
    expect(r1.status(), `PATCH failed: ${await r1.text()}`).toBe(200);
    await ctx.dispose();
    const card = bob.locator(`[data-note-id="${target.id}"]`);
    await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 1}\\*?$`) })).toBeVisible({ timeout: 5_000 });
    await expect(bobNote).toHaveValue(bobText);

    // Bob builds a quote: Shell saves it at once (v+2).
    await card.locator("button").filter({ hasText: /^build from source$/ }).click();
    const picker = bob.locator(".MuiPopper-root").filter({ hasText: "Build quote" });
    await picker.locator(".MuiChip-clickable").first().click();
    await picker.getByRole("button", { name: "Use selection" }).click();
    await expect.poll(async () => (await serverNote(target.id)).version, { timeout: 8_000 }).toBe(target.version + 2);
    const built = await serverNote(target.id);
    expect(built.quote, "the builder saved no quote").toBeTruthy();
    expect(built.note).toBe(aliceText);
    await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 2}\\*?$`) })).toBeVisible({ timeout: 5_000 });

    // Bob's Save carries only his note: the quote is already saved, so it is
    // not resent against the old version and listed as a conflict.
    patches.length = 0;
    await saveNote(bob, target.id);
    await expect.poll(() => patches.length, { timeout: 5_000 }).toBeGreaterThan(0);
    expect(Object.keys(patches[0]).filter((k) => k !== "restored_from_version"), "the Save resent the built quote").toEqual(["note"]);
    await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
    const after = await serverNote(target.id);
    expect(after.note, "Bob's save silently overwrote Alice's change").toBe(aliceText);
    expect(after.quote).toBe(built.quote);
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

// #1545 item 1: while a note's save sits in the conflict prompt, Save and Undo
// stay off even when the cached version moves. Bob's chapter room is silenced,
// so his cache stays at v while Alice saves v+1: his Save 409s, and the
// conflict rollback (#1542) copies v+1 into his cache. Undo there used to show
// Alice's text while the conflicted op still held Bob's, which Resolve then
// re-sent over hers. The gate reopens when the conflict ends: Resolve lands,
// or the op is discarded.
async function conflictWithStaleCache(browser: import("@playwright/test").Browser, label: string) {
  const target = await createNote(`S33 ${label} seed ${Date.now()}`);
  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  // No chapter room: Alice's save never reaches Bob's cache.
  await bob.routeWebSocket(/\/api\/ws\/chapter\//, () => {});
  await gotoVerse(bob, "ZEC", 6, target.verse);
  const bobNote = await openNoteEditor(bob, target.id);
  const bobText = `BOB ${label} ${Date.now()}`;
  await bobNote.fill(bobText);
  await waitForDraft(bob, target.id, bobText);

  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const aliceText = `ALICE ${label} ${Date.now()}`;
  const r1 = await authedRequest(ctx, auth.token, auth.csrf).patch(
    `/api/rows/tn/${target.id}?book=ZEC`,
    { note: aliceText },
    target.version,
  );
  expect(r1.status(), `PATCH failed: ${await r1.text()}`).toBe(200);
  await ctx.dispose();

  const card = bob.locator(`[data-note-id="${target.id}"]`);
  // Bob's cache is still at v.
  await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version}\\*?$`) })).toBeVisible();
  await saveNote(bob, target.id);
  await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
  // The conflict rollback has copied the server's v+1 into Bob's cache.
  await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 1}\\*?$`) })).toBeVisible({
    timeout: 5_000,
  });
  await bob.waitForTimeout(500);
  expect((await serverNote(target.id)).note).toBe(aliceText);
  return { target, bobCtx, bob, card, bobNote, bobText, aliceText };
}

test("a conflicted note keeps Save and Undo off until Resolve lands, then saves again (#1545)", async ({ browser }) => {
  const { target, bobCtx, bob, card, bobNote, bobText } = await conflictWithStaleCache(browser, "resolve");
  try {
    const save = card.locator('button:has([data-testid="SaveIcon"])');
    const undo = card.locator('button:has([data-testid="UndoIcon"])');
    await expect(bobNote).toHaveValue(bobText);
    await expect(save, "Save reopened while the conflict is still open").toBeDisabled();
    await expect(undo, "Undo reopened while the conflict is still open").toBeDisabled();

    // A reload while the conflict is open keeps them off too: the gate reads
    // the conflicted op from the outbox, not this card's memory.
    await bob.reload();
    await bob.locator("[data-note-id]").first().waitFor({ timeout: 10_000 });
    await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
    await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 1}\\*?$`) })).toBeVisible({
      timeout: 5_000,
    });
    const reloadedNote = await openNoteEditor(bob, target.id);
    await expect(reloadedNote).toHaveValue(bobText);
    await expect(save, "Save reopened after a reload during the conflict").toBeDisabled();
    await expect(undo, "Undo reopened after a reload during the conflict").toBeDisabled();

    // Resolve: Bob's text lands, and the card works again.
    await bob.getByRole("button", { name: /retry with current server version/ }).first().click();
    await expect.poll(async () => (await serverNote(target.id)).note, { timeout: 8_000 }).toBe(bobText);
    expect((await serverNote(target.id)).version).toBe(target.version + 2);
    const nextText = `${bobText} again`;
    await bobNote.fill(nextText);
    await expect(save).toBeEnabled({ timeout: 5_000 });
    await saveNote(bob, target.id);
    await expect.poll(async () => (await serverNote(target.id)).note, { timeout: 8_000 }).toBe(nextText);
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

test("a conflicted note reopens Save and Undo once its op is discarded (#1545)", async ({ browser }) => {
  const { target, bobCtx, bob, card, bobNote, aliceText } = await conflictWithStaleCache(browser, "discard");
  try {
    const save = card.locator('button:has([data-testid="SaveIcon"])');
    const undo = card.locator('button:has([data-testid="UndoIcon"])');
    await expect(save, "Save reopened while the conflict is still open").toBeDisabled();
    await expect(undo, "Undo reopened while the conflict is still open").toBeDisabled();

    // Discard the conflicted op (what the unresolvable-conflict dialog does).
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
    await expect(undo).toBeEnabled({ timeout: 5_000 });
    await expect(save).toBeEnabled();

    // Undo goes to the server's text; a new edit then saves on top of it.
    await undo.click();
    await expect(bobNote).toHaveValue(aliceText);
    const nextText = `BOB after discard ${Date.now()}`;
    await bobNote.fill(nextText);
    await expect(save).toBeEnabled({ timeout: 5_000 });
    await saveNote(bob, target.id);
    await expect.poll(async () => (await serverNote(target.id)).note, { timeout: 8_000 }).toBe(nextText);
    expect((await serverNote(target.id)).version).toBe(target.version + 2);
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});

// #1545 item 2: a note save that leaves the outbox without landing, and
// without moving the cached version, must reopen Save. Here Bob's cache is
// current (Alice's save reached it), so his Save 409s against the version he
// typed on while the cache already holds the server's version: neither the
// conflict nor its discard moves the version, and Save used to stay off until
// a later version bump or a remount. (A chapter lock never refuses a tn text
// PATCH: the server lets note edits through during an AI run, rows.ts.)
test("a discarded note conflict reopens Save when the cached version never moved (#1545)", async ({ browser }) => {
  const target = await createNote(`S33 discard-current seed ${Date.now()}`);
  const { context: bobCtx } = await newUserContext(browser, "bob");
  try {
    const bob = await bobCtx.newPage();
    await gotoVerse(bob, "ZEC", 6, target.verse);
    const bobNote = await openNoteEditor(bob, target.id);
    const bobText = `BOB current ${Date.now()}`;
    await bobNote.fill(bobText);
    await waitForDraft(bob, target.id, bobText);

    const ctx = await apiRequest.newContext({ baseURL: BASE });
    const auth = await mintToken(ctx, "alice");
    const aliceText = `ALICE current ${Date.now()}`;
    const r1 = await authedRequest(ctx, auth.token, auth.csrf).patch(
      `/api/rows/tn/${target.id}?book=ZEC`,
      { note: aliceText },
      target.version,
    );
    expect(r1.status(), `PATCH failed: ${await r1.text()}`).toBe(200);
    await ctx.dispose();
    const card = bob.locator(`[data-note-id="${target.id}"]`);
    await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 1}\\*?$`) })).toBeVisible({
      timeout: 5_000,
    });

    await saveNote(bob, target.id);
    await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
    const save = card.locator('button:has([data-testid="SaveIcon"])');
    await expect(save).toBeDisabled();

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
    await expect(bobNote).toHaveValue(bobText);
    await expect(save, "Save stayed off after the discard").toBeEnabled({ timeout: 5_000 });
    expect((await serverNote(target.id)).note).toBe(aliceText);
  } finally {
    await bobCtx.close();
    await deleteNote(target.id);
  }
});
