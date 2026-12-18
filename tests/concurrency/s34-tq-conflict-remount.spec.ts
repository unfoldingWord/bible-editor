import { expect, test, request as apiRequest, type Page } from "@playwright/test";
import { authedRequest, mintToken, newUserContext } from "./helpers";

// Honor BE_BASE_URL so the suite runs on a relocated port (mirrors s8).
const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S34 — #1545 item 3: a translation question (tq) whose save sits in the
// conflict prompt keeps the editor's typing as an unsaved draft when the card
// remounts, and its Save and Undo stay off until the conflict ends. Before the
// fix the refused text stayed in the cache at the server's newer version: a
// remounted card re-pinned onto it, read as saved, dropped the draft, and the
// next edit went out against the newer version, silently overwriting the
// other editor's text.

type TqRow = { id: string; verse: number; version: number; question: string; response: string };

async function serverTq(id: string): Promise<TqRow> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "verifier");
  const res = await ctx.get(`/api/chapters/ZEC/6`, { headers: { Authorization: `Bearer ${auth.token}` } });
  expect(res.ok()).toBe(true);
  const row = ((await res.json()) as { tq: TqRow[] }).tq.find((r) => r.id === id)!;
  await ctx.dispose();
  return row;
}

async function pickTq(): Promise<TqRow> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "probe");
  const res = await ctx.get(`/api/chapters/ZEC/6`, { headers: { Authorization: `Bearer ${auth.token}` } });
  expect(res.ok()).toBe(true);
  const rows = ((await res.json()) as { tq: TqRow[] }).tq.filter((r) => r.verse >= 1);
  expect(rows.length, "expected a TQ row on ZEC 6").toBeGreaterThan(0);
  await ctx.dispose();
  return rows[0];
}

// The row's unsaved-typing record in IndexedDB (web/src/sync/drafts.ts), or
// null. Never creates the database.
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
    `row:tq:ZEC:${id}`,
  );
}

const card = (p: Page, id: string) => p.locator(`[data-question-id="${id}"]`);
const questionBox = (p: Page, id: string) => card(p, id).locator("textarea:not([aria-hidden])").first();

async function showQuestions(p: Page) {
  const tab = p.getByRole("button", { name: /^Questions/ });
  await tab.click({ timeout: 20_000 });
}

test("a conflicted question keeps its draft after a remount, with Save and Undo off until Resolve lands (#1545)", async ({ browser }) => {
  test.setTimeout(90_000);
  const target = await pickTq();
  const { context: bobCtx } = await newUserContext(browser, "bob");
  try {
    const bob = await bobCtx.newPage();
    await bob.goto(`/#/ZEC/6/${target.verse}`);
    await showQuestions(bob);
    await expect(card(bob, target.id)).toHaveCount(1, { timeout: 20_000 });
    const bobText = `BOB tq ${Date.now()}`;
    await questionBox(bob, target.id).fill(bobText);
    await expect
      .poll(async () => JSON.stringify(await draftOf(bob, target.id)), { timeout: 5_000 })
      .toContain(bobText);

    // Alice saves the same question; the push reaches Bob's cache (his chip
    // shows the new version while his typing stays on screen, pinned to v).
    const ctx = await apiRequest.newContext({ baseURL: BASE });
    const auth = await mintToken(ctx, "alice");
    const aliceText = `ALICE tq ${Date.now()}`;
    const r1 = await authedRequest(ctx, auth.token, auth.csrf).patch(
      `/api/rows/tq/${target.id}?book=ZEC`,
      { question: aliceText },
      target.version,
    );
    expect(r1.status(), `PATCH failed: ${await r1.text()}`).toBe(200);
    await ctx.dispose();
    const chip = card(bob, target.id).locator(".MuiChip-root");
    await expect(chip).toHaveText(`v${target.version + 1}*`, { timeout: 5_000 });
    await expect(questionBox(bob, target.id)).toHaveValue(bobText);

    // Bob's Save 409s into the conflict prompt; the server keeps Alice's text.
    const save = card(bob, target.id).locator('button:has([data-testid="SaveIcon"])');
    const undo = card(bob, target.id).getByRole("button", { name: "undo edits" });
    await save.click();
    await expect(bob.getByText(/\b1 conflict\b/).first()).toBeVisible({ timeout: 8_000 });
    expect((await serverTq(target.id)).question).toBe(aliceText);
    await bob.waitForTimeout(1_000);
    await expect(save, "Save reopened while the conflict is still open").toBeDisabled();
    await expect(undo, "Undo reopened while the conflict is still open").toBeDisabled();

    // The card remounts without a refetch (to the next verse and back).
    await bob.evaluate((v) => {
      location.hash = `#/ZEC/6/${v + 1}`;
    }, target.verse);
    await expect(card(bob, target.id)).toHaveCount(0, { timeout: 5_000 });
    await bob.evaluate((v) => {
      location.hash = v > 1 ? `#/ZEC/6/${v}` : "#/ZEC/6";
    }, target.verse);
    await expect(card(bob, target.id)).toHaveCount(1, { timeout: 5_000 });
    await bob.waitForTimeout(1_500);
    expect(JSON.stringify(await draftOf(bob, target.id)), "the remount cleared Bob's unsaved draft").toContain(bobText);
    await expect(questionBox(bob, target.id)).toHaveValue(bobText);
    await expect(save, "the remounted card reads as saved").toBeVisible({ timeout: 3_000 });
    await expect(save, "Save reopened after the remount during the conflict").toBeDisabled();
    await expect(undo, "Undo reopened after the remount during the conflict").toBeDisabled();
    expect((await serverTq(target.id)).question).toBe(aliceText);

    // Resolve in Bob's favour: his text lands, the card reads as saved, its
    // draft is gone, and a new edit saves normally.
    await bob.getByRole("button", { name: /retry with current server version/ }).first().click();
    await expect.poll(async () => (await serverTq(target.id)).question, { timeout: 8_000 }).toBe(bobText);
    expect((await serverTq(target.id)).version).toBe(target.version + 2);
    await expect(save).toHaveCount(0, { timeout: 5_000 });
    await expect.poll(() => draftOf(bob, target.id), { timeout: 5_000 }).toBeNull();
    const nextText = `${bobText} again`;
    await questionBox(bob, target.id).fill(nextText);
    await expect(save).toBeEnabled({ timeout: 5_000 });
    await save.click();
    await expect.poll(async () => (await serverTq(target.id)).question, { timeout: 8_000 }).toBe(nextText);
  } finally {
    await bobCtx.close();
  }
});
