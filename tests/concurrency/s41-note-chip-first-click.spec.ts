import { expect, test, request as apiRequest } from "@playwright/test";
import { gotoVerse, mintToken, newUserContext, noteReadView, noteTextarea, openNoteEditor } from "./helpers";

const BASE = process.env.BE_BASE_URL ?? "http://localhost:5173";

// S41 — #1610: one click on a footer chip of an INACTIVE note card must do the
// chip's action. Activating on mousedown re-lays-out the notes (formatting
// toolbar appears, the previously open card shrinks), so the chip moved out
// from under the pointer before mouseup and the browser sent it no click.
for (const otherOpen of [false, true]) {
  test(`first click on an inactive note's footer chip works (${otherOpen ? "another note open" : "no note open"})`, async ({ browser }) => {
    const ctx = await apiRequest.newContext({ baseURL: BASE });
    const auth = await mintToken(ctx, "alice");
    const headers = { Authorization: `Bearer ${auth.token}`, "x-csrf-token": auth.csrf, "Content-Type": "application/json" };
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const res = await ctx.post(`/api/rows/tn`, {
        headers,
        data: { book: "ZEC", chapter: 8, verse: 2, ref_raw: "8:2", support_reference: "rc://*/ta/man/translate/figs-explicit", note: `s41 note ${n} ${Date.now()}` },
      });
      expect(res.status(), await res.text()).toBe(201);
      ids.push(((await res.json()) as { id: string }).id);
    }

    const { context } = await newUserContext(browser, "carol");
    try {
      const page = await context.newPage();
      await gotoVerse(page, "ZEC", 8, 2);
      const card = (id: string) => page.locator(`[data-note-id="${id}"]`);
      const chip = (id: string, label: string) => card(id).locator(".MuiChip-root", { hasText: new RegExp(`^${label}$`) });
      const toolbar = (id: string) => card(id).getByTestId("note-format-toolbar");
      if (otherOpen) await openNoteEditor(page, ids[0]);

      // Preserve: one click, one save, and the card opens.
      await expect(noteReadView(page, ids[1])).toBeVisible();
      const saved = page.waitForResponse((r) => r.url().includes(`/api/rows/tn/${ids[1]}/preserve`), { timeout: 5_000 });
      await chip(ids[1], "Preserve").click();
      expect((await saved).status()).toBe(200);
      await expect(toolbar(ids[1])).toBeVisible();
      await expect(chip(ids[1], "Preserve")).toBeFocused();

      // TCM: one click fills the note, and only the clicked card is open.
      await expect(noteReadView(page, ids[2])).toBeVisible();
      await chip(ids[2], "TCM").click();
      await expect(card(ids[2]).getByText(/This could mean/).first()).toBeVisible({ timeout: 5_000 });
      await expect(toolbar(ids[2])).toBeVisible();
      await expect(toolbar(ids[1])).toHaveCount(0);

      // Undo after that first click goes back to the saved note.
      await card(ids[2]).locator('button:has([data-testid="UndoIcon"])').click();
      await expect(noteTextarea(page, ids[2])).toHaveValue(/^s41 note 3/);
    } finally {
      await context.close();
      for (const id of ids) await ctx.delete(`/api/rows/tn/${id}?book=ZEC`, { headers: { ...headers, "If-Match": "1" } });
      await ctx.dispose();
    }
  });
}
