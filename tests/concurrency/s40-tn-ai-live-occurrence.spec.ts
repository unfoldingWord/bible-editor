import { expect, test, request as apiRequest } from "@playwright/test";
import { collectBareWords } from "../../web/src/lib/highlight";
import { nfc } from "../../web/src/lib/hebrew";
import { authedRequest, fetchChapter, gotoVerse, mintToken, newUserContext, openNoteEditor } from "./helpers";

// Honor BE_BASE_URL so the suite runs on a relocated port (mirrors s8).
const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S40 — #1556: while a note card's pin is held behind the cached row, a
// translate pick that changes the occurrence stays in the card (#1554), so AI
// Suggest must take the occurrence from the card too. ZEC 5:8 has אֶל twice:
// ULT "into" is the first copy, "to" the second. The note is saved on another
// word at occurrence 1; Bob's translate of "to" picks אֶל at occurrence 2, and
// the English sent to the AI must be "to", not the cached occurrence's "into".
// (Seeding on אֶל itself would not hold the pin: a pick equal to the saved
// quote counts as untouched and takes the other editor's quote.)

const SR = "rc://*/ta/man/translate/figs-explicit";

test("AI Suggest on a note held behind another editor's save uses the translate pick's occurrence (#1556)", async ({ browser }) => {
  const ctx = await apiRequest.newContext({ baseURL: BASE });
  const auth = await mintToken(ctx, "alice");
  const chapter = await fetchChapter(ctx, auth.token, "ZEC", 5);
  const uhb = (chapter as unknown as { verses: { UHB: Record<number, { content: { verseObjects: unknown[] } }> } }).verses.UHB;
  const words = collectBareWords(uhb[8].content.verseObjects).map((w) => w.text);
  const el = words.find((w) => nfc(w) === nfc("אֶל"));
  expect(el, "ZEC 5:8 has no אֶל").toBeTruthy();
  const created = await ctx.post(`/api/rows/tn`, {
    headers: { Authorization: `Bearer ${auth.token}`, "x-csrf-token": auth.csrf, "Content-Type": "application/json" },
    data: { book: "ZEC", chapter: 5, verse: 8, ref_raw: "5:8", quote: words[1], occurrence: 1, support_reference: SR, note: `S40 seed ${Date.now()}` },
  });
  expect(created.status(), `POST failed: ${await created.text()}`).toBe(201);
  const target = (await created.json()) as { id: string; version: number };

  const { context: bobCtx } = await newUserContext(browser, "bob");
  const sent: { ult: { selection: string } }[] = [];
  await bobCtx.route("**/api/tn-quick", async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "s40 stub" }) });
  });
  try {
    const bob = await bobCtx.newPage();
    await gotoVerse(bob, "ZEC", 5, 8);
    await openNoteEditor(bob, target.id);
    const card = bob.locator(`[data-note-id="${target.id}"]`);
    const quoteBox = card.locator('textarea:not([aria-hidden="true"])').first();

    // Bob's unsaved quote, then Alice's save of the quote reaches him: held.
    await quoteBox.fill("into");
    await bob.waitForTimeout(600);
    const res = await authedRequest(ctx, auth.token, auth.csrf).patch(`/api/rows/tn/${target.id}?book=ZEC`, { quote: words[0] }, target.version);
    expect(res.status(), `PATCH failed: ${await res.text()}`).toBe(200);
    await expect(card.locator(".MuiChip-root").filter({ hasText: new RegExp(`^v${target.version + 1}\\*?$`) })).toBeVisible({ timeout: 5_000 });
    await expect(quoteBox).toHaveValue("into");

    await quoteBox.fill("to");
    await bob.waitForTimeout(400);
    await card.locator('button:has([data-testid="TranslateIcon"])').click();
    await expect.poll(() => quoteBox.inputValue().then(nfc)).toBe(nfc(el!));

    await card.getByRole("button", { name: "Suggest" }).click();
    await bob.getByRole("button", { name: "Replace" }).click();
    await expect.poll(() => sent.length, { message: "no AI request was sent" }).toBe(1);
    expect(sent[0].ult.selection, "the AI got the cached row's occurrence").toBe("to");
  } finally {
    await bobCtx.close();
    const row = (await fetchChapter(ctx, auth.token, "ZEC", 5)).tn.find((r) => r.id === target.id);
    if (row) {
      await ctx.delete(`/api/rows/tn/${target.id}?book=ZEC`, {
        headers: { Authorization: `Bearer ${auth.token}`, "x-csrf-token": auth.csrf, "If-Match": String(row.version) },
      });
    }
    await ctx.dispose();
  }
});
