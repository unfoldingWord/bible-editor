import { expect, test, request as apiRequest, type Page } from "@playwright/test";
import {
  authedRequest,
  fetchChapter,
  gotoVerse,
  mintToken,
  newUserContext,
  noteReadView,
  noteTextarea,
  type TnRow,
} from "./helpers";

const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// Suspected bug C1 (NoteCard.tsx): when a tn card is ACTIVE with nothing
// typed and another user saves a new version, savedRef rebases to the new
// row (row.version changed) but the row->local `note` sync effect returns
// early because a session is open. The card keeps showing the OLD text,
// treats it as an unsaved edit, and one Save click PATCHes the old text
// with If-Match = the new version -> 200, silently reverting the other
// user's edit.
//
// This spec records observations (console.log) and asserts the CORRECT
// behaviour, so it FAILS while the bug exists.

async function pickRow(): Promise<{ row: TnRow; other: TnRow }> {
  const probe = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(probe, "probe");
  // ZEC 7 is not touched by the other specs' fixed-row edits.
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

async function aliceEdit(row: TnRow, newNote: string, ifMatch: number) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const api = authedRequest(ctx, auth.token, auth.csrf);
  const res = await api.patch(`/api/rows/tn/${row.id}?book=ZEC`, { note: newNote }, ifMatch);
  const status = res.status();
  const body = await res.json().catch(() => null);
  await ctx.dispose();
  return { status, body };
}

async function serverRow(id: string, chapter: number): Promise<TnRow> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "probe");
  const chap = await fetchChapter(ctx, auth.token, "ZEC", chapter);
  await ctx.dispose();
  return chap.tn.find((r) => r.id === id)!;
}

async function cardState(page: Page, id: string) {
  const card = page.locator(`[data-note-id="${id}"]`);
  const ta = noteTextarea(page, id);
  const taCount = await ta.count();
  const textareaValue = taCount ? await ta.inputValue() : null;
  const rv = noteReadView(page, id);
  const readView = (await rv.count()) ? await rv.innerText() : null;
  const saveBtn = card.locator('button:has([data-testid="SaveIcon"]), button:has([data-testid="SaveOutlinedIcon"])').first();
  const saveEnabled = await saveBtn.isEnabled();
  const saveIconFilled = (await card.locator('[data-testid="SaveIcon"]').count()) > 0;
  const dirty = (await card.locator('[data-dirty="true"]').count()) > 0;
  const undoShown = (await card.locator('[data-testid="UndoIcon"]').count()) > 0;
  const chip = await card.locator(".MuiChip-label").first().innerText().catch(() => null);
  return { textareaValue, readView, saveEnabled, saveIconFilled, dirty, undoShown, chip };
}

function trackApi(page: Page) {
  const log: string[] = [];
  page.on("response", (r) => {
    if (r.url().includes("/api/rows/")) log.push(`${r.request().method()} ${r.status()} ${r.url()}`);
  });
  return log;
}

test.describe.configure({ mode: "default" });

test("C1: active untouched card + other user's save -> Save reverts it?", async ({ browser }) => {
  test.setTimeout(90_000);
  const { row, other } = await pickRow();
  const T0 = row.note!;
  const V = row.version;
  const T1 = `${T0} [ALICE-EDIT ${Date.now()}]`;
  console.log(`[C1] row=${row.id} ZEC 7:${row.verse} V=${V} T0=${JSON.stringify(T0.slice(0, 60))}`);

  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  const apiLog = trackApi(bob);
  await gotoVerse(bob, "ZEC", 7, row.verse);
  await noteReadView(bob, row.id).waitFor({ timeout: 10_000 });

  // Activate the card the way a user does: click its body.
  await noteReadView(bob, row.id).click();
  await noteTextarea(bob, row.id).waitFor();
  await bob.waitForTimeout(800);
  const s1 = await cardState(bob, row.id);
  console.log("[C1] step2 bob active, untouched:", JSON.stringify(s1));
  expect(s1.saveEnabled, "Save should start disabled").toBe(false);

  const a = await aliceEdit(row, T1, V);
  console.log(`[C1] step3 alice PATCH -> ${a.status} version=${a.body?.version}`);
  expect(a.status).toBe(200);

  await bob.waitForTimeout(3_000);
  const s2 = await cardState(bob, row.id);
  console.log("[C1] step4 bob after WS push:", JSON.stringify(s2));

  // Variant B (non-destructive view): deactivate by clicking another note.
  await noteReadView(bob, other.id).click();
  await bob.waitForTimeout(1_000);
  const s3 = await cardState(bob, row.id);
  console.log("[C1] step5a bob after clicking other note:", JSON.stringify(s3));

  // Re-activate and Save if Save is enabled.
  const rv = noteReadView(bob, row.id);
  if (await rv.count()) await rv.click();
  await bob.waitForTimeout(800);
  const s4 = await cardState(bob, row.id);
  console.log("[C1] step6 bob re-activated before save:", JSON.stringify(s4));

  let clicked = false;
  const saveFilled = bob.locator(`[data-note-id="${row.id}"]`).locator('button:has([data-testid="SaveIcon"])');
  if ((await saveFilled.count()) && (await saveFilled.isEnabled())) {
    await saveFilled.click();
    clicked = true;
    await bob.waitForTimeout(3_000);
  }
  const final = await serverRow(row.id, 7);
  console.log(
    `[C1] step6 saveClicked=${clicked} final version=${final.version} noteIsT0=${final.note === T0} noteIsT1=${final.note === T1}`,
  );
  console.log("[C1] bob /api/rows responses:", JSON.stringify(apiLog));

  await bobCtx.close();

  // Correct behaviour: Alice's edit survives.
  expect(final.note, "Alice's edit was reverted by Bob's Save").toBe(T1);
});

test("C1 variant: reload while dirty", async ({ browser }) => {
  test.setTimeout(90_000);
  const { row } = await pickRow();
  const T0 = row.note!;
  const V = row.version;
  const T1 = `${T0} [ALICE-RELOAD ${Date.now()}]`;
  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  await gotoVerse(bob, "ZEC", 7, row.verse);
  await noteReadView(bob, row.id).click();
  await noteTextarea(bob, row.id).waitFor();
  await bob.waitForTimeout(800);
  const a = await aliceEdit(row, T1, V);
  expect(a.status).toBe(200);
  await bob.waitForTimeout(3_000);
  const before = await cardState(bob, row.id);
  console.log("[C1-reload] before reload:", JSON.stringify(before));
  await bob.reload();
  await bob.locator(`[data-note-id="${row.id}"]`).waitFor({ timeout: 10_000 });
  await bob.waitForTimeout(1_500);
  const after = await cardState(bob, row.id);
  console.log("[C1-reload] after reload:", JSON.stringify(after));
  const drafts = await bob.evaluate(async () => {
    const dbs = await indexedDB.databases();
    return dbs.map((d) => d.name);
  });
  console.log("[C1-reload] indexedDB dbs:", JSON.stringify(drafts));
  const final = await serverRow(row.id, 7);
  console.log(`[C1-reload] server version=${final.version} noteIsT1=${final.note === T1}`);
  await bobCtx.close();
  expect(after.saveEnabled, "after reload Bob's card should not look dirty").toBe(false);
});

test("C1 control: inactive card follows other user's save", async ({ browser }) => {
  test.setTimeout(60_000);
  // The second note on the verse, so it is not the verse's default-active card.
  const { other: row } = await pickRow();
  const T0 = row.note!;
  const V = row.version;
  const T1 = `${T0} [ALICE-CTRL ${Date.now()}]`;
  const { context: bobCtx } = await newUserContext(browser, "bob");
  const bob = await bobCtx.newPage();
  await gotoVerse(bob, "ZEC", 7, row.verse);
  await noteReadView(bob, row.id).waitFor({ timeout: 10_000 });
  await bob.waitForTimeout(800);
  const a = await aliceEdit(row, T1, V);
  expect(a.status).toBe(200);
  await bob.waitForTimeout(3_000);
  const s = await cardState(bob, row.id);
  console.log("[C1-control] bob inactive after WS push:", JSON.stringify(s));
  await bobCtx.close();
  expect(s.readView).toBe(T1);
  expect(s.saveEnabled).toBe(false);
});
