import { expect, test, type Page } from "@playwright/test";
import { newUserContext, gotoVerse, type DevAuth } from "./helpers";

// S31 — A comment alert's link must reach its verse even when the URL hash
// already names that verse (#1375). Picking a verse inside the app moves the
// active verse without rewriting the hash, so the hash can still name the
// alert's verse while the user sits on another one.
//
// Alert links are minted only by api/src/comments.ts as
// `/#/BOOK/CH/V?c=<rootId>`. Shell strips `?c=` once it has acted on it, so
// each click on such a link is a hash change; these specs pin that the
// notifications menu still lands on the verse after an in-app verse change.

const activeLabel = (page: Page) => page.getByText(/^ZEC \d+:\d+$/).first();

async function postComment(
  request: import("@playwright/test").APIRequestContext,
  auth: DevAuth,
  data: Record<string, unknown>,
): Promise<number> {
  const res = await request.post("/api/comments", {
    headers: { "x-csrf-token": auth.csrf, "Content-Type": "application/json" },
    data,
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { id: number }).id;
}

async function deleteComment(
  request: import("@playwright/test").APIRequestContext,
  auth: DevAuth,
  id: number,
) {
  await request.delete(`/api/comments/${id}`, { headers: { "x-csrf-token": auth.csrf } });
}

async function openAlert(page: Page, text: string) {
  await page.locator('[aria-label$="notification"], [aria-label$="notifications"]').first().click();
  await page.getByRole("menuitem").filter({ hasText: text }).first().click();
}

test("notification link reaches its verse after an in-app verse change, twice", async ({ browser }) => {
  const { context: daveCtx, auth: dave } = await newUserContext(browser, "dave");
  const { context, auth: carol } = await newUserContext(browser, "carol");
  const ids: number[] = [];
  try {
    const root = await postComment(daveCtx.request, dave, {
      book: "ZEC", chapter: 4, verse: 8, kind: "note", body: "s31 first @carol",
    });
    ids.push(root);

    const page = await context.newPage();
    await gotoVerse(page, "ZEC", 4, 8);
    await page.getByText("4:3", { exact: true }).first().click();
    await expect(activeLabel(page)).toHaveText("ZEC 4:3");
    await openAlert(page, "mentioned you in ZEC 4:8");
    await expect(activeLabel(page)).toHaveText("ZEC 4:8");
    await page.keyboard.press("Escape");

    // A second alert into the same thread: the hash now reads #/ZEC/4/8.
    ids.push(await postComment(daveCtx.request, dave, {
      book: "ZEC", chapter: 4, verse: 8, kind: "note", parentId: root, body: "s31 second @carol",
    }));
    await page.reload();
    await page.locator("[data-note-id]").first().waitFor();
    await page.getByText("4:3", { exact: true }).first().click();
    await expect(activeLabel(page)).toHaveText("ZEC 4:3");
    await openAlert(page, "mentioned you in ZEC 4:8");
    await expect(activeLabel(page)).toHaveText("ZEC 4:8");
  } finally {
    for (const id of ids.reverse()) await deleteComment(daveCtx.request, dave, id);
    await context.close();
    await daveCtx.close();
  }
  void carol;
});

test("notification link to verse 1 works after landing on the chapter", async ({ browser }) => {
  const { context: daveCtx, auth: dave } = await newUserContext(browser, "dave");
  const { context } = await newUserContext(browser, "carol");
  const ids: number[] = [];
  try {
    ids.push(await postComment(daveCtx.request, dave, {
      book: "ZEC", chapter: 5, verse: 1, kind: "note", body: "s31 verse one @carol",
    }));
    const page = await context.newPage();
    await gotoVerse(page, "ZEC", 5, 1);
    await page.getByText("5:9", { exact: true }).first().click();
    await expect(activeLabel(page)).toHaveText("ZEC 5:9");
    await openAlert(page, "mentioned you in ZEC 5:1");
    await expect(activeLabel(page)).toHaveText("ZEC 5:1");
  } finally {
    for (const id of ids) await deleteComment(daveCtx.request, dave, id);
    await context.close();
    await daveCtx.close();
  }
});
