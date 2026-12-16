import { expect, test, request as apiRequest, type BrowserContext, type Page, type Route } from "@playwright/test";
import { authedRequest, mintToken, newUserContext } from "./helpers";

// Honor BE_BASE_URL so the suite runs on a relocated port (mirrors s34).
const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S35 — #1545 item 4: the outbox drain is shared by every tab of one browser
// (navigator.locks), but its result and discard announcements fire only in
// the tab that drained or discarded the op. Tab A saves a translation
// question (tq) while tab B holds the drain, so B sends A's PATCH:
//   - B gets a chapter-lock refusal: A's Save opens again (before the fix it
//     stayed "saving", because A's cache kept the refused text and A's card
//     never heard the refusal), and A explains it with the toast;
//   - B gets a 409 left in the conflict prompt and B discards it: A's card,
//     remounted, keeps the typing as an unsaved draft (before the fix A's
//     cache kept the refused text at the server's newer version, so the
//     remounted card re-pinned onto it, read as saved and dropped the draft).

type TqRow = { id: string; verse: number; ref_raw: string; version: number; question: string; response: string };

async function chapterTq(): Promise<TqRow[]> {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "probe1545");
  const res = await ctx.get(`/api/chapters/ZEC/6`, { headers: { Authorization: `Bearer ${auth.token}` } });
  expect(res.ok()).toBe(true);
  const rows = ((await res.json()) as { tq: TqRow[] }).tq;
  await ctx.dispose();
  return rows;
}
const serverTq = async (id: string) => (await chapterTq()).find((r) => r.id === id)!;

// Save a question straight to the server, as another editor.
async function patchTq(id: string, question: string, version: number) {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice1545");
  const res = await authedRequest(ctx, auth.token, auth.csrf).patch(`/api/rows/tq/${id}?book=ZEC`, { question }, version);
  expect(res.status(), `PATCH failed: ${await res.text()}`).toBe(200);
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
    `row:tq:ZEC:${id}`,
  );
}

const outboxOps = (p: Page) =>
  p.evaluate(
    () =>
      new Promise<{ id: string; status: string }[]>((res, rej) => {
        const open = indexedDB.open("bible-editor-outbox", 1);
        open.onerror = () => rej(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const q = db.transaction("ops").objectStore("ops").getAll();
          q.onsuccess = () => {
            db.close();
            res((q.result as { id: string; status: string }[]).map(({ id, status }) => ({ id, status })));
          };
          q.onerror = () => rej(q.error);
        };
      }),
  );

const card = (p: Page, id: string) => p.locator(`[data-question-id="${id}"]`);
const questionBox = (p: Page, id: string) => card(p, id).locator("textarea:not([aria-hidden])").first();
const saveButton = (p: Page, id: string) => card(p, id).locator('button:has([data-testid="SaveIcon"])');

async function show(p: Page, row: TqRow) {
  await p.goto(`/#/ZEC/6/${row.verse}`);
  await p.getByRole("button", { name: /^Questions/ }).click({ timeout: 20_000 });
  await expect(card(p, row.id)).toHaveCount(1, { timeout: 20_000 });
}

// B is another tab of the app, on another chapter: it shows no card of the
// row. (A card of the row open in B too would write the shared draft store
// itself, which is not what this spec is about.)
async function away(p: Page) {
  await p.goto(`/#/ZEC/1/1`);
  await expect(p.getByRole("button", { name: /^Questions/ })).toBeVisible({ timeout: 20_000 });
}

// The card remounts without a refetch (to the next verse and back).
async function remount(p: Page, row: TqRow) {
  await p.evaluate((v) => (location.hash = `#/ZEC/6/${v + 1}`), row.verse);
  await expect(card(p, row.id)).toHaveCount(0, { timeout: 5_000 });
  await p.evaluate((v) => (location.hash = v > 1 ? `#/ZEC/6/${v}` : "#/ZEC/6"), row.verse);
  await expect(card(p, row.id)).toHaveCount(1, { timeout: 5_000 });
}

// B takes the drain lock, so A's PATCH stays queued until B drains it. A's own
// attempts, should it get the lock first, never reach the network.
async function holdDrain(tabA: Page, tabB: Page) {
  await tabB.evaluate(
    () =>
      new Promise<void>((res) => {
        void navigator.locks.request(
          "be-outbox-drain",
          () =>
            new Promise<void>((release) => {
              (window as unknown as { __release1545: () => void }).__release1545 = release;
              res();
            }),
        );
      }),
  );
  const abortA = (route: Route) => (route.request().method() === "PATCH" ? route.abort() : route.continue());
  await tabA.route("**/api/rows/tq/**", abortA);
  return async (patchSeen: () => boolean) => {
    await tabB.evaluate(() => {
      (window as unknown as { __release1545: () => void }).__release1545();
      window.dispatchEvent(new Event("focus"));
    });
    await expect
      .poll(
        async () => {
          if (!patchSeen()) await tabB.evaluate(() => window.dispatchEvent(new Event("focus")));
          return patchSeen();
        },
        { timeout: 20_000, intervals: [500] },
      )
      .toBe(true);
    await tabA.unroute("**/api/rows/tq/**", abortA);
  };
}

async function withTabs(browser: import("@playwright/test").Browser, fn: (ctx: BrowserContext, a: Page, b: Page) => Promise<void>) {
  const { context } = await newUserContext(browser, "tabs1545");
  try {
    await fn(context, await context.newPage(), await context.newPage());
  } finally {
    await context.close();
  }
}

test("a question save refused in another tab reopens Save in the tab that made it (#1545)", async ({ browser }) => {
  test.setTimeout(90_000);
  const rows = (await chapterTq()).filter((r) => r.verse >= 1 && !r.ref_raw.includes("-"));
  expect(rows.length, "expected single-verse TQ rows on ZEC 6").toBeGreaterThan(3);
  const target = rows[1];
  await withTabs(browser, async (_ctx, tabA, tabB) => {
    await show(tabA, target);
    await away(tabB);
    const release = await holdDrain(tabA, tabB);

    const typed = `A tq locked ${Date.now()}`;
    await questionBox(tabA, target.id).fill(typed);
    await saveButton(tabA, target.id).click();
    await expect.poll(async () => (await outboxOps(tabA)).length).toBe(1);

    let patchSeen = false;
    await tabB.route("**/api/rows/tq/**", (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      patchSeen = true;
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "chapter_locked", jobId: "live-1545", pipelineType: "tq", startedAt: Math.floor(Date.now() / 1000) }),
      });
    });
    await release(() => patchSeen);
    await expect.poll(async () => (await outboxOps(tabB)).length, { timeout: 10_000 }).toBe(0);

    await expect(saveButton(tabA, target.id), "A's Save stayed shut after B's lock refusal").toBeEnabled({ timeout: 8_000 });
    await expect(questionBox(tabA, target.id)).toHaveValue(typed);
    await expect
      .soft(tabA.getByText(/Not saved.*AI run.*mid-flight/i).first(), "A explains the refusal")
      .toBeVisible({ timeout: 5_000 });
    await remount(tabA, target);
    await expect(questionBox(tabA, target.id)).toHaveValue(typed);
    await expect(saveButton(tabA, target.id)).toBeEnabled({ timeout: 3_000 });
    expect(JSON.stringify(await draftOf(tabA, target.id)), "A's draft was cleared").toContain(typed);
    expect((await serverTq(target.id)).question).toBe(target.question);
  });
});

test("a question save left in conflict and discarded in another tab stays an unsaved draft here after a remount (#1545)", async ({ browser }) => {
  test.setTimeout(90_000);
  const rows = (await chapterTq()).filter((r) => r.verse >= 1 && !r.ref_raw.includes("-"));
  expect(rows.length, "expected single-verse TQ rows on ZEC 6").toBeGreaterThan(3);
  const target = rows[3];
  await withTabs(browser, async (_ctx, tabA, tabB) => {
    await show(tabA, target);
    await away(tabB);

    const typed = `A tq conflict ${Date.now()}`;
    await questionBox(tabA, target.id).fill(typed);
    await expect.poll(async () => JSON.stringify(await draftOf(tabA, target.id)), { timeout: 5_000 }).toContain(typed);

    // Another editor saves the same question; the push reaches A's cache (its
    // chip shows the new version while the typing stays pinned to the old one).
    const aliceText = `ALICE tq ${Date.now()}`;
    await patchTq(target.id, aliceText, target.version);
    await expect(card(tabA, target.id).locator(".MuiChip-root")).toHaveText(`v${target.version + 1}*`, { timeout: 5_000 });

    const release = await holdDrain(tabA, tabB);
    await saveButton(tabA, target.id).click();
    await expect.poll(async () => (await outboxOps(tabA)).length).toBe(1);

    // B sends it to the real server: a genuine 409, left in the conflict prompt.
    let patchSeen = false;
    const seeB = (route: Route) => {
      if (route.request().method() === "PATCH") patchSeen = true;
      return route.continue();
    };
    await tabB.route("**/api/rows/tq/**", seeB);
    await release(() => patchSeen);
    await expect.poll(async () => (await outboxOps(tabB)).map((o) => o.status).join(), { timeout: 10_000 }).toBe("conflict");

    // B discards it (what the sync bar's discard does).
    const dropped = await tabB.evaluate(async (id) => {
      const { outbox } = await import("/src/sync/outbox.ts");
      const op = (await outbox.list()).find((o) => o.status === "conflict" && o.target.kind === "row" && o.target.id === id);
      if (!op) return false;
      await outbox.drop(op.id, { onlyIfStatus: "conflict" });
      return true;
    }, target.id);
    expect(dropped, "no conflicted op to discard").toBe(true);
    await expect.poll(async () => (await outboxOps(tabA)).length, { timeout: 5_000 }).toBe(0);
    await tabA.waitForTimeout(1_500);

    await remount(tabA, target);
    await tabA.waitForTimeout(1_500);
    expect(JSON.stringify(await draftOf(tabA, target.id)), "the remount cleared A's unsaved draft").toContain(typed);
    await expect(questionBox(tabA, target.id)).toHaveValue(typed);
    await expect(saveButton(tabA, target.id), "the remounted card reads as saved").toBeVisible({ timeout: 3_000 });
    expect((await serverTq(target.id)).question).toBe(aliceText);
  });
});
