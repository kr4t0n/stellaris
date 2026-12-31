import { expect, type Locator, type Page, test } from "@playwright/test";
import { ANSWERED_ASK, fakeBoard } from "./board.js";

/** Opens the ask box with Space from anywhere, as from a view whose composer has the focus. */
async function openAsk(page: Page): Promise<Locator> {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await page.keyboard.press("Space");
  const box = page.getByRole("region", { name: "Ask", exact: true });
  await expect(box).toBeVisible();
  return box;
}

/** What lies over the page at its left edge, half way down: the glass, while the box is open. */
function edgeLook(page: Page) {
  return page.evaluate(() => {
    const over = document.elementFromPoint(2, innerHeight / 2);
    if (over === null) {
      throw new Error("nothing at the page's edge");
    }
    const { backdropFilter, backgroundColor } = getComputedStyle(over);
    const { width, height } = over.getBoundingClientRect();
    return {
      backdropFilter,
      backgroundColor,
      covers: width === innerWidth && height === innerHeight,
    };
  });
}

test("Space opens a composer over the page, and an ask opens a thread in asks for the front desk", async ({
  page,
}) => {
  const board = await fakeBoard(page, { asks: true });
  await page.goto("/");
  const hint = page.getByRole("button", { name: /to ask$/ });
  await expect(hint).toHaveAccessibleName("desk answered “Who reviews the survey?” Space to ask");

  await page.keyboard.press("Space");
  const box = page.getByRole("region", { name: "Ask", exact: true });
  await expect(hint).toBeHidden();
  const asks = box.getByRole("list", { name: "Your asks" });
  await expect(asks.getByRole("listitem")).toHaveCount(2);
  await expect(asks.getByRole("listitem").first()).toContainText("Who reviews the survey?");
  await expect(asks.getByRole("listitem").first()).toContainText("answered by desk");

  const field = box.getByRole("textbox", { name: "Ask the front desk" });
  await expect(field).toBeFocused();
  await field.fill("Should lab fix a seed policy?");
  await expect(box).not.toContainText("Sending wakes");
  await field.press("Enter");

  await expect(field).toHaveValue("");
  await expect(asks.getByRole("listitem")).toHaveCount(3);
  await expect(asks.getByRole("listitem").first()).toContainText("Should lab fix a seed policy?");
  await expect(asks.getByRole("listitem").first()).toContainText("desk is answering…");
  const [opened, posted] = board.writes;
  // Each with a key, so an open or a post sent again after a lost answer is stored once.
  expect(opened).toEqual({
    path: "/api/verbs/open_thread",
    body: {
      channel: "asks",
      title: "Should lab fix a seed policy?",
      idempotency_key: expect.stringMatching(/^[0-9a-f]{32}$/),
    },
  });
  expect(posted?.path).toBe("/api/verbs/post_message");
  expect(posted?.body).toMatchObject({ body: "Should lab fix a seed policy?" });

  // An ask opens its thread in the board, which reading clears the answer's mark.
  await asks.getByRole("link", { name: /Who reviews the survey/ }).click();
  await expect(page).toHaveURL(new RegExp(`/thread/${ANSWERED_ASK}$`));
  await expect(box).toBeHidden();
  await expect(page.getByRole("region", { name: "Board content" })).toContainText(
    "ada reviews it.",
  );
  await expect(hint).toHaveAccessibleName("Space to ask");
});

test("the ask box closes on Escape or a click away, and Space leaves a focused control alone", async ({
  page,
}) => {
  await fakeBoard(page, { asks: true });
  await page.goto("/");
  const box = page.getByRole("region", { name: "Ask", exact: true });

  await page.getByRole("button", { name: /to ask$/ }).click();
  await expect(box.getByRole("textbox", { name: "Ask the front desk" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(box).toBeHidden();

  // A clicked button keeps focus but is not a keyboard user's control, so Space still asks.
  await page.getByRole("button", { name: "Fit the whole sky" }).click();
  await page.keyboard.press("Space");
  await expect(box).toBeVisible();
  // A click away on empty sky closes the box, and only that: the board stays closed.
  await page.mouse.click(40, 700);
  await expect(box).toBeHidden();
  await page.waitForTimeout(300);
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("region", { name: "Board content" })).toHaveCount(0);

  // Reached by Tab, a control takes Space as its own press.
  await page.getByRole("button", { name: "Fit the whole sky" }).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Pause" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(box).toBeHidden();
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
});

test("behind the ask box the page is frosted, and a click there only closes the box", async ({
  page,
}) => {
  await fakeBoard(page, { asks: true });
  await page.goto("/c/general");
  const close = page.getByRole("link", { name: "Close the board" });
  await expect(close).toBeVisible();
  const under = await close.boundingBox();
  if (under === null) {
    throw new Error("the board's Close is not on the page");
  }
  const at = [under.x + under.width / 2, under.y + under.height / 2] as const;
  const box = await openAsk(page);
  expect(await edgeLook(page)).toMatchObject({
    backdropFilter: "blur(12px) saturate(1.5)",
    covers: true,
  });

  // A press on the box, the gap between its two parts included, keeps it open.
  const asks = await box.getByRole("list", { name: "Your asks" }).boundingBox();
  if (asks === null) {
    throw new Error("the asks are not on the page");
  }
  await page.mouse.click(asks.x + asks.width / 2, asks.y - 4);
  await expect(box).toBeVisible();

  // Nor does a press on the glass that is no click there, which leaves what is typed next in the field.
  const field = box.getByRole("textbox", { name: "Ask the front desk" });
  await field.pressSequentially("one ");
  await page.mouse.click(...at, { button: "right" });
  await page.keyboard.type("two ");
  await page.mouse.move(...at);
  await page.mouse.down();
  await page.mouse.move(asks.x + asks.width / 2, asks.y + 10);
  await page.mouse.up();
  await page.keyboard.type("three");
  await expect(field).toHaveValue("one two three");

  // Over the board's Close, a click closes the box and leaves the board; the next one reaches it.
  await page.mouse.click(...at);
  await expect(box).toHaveCount(0);
  await expect(page).toHaveURL(/\/c\/general$/);
  await page.mouse.click(...at);
  await expect(page).toHaveURL("/");
});

for (const by of ["click", "Enter"] as const) {
  test(`choosing the ask whose thread is already open, by ${by}, closes the box onto it`, async ({
    page,
  }) => {
    await fakeBoard(page, { asks: true });
    await page.goto(`/thread/${ANSWERED_ASK}`);
    await expect(page.getByRole("region", { name: "Board content" })).toContainText(
      "ada reviews it.",
    );
    await page.evaluate(() => Reflect.set(window, "kept", 42));
    const box = await openAsk(page);
    const link = box.getByRole("link", { name: /Who reviews the survey/ });
    if (by === "click") {
      await link.click();
    } else {
      await link.press("Enter");
    }
    await expect(box).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/thread/${ANSWERED_ASK}$`));
    // Inside the page: a load would have dropped this.
    expect(await page.evaluate(() => Reflect.get(window, "kept"))).toBe(42);
  });
}

for (const by of ["Control-click", "Shift-click", "Control+Enter"] as const) {
  test(`an ask opened in a page of its own, by ${by}, leaves the box open with its draft`, async ({
    page,
    context,
  }) => {
    await fakeBoard(page, { asks: true });
    // The page it opens in has no fake board behind it, so it gets nothing to run.
    await context.route(`**/thread/${ANSWERED_ASK}`, (route) => route.fulfill({ body: "" }));
    await page.goto("/");
    const box = await openAsk(page);
    const field = box.getByRole("textbox", { name: "Ask the front desk" });
    await field.fill("Should lab fix");
    const link = box.getByRole("link", { name: /Who reviews the survey/ });
    if (by === "Control+Enter") {
      await link.press(by);
    } else {
      await link.click({ modifiers: [by === "Shift-click" ? "Shift" : "Control"] });
    }
    await expect(field).toHaveValue("Should lab fix");
    await field.pressSequentially(" a seed policy?");
    await expect(field).toHaveValue("Should lab fix a seed policy?");
    await expect(page).toHaveURL("/");
  });
}

test("after an ask is followed from the sky, the box stays away once the board closes", async ({
  page,
}) => {
  await fakeBoard(page, { asks: true });
  await page.goto("/");
  const hint = page.getByRole("button", { name: /to ask$/ });
  await expect(hint).toBeVisible();
  await page.evaluate(() => Reflect.set(window, "kept", 42));
  const box = await openAsk(page);
  await box.getByRole("link", { name: /Who reviews the survey/ }).click();
  await expect(page.getByRole("region", { name: "Board content" })).toContainText(
    "ada reviews it.",
  );
  await page.getByRole("link", { name: "Close the board" }).click();
  await expect(page).toHaveURL("/");
  // The hint shows only while the box doesn't.
  await expect(hint).toBeVisible();
  await expect(box).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, "kept"))).toBe(42);
});

test("Tab stays in the ask box, and nothing behind it moves until it is away", async ({ page }) => {
  // With less motion the camera arrives at once. Its glide after a load counts at most 50 ms a
  // frame, so slow frames stretch it, and the sky holds still only once it ends.
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Counts the sky's frames, which each start by setting the canvas's scale.
  await page.addInitScript(() => {
    const draw: unknown = Reflect.get(CanvasRenderingContext2D.prototype, "setTransform");
    Object.assign(window, { skyFrames: 0 });
    CanvasRenderingContext2D.prototype.setTransform = function (...scale: unknown[]) {
      Object.assign(window, { skyFrames: Number(Reflect.get(window, "skyFrames")) + 1 });
      if (typeof draw === "function") {
        Reflect.apply(draw, this, scale);
      }
    };
  });
  await fakeBoard(page, { asks: true, inFlight: true });
  await page.goto("/c/general");
  const dots = page.getByRole("region", { name: "Board navigator" }).locator(".animate-pulse");
  await expect(dots.first()).toBeVisible();
  const frames = () => page.evaluate(() => Number(Reflect.get(window, "skyFrames")));
  const playing = () =>
    dots.evaluateAll((all) => [
      ...new Set(all.flatMap((dot) => dot.getAnimations().map((each) => each.playState))),
    ]);
  const moves = async () => {
    const first = await frames();
    await expect.poll(frames).toBeGreaterThan(first + 2);
    expect(await playing()).toEqual(["running"]);
  };
  /** Whether half a second passes with no frame drawn. */
  const still = async () => {
    const first = await frames();
    await page.waitForTimeout(500);
    return (await frames()) === first;
  };
  await moves();

  const box = await openAsk(page);
  await expect.poll(still).toBe(true);
  expect(await playing()).toEqual(["paused"]);
  // A resized canvas is empty, so the sky is drawn again, and then holds still again.
  const held = await frames();
  await page.setViewportSize({ width: 1100, height: 700 });
  await expect.poll(frames).toBeGreaterThan(held);
  await expect.poll(still).toBe(true);

  const field = box.getByRole("textbox", { name: "Ask the front desk" });
  await expect(field).toBeFocused();
  const outside = [];
  for (let press = 0; press < 12; press += 1) {
    await page.keyboard.press("Tab");
    const where = await page.evaluate(() => {
      const focused = document.activeElement;
      return focused === document.body || focused?.closest("section[aria-label='Ask']") != null
        ? null
        : (focused?.outerHTML.slice(0, 80) ?? "nothing");
    });
    if (where !== null) {
      outside.push(where);
    }
  }
  expect(outside).toEqual([]);

  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);
  await expect(page).toHaveURL(/\/c\/general$/);
  await moves();
});

test("a system set to less transparency gets a nearly solid page behind a solid ask box", async ({
  page,
}) => {
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
  });
  await fakeBoard(page, { asks: true });
  await page.goto("/");
  await expect(page.getByRole("button", { name: /to ask$/ })).toBeVisible();
  const box = await openAsk(page);
  const { backdropFilter, backgroundColor, covers } = await edgeLook(page);
  expect({ backdropFilter, covers }).toEqual({ backdropFilter: "none", covers: true });
  expect(backgroundColor).toMatch(/ 0\.95\)$/);
  const surface = await box
    .getByRole("list", { name: "Your asks" })
    .evaluate((list) => getComputedStyle(list).backgroundColor);
  expect(surface).toMatch(/^rgb\(/);
});
